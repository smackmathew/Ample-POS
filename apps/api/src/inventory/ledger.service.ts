import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { schema, type MovementReason } from '@pos/db';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { ApiEvents } from '../core/api-events';
import { Db } from '../core/database';
import { actorUserId, currentContext, currentTenant } from '../core/request-context';

export interface MovementLine {
  locationId: string;
  variantId: string;
  quantityDelta: number;
  reason: MovementReason;
}

export interface OperationInput {
  kind: 'receipt' | 'adjustment' | 'transfer' | 'count' | 'sale' | 'refund';
  idempotencyKey?: string;
  note?: string | null;
  reference?: { type: string; id: string };
  lines: MovementLine[];
}

export interface OperationResult {
  operationId: string;
  /** True when the idempotency key matched an earlier request; nothing new was written. */
  replayed: boolean;
  movements: (typeof schema.stockMovements.$inferSelect)[];
}

/** The only writer of stock movements. Balances follow via the database trigger. */
@Injectable()
export class LedgerService {
  constructor(
    private readonly db: Db,
    private readonly api: ApiEvents,
  ) {}

  async record(input: OperationInput): Promise<OperationResult> {
    const tx = this.db.tx;
    const { tenantId } = currentTenant();
    const { device } = currentContext();
    const actor = actorUserId();

    const [operation] = await tx
      .insert(schema.inventoryOperations)
      .values({ tenantId, kind: input.kind, idempotencyKey: input.idempotencyKey ?? null, createdBy: actor })
      .onConflictDoNothing({ target: [schema.inventoryOperations.tenantId, schema.inventoryOperations.idempotencyKey] })
      .returning();

    if (!operation) {
      // Same key seen before: return what that request recorded.
      const [existing] = await tx.select().from(schema.inventoryOperations).where(eq(schema.inventoryOperations.idempotencyKey, input.idempotencyKey!));
      if (existing!.kind !== input.kind) {
        throw new BadRequestException('This idempotency key was already used for a different kind of operation');
      }
      return { operationId: existing!.id, replayed: true, movements: await this.movementsOf(existing!.id) };
    }

    await this.validate(input.lines);
    // Written in chunks: an import can set stock on 20,000 items in one operation.
    const movements: OperationResult['movements'] = [];
    for (const part of chunks(input.lines, CHUNK)) {
      movements.push(
        ...(await tx
          .insert(schema.stockMovements)
          .values(
            part.map((line) => ({
              tenantId,
              ...line,
              operationId: operation.id,
              referenceType: input.reference?.type ?? null,
              referenceId: input.reference?.id ?? null,
              note: input.note ?? null,
              actorUserId: actor,
              actorDeviceId: device?.id ?? null,
            })),
          )
          .returning()),
      );
    }
    await this.publish(input, operation.id, movements);
    return { operationId: operation.id, replayed: false, movements };
  }

  /** Tells other apps (change feed, webhooks) what moved and what's on hand now. */
  private async publish(input: OperationInput, operationId: string, movements: OperationResult['movements']): Promise<void> {
    const tx = this.db.tx;
    const variantIds = [...new Set(movements.map((m) => m.variantId))];
    const levels = [];
    const variants = [];
    for (const ids of chunks(variantIds, CHUNK)) {
      levels.push(
        ...(await tx
          .select({ locationId: schema.stockLevels.locationId, variantId: schema.stockLevels.variantId, onHand: schema.stockLevels.onHand })
          .from(schema.stockLevels)
          .where(inArray(schema.stockLevels.variantId, ids))),
      );
      variants.push(
        ...(await tx
          .select({ id: schema.productVariants.id, sku: schema.productVariants.sku })
          .from(schema.productVariants)
          .where(inArray(schema.productVariants.id, ids))),
      );
    }
    const onHand = new Map(levels.map((l) => [`${l.locationId}:${l.variantId}`, l.onHand]));
    const sku = new Map(variants.map((v) => [v.id, v.sku]));
    await this.api.publish('inventory.changed', {
      operationId,
      kind: input.kind,
      reference: input.reference ?? null,
      lines: movements.map((m) => ({
        locationId: m.locationId,
        variantId: m.variantId,
        sku: sku.get(m.variantId) ?? null,
        quantityDelta: m.quantityDelta,
        reason: m.reason,
        onHand: onHand.get(`${m.locationId}:${m.variantId}`) ?? 0,
      })),
    });
  }

  private async validate(lines: MovementLine[]): Promise<void> {
    if (!lines.length) throw new BadRequestException('At least one line is required');
    const tx = this.db.tx;
    const locationIds = [...new Set(lines.map((l) => l.locationId))];
    const variantIds = [...new Set(lines.map((l) => l.variantId))];

    const locations = await tx
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(inArray(schema.locations.id, locationIds), isNull(schema.locations.archivedAt)));
    if (locations.length !== locationIds.length) throw new NotFoundException('Location not found or archived');

    const variants = [];
    for (const ids of chunks(variantIds, CHUNK)) {
      variants.push(
        ...(await tx
          .select({ id: schema.productVariants.id, name: schema.productVariants.name, track: schema.productVariants.trackInventory })
          .from(schema.productVariants)
          .where(inArray(schema.productVariants.id, ids))),
      );
    }
    if (variants.length !== variantIds.length) throw new NotFoundException('Product variant not found');
    const untracked = variants.filter((v) => !v.track);
    if (untracked.length) {
      throw new BadRequestException(`Inventory is not tracked for: ${untracked.map((v) => v.name).join(', ')}`);
    }
  }

  private movementsOf(operationId: string) {
    return this.db.tx.select().from(schema.stockMovements).where(eq(schema.stockMovements.operationId, operationId)).orderBy(asc(schema.stockMovements.id));
  }
}

const CHUNK = 1000;

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
