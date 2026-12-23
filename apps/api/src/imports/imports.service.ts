import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { schema, type Transaction } from '@pos/db';
import { getModule, type ModuleId } from '@pos/modules';
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { Db } from '../core/database';
import { Events } from '../core/events';
import { currentContext, currentTenant, currentUserId, runWithContext, type RequestContext } from '../core/request-context';
import { ItemDetails, PRICE_LEVELS, type PriceLevel } from '../catalog/item-details.service';
import { CustomerAccounts } from '../customers/customer-accounts.service';
import { GiftCardService } from '../gift-cards/gift-cards.service';
import { LedgerService } from '../inventory/ledger.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { parseCsv } from './csv';
import { inRowGroups, ROW_GROUP_SIZE } from './row-groups';
import {
  autoMap,
  FIELDS,
  normalize,
  type AnyRow,
  type CustomerRow,
  type GiftCardRow,
  type ImportKind,
  type ImportSource,
  type LoyaltyRow,
  type NormalizedRow,
  type ProductRow,
  type SaleHistoryRow,
  type SupplierRow,
} from './presets';
import { isXlsx, readXlsx, XlsxError } from './xlsx';

export const MAX_ROWS = 20_000;
const SOURCE_NAME: Record<ImportSource, string> = { qbpos: 'QuickBooks POS', ample: 'an Ample POS export', other: 'a spreadsheet' };
const TOOL_FOR: Record<ImportKind, ModuleId> = {
  products: 'catalog',
  customers: 'customers',
  suppliers: 'purchasing',
  gift_cards: 'gift-cards',
  loyalty: 'loyalty',
  sales: 'pos',
};
/** Imports that happen at one location. */
const AT_LOCATION = new Set<ImportKind>(['products', 'sales']);

type Batch = typeof schema.importBatches.$inferSelect;
type Action = 'create' | 'update' | 'error';
export interface Planned {
  line: number;
  action: Action;
  label: string;
  errors: string[];
}

/**
 * Brings another system's data in: a CSV becomes a batch, previewed (what
 * would be created or updated, and problems), then imported in one go and
 * recorded so it can be undone.
 */
/** How long the request that starts an import waits for it (the website gives up on a request after 30 seconds). */
const COMMIT_WAIT_MS = 20_000;
/**
 * A running import touches its heartbeat this often. One whose heartbeat is
 * older than STALE_RUN was cut off (Ample POS restarted, for an update for
 * example): nothing from it was saved, and it can be run again.
 */
const HEARTBEAT_MS = 30_000;
const STALE_RUN = '2 minutes';
const STALE_RUN_MS = 2 * 60_000;
export const INTERRUPTED_ERROR = 'Ample POS restarted while this import ran (an update, for example). Nothing from it was saved; run it again.';

/** Still marked running, but its heartbeat stopped: the process running it is gone. */
function cutOff(b: { status: string; startedAt: Date | null; heartbeatAt: Date | null }) {
  const alive = b.heartbeatAt ?? b.startedAt;
  return b.status === 'running' && !!alive && Date.now() - alive.getTime() > STALE_RUN_MS;
}

export interface UndoAllRun {
  status: 'running' | 'done' | 'failed';
  total: number;
  undone: number;
  kept: number;
  error: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}
/** Undo all, per business, in this process. Lost on a restart; each import done so far stays undone. */
const undoAllRuns = new Map<string, UndoAllRun>();

type CommitResult = Record<string, number | string[] | { line: number; error: string }[]> & { failures: { line: number; error: string }[] };

@Injectable()
export class ImportsService {
  constructor(
    private readonly db: Db,
    private readonly events: Events,
    private readonly ledger: LedgerService,
    private readonly giftCards: GiftCardService,
    private readonly loyalty: LoyaltyService,
    private readonly itemDetails: ItemDetails,
    private readonly accounts: CustomerAccounts,
  ) {}

  async start(input: { kind: ImportKind; source: ImportSource; fileName: string; csv?: string; xlsx?: string; locationId?: string | null }) {
    await this.requireTool(TOOL_FOR[input.kind]);
    // Old records can hold stray NUL characters, which Postgres can't store in text or JSON:
    // one in a 20,000-row file used to fail the whole upload with a server error. They carry
    // nothing, so they're dropped.
    const [headers, ...rows] = (input.xlsx ? this.readWorkbook(input.xlsx) : parseCsv(input.csv ?? '')).map((row) => row.map(withoutNul));
    if (!headers?.length) throw new BadRequestException('The file is empty');
    if (!rows.length) throw new BadRequestException('The file has a header row but no data');
    if (rows.length > MAX_ROWS) throw new BadRequestException(`Up to ${MAX_ROWS.toLocaleString('en-US')} rows per file; split it and import each part`);
    const cleanHeaders = headers.map((h, i) => h.trim() || `Column ${i + 1}`);
    const locationId = AT_LOCATION.has(input.kind) ? (input.locationId ?? null) : null;
    if (locationId) await this.requireLocation(locationId);
    const [batch] = await this.db.tx
      .insert(schema.importBatches)
      .values({
        tenantId: currentTenant().tenantId,
        kind: input.kind,
        source: input.source,
        fileName: input.fileName.slice(0, 200),
        locationId,
        headers: cleanHeaders,
        rows,
        mapping: autoMap(input.kind, input.source, cleanHeaders),
        createdBy: currentUserId(),
      })
      .returning();
    return this.preview(batch!.id);
  }

  /** An Excel workbook's first sheet, as rows of text. */
  private readWorkbook(base64: string): string[][] {
    const bytes = Buffer.from(base64, 'base64');
    if (!isXlsx(bytes)) {
      throw new BadRequestException('That isn’t an Excel workbook (.xlsx). Older .xls files: open them in Excel and save as .xlsx or CSV.');
    }
    try {
      return readXlsx(bytes);
    } catch (err) {
      if (err instanceof XlsxError) throw new BadRequestException(err.message);
      throw new BadRequestException('We couldn’t read that Excel file. Save it again from Excel, or as CSV.');
    }
  }

  async list() {
    const b = schema.importBatches;
    return this.db.tx
      .select({
        id: b.id,
        kind: b.kind,
        source: b.source,
        fileName: b.fileName,
        status: b.status,
        stats: b.stats,
        createdAt: b.createdAt,
        committedAt: b.committedAt,
        undoneAt: b.undoneAt,
        startedAt: b.startedAt,
        error: b.error,
        by: schema.users.displayName,
      })
      .from(b)
      .leftJoin(schema.users, eq(schema.users.id, b.createdBy))
      .orderBy(desc(b.createdAt))
      .limit(50);
  }

  /** What importing would do, row by row, with the column mapping. */
  async preview(id: string) {
    const batch = await this.find(id);
    if (batch.status !== 'preview' || !batch.rows) {
      return { batch: this.summary(batch), fields: FIELDS[batch.kind].map(({ key, label }) => ({ key, label })), planned: [], counts: batch.stats };
    }
    const rows = normalize(batch.kind, batch.headers, batch.rows, batch.mapping);
    const planned = await this.plan(batch, rows);
    const counts = { rows: planned.length, create: 0, update: 0, error: 0, warnings: 0 };
    for (const p of planned) {
      counts[p.action]++;
      if (p.action !== 'error' && p.errors.length) counts.warnings++;
    }
    return {
      batch: this.summary(batch),
      fields: FIELDS[batch.kind].map(({ key, label }) => ({ key, label })),
      counts,
      // The first rows, then every row with a problem.
      planned: [...planned.slice(0, 25), ...planned.slice(25).filter((p) => p.errors.length)].slice(0, 300),
    };
  }

  async remap(id: string, mapping: Record<string, string | null>, locationId?: string | null) {
    const batch = await this.find(id);
    if (batch.status !== 'preview') throw new ConflictException('This import has already been run');
    const fields = new Set(FIELDS[batch.kind].map((f) => f.key));
    const headers = new Set(batch.headers);
    const clean: Record<string, string | null> = {};
    for (const key of fields) {
      const col = mapping[key];
      if (col && !headers.has(col)) throw new BadRequestException(`The file has no column “${col}”`);
      clean[key] = col || null;
    }
    if (locationId) await this.requireLocation(locationId);
    await this.db.tx
      .update(schema.importBatches)
      .set({ mapping: clean, ...(locationId !== undefined && AT_LOCATION.has(batch.kind) ? { locationId } : {}) })
      .where(eq(schema.importBatches.id, id));
    return this.preview(id);
  }

  /**
   * Runs the import in its own transaction, in the background: a big file takes
   * minutes, and the website (and Cloudflare in front of it) gives up on a request
   * long before that. Waits up to COMMIT_WAIT_MS for it; a small import finishes in
   * that time and its result comes back as before. Otherwise the answer is
   * `{ status: 'running' }` and `status(id)` has the result once it's done.
   */
  async commit(id: string): Promise<CommitResult | { status: 'running'; id: string }> {
    const batch = await this.find(id);
    if (!this.canStart(batch)) {
      throw new ConflictException(batch.status === 'running' ? 'This import is already running' : 'This import has already been run');
    }
    await this.requireTool(TOOL_FOR[batch.kind]);
    // Items with stock counts need Inventory: say so now, not after saving every item and rolling them back.
    if (batch.kind === 'products' && batch.locationId && (batch.mapping as Record<string, string | null> | null)?.onHand) await this.requireTool('inventory');
    if (batch.kind === 'sales' && !batch.locationId) throw new BadRequestException('Choose the location these sales were made at');
    const ctx = currentContext();
    // Marked as running in a transaction of its own, so it shows while the import runs.
    const [claimed] = await this.inOwnTransaction(ctx, () =>
      this.db.tx
        .update(schema.importBatches)
        .set({ status: 'running', startedAt: new Date(), heartbeatAt: new Date(), error: null })
        .where(
          and(
            eq(schema.importBatches.id, id),
            sql`(${schema.importBatches.status} = 'preview' or (${schema.importBatches.status} = 'running' and coalesce(${schema.importBatches.heartbeatAt}, ${schema.importBatches.startedAt}) < now() - ${STALE_RUN}::interval))`,
          ),
        )
        .returning({ id: schema.importBatches.id }),
    );
    if (!claimed) throw new ConflictException('This import is already running');
    const job = this.runInBackground(ctx, id);
    const wait = Number(process.env.IMPORT_COMMIT_WAIT_MS ?? COMMIT_WAIT_MS);
    const done = await Promise.race([job, new Promise<null>((resolve) => setTimeout(() => resolve(null), wait).unref())]);
    if (!done) return { status: 'running', id };
    if ('error' in done) throw done.error;
    return done.result;
  }

  /** Where an import is: running, done (with what it did), or back at preview with why it stopped. */
  async status(id: string) {
    const b = await this.find(id);
    const interrupted = cutOff(b);
    return {
      id: b.id,
      status: interrupted ? ('preview' as const) : b.status,
      startedAt: b.startedAt,
      committedAt: b.committedAt,
      error: interrupted ? INTERRUPTED_ERROR : b.error,
      // Tells the Assistant it can start this part again by itself.
      ...(interrupted ? { interrupted: true } : {}),
      ...(b.status === 'committed' ? { result: { ...b.stats, failures: b.failures ?? [] } } : {}),
    };
  }

  private canStart(b: Batch) {
    if (!b.rows) return false;
    if (b.status === 'preview') return true;
    return cutOff(b);
  }

  /** Never rejects: a failure puts the import back to preview with the reason, and is handed back. */
  private async runInBackground(ctx: RequestContext, id: string): Promise<{ result: CommitResult } | { error: unknown }> {
    // While the import's own transaction works, show it's alive from a separate one. Only a
    // run still marked running is touched, so a tick after it finished changes nothing.
    const beat = setInterval(
      () => {
        this.inOwnTransaction(ctx, () =>
          this.db.tx
            .update(schema.importBatches)
            .set({ heartbeatAt: new Date() })
            .where(and(eq(schema.importBatches.id, id), eq(schema.importBatches.status, 'running'))),
        ).catch(() => undefined);
      },
      Number(process.env.IMPORT_HEARTBEAT_MS ?? HEARTBEAT_MS),
    );
    beat.unref();
    try {
      return { result: await this.inOwnTransaction(ctx, () => this.commitNow(id)) };
    } catch (error) {
      await this.inOwnTransaction(ctx, () =>
        this.db.tx
          .update(schema.importBatches)
          .set({ status: 'preview', startedAt: null, error: friendly(error) })
          .where(eq(schema.importBatches.id, id)),
      ).catch(() => undefined);
      return { error };
    } finally {
      clearInterval(beat);
    }
  }

  /**
   * Undoes every finished import, newest first, each in its own transaction, in the
   * background (tens of thousands of rows take minutes). Each import is done or not
   * done on its own, so one cut off by a restart can be finished by starting again.
   */
  async undoAll() {
    const { tenantId } = currentTenant();
    const now = undoAllRuns.get(tenantId);
    if (now?.status === 'running') return now;
    const b = schema.importBatches;
    const running = (await this.db.tx.select().from(b).where(eq(b.status, 'running'))).filter((r) => !cutOff(r));
    if (running.length) throw new ConflictException('An import is running. Wait for it to finish, then undo everything.');
    const todo = await this.db.tx.select({ id: b.id }).from(b).where(eq(b.status, 'committed')).orderBy(desc(b.committedAt), desc(b.createdAt));
    const run: UndoAllRun = { status: todo.length ? 'running' : 'done', total: todo.length, undone: 0, kept: 0, error: null, startedAt: new Date(), finishedAt: null };
    if (!todo.length) run.finishedAt = new Date();
    undoAllRuns.set(tenantId, run);
    if (!todo.length) return run;
    await this.events.audit('import.undo_all_started', { type: 'import', id: tenantId }, { imports: todo.length });
    const ctx = currentContext();
    void (async () => {
      for (const { id } of todo) {
        try {
          const r = await this.inOwnTransaction(ctx, () => this.undo(id));
          run.undone++;
          run.kept += r.kept;
        } catch (error) {
          // Already undone (by hand, alongside): nothing to do for it.
          if (error instanceof ConflictException) {
            run.total--;
            continue;
          }
          run.status = 'failed';
          run.error = friendly(error);
          run.finishedAt = new Date();
          return;
        }
      }
      run.status = 'done';
      run.finishedAt = new Date();
    })();
    return run;
  }

  /** Where Undo all is for this business, and how many finished imports are left to undo. */
  async undoAllStatus() {
    const { tenantId } = currentTenant();
    const b = schema.importBatches;
    const [row] = await this.db.tx.select({ n: sql<number>`count(*)::int` }).from(b).where(eq(b.status, 'committed'));
    return { run: undoAllRuns.get(tenantId) ?? null, remaining: row?.n ?? 0 };
  }

  /** Runs `fn` in a new transaction as the same person and business as the request that started it. */
  private inOwnTransaction<T>(ctx: RequestContext, fn: () => Promise<T>): Promise<T> {
    return this.db.pool.transaction(async (tx) => {
      if (ctx.user) await tx.execute(sql`select set_config('app.user_id', ${ctx.user.userId}, true)`);
      await tx.execute(sql`select set_config('app.tenant_id', ${ctx.tenant!.tenantId}, true)`);
      return runWithContext({ ...ctx, tx }, fn);
    });
  }

  /** The import itself. Rows are saved in groups, so one bad row doesn't stop the rest. */
  private async commitNow(id: string): Promise<CommitResult> {
    const batch = await this.find(id);
    if (!batch.rows) throw new ConflictException('This import has already been run');
    const rows = normalize(batch.kind, batch.headers, batch.rows, batch.mapping);
    if (batch.kind === 'sales' && !batch.locationId) throw new BadRequestException('Choose the location these sales were made at');
    const run: Record<
      ImportKind,
      () => Promise<{ counts: Record<string, number>; failures: { line: number; error: string }[]; operationId?: string; notes?: string[] }>
    > = {
      products: () => this.importProducts(batch, rows as NormalizedRow<ProductRow>[]),
      customers: () => this.importCustomers(batch, rows as NormalizedRow<CustomerRow>[]),
      suppliers: () => this.importSuppliers(batch, rows as NormalizedRow<SupplierRow>[]),
      gift_cards: () => this.importGiftCards(batch, rows as NormalizedRow<GiftCardRow>[]),
      loyalty: () => this.importLoyalty(batch, rows as NormalizedRow<LoyaltyRow>[]),
      sales: () => this.importSales(batch, rows as NormalizedRow<SaleHistoryRow>[]),
    };
    const started = Date.now();
    const stats = await run[batch.kind]();
    // How long it took, and anything worth knowing about why: shown in the Assistant's diagnostics.
    const counts = { ...stats.counts, seconds: Math.round((Date.now() - started) / 100) / 10 };
    const notes = stats.notes ?? [];
    await this.db.tx
      .update(schema.importBatches)
      // The rows are kept for the reconciliation report (what the file said against what Ample POS has).
      .set({
        status: 'committed',
        committedAt: new Date(),
        stats: { ...counts, ...(notes.length ? { notes } : {}) },
        operationId: stats.operationId ?? null,
        failures: stats.failures.slice(0, 200),
        error: null,
      })
      .where(eq(schema.importBatches.id, id));
    await this.events.audit('import.committed', { type: 'import', id }, { kind: batch.kind, source: batch.source, fileName: batch.fileName, ...stats.counts });
    return { ...counts, ...(notes.length ? { notes } : {}), failures: stats.failures.slice(0, 200) };
  }

  /** Takes an import back out: new records archived or removed, changed ones restored, stock reversed. */
  async undo(id: string) {
    const batch = await this.find(id);
    if (batch.status !== 'committed') throw new ConflictException('Only a finished import can be undone');
    const tx = this.db.tx;
    // Claimed first: the row stays locked until this transaction ends, so a second undo of
    // the same import (a double click, or Undo all running alongside) waits, then finds it done.
    const [claimed] = await tx
      .update(schema.importBatches)
      .set({ status: 'undone', undoneAt: new Date() })
      .where(and(eq(schema.importBatches.id, id), eq(schema.importBatches.status, 'committed')))
      .returning({ id: schema.importBatches.id });
    if (!claimed) throw new ConflictException('Only a finished import can be undone');
    const items = await tx.select().from(schema.importBatchItems).where(eq(schema.importBatchItems.batchId, id)).orderBy(desc(schema.importBatchItems.id));
    let kept = 0;

    if (batch.operationId) {
      const moves = await tx.select().from(schema.stockMovements).where(eq(schema.stockMovements.operationId, batch.operationId));
      const back = moves.filter((m) => m.quantityDelta !== 0);
      if (back.length) {
        await this.ledger.record({
          kind: 'adjustment',
          note: `Undo import of ${batch.fileName}`,
          reference: { type: 'import', id },
          lines: back.map((m) => ({ locationId: m.locationId, variantId: m.variantId, quantityDelta: -m.quantityDelta, reason: 'adjustment' as const })),
        });
      }
    }

    const rest = await this.undoItemsTogether(items);
    for (const item of rest.filter((i) => !(i.entityType === 'customer' && i.action === 'created'))) {
      const before = item.before ?? {};
      switch (`${item.entityType}:${item.action}`) {
        case 'barcode:created':
          await tx.delete(schema.variantBarcodes).where(eq(schema.variantBarcodes.barcode, item.entityId));
          break;
        case 'variant:created':
          await tx.update(schema.productVariants).set({ status: 'archived', updatedAt: new Date() }).where(eq(schema.productVariants.id, item.entityId));
          break;
        case 'product:created':
          await tx.update(schema.products).set({ status: 'archived', updatedAt: new Date() }).where(eq(schema.products.id, item.entityId));
          break;
        case 'variant:updated':
          await tx
            .update(schema.productVariants)
            .set({ ...(before as object), updatedAt: new Date() })
            .where(eq(schema.productVariants.id, item.entityId));
          break;
        case 'product:updated':
          await tx
            .update(schema.products)
            .set({ ...(before as object), updatedAt: new Date() })
            .where(eq(schema.products.id, item.entityId));
          break;
        case 'customer:updated':
          await tx
            .update(schema.customers)
            .set({ ...(before as object), updatedAt: new Date() })
            .where(eq(schema.customers.id, item.entityId));
          break;
        case 'supplier:created':
          await tx.update(schema.suppliers).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(schema.suppliers.id, item.entityId));
          break;
        case 'gift_card:created': {
          // Void it unless it has been spent since.
          const balance = await this.giftCards.balance(item.entityId);
          if (balance === Number(before.amountMinor ?? 0)) {
            await this.giftCards.record({ giftCardId: item.entityId, kind: 'void', amountMinor: -balance, note: `Undo import of ${batch.fileName}` });
            await tx.update(schema.giftCards).set({ status: 'void' }).where(eq(schema.giftCards.id, item.entityId));
          } else kept++;
          break;
        }
        case 'gift_card:updated': {
          const delta = Number(before.deltaMinor ?? 0);
          if ((await this.giftCards.balance(item.entityId)) - delta >= 0) {
            await this.giftCards.record({ giftCardId: item.entityId, kind: 'adjust', amountMinor: -delta, note: `Undo import of ${batch.fileName}` });
          } else kept++;
          break;
        }
        case 'loyalty:updated': {
          const delta = Number(before.deltaPoints ?? 0);
          if (delta !== 0) {
            await tx.insert(schema.loyaltyEntries).values({
              tenantId: batch.tenantId,
              customerId: item.entityId,
              kind: 'adjust',
              points: -delta,
              note: `Undo import of ${batch.fileName}`,
              createdBy: currentUserId(),
            });
          }
          break;
        }
        case 'customer_account:updated': {
          const delta = Number(before.deltaMinor ?? 0);
          const account = before.account === 'charge' ? 'charge' : 'store_credit';
          const balance = await this.accounts.balance(item.entityId);
          // Store credit spent since the import can't be taken back below zero.
          if (account === 'store_credit' && balance.storeCreditMinor - delta < 0) kept++;
          else if (delta !== 0)
            await this.accounts.adjust({ customerId: item.entityId, account, amountMinor: -delta, note: `Undo import of ${batch.fileName}` });
          break;
        }
        case 'variant_price:updated': {
          const prior = (before.prices ?? {}) as Record<string, number>;
          const levels = (before.levels ?? []) as string[];
          await this.itemDetails.setPrices(
            item.entityId,
            Object.fromEntries(levels.map((l) => [l, prior[l] ?? null])) as Partial<Record<PriceLevel, number | null>>,
          );
          break;
        }
        case 'supplier_product:created':
        case 'supplier_product:updated': {
          const [supplierId, variantId] = item.entityId.split(':') as [string, string];
          if (item.action === 'created') await this.itemDetails.removeSupplier(variantId, supplierId);
          else
            await this.itemDetails.setSupplier(variantId, {
              supplierId,
              supplierSku: (before.supplierSku as string | null) ?? null,
              costMinor: (before.costMinor as number | null) ?? null,
              isPrimary: Boolean(before.isPrimary),
            });
          break;
        }
        case 'reorder_point:created':
        case 'reorder_point:updated': {
          const [locationId, variantId] = item.entityId.split(':') as [string, string];
          await this.itemDetails.setReorderPoint(
            locationId,
            variantId,
            item.action === 'created' ? null : Number(before.reorderPoint),
            item.action === 'created' ? null : ((before.reorderQuantity as number | null) ?? null),
          );
          break;
        }
        case 'supplier:updated':
          await tx
            .update(schema.suppliers)
            .set({ ...(before as object), updatedAt: new Date() })
            .where(eq(schema.suppliers.id, item.entityId));
          break;
      }
    }
    // New customers go last (their balances and points went back above), a thousand at a
    // time. Customers who have bought something since the import are kept.
    const c = schema.customers;
    const newCustomers = rest.filter((i) => i.entityType === 'customer' && i.action === 'created').map((i) => i.entityId);
    for (let i = 0; i < newCustomers.length; i += 1000) {
      const chunk = newCustomers.slice(i, i + 1000);
      const gone = await tx
        .delete(c)
        .where(and(inArray(c.id, chunk), sql`not exists (select 1 from sales s where s.customer_id = ${c.id})`))
        .returning({ id: c.id });
      kept += chunk.length - gone.length;
    }
    if (batch.kind === 'sales') await tx.delete(schema.salesHistory).where(eq(schema.salesHistory.batchId, id));
    await this.events.audit('import.undone', { type: 'import', id }, { kind: batch.kind, fileName: batch.fileName, kept });
    return { undone: true, kept };
  }

  /**
   * Undoes the item records an import makes thousands of (barcodes, items, price levels,
   * reorder points) a thousand at a time, not one query each, and returns the rest for
   * `undo` to do one by one. Where a record was changed more than once in the import, the
   * earliest saved value is what it goes back to.
   */
  private async undoItemsTogether(items: (typeof schema.importBatchItems.$inferSelect)[]) {
    const tx = this.db.tx;
    const { tenantId } = currentTenant();
    const together = [
      'barcode:created',
      'variant:created',
      'product:created',
      'variant:updated',
      'product:updated',
      'reorder_point:created',
      'reorder_point:updated',
      'variant_price:updated',
    ];
    // The rest keep their newest-first order (a customer's balance goes back before the customer).
    const rest = items.filter((i) => !together.includes(`${i.entityType}:${i.action}`));
    const first = new Map<string, (typeof items)[number]>();
    for (const item of [...items].sort((a, b) => a.id - b.id)) {
      const kind = `${item.entityType}:${item.action}`;
      if (kind === 'variant_price:updated') {
        const prior = (item.before?.prices ?? {}) as Record<string, number>;
        for (const level of (item.before?.levels ?? []) as string[]) {
          const key = `price:${item.entityId}:${level}`;
          if (!first.has(key)) first.set(key, { ...item, before: { level: Number(level), price: prior[level] ?? null } });
        }
      } else if (together.includes(kind)) {
        const key = kind.startsWith('reorder_point') ? `reorder_point:${item.entityId}` : `${kind}:${item.entityId}`;
        if (!first.has(key)) first.set(key, item);
      }
    }
    const all = [...first.values()];
    const of = (kind: string) => all.filter((i) => `${i.entityType}:${i.action}` === kind);
    const ids = (kind: string) => of(kind).map((i) => i.entityId);
    const list = <T>(rows: T[], row: (x: T) => SQL) => sql.join(rows.map(row), sql`, `);
    const chunked = async <T>(rows: T[], fn: (chunk: T[]) => Promise<unknown>) => {
      for (let i = 0; i < rows.length; i += 1000) await fn(rows.slice(i, i + 1000));
    };
    const v = schema.productVariants;
    const p = schema.products;

    await chunked(ids('barcode:created'), (c) => tx.delete(schema.variantBarcodes).where(inArray(schema.variantBarcodes.barcode, c)));
    await chunked(ids('variant:created'), (c) => tx.update(v).set({ status: 'archived', updatedAt: new Date() }).where(inArray(v.id, c)));
    await chunked(ids('product:created'), (c) => tx.update(p).set({ status: 'archived', updatedAt: new Date() }).where(inArray(p.id, c)));
    // Changed items get back each saved value; a value not saved stays as it is.
    const keep = (col: string, cast = '') => sql.raw(`case when x.b ? '${col}' then (x.b->>'${col}')${cast} else`);
    await chunked(
      of('variant:updated').filter((i) => i.before),
      (c) =>
        tx.execute(sql`
          update product_variants as v
          set name = ${keep('name')} v.name end, price_minor = ${keep('priceMinor', '::bigint')} v.price_minor end,
              cost_minor = ${keep('costMinor', '::bigint')} v.cost_minor end, status = ${keep('status')} v.status end, updated_at = now()
          from (values ${list(c, (i) => sql`(${i.entityId}::uuid, ${JSON.stringify(i.before)}::jsonb)`)}) as x (id, b)
          where v.id = x.id`),
    );
    await chunked(
      of('product:updated').filter((i) => i.before),
      (c) =>
        tx.execute(sql`
          update products as p
          set name = ${keep('name')} p.name end, category = ${keep('category')} p.category end, status = ${keep('status')} p.status end, updated_at = now()
          from (values ${list(c, (i) => sql`(${i.entityId}::uuid, ${JSON.stringify(i.before)}::jsonb)`)}) as x (id, b)
          where p.id = x.id`),
    );

    const vp = schema.variantPrices;
    const prices = of('variant_price:updated').map((i) => ({ variantId: i.entityId, level: Number(i.before!.level), price: i.before!.price as number | null }));
    await chunked(
      prices.filter((x) => x.price == null),
      (c) => tx.delete(vp).where(sql`(${vp.variantId}, ${vp.level}) in (${list(c, (x) => sql`(${x.variantId}::uuid, ${x.level}::smallint)`)})`),
    );
    await chunked(
      prices.filter((x) => x.price != null),
      (c) =>
        tx
          .insert(vp)
          .values(c.map((x) => ({ tenantId, variantId: x.variantId, level: x.level, priceMinor: x.price! })))
          .onConflictDoUpdate({ target: [vp.tenantId, vp.variantId, vp.level], set: { priceMinor: sql`excluded.price_minor` } }),
    );

    const r = schema.reorderPoints;
    const points = all
      .filter((i) => i.entityType === 'reorder_point')
      .map((i) => {
        const [locationId, variantId] = i.entityId.split(':') as [string, string];
        return { locationId, variantId, created: i.action === 'created', before: i.before ?? {} };
      });
    await chunked(
      points.filter((x) => x.created),
      (c) => tx.delete(r).where(sql`(${r.locationId}, ${r.variantId}) in (${list(c, (x) => sql`(${x.locationId}::uuid, ${x.variantId}::uuid)`)})`),
    );
    await chunked(
      points.filter((x) => !x.created),
      (c) =>
        tx
          .insert(r)
          .values(
            c.map((x) => ({
              tenantId,
              locationId: x.locationId,
              variantId: x.variantId,
              reorderPoint: Number(x.before.reorderPoint),
              reorderQuantity: (x.before.reorderQuantity as number | null) ?? null,
              updatedAt: new Date(),
            })),
          )
          .onConflictDoUpdate({
            target: [r.tenantId, r.locationId, r.variantId],
            set: { reorderPoint: sql`excluded.reorder_point`, reorderQuantity: sql`excluded.reorder_quantity`, updatedAt: new Date() },
          }),
    );
    return rest;
  }

  // --- planning (preview) -------------------------------------------------

  private async plan(batch: Batch, rows: NormalizedRow<AnyRow>[]): Promise<Planned[]> {
    const fail = (r: NormalizedRow<unknown>): Planned => ({ line: r.line, action: 'error', label: '', errors: r.errors });
    if (batch.kind === 'gift_cards') {
      const cards = await this.existingGiftCards(rows.flatMap((r) => (r.data ? [(r.data as GiftCardRow).code] : [])));
      const seen = new Set<string>();
      return rows.map((r) => {
        if (!r.data) return fail(r);
        const d = r.data as GiftCardRow;
        const label = `•••• ${d.code.slice(-4)} · $${(d.balanceMinor / 100).toFixed(2)}`;
        if (seen.has(d.code)) return { line: r.line, action: 'error', label, errors: ['This card appears more than once in the file'] };
        seen.add(d.code);
        const card = cards.get(d.code);
        if (card?.status === 'void') return { line: r.line, action: 'error', label, errors: ['This gift card was voided in Ample POS'] };
        return {
          line: r.line,
          action: card ? 'update' : 'create',
          label,
          errors: d.balanceMinor === 0 && !card ? ['Zero balance: the card is added with nothing on it'] : r.errors,
        };
      });
    }
    if (batch.kind === 'loyalty') {
      const finder = await this.customerFinder(rows.flatMap((r) => (r.data ? [r.data as LoyaltyRow] : [])));
      return rows.map((r) => {
        if (!r.data) return fail(r);
        const d = r.data as LoyaltyRow;
        const found = finder(d);
        const label = `${found?.name ?? d.name ?? d.email ?? d.phone} · ${d.points.toLocaleString('en-US')} points`;
        if (!found) return { line: r.line, action: 'error', label, errors: ['No customer with this email, phone or name: import customers first'] };
        return { line: r.line, action: 'update', label, errors: r.errors };
      });
    }
    if (batch.kind === 'sales') {
      return rows.map((r) => {
        if (!r.data) return fail(r);
        const d = r.data as SaleHistoryRow;
        const errors = [...r.errors];
        if (!batch.locationId) errors.push('Choose the location these sales were made at');
        return { line: r.line, action: 'create', label: `${d.soldOn} · ${d.quantity} × ${d.description} · $${(d.totalMinor / 100).toFixed(2)}`, errors };
      });
    }
    if (batch.kind === 'products') {
      const data = rows.flatMap((r) => (r.data ? [r.data as ProductRow] : []));
      const { bySku, byBarcode } = await this.existingVariants(data);
      const seen = new Set<string>();
      return rows.map((r) => {
        if (!r.data) return fail(r);
        const d = r.data as ProductRow;
        const key = d.sku?.toLowerCase();
        const dup = key && seen.has(key);
        if (key) seen.add(key);
        const found = (key && bySku.get(key)) || d.barcodes.map((b) => byBarcode.get(b)).find(Boolean);
        const label = `${d.name}${d.variant !== 'Default' ? ` — ${d.variant}` : ''}`;
        if (dup) return { line: r.line, action: 'error', label, errors: [`SKU ${d.sku} appears more than once in the file`] };
        const errors = [...r.errors];
        if (d.onHand !== null && !batch.locationId) errors.push('Has a quantity, but no location was chosen; stock won’t be set');
        return { line: r.line, action: found ? 'update' : 'create', label, errors };
      });
    }
    if (batch.kind === 'customers') {
      const data = rows.flatMap((r) => (r.data ? [r.data as CustomerRow] : []));
      const existing = await this.existingCustomers(data);
      return rows.map((r) => {
        if (!r.data) return fail(r);
        const d = r.data as CustomerRow;
        const found = (d.email && existing.byEmail.get(d.email)) || (d.phone && existing.byPhone.get(d.phone));
        return { line: r.line, action: found ? 'update' : 'create', label: d.name, errors: r.errors };
      });
    }
    const data = rows.flatMap((r) => (r.data ? [r.data as SupplierRow] : []));
    const existing = await this.existingSuppliers(data);
    return rows.map((r) => {
      if (!r.data) return fail(r);
      const d = r.data as SupplierRow;
      return { line: r.line, action: existing.has(d.name.toLowerCase()) ? 'update' : 'create', label: d.name, errors: r.errors };
    });
  }

  async existingVariants(rows: ProductRow[]) {
    const v = schema.productVariants;
    const skus = [...new Set(rows.flatMap((r) => (r.sku ? [r.sku.toLowerCase()] : [])))];
    const barcodes = [...new Set(rows.flatMap((r) => r.barcodes))];
    const bySku = new Map<string, { id: string; productId: string }>();
    const byBarcode = new Map<string, { id: string; productId: string }>();
    for (let i = 0; i < skus.length; i += 1000) {
      const found = await this.db.tx
        .select({ id: v.id, productId: v.productId, sku: v.sku })
        .from(v)
        .where(inArray(sql`lower(${v.sku})`, skus.slice(i, i + 1000)));
      for (const f of found) bySku.set(f.sku!.toLowerCase(), f);
    }
    for (let i = 0; i < barcodes.length; i += 1000) {
      const found = await this.db.tx
        .select({ barcode: schema.variantBarcodes.barcode, id: v.id, productId: v.productId })
        .from(schema.variantBarcodes)
        .innerJoin(v, eq(v.id, schema.variantBarcodes.variantId))
        .where(inArray(schema.variantBarcodes.barcode, barcodes.slice(i, i + 1000)));
      for (const f of found) byBarcode.set(f.barcode, f);
    }
    return { bySku, byBarcode };
  }

  async existingCustomers(rows: CustomerRow[]) {
    const c = schema.customers;
    const emails = [...new Set(rows.flatMap((r) => (r.email ? [r.email] : [])))];
    const phones = [...new Set(rows.flatMap((r) => (r.phone ? [r.phone] : [])))];
    const byEmail = new Map<string, typeof c.$inferSelect>();
    const byPhone = new Map<string, typeof c.$inferSelect>();
    for (let i = 0; i < emails.length; i += 1000)
      for (const f of await this.db.tx
        .select()
        .from(c)
        .where(inArray(c.email, emails.slice(i, i + 1000))))
        byEmail.set(f.email!, f);
    for (let i = 0; i < phones.length; i += 1000)
      for (const f of await this.db.tx
        .select()
        .from(c)
        .where(inArray(c.phone, phones.slice(i, i + 1000))))
        byPhone.set(f.phone!, f);
    return { byEmail, byPhone };
  }

  async existingSuppliers(rows: SupplierRow[]) {
    const s = schema.suppliers;
    const names = [...new Set(rows.map((r) => r.name.toLowerCase()))];
    const out = new Map<string, typeof s.$inferSelect>();
    for (let i = 0; i < names.length; i += 1000) {
      const found = await this.db.tx
        .select()
        .from(s)
        .where(and(isNull(s.archivedAt), inArray(sql`lower(${s.name})`, names.slice(i, i + 1000))));
      for (const f of found) out.set(f.name.toLowerCase(), f);
    }
    return out;
  }

  // --- importing -----------------------------------------------------------

  private async importProducts(batch: Batch, rows: NormalizedRow<ProductRow>[]) {
    const tx = this.db.tx;
    const { tenantId } = currentTenant();
    const data = rows.flatMap((r) => (r.data ? [r.data] : []));
    const { bySku, byBarcode } = await this.existingVariants(data);
    // Rows with the same product name and a variant (color, size...) become one product.
    const newProducts = new Map<string, { id: string; variants: number }>();
    const stock: { variantId: string; onHand: number }[] = [];
    const failures: { line: number; error: string }[] = rows.filter((r) => !r.data).map((r) => ({ line: r.line, error: r.errors.join('; ') }));
    const counts = { created: 0, updated: 0, failed: failures.length, stockSet: 0, suppliersCreated: 0 };
    const seenSku = new Set<string>();
    // Vendors named in the file: found by name, or created (with Purchase orders on).
    const purchasingOn = data.some((d) => d.vendor) ? await this.toolOn('purchasing') : false;
    const suppliers = purchasingOn ? await this.existingSuppliers(data.flatMap((d) => (d.vendor ? [{ name: d.vendor } as SupplierRow] : []))) : new Map();

    const startedAt = Date.now();
    const notes: string[] = [];
    const timing: Record<string, number> = {};
    let turnedDown = 0;
    const todo: (NormalizedRow<ProductRow> & { data: ProductRow })[] = [];
    for (const r of rows) {
      if (!r.data) continue;
      const key = r.data.sku?.toLowerCase();
      if (key && seenSku.has(key)) {
        failures.push({ line: r.line, error: `SKU ${r.data.sku} appears more than once in the file` });
        counts.failed++;
        continue;
      }
      if (key) seenSku.add(key);
      todo.push(r as NormalizedRow<ProductRow> & { data: ProductRow });
    }
    const perRow = async (r: NormalizedRow<ProductRow> & { data: ProductRow }, sp: Transaction) => {
      const d = r.data;
      const key = d.sku?.toLowerCase();
      const found = (key && bySku.get(key)) || d.barcodes.map((b) => byBarcode.get(b)).find(Boolean);
      const items: Omit<typeof schema.importBatchItems.$inferInsert, 'tenantId' | 'batchId'>[] = [];
      let id: string;
      if (found) {
        const [pv] = await sp
          .select({
            name: schema.productVariants.name,
            priceMinor: schema.productVariants.priceMinor,
            costMinor: schema.productVariants.costMinor,
            status: schema.productVariants.status,
          })
          .from(schema.productVariants)
          .where(eq(schema.productVariants.id, found.id));
        const [pp] = await sp
          .select({ name: schema.products.name, category: schema.products.category, status: schema.products.status })
          .from(schema.products)
          .where(eq(schema.products.id, found.productId));
        await sp
          .update(schema.productVariants)
          .set({
            priceMinor: d.priceMinor,
            ...(d.costMinor !== null ? { costMinor: d.costMinor } : {}),
            ...(d.variant !== 'Default' ? { name: d.variant } : {}),
            status: 'active',
            version: sql`${schema.productVariants.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(schema.productVariants.id, found.id));
        await sp
          .update(schema.products)
          .set({ ...(d.category ? { category: d.category } : {}), status: 'active', version: sql`${schema.products.version} + 1`, updatedAt: new Date() })
          .where(eq(schema.products.id, found.productId));
        items.push(
          { entityType: 'variant', entityId: found.id, action: 'updated', before: pv ?? null },
          { entityType: 'product', entityId: found.productId, action: 'updated', before: pp ?? null },
        );
        id = found.id;
      } else {
        const groupKey = d.variant !== 'Default' ? d.name.toLowerCase() : null;
        let product = groupKey ? newProducts.get(groupKey) : undefined;
        if (!product) {
          const [created] = await sp.insert(schema.products).values({ tenantId, name: d.name, category: d.category }).returning({ id: schema.products.id });
          product = { id: created!.id, variants: 0 };
          items.push({ entityType: 'product', entityId: product.id, action: 'created', before: null });
        }
        const [variant] = await sp
          .insert(schema.productVariants)
          .values({
            tenantId,
            productId: product.id,
            name: d.variant,
            sku: d.sku,
            priceMinor: d.priceMinor,
            costMinor: d.costMinor,
            position: product.variants,
          })
          .returning({ id: schema.productVariants.id });
        // A new entry rather than a change to the old one, so a group that rolls back puts the count back too.
        if (groupKey) newProducts.set(groupKey, { id: product.id, variants: product.variants + 1 });
        items.push({ entityType: 'variant', entityId: variant!.id, action: 'created', before: null });
        id = variant!.id;
      }
      for (const barcode of d.barcodes) {
        const [added] = await sp
          .insert(schema.variantBarcodes)
          .values({ tenantId, variantId: id, barcode })
          .onConflictDoNothing()
          .returning({ barcode: schema.variantBarcodes.barcode });
        if (added) items.push({ entityType: 'barcode', entityId: barcode, action: 'created', before: null });
      }
      // Price levels 2-5, the vendor's part number and cost, and the reorder point.
      const levels = Object.keys(d.levelPrices ?? {});
      if (levels.length) {
        const prior = await this.itemDetails.setPrices(id, d.levelPrices!);
        items.push({ entityType: 'variant_price', entityId: id, action: 'updated', before: { prices: prior, levels } });
      }
      if (d.vendor && purchasingOn) {
        let supplier = suppliers.get(d.vendor.toLowerCase());
        if (!supplier) {
          const [created] = await sp.insert(schema.suppliers).values({ tenantId, name: d.vendor }).returning();
          supplier = created!;
          suppliers.set(d.vendor.toLowerCase(), supplier);
          items.push({ entityType: 'supplier', entityId: supplier.id, action: 'created', before: null });
          counts.suppliersCreated++;
        }
        const prior = await this.itemDetails.setSupplier(id, {
          supplierId: supplier.id,
          supplierSku: d.vendorSku ?? null,
          costMinor: d.vendorCostMinor ?? d.costMinor,
          isPrimary: true,
        });
        items.push({
          entityType: 'supplier_product',
          entityId: `${supplier.id}:${id}`,
          action: prior ? 'updated' : 'created',
          before: prior ? { supplierSku: prior.supplierSku, costMinor: prior.costMinor, isPrimary: prior.isPrimary } : null,
        });
      }
      if (d.reorderPoint != null && batch.locationId) {
        const prior = await this.itemDetails.setReorderPoint(batch.locationId, id, d.reorderPoint, d.reorderQuantity ?? null);
        items.push({
          entityType: 'reorder_point',
          entityId: `${batch.locationId}:${id}`,
          action: prior ? 'updated' : 'created',
          before: prior ? { reorderPoint: prior.reorderPoint, reorderQuantity: prior.reorderQuantity } : null,
        });
      }
      await sp.insert(schema.importBatchItems).values(items.map((i) => ({ ...i, tenantId, batchId: batch.id })));
      if (found) counts.updated++;
      else counts.created++;
      if (d.onHand !== null && batch.locationId) stock.push({ variantId: id, onHand: d.onHand });
    };
    await inRowGroups(
      tx,
      todo,
      perRow,
      (r, err) => {
        counts.failed++;
        failures.push({ line: r.line, error: friendly(err) });
      },
      { counts: [counts], maps: [newProducts, suppliers], arrays: [stock] },
      ROW_GROUP_SIZE,
      (list, sp) => this.saveProductsTogether(list, sp, { batch, bySku, byBarcode, newProducts, counts, stock, purchasingOn, suppliers, perRow, timing }),
      (size, err) => {
        turnedDown++;
        const why = `A group of ${size} items was turned down and split: ${err instanceof Error ? err.message.split('\n')[0]!.slice(0, 300) : String(err)}`;
        if (notes.length < 5) notes.push(why);
        // The underlying database error, when the message is the failed query.
        const cause = (err as { cause?: { message?: string } })?.cause?.message;
        if (cause && notes.length < 5) notes.push(`  cause: ${cause.slice(0, 300)}`);
      },
    );
    const savedAt = Date.now();

    let operationId: string | undefined;
    const stockFrom = Date.now();
    if (stock.length && batch.locationId) {
      await this.requireTool('inventory');
      const trackedIds = new Set<string>();
      const onHand = new Map<string, number>();
      for (let i = 0; i < stock.length; i += 1000) {
        const ids = stock.slice(i, i + 1000).map((s) => s.variantId);
        const tracked = await tx
          .select({ id: schema.productVariants.id })
          .from(schema.productVariants)
          .where(and(inArray(schema.productVariants.id, ids), eq(schema.productVariants.trackInventory, true)));
        for (const t of tracked) trackedIds.add(t.id);
        const current = await tx
          .select({ variantId: schema.stockLevels.variantId, onHand: schema.stockLevels.onHand })
          .from(schema.stockLevels)
          .where(and(eq(schema.stockLevels.locationId, batch.locationId), inArray(schema.stockLevels.variantId, ids)));
        for (const c of current) onHand.set(c.variantId, c.onHand);
      }
      const lines = stock
        .filter((s) => trackedIds.has(s.variantId))
        .map((s) => ({
          locationId: batch.locationId!,
          variantId: s.variantId,
          quantityDelta: s.onHand - (onHand.get(s.variantId) ?? 0),
          reason: 'adjustment' as const,
        }))
        .filter((l) => l.quantityDelta !== 0);
      if (lines.length) {
        const note = `Imported from ${SOURCE_NAME[batch.source]}: ${batch.fileName}`;
        const result = await this.ledger.record({ kind: 'adjustment', note, reference: { type: 'import', id: batch.id }, lines });
        operationId = result.operationId;
        counts.stockSet = lines.length;
        await this.events.record(
          'inventory.adjusted',
          { type: 'operation', id: result.operationId },
          { note, source: 'import', lines: lines.map(({ reason: _r, ...l }) => l) },
        );
      }
    }
    const done = Date.now();
    notes.unshift(
      `Saving items took ${((savedAt - startedAt) / 1000).toFixed(1)} s; stock ${((done - stockFrom) / 1000).toFixed(1)} s; ${turnedDown} group(s) turned down.`,
    );
    const steps = Object.entries(timing).sort((x, y) => y[1] - x[1]);
    if (steps.length) notes.splice(1, 0, `Where the saving went: ${steps.map(([k, ms]) => `${k} ${(ms / 1000).toFixed(1)} s`).join(', ')}.`);
    return { counts, failures, operationId, notes };
  }

  /**
   * Saves a group of item rows in a few statements, the same way `perRow` saves one,
   * vendors (with Purchase orders on) included. Throws, and the
   * group is then saved row by row, on anything it can't do together: two rows that
   * update the same item, or a row the database turns down.
   */
  private async saveProductsTogether(
    list: (NormalizedRow<ProductRow> & { data: ProductRow })[],
    sp: Transaction,
    ctx: {
      batch: Batch;
      bySku: Map<string, { id: string; productId: string }>;
      byBarcode: Map<string, { id: string; productId: string }>;
      newProducts: Map<string, { id: string; variants: number }>;
      counts: { created: number; updated: number; suppliersCreated: number };
      stock: { variantId: string; onHand: number }[];
      purchasingOn: boolean;
      suppliers: Map<string, typeof schema.suppliers.$inferSelect>;
      timing: Record<string, number>;
      perRow: (r: NormalizedRow<ProductRow> & { data: ProductRow }, sp: Transaction) => Promise<void>;
    },
  ) {
    const { tenantId } = currentTenant();
    const { batch, bySku, byBarcode, newProducts, counts, stock } = ctx;
    let last = Date.now();
    const mark = (step: string) => {
      ctx.timing[step] = (ctx.timing[step] ?? 0) + Date.now() - last;
      last = Date.now();
    };
    // A row matching an item an earlier row in the group already updates (two QuickBooks
    // items sharing a UPC, say) is saved on its own after the rest, as row by row would.
    const later: typeof list = [];
    const taken = new Set<string>();
    const plan = list.flatMap((r) => {
      const d = r.data;
      const key = d.sku?.toLowerCase();
      const found = (key && bySku.get(key)) || d.barcodes.map((b) => byBarcode.get(b)).find(Boolean) || null;
      if (found && taken.has(found.id)) {
        later.push(r);
        return [];
      }
      if (found) taken.add(found.id);
      return [{ d, found, id: found?.id ?? '' }];
    });
    if (!plan.length) {
      for (const r of later) await ctx.perRow(r, sp);
      return;
    }
    const items: Omit<typeof schema.importBatchItems.$inferInsert, 'tenantId' | 'batchId'>[] = [];
    const v = schema.productVariants;
    const p = schema.products;
    const list_ = <T>(rows: T[], row: (x: T) => SQL) => sql.join(rows.map(row), sql`, `);

    mark('setup');
    // Items already in Ample POS: updated, keeping what they were for undo.
    const updates = plan.filter((x) => x.found);
    if (updates.length) {
      const productIds = [...new Set(updates.map((x) => x.found!.productId))];
      const pvs = await sp
        .select({ id: v.id, name: v.name, priceMinor: v.priceMinor, costMinor: v.costMinor, status: v.status })
        .from(v)
        .where(
          inArray(
            v.id,
            updates.map((x) => x.id),
          ),
        );
      const pps = await sp.select({ id: p.id, name: p.name, category: p.category, status: p.status }).from(p).where(inArray(p.id, productIds));
      const pvBefore = new Map(pvs.map(({ id, ...before }) => [id, before]));
      const ppBefore = new Map(pps.map(({ id, ...before }) => [id, before]));
      await sp.execute(sql`
        update product_variants as v
        set price_minor = x.price, cost_minor = coalesce(x.cost, v.cost_minor), name = coalesce(x.name, v.name),
            status = 'active', version = v.version + 1, updated_at = now()
        from (values ${list_(updates, (x) => sql`(${x.id}::uuid, ${x.d.priceMinor}::bigint, ${x.d.costMinor}::bigint, ${x.d.variant !== 'Default' ? x.d.variant : null}::text)`)})
          as x (id, price, cost, name)
        where v.id = x.id`);
      // A product's category: the last one given for it in the group, as row by row.
      const category = new Map<string, string | null>();
      for (const x of updates) {
        if (x.d.category) category.set(x.found!.productId, x.d.category);
        else if (!category.has(x.found!.productId)) category.set(x.found!.productId, null);
      }
      await sp.execute(sql`
        update products as p
        set category = coalesce(x.category, p.category), status = 'active', version = p.version + 1, updated_at = now()
        from (values ${list_([...category], ([id, c]) => sql`(${id}::uuid, ${c}::text)`)}) as x (id, category)
        where p.id = x.id`);
      for (const x of updates) items.push({ entityType: 'variant', entityId: x.id, action: 'updated', before: pvBefore.get(x.id) ?? null });
      for (const id of productIds) items.push({ entityType: 'product', entityId: id, action: 'updated', before: ppBefore.get(id) ?? null });
    }

    mark('updated items');
    // New items: rows with the same product name and a variant (color, size...) become one product.
    const newProductRows: (typeof p.$inferInsert)[] = [];
    const newVariantRows: (typeof v.$inferInsert)[] = [];
    for (const x of plan) {
      if (x.found) continue;
      const d = x.d;
      const groupKey = d.variant !== 'Default' ? d.name.toLowerCase() : null;
      let product = groupKey ? newProducts.get(groupKey) : undefined;
      if (!product) {
        product = { id: randomUUID(), variants: 0 };
        newProductRows.push({ id: product.id, tenantId, name: d.name, category: d.category });
        items.push({ entityType: 'product', entityId: product.id, action: 'created', before: null });
      }
      x.id = randomUUID();
      newVariantRows.push({
        id: x.id,
        tenantId,
        productId: product.id,
        name: d.variant,
        sku: d.sku,
        priceMinor: d.priceMinor,
        costMinor: d.costMinor,
        position: product.variants,
      });
      if (groupKey) newProducts.set(groupKey, { id: product.id, variants: product.variants + 1 });
      items.push({ entityType: 'variant', entityId: x.id, action: 'created', before: null });
    }
    if (newProductRows.length) await sp.insert(p).values(newProductRows);
    if (newVariantRows.length) await sp.insert(v).values(newVariantRows);

    mark('new items');
    const codes = plan.flatMap((x) => x.d.barcodes.map((barcode) => ({ tenantId, variantId: x.id, barcode })));
    if (codes.length) {
      const added = await sp.insert(schema.variantBarcodes).values(codes).onConflictDoNothing().returning({ barcode: schema.variantBarcodes.barcode });
      for (const a of added) items.push({ entityType: 'barcode', entityId: a.barcode, action: 'created', before: null });
    }

    mark('barcodes');
    // Price levels 2-5: set, or with no price, removed.
    const priced = plan.filter((x) => Object.keys(x.d.levelPrices ?? {}).length);
    if (priced.length) {
      for (const x of priced)
        for (const level of Object.keys(x.d.levelPrices!))
          if (!PRICE_LEVELS.includes(Number(level) as PriceLevel)) throw new BadRequestException(`Price levels are 2 to 5, not ${level}`);
      const prior = await this.itemDetails.prices(priced.filter((x) => x.found).map((x) => x.id));
      const vp = schema.variantPrices;
      const entries = priced.flatMap((x) => Object.entries(x.d.levelPrices!).map(([level, price]) => ({ variantId: x.id, level: Number(level), price })));
      const clear = entries.filter((e) => e.price == null);
      const set = entries.flatMap((e) => (e.price == null ? [] : [{ tenantId, variantId: e.variantId, level: e.level, priceMinor: e.price }]));
      if (clear.length)
        await sp.delete(vp).where(sql`(${vp.variantId}, ${vp.level}) in (${list_(clear, (c) => sql`(${c.variantId}::uuid, ${c.level}::smallint)`)})`);
      if (set.length)
        await sp
          .insert(vp)
          .values(set)
          .onConflictDoUpdate({ target: [vp.tenantId, vp.variantId, vp.level], set: { priceMinor: sql`excluded.price_minor` } });
      for (const x of priced)
        items.push({
          entityType: 'variant_price',
          entityId: x.id,
          action: 'updated',
          before: { prices: prior.get(x.id) ?? {}, levels: Object.keys(x.d.levelPrices!) },
        });
    }

    mark('price levels');
    const reorder = batch.locationId ? plan.filter((x) => x.d.reorderPoint != null) : [];
    if (reorder.length) {
      const r = schema.reorderPoints;
      const known = reorder.filter((x) => x.found).map((x) => x.id);
      const existing = known.length
        ? await sp
            .select()
            .from(r)
            .where(and(eq(r.locationId, batch.locationId!), inArray(r.variantId, known)))
        : [];
      const before = new Map(existing.map((e) => [e.variantId, e]));
      const now = new Date();
      await sp
        .insert(r)
        .values(
          reorder.map((x) => ({
            tenantId,
            locationId: batch.locationId!,
            variantId: x.id,
            reorderPoint: x.d.reorderPoint!,
            reorderQuantity: x.d.reorderQuantity ?? null,
            updatedAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: [r.tenantId, r.locationId, r.variantId],
          set: { reorderPoint: sql`excluded.reorder_point`, reorderQuantity: sql`excluded.reorder_quantity`, updatedAt: now },
        });
      for (const x of reorder) {
        const prior = before.get(x.id);
        items.push({
          entityType: 'reorder_point',
          entityId: `${batch.locationId}:${x.id}`,
          action: prior ? 'updated' : 'created',
          before: prior ? { reorderPoint: prior.reorderPoint, reorderQuantity: prior.reorderQuantity } : null,
        });
      }
    }

    mark('reorder points');
    // The vendor: found by name or created, and made the item's main supplier with its part number and cost.
    const vendored = ctx.purchasingOn ? plan.filter((x) => x.d.vendor) : [];
    if (vendored.length) {
      const missing = new Map<string, string>();
      for (const x of vendored) {
        const key = x.d.vendor!.toLowerCase();
        if (!ctx.suppliers.has(key) && !missing.has(key)) missing.set(key, x.d.vendor!);
      }
      if (missing.size) {
        const created = await sp
          .insert(schema.suppliers)
          .values([...missing.values()].map((name) => ({ tenantId, name })))
          .returning();
        for (const supplier of created) {
          ctx.suppliers.set(supplier.name.toLowerCase(), supplier);
          items.push({ entityType: 'supplier', entityId: supplier.id, action: 'created', before: null });
          counts.suppliersCreated++;
        }
      }
      const sup = schema.supplierProducts;
      const links = vendored.map((x) => ({
        variantId: x.id,
        supplierId: ctx.suppliers.get(x.d.vendor!.toLowerCase())!.id,
        supplierSku: x.d.vendorSku ?? null,
        costMinor: x.d.vendorCostMinor ?? x.d.costMinor,
      }));
      const known = vendored.filter((x) => x.found).map((x) => x.id);
      const prior = known.length ? await sp.select().from(sup).where(inArray(sup.variantId, known)) : [];
      const before = new Map(prior.map((row) => [`${row.supplierId}:${row.variantId}`, row]));
      const now = new Date();
      if (known.length)
        await sp
          .update(sup)
          .set({ isPrimary: false, updatedAt: now })
          .where(and(inArray(sup.variantId, known), eq(sup.isPrimary, true)));
      await sp
        .insert(sup)
        .values(links.map((l) => ({ tenantId, ...l, isPrimary: true, updatedAt: now })))
        .onConflictDoUpdate({
          target: [sup.tenantId, sup.supplierId, sup.variantId],
          set: { supplierSku: sql`excluded.supplier_sku`, costMinor: sql`excluded.cost_minor`, isPrimary: true, updatedAt: now },
        });
      for (const l of links) {
        const was = before.get(`${l.supplierId}:${l.variantId}`);
        items.push({
          entityType: 'supplier_product',
          entityId: `${l.supplierId}:${l.variantId}`,
          action: was ? 'updated' : 'created',
          before: was ? { supplierSku: was.supplierSku, costMinor: was.costMinor, isPrimary: was.isPrimary } : null,
        });
      }
    }

    mark('suppliers');
    for (let i = 0; i < items.length; i += 1000) {
      await sp.insert(schema.importBatchItems).values(items.slice(i, i + 1000).map((item) => ({ ...item, tenantId, batchId: batch.id })));
    }
    for (const x of plan) {
      if (x.found) counts.updated++;
      else counts.created++;
      if (x.d.onHand !== null && batch.locationId) stock.push({ variantId: x.id, onHand: x.d.onHand });
    }
    mark('undo records');
    for (const r of later) await ctx.perRow(r, sp);
    mark('rows matching the same item');
  }

  private async importCustomers(batch: Batch, rows: NormalizedRow<CustomerRow>[]) {
    const tx = this.db.tx;
    const { tenantId } = currentTenant();
    const existing = await this.existingCustomers(rows.flatMap((r) => (r.data ? [r.data] : [])));
    const failures = rows.filter((r) => !r.data).map((r) => ({ line: r.line, error: r.errors.join('; ') }));
    const counts = { created: 0, updated: 0, failed: failures.length };
    await inRowGroups(
      tx,
      rows.filter((r) => r.data),
      async (r, sp) => {
        const d = r.data!;
        const found = (d.email && existing.byEmail.get(d.email)) || (d.phone && existing.byPhone.get(d.phone)) || null;
        // Price level, discount and account limit, where the file gives them.
        const pricing = {
          ...(d.priceLevel != null ? { priceLevel: d.priceLevel } : {}),
          ...(d.discountBps != null ? { discountBps: d.discountBps } : {}),
          ...(d.accountLimitMinor != null ? { chargeLimitMinor: d.accountLimitMinor } : {}),
        };
        let customerId: string;
        if (found) {
          const before = {
            name: found.name,
            email: found.email,
            phone: found.phone,
            note: found.note,
            priceLevel: found.priceLevel,
            discountBps: found.discountBps,
            chargeLimitMinor: found.chargeLimitMinor,
          };
          await sp
            .update(schema.customers)
            .set({
              name: d.name,
              ...(d.email ? { email: d.email } : {}),
              ...(d.phone ? { phone: d.phone } : {}),
              ...(d.note ? { note: d.note } : {}),
              ...pricing,
              updatedAt: new Date(),
            })
            .where(eq(schema.customers.id, found.id));
          await sp
            .insert(schema.importBatchItems)
            .values({ tenantId, batchId: batch.id, entityType: 'customer', entityId: found.id, action: 'updated', before });
          customerId = found.id;
          counts.updated++;
        } else {
          const [c] = await sp
            .insert(schema.customers)
            .values({ tenantId, name: d.name, email: d.email, phone: d.phone, note: d.note, ...pricing, createdBy: currentUserId() })
            .returning();
          await sp
            .insert(schema.importBatchItems)
            .values({ tenantId, batchId: batch.id, entityType: 'customer', entityId: c!.id, action: 'created', before: null });
          // Later rows in the file with the same email or phone update this one.
          if (c!.email) existing.byEmail.set(c!.email, c!);
          if (c!.phone) existing.byPhone.set(c!.phone, c!);
          customerId = c!.id;
          counts.created++;
        }
        // Balances are set to the file's: the difference goes on the account's history, so undo can take it back.
        const balances = await this.accounts.balance(customerId);
        const note = `Imported from ${SOURCE_NAME[batch.source]}: ${batch.fileName}`;
        for (const [account, target, current] of [
          ['store_credit', d.storeCreditMinor, balances.storeCreditMinor],
          ['charge', d.accountBalanceMinor, balances.chargeMinor],
        ] as const) {
          if (target == null || target === current) continue;
          await this.accounts.adjust({ customerId, account, amountMinor: target - current, note });
          await sp.insert(schema.importBatchItems).values({
            tenantId,
            batchId: batch.id,
            entityType: 'customer_account',
            entityId: customerId,
            action: 'updated',
            before: { account, deltaMinor: target - current },
          });
        }
      },
      (r, err) => {
        counts.failed++;
        failures.push({ line: r.line, error: friendly(err) });
      },
      { counts: [counts], maps: [existing.byEmail, existing.byPhone] },
    );
    return { counts, failures };
  }

  private async importSuppliers(batch: Batch, rows: NormalizedRow<SupplierRow>[]) {
    const tx = this.db.tx;
    const { tenantId } = currentTenant();
    const existing = await this.existingSuppliers(rows.flatMap((r) => (r.data ? [r.data] : [])));
    const failures = rows.filter((r) => !r.data).map((r) => ({ line: r.line, error: r.errors.join('; ') }));
    const counts = { created: 0, updated: 0, failed: failures.length };
    await inRowGroups(
      tx,
      rows.filter((r) => r.data),
      async (r, sp) => {
        const d = r.data!;
        const found = existing.get(d.name.toLowerCase());
        if (found) {
          const before = { name: found.name, contactName: found.contactName, email: found.email, phone: found.phone, notes: found.notes };
          await sp
            .update(schema.suppliers)
            .set({
              ...(d.contactName ? { contactName: d.contactName } : {}),
              ...(d.email ? { email: d.email } : {}),
              ...(d.phone ? { phone: d.phone } : {}),
              ...(d.notes ? { notes: d.notes } : {}),
              updatedAt: new Date(),
            })
            .where(eq(schema.suppliers.id, found.id));
          await sp
            .insert(schema.importBatchItems)
            .values({ tenantId, batchId: batch.id, entityType: 'supplier', entityId: found.id, action: 'updated', before });
          counts.updated++;
        } else {
          const [s] = await sp
            .insert(schema.suppliers)
            .values({ tenantId, ...d })
            .returning();
          await sp
            .insert(schema.importBatchItems)
            .values({ tenantId, batchId: batch.id, entityType: 'supplier', entityId: s!.id, action: 'created', before: null });
          existing.set(s!.name.toLowerCase(), s!);
          counts.created++;
        }
      },
      (r, err) => {
        counts.failed++;
        failures.push({ line: r.line, error: friendly(err) });
      },
      { counts: [counts], maps: [existing] },
    );
    return { counts, failures };
  }

  async existingGiftCards(codes: string[]) {
    const out = new Map<string, typeof schema.giftCards.$inferSelect>();
    const unique = [...new Set(codes)];
    for (let i = 0; i < unique.length; i += 1000) {
      for (const c of await this.db.tx
        .select()
        .from(schema.giftCards)
        .where(inArray(schema.giftCards.code, unique.slice(i, i + 1000))))
        out.set(c.code, c);
    }
    return out;
  }

  /** Finds a customer by email, then phone, then a name that only one customer has. */
  async customerFinder(rows: { email: string | null; phone: string | null; name: string | null }[]) {
    const { byEmail, byPhone } = await this.existingCustomers(rows.map((r) => ({ name: r.name ?? '', email: r.email, phone: r.phone, note: null })));
    const names = [...new Set(rows.flatMap((r) => (r.name ? [r.name.toLowerCase()] : [])))];
    const byName = new Map<string, { id: string; name: string } | null>();
    for (let i = 0; i < names.length; i += 1000) {
      const found = await this.db.tx
        .select({ id: schema.customers.id, name: schema.customers.name })
        .from(schema.customers)
        .where(inArray(sql`lower(${schema.customers.name})`, names.slice(i, i + 1000)));
      for (const f of found) {
        const key = f.name.toLowerCase();
        // Two customers with the same name: don't guess.
        byName.set(key, byName.has(key) ? null : f);
      }
    }
    return (r: { email: string | null; phone: string | null; name: string | null }) =>
      (r.email && byEmail.get(r.email)) || (r.phone && byPhone.get(r.phone)) || (r.name && byName.get(r.name.toLowerCase())) || null;
  }

  private async importGiftCards(batch: Batch, rows: NormalizedRow<GiftCardRow>[]) {
    const { tenantId } = currentTenant();
    const cards = await this.existingGiftCards(rows.flatMap((r) => (r.data ? [r.data.code] : [])));
    const failures = rows.filter((r) => !r.data).map((r) => ({ line: r.line, error: r.errors.join('; ') }));
    const counts = { created: 0, updated: 0, failed: failures.length };
    const note = `Imported from ${SOURCE_NAME[batch.source]}: ${batch.fileName}`;
    const seen = new Set<string>();
    const todo: (NormalizedRow<GiftCardRow> & { data: GiftCardRow })[] = [];
    for (const r of rows) {
      if (!r.data) continue;
      if (seen.has(r.data.code)) {
        counts.failed++;
        failures.push({ line: r.line, error: 'This card appears more than once in the file' });
        continue;
      }
      seen.add(r.data.code);
      todo.push(r as NormalizedRow<GiftCardRow> & { data: GiftCardRow });
    }
    await inRowGroups(
      this.db.tx,
      todo,
      async (r, sp) => {
        const d = r.data;
        const card = cards.get(d.code);
        if (card?.status === 'void') throw new Error('This gift card was voided in Ample POS');
        if (card) {
          const delta = d.balanceMinor - (await this.giftCards.balance(card.id));
          await this.giftCards.record({ giftCardId: card.id, kind: 'adjust', amountMinor: delta, note });
          await sp
            .insert(schema.importBatchItems)
            .values({ tenantId, batchId: batch.id, entityType: 'gift_card', entityId: card.id, action: 'updated', before: { deltaMinor: delta } });
          counts.updated++;
        } else {
          const [created] = await sp.insert(schema.giftCards).values({ tenantId, code: d.code }).returning();
          await this.giftCards.record({ giftCardId: created!.id, kind: 'load', amountMinor: d.balanceMinor, note });
          await sp.insert(schema.importBatchItems).values({
            tenantId,
            batchId: batch.id,
            entityType: 'gift_card',
            entityId: created!.id,
            action: 'created',
            before: { amountMinor: d.balanceMinor },
          });
          counts.created++;
        }
      },
      (r, err) => {
        counts.failed++;
        failures.push({ line: r.line, error: friendly(err) });
      },
      { counts: [counts] },
    );
    return { counts, failures };
  }

  private async importLoyalty(batch: Batch, rows: NormalizedRow<LoyaltyRow>[]) {
    const { tenantId } = currentTenant();
    const find = await this.customerFinder(rows.flatMap((r) => (r.data ? [r.data] : [])));
    const failures = rows.filter((r) => !r.data).map((r) => ({ line: r.line, error: r.errors.join('; ') }));
    const counts = { created: 0, updated: 0, failed: failures.length };
    const note = `Imported from ${SOURCE_NAME[batch.source]}: ${batch.fileName}`;
    for (const r of rows) {
      if (!r.data) continue;
      const customer = find(r.data);
      if (!customer) {
        counts.failed++;
        failures.push({ line: r.line, error: 'No customer with this email, phone or name: import customers first' });
        continue;
      }
      // The file gives the balance; record the difference so history adds up.
      const delta = r.data.points - (await this.loyalty.balance(customer.id));
      if (delta !== 0) {
        await this.db.tx
          .insert(schema.loyaltyEntries)
          .values({ tenantId, customerId: customer.id, kind: 'adjust', points: delta, note, createdBy: currentUserId() });
      }
      await this.db.tx
        .insert(schema.importBatchItems)
        .values({ tenantId, batchId: batch.id, entityType: 'loyalty', entityId: customer.id, action: 'updated', before: { deltaPoints: delta } });
      counts.updated++;
    }
    return { counts, failures };
  }

  private async importSales(batch: Batch, rows: NormalizedRow<SaleHistoryRow>[]) {
    const { tenantId } = currentTenant();
    const data = rows.flatMap((r) => (r.data ? [r.data] : []));
    const find = await this.customerFinder(data.map((d) => ({ email: d.customerEmail, phone: null, name: d.customerName })));
    const { bySku } = await this.existingVariants(data.map((d) => ({ sku: d.sku, barcodes: [] }) as unknown as ProductRow));
    const failures = rows.filter((r) => !r.data).map((r) => ({ line: r.line, error: r.errors.join('; ') }));
    // Lines already in Ample POS from an earlier import (the same sales sent again) are
    // skipped, one for one: a receipt with the same line twice keeps both.
    const h = schema.salesHistory;
    const lineKey = (x: { receipt: string | null; soldOn: string; sku: string | null; quantity: number; totalMinor: number }) =>
      [x.receipt, x.soldOn, x.sku ?? '', x.quantity, x.totalMinor].join('|');
    type Earlier = { id: number; cashier: string | null; paidWith: string | null };
    const already = new Map<string, Earlier[]>();
    const receiptList = [...new Set(data.flatMap((d) => (d.receipt ? [d.receipt] : [])))];
    for (let i = 0; i < receiptList.length; i += 1000) {
      const found = await this.db.tx
        .select({ id: h.id, receipt: h.receipt, soldOn: h.soldOn, sku: h.sku, quantity: h.quantity, totalMinor: h.totalMinor, cashier: h.cashier, paidWith: h.paidWith })
        .from(h)
        .where(and(eq(h.locationId, batch.locationId!), inArray(h.receipt, receiptList.slice(i, i + 1000)), sql`${h.batchId} <> ${batch.id}`));
      for (const f of found) already.set(lineKey(f), [...(already.get(lineKey(f)) ?? []), f]);
    }
    // A line already here that this file knows more about (cashier, how it was paid) gets those filled in.
    const fillIn: { id: number; cashier: string | null; paidWith: string | null }[] = [];
    const fresh = data.filter((d) => {
      if (!d.receipt) return true;
      const earlier = already.get(lineKey(d))?.shift();
      if (!earlier) return true;
      if ((!earlier.cashier && d.cashier) || (!earlier.paidWith && d.paidWith)) fillIn.push({ id: earlier.id, cashier: d.cashier, paidWith: d.paidWith });
      return false;
    });
    for (let i = 0; i < fillIn.length; i += 500) {
      const rows = fillIn.slice(i, i + 500).map((f) => sql`(${f.id}::bigint, ${f.cashier}::text, ${f.paidWith}::text)`);
      await this.db.tx.execute(sql`
        update sales_history set cashier = coalesce(sales_history.cashier, v.cashier), paid_with = coalesce(sales_history.paid_with, v.paid_with)
        from (values ${sql.join(rows, sql`, `)}) as v(id, cashier, paid_with)
        where sales_history.id = v.id`);
    }
    const values = fresh.map((d) => ({
      tenantId,
      batchId: batch.id,
      locationId: batch.locationId!,
      soldOn: d.soldOn,
      receipt: d.receipt,
      customerId: find({ email: d.customerEmail, phone: null, name: d.customerName })?.id ?? null,
      variantId: (d.sku && bySku.get(d.sku.toLowerCase())?.id) || null,
      sku: d.sku,
      description: d.description,
      quantity: d.quantity,
      totalMinor: d.totalMinor,
      taxMinor: d.taxMinor,
      cashier: d.cashier,
      paidWith: d.paidWith,
    }));
    for (let i = 0; i < values.length; i += 500) await this.db.tx.insert(schema.salesHistory).values(values.slice(i, i + 500));
    const receipts = new Set(data.map((d, i) => d.receipt ?? `line-${i}`)).size;
    return {
      counts: {
        created: values.length,
        updated: 0,
        failed: failures.length,
        receipts,
        linkedCustomers: values.filter((v) => v.customerId).length,
        linkedProducts: values.filter((v) => v.variantId).length,
        // Lines skipped as already imported, so the migration report can count them as there.
        alreadyImported: data.length - fresh.length,
        alreadyImportedMinor: data.reduce((t, d) => t + d.totalMinor + d.taxMinor, 0) - fresh.reduce((t, d) => t + d.totalMinor + d.taxMinor, 0),
        alreadyImportedTaxMinor: data.reduce((t, d) => t + d.taxMinor, 0) - fresh.reduce((t, d) => t + d.taxMinor, 0),
        filledIn: fillIn.length,
      },
      failures,
      ...(data.length > fresh.length
        ? {
            notes: [
              `${data.length - fresh.length} sales lines were already in Ample POS from an earlier import and were skipped.` +
                (fillIn.length ? ` ${fillIn.length} of them got their cashier or payment filled in.` : ''),
            ],
          }
        : {}),
    };
  }

  // --- helpers -----------------------------------------------------------------

  private async find(id: string): Promise<Batch> {
    const [batch] = await this.db.tx.select().from(schema.importBatches).where(eq(schema.importBatches.id, id));
    if (!batch) throw new NotFoundException('Import not found');
    return batch;
  }

  private summary(b: Batch) {
    return {
      id: b.id,
      kind: b.kind,
      source: b.source,
      fileName: b.fileName,
      locationId: b.locationId,
      status: b.status,
      headers: b.headers,
      mapping: b.mapping,
      stats: b.stats,
      createdAt: b.createdAt,
      startedAt: b.startedAt,
      error: b.error,
    };
  }

  private async toolOn(moduleId: ModuleId) {
    const [row] = await this.db.tx
      .select({ enabled: schema.tenantModules.enabled })
      .from(schema.tenantModules)
      .where(eq(schema.tenantModules.moduleId, moduleId));
    return Boolean(row?.enabled);
  }

  async requireTool(moduleId: ModuleId) {
    const [row] = await this.db.tx
      .select({ enabled: schema.tenantModules.enabled })
      .from(schema.tenantModules)
      .where(eq(schema.tenantModules.moduleId, moduleId));
    if (!row?.enabled) throw new ForbiddenException(`Turn on ${getModule(moduleId).name} in Modules first`);
  }

  private async requireLocation(id: string) {
    const [loc] = await this.db.tx
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, id), isNull(schema.locations.archivedAt)));
    if (!loc) throw new BadRequestException('Location not found');
  }
}

/** Database errors in plain words. */
const withoutNul = (cell: string) => (cell.includes('\u0000') ? cell.replaceAll('\u0000', '') : cell);

function friendly(err: unknown): string {
  for (let e: unknown = err; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const pg = e as { code?: string; constraint_name?: string; message?: string };
    if (pg.code === '23505') {
      if (pg.constraint_name?.includes('sku')) return 'Another product already uses this SKU';
      if (pg.constraint_name?.includes('email')) return 'Another customer already uses this email';
      if (pg.constraint_name?.includes('phone')) return 'Another customer already uses this phone number';
      return 'Already exists';
    }
    if (pg.code === '23514') return 'A value is out of range';
  }
  return (err as Error)?.message ?? 'Could not save';
}
