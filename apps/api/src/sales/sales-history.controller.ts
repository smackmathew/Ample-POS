import { BadRequestException, Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { Db } from '../core/database';
import { RequireModule, RequirePermission } from '../core/decorators';
import { ZodPipe } from '../core/zod';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const historyQuery = z.object({
  from: day.optional(),
  to: day.optional(),
  /** A receipt number, or part of a customer's or cashier's name. */
  q: z.string().trim().max(100).optional(),
  locationId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  source: z.enum(['all', 'ample', 'imported']).default('all'),
  /** Where the last page ended, as nextCursor gave it. */
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export interface HistoryRow {
  source: 'ample' | 'imported';
  /** A sale's id, or for an imported receipt the id of its first line. */
  id: string;
  at: string;
  /** Imported sales only know the day they were made. */
  dateOnly: boolean;
  receipt: string | null;
  locationId: string;
  locationName: string;
  customerId: string | null;
  customerName: string | null;
  cashier: string | null;
  paymentMethods: string[];
  items: number;
  taxMinor: number;
  totalMinor: number;
  refundedMinor: number;
  status: 'completed' | 'voided';
  /** Imported sales: what was bought. */
  description: string | null;
}

type Row = Omit<HistoryRow, 'at' | 'paymentMethods'> & { at: Date | string; payment_methods: string | null };

/**
 * Every sale the business has made, newest first: sales rung up in Ample POS
 * and sales imported from the previous system, side by side, with the
 * customer, cashier, payment and amounts of each.
 */
@Controller('sales-history')
@RequireModule('pos')
export class SalesHistoryController {
  constructor(private readonly db: Db) {}

  @RequirePermission('pos.history.read')
  @Get()
  async list(@Query(new ZodPipe(historyQuery)) q: z.infer<typeof historyQuery>) {
    if (q.from && q.to && q.from > q.to) throw new BadRequestException('The start date is after the end date');
    const cursor = q.cursor ? decodeCursor(q.cursor) : null;
    const take = q.limit + 1;
    const parts: SQL[] = [];
    if (q.source !== 'imported') parts.push(this.amplePage(q, cursor, take));
    if (q.source !== 'ample') parts.push(this.importedPage(q, cursor, take, await this.importedCutoff(q, cursor, take)));
    const rows = (await this.db.tx.execute<Row>(sql`
      select * from (${sql.join(parts.map((p) => sql`(${p})`), sql` union all `)}) x
      order by x.at desc, x.id desc
      limit ${take}`)) as Row[];
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit).map(toRow);
    const last = page.at(-1);
    // The totals cover everything the filters match, so they're worked out once, on the first page.
    const summary = cursor ? null : await this.summary(q);
    return { rows: page, nextCursor: more && last ? encodeCursor(last.at, last.id) : null, summary };
  }

  /** The lines of one imported receipt. */
  @RequirePermission('pos.history.read')
  @Get('imported/:id')
  async imported(@Param('id') id: string) {
    if (!/^\d{1,18}$/.test(id)) throw new NotFoundException('Sale not found');
    const lines = (await this.db.tx.execute<{
      id: string;
      sold_on: string;
      receipt: string | null;
      location_id: string;
      location_name: string;
      customer_id: string | null;
      customer_name: string | null;
      sku: string | null;
      description: string;
      quantity: number;
      total_minor: string;
      tax_minor: string;
      cashier: string | null;
      paid_with: string | null;
    }>(sql`
      with first as (select * from sales_history where id = ${id})
      select h.id::text, h.sold_on::text, h.receipt, h.location_id, l.name as location_name, h.customer_id, c.name as customer_name,
        h.sku, h.description, h.quantity, h.total_minor, h.tax_minor, h.cashier, h.paid_with
      from first f
      join sales_history h on h.location_id = f.location_id and h.sold_on = f.sold_on
        and (h.id = f.id or (f.receipt is not null and h.receipt = f.receipt))
      join locations l on l.id = h.location_id
      left join customers c on c.id = h.customer_id
      order by h.id`)) as {
      id: string;
      sold_on: string;
      receipt: string | null;
      location_id: string;
      location_name: string;
      customer_id: string | null;
      customer_name: string | null;
      sku: string | null;
      description: string;
      quantity: number;
      total_minor: string;
      tax_minor: string;
      cashier: string | null;
      paid_with: string | null;
    }[];
    const first = lines[0];
    if (!first) throw new NotFoundException('Sale not found');
    const customer = lines.find((l) => l.customer_id);
    return {
      id,
      soldOn: first.sold_on,
      receipt: first.receipt,
      locationId: first.location_id,
      locationName: first.location_name,
      customerId: customer?.customer_id ?? null,
      customerName: customer?.customer_name ?? null,
      cashier: lines.find((l) => l.cashier)?.cashier ?? null,
      paidWith: lines.find((l) => l.paid_with)?.paid_with ?? null,
      lines: lines.map((l) => ({ sku: l.sku, description: l.description, quantity: l.quantity, totalMinor: Number(l.total_minor), taxMinor: Number(l.tax_minor) })),
      subtotalMinor: lines.reduce((n, l) => n + Number(l.total_minor), 0),
      taxMinor: lines.reduce((n, l) => n + Number(l.tax_minor), 0),
      totalMinor: lines.reduce((n, l) => n + Number(l.total_minor) + Number(l.tax_minor), 0),
    };
  }

  /** The filters, for sales rung up in Ample POS (s, with l, u and c joined). */
  private ampleWhere(q: z.infer<typeof historyQuery>): SQL {
    const where: SQL[] = [sql`s.status <> 'open'`];
    if (q.locationId) where.push(sql`s.location_id = ${q.locationId}`);
    if (q.customerId) where.push(sql`s.customer_id = ${q.customerId}`);
    // Dates are the store's own calendar days.
    if (q.from) where.push(sql`coalesce(s.completed_at, s.created_at) >= (${q.from}::date::timestamp at time zone l.timezone)`);
    if (q.to) where.push(sql`coalesce(s.completed_at, s.created_at) < ((${q.to}::date + 1)::timestamp at time zone l.timezone)`);
    const { search, receiptNo } = searchTerms(q.q);
    if (search) where.push(sql`(${receiptNo ? sql`s.receipt_number = ${receiptNo}::bigint or ` : sql``}c.name ilike ${search} or u.display_name ilike ${search})`);
    return sql.join(where, sql` and `);
  }

  /** The filters, for imported sale lines (h, with l and c joined). */
  private importedWhere(q: z.infer<typeof historyQuery>): SQL {
    const where: SQL[] = [sql`true`];
    if (q.locationId) where.push(sql`h.location_id = ${q.locationId}`);
    if (q.customerId) where.push(sql`h.customer_id = ${q.customerId}`);
    if (q.from) where.push(sql`h.sold_on >= ${q.from}::date`);
    if (q.to) where.push(sql`h.sold_on <= ${q.to}::date`);
    // Every line of a receipt has the same receipt number and customer, so lines are filtered one by one.
    const { search, receiptNo } = searchTerms(q.q);
    if (search) where.push(sql`(${receiptNo ? sql`h.receipt = ${receiptNo} or ` : sql``}c.name ilike ${search} or h.cashier ilike ${search})`);
    return sql.join(where, sql` and `);
  }

  /** The next sales rung up in Ample POS, picked first and then filled in. */
  private amplePage(q: z.infer<typeof historyQuery>, cursor: Cursor | null, take: number): SQL {
    return sql`
      select 'ample' as source, s.id::text as id, s.at, false as "dateOnly",
        s.receipt_number::text as receipt, s.location_id as "locationId", l.name as "locationName",
        s.customer_id as "customerId", c.name as "customerName", coalesce(u.display_name, u.email) as cashier,
        (select string_agg(distinct p.method, ',') from payments p where p.sale_id = s.id and p.status = 'succeeded') as payment_methods,
        (select coalesce(sum(sl.quantity), 0) from sale_lines sl where sl.sale_id = s.id)::int as items,
        s.tax_minor as "taxMinor", s.total_minor as "totalMinor",
        (select coalesce(sum(r.amount_minor), 0) from refunds r where r.sale_id = s.id) as "refundedMinor",
        s.status, null::text as description
      from (
        select s.id, s.receipt_number, s.location_id, s.customer_id, s.created_by, s.tax_minor, s.total_minor, s.status,
          coalesce(s.completed_at, s.created_at) as at
        from sales s
        join locations l on l.id = s.location_id
        left join users u on u.id = s.created_by
        left join customers c on c.id = s.customer_id
        where ${this.ampleWhere(q)}
          ${cursor ? sql`and (coalesce(s.completed_at, s.created_at), s.id::text) < (${cursor.at}::timestamptz, ${cursor.id})` : sql``}
        order by at desc, s.id::text desc
        limit ${take}
      ) s
      join locations l on l.id = s.location_id
      left join users u on u.id = s.created_by
      left join customers c on c.id = s.customer_id`;
  }

  /**
   * The earliest day the next page of imported receipts can reach back to, so
   * only those days are added up: found by counting receipts a day at a time,
   * newest first, which the (tenant, day) index answers without reading the rest.
   */
  private async importedCutoff(q: z.infer<typeof historyQuery>, cursor: Cursor | null, take: number): Promise<string | null> {
    const days = (await this.db.tx.execute<{ day: string; n: number }>(sql`
      select h.sold_on::text as day, count(distinct h.location_id::text || ':' || coalesce(h.receipt, 'line ' || h.id))::int as n
      from sales_history h
      join locations l on l.id = h.location_id
      left join customers c on c.id = h.customer_id
      where ${this.importedWhere(q)}
        ${cursor ? sql`and h.sold_on <= (${cursor.at}::timestamptz at time zone l.timezone)::date` : sql``}
      group by h.sold_on
      order by h.sold_on desc
      limit ${take + 1}`)) as { day: string; n: number }[];
    let count = 0;
    for (const [i, d] of days.entries()) {
      // The day the last page ended on may be partly shown already, so it counts for nothing.
      if (!(cursor && i === 0)) count += Number(d.n);
      // A day further back, in case stores in different time zones share a page.
      if (count >= take) return new Date(Date.parse(`${d.day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    }
    return null;
  }

  /** The next imported receipts: their lines added up, one row each. */
  private importedPage(q: z.infer<typeof historyQuery>, cursor: Cursor | null, take: number, cutoff: string | null): SQL {
    return sql`
      select * from (
        select 'imported' as source, min(h.id)::text as id, (h.sold_on::timestamp at time zone l.timezone) as at, true as "dateOnly",
          h.receipt, h.location_id as "locationId", l.name as "locationName",
          max(h.customer_id::text)::uuid as "customerId", max(c.name) as "customerName", max(h.cashier) as cashier,
          max(h.paid_with) as payment_methods,
          sum(h.quantity)::int as items, sum(h.tax_minor) as "taxMinor", sum(h.total_minor + h.tax_minor) as "totalMinor",
          0::bigint as "refundedMinor", 'completed' as status,
          left(string_agg(h.description, ', ' order by h.id), 200) as description
        from sales_history h
        join locations l on l.id = h.location_id
        left join customers c on c.id = h.customer_id
        where ${this.importedWhere(q)}
          ${cutoff ? sql`and h.sold_on >= ${cutoff}::date` : sql``}
          ${cursor ? sql`and h.sold_on <= (${cursor.at}::timestamptz at time zone l.timezone)::date` : sql``}
        group by h.location_id, l.name, l.timezone, h.sold_on, h.receipt, coalesce(h.receipt, h.id::text)
      ) i
      ${cursor ? sql`where (i.at, i.id) < (${cursor.at}::timestamptz, ${cursor.id})` : sql``}
      order by i.at desc, i.id desc
      limit ${take}`;
  }

  /** How many sales the filters match and what they add up to. Voided sales are counted but not added. */
  private async summary(q: z.infer<typeof historyQuery>) {
    type Sum = { n: string; total: string | null; tax: string | null; refunded: string | null };
    const zero: Sum = { n: '0', total: '0', tax: '0', refunded: '0' };
    const [a] =
      q.source === 'imported'
        ? [zero]
        : ((await this.db.tx.execute<Sum>(sql`
            select count(*) as n, sum(s.total_minor) filter (where s.status = 'completed') as total,
              sum(s.tax_minor) filter (where s.status = 'completed') as tax,
              sum((select coalesce(sum(r.amount_minor), 0) from refunds r where r.sale_id = s.id)) as refunded
            from sales s
            join locations l on l.id = s.location_id
            left join users u on u.id = s.created_by
            left join customers c on c.id = s.customer_id
            where ${this.ampleWhere(q)}`)) as Sum[]);
    const [i] =
      q.source === 'ample'
        ? [zero]
        : ((await this.db.tx.execute<Sum>(sql`
            select count(*) as n, sum(total) as total, sum(tax) as tax, 0 as refunded
            from (
              select sum(h.total_minor + h.tax_minor) as total, sum(h.tax_minor) as tax
              from sales_history h
              join locations l on l.id = h.location_id
              left join customers c on c.id = h.customer_id
              where ${this.importedWhere(q)}
              group by h.location_id, h.sold_on, coalesce(h.receipt, h.id::text)
            ) receipts`)) as Sum[]);
    const add = (k: keyof Sum) => Number(a?.[k] ?? 0) + Number(i?.[k] ?? 0);
    return { sales: add('n'), totalMinor: add('total'), taxMinor: add('tax'), refundedMinor: add('refunded') };
  }
}

type Cursor = { at: string; id: string };

/** A search: any text matches names; digits also match a receipt number. % and _ are searched for, not wildcards. */
function searchTerms(q: string | undefined) {
  if (!q) return { search: null, receiptNo: null };
  return { search: `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, receiptNo: /^\d{1,15}$/.test(q) ? q : null };
}

function toRow(r: Row): HistoryRow {
  const { payment_methods, ...rest } = r;
  return {
    ...rest,
    at: new Date(r.at).toISOString(),
    items: Number(r.items),
    taxMinor: Number(r.taxMinor),
    totalMinor: Number(r.totalMinor),
    refundedMinor: Number(r.refundedMinor),
    paymentMethods: payment_methods ? payment_methods.split(',').map((m) => m.trim()).filter(Boolean) : [],
  };
}

function encodeCursor(at: string, id: string) {
  return Buffer.from(JSON.stringify([at, id])).toString('base64url');
}

function decodeCursor(c: string): { at: string; id: string } {
  try {
    const [at, id] = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown[];
    if (typeof at === 'string' && typeof id === 'string' && !Number.isNaN(Date.parse(at)) && id.length <= 40) return { at, id };
  } catch {
    // Falls through.
  }
  throw new BadRequestException('That page link is out of date. Start again from the newest sales.');
}
