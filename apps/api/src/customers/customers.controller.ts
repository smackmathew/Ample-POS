import { Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { CUSTOMER_ACCOUNTS, schema } from '@pos/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { Db } from '../core/database';
import { RequireModule, RequirePermission } from '../core/decorators';
import { Events } from '../core/events';
import { currentTenant, currentUserId } from '../core/request-context';
import { ZodPipe } from '../core/zod';
import { ItemDetails } from '../catalog/item-details.service';
import { CustomerAccounts } from './customer-accounts.service';

/** Lowercased email, or undefined for blank. */
const email = z
  .string()
  .trim()
  .max(254)
  .transform((v) => v.toLowerCase())
  .pipe(z.union([z.literal(''), z.string().email('Enter a valid email')]))
  .transform((v) => v || null);

/** Digits only, keeping a leading +; blank is no phone. */
const phone = z
  .string()
  .trim()
  .max(40)
  .transform((v) => (v ? `${v.startsWith('+') ? '+' : ''}${v.replace(/\D/g, '')}` : ''))
  .refine((v) => v === '' || v.replace('+', '').length >= 7, 'Enter a phone number with at least 7 digits')
  .transform((v) => v || null);

const customerBody = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(120),
  email: email.optional(),
  phone: phone.optional(),
  note: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .transform((v) => v || null),
});
/** How the customer pays: their price level, standing discount and charge account limit. Managers only. */
const pricing = {
  priceLevel: z.number().int().min(1).max(5).nullable().optional(),
  discountBps: z.number().int().min(0).max(10_000).nullable().optional(),
  chargeLimitMinor: z.number().int().min(0).max(100_000_000).nullable().optional(),
};
const updateBody = customerBody
  .partial()
  .extend(pricing)
  .refine((b) => Object.keys(b).length > 0, 'Change at least one field');
const adjustBody = z.object({
  amountMinor: z
    .number()
    .int()
    .min(-100_000_000)
    .max(100_000_000)
    .refine((n) => n !== 0, 'Enter an amount other than zero'),
  note: z.string().trim().min(1, 'Say why, so the history makes sense later').max(300),
});
const listQuery = z.object({
  search: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** For paging through every customer (e.g. an integration exporting them). */
  offset: z.coerce.number().int().min(0).default(0),
});

/** Visits, spending (after refunds) and last visit from completed sales. */
const stats = {
  visits: sql<number>`(select count(*) from sales s where s.customer_id = customers.id and s.status = 'completed')`.mapWith(Number),
  spentMinor:
    sql<number>`(select coalesce(sum(s.total_minor - (select coalesce(sum(r.amount_minor), 0) from refunds r where r.sale_id = s.id)), 0) from sales s where s.customer_id = customers.id and s.status = 'completed')`.mapWith(
      Number,
    ),
  lastVisitAt: sql<string | null>`(select max(s.completed_at) from sales s where s.customer_id = customers.id and s.status = 'completed')`,
};

/**
 * Customers of the business. Anyone who can sell may look customers up and add
 * them at checkout; editing and deleting is for managers.
 */
const pricingQuery = z.object({
  variantIds: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').filter(Boolean) : []))
    .pipe(z.array(z.string().uuid()).max(500)),
});

@Controller('customers')
@RequireModule('customers')
export class CustomersController {
  constructor(
    private readonly db: Db,
    private readonly events: Events,
    private readonly accounts: CustomerAccounts,
    private readonly details: ItemDetails,
  ) {}

  /** Search by name, email or phone (any order of words), most recent customers first. */
  @RequirePermission('customers.use')
  @Get()
  async list(@Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    const c = schema.customers;
    const words = (q.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const digits = (q.search ?? '').replace(/\D/g, '');
    const match = words.length
      ? sql.join(
          words.map((w) => {
            const like = `%${w.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
            return sql`(lower(${c.name}) like ${like} or ${c.email} like ${like})`;
          }),
          sql` and `,
        )
      : undefined;
    const phoneMatch = digits.length >= 3 ? sql`${c.phone} like ${`%${digits}%`}` : undefined;
    const where = match && phoneMatch ? sql`(${match}) or ${phoneMatch}` : (match ?? phoneMatch);
    return this.db.tx
      .select({ id: c.id, name: c.name, email: c.email, phone: c.phone, createdAt: c.createdAt, ...stats })
      .from(c)
      .where(where)
      .orderBy(desc(c.updatedAt), desc(c.id))
      .limit(q.limit)
      .offset(q.offset);
  }

  @RequirePermission('customers.use')
  @Post()
  async create(@Body(new ZodPipe(customerBody)) body: z.infer<typeof customerBody>) {
    const [customer] = await this.db.tx
      .transaction(async (sp) =>
        sp
          .insert(schema.customers)
          .values({ tenantId: currentTenant().tenantId, ...body, createdBy: currentUserId() })
          .returning(),
      )
      .catch(async (err) => {
        throw await this.duplicate(err, body);
      });
    await this.events.record('customer.created', { type: 'customer', id: customer!.id });
    return customer;
  }

  /**
   * What these items cost this customer, for the register's cart before the sale is made:
   * their price level's prices (where an item has one) and their discount %. The sale prices it for real.
   */
  @RequirePermission('customers.use')
  @Get(':id/pricing')
  async pricing(@Param('id', ParseUUIDPipe) id: string, @Query(new ZodPipe(pricingQuery)) q: z.infer<typeof pricingQuery>) {
    const [c] = await this.db.tx
      .select({ priceLevel: schema.customers.priceLevel, discountBps: schema.customers.discountBps })
      .from(schema.customers)
      .where(eq(schema.customers.id, id));
    if (!c) throw new NotFoundException('Customer not found');
    const level = c.priceLevel && c.priceLevel > 1 ? c.priceLevel : null;
    const prices: Record<string, number> = {};
    if (level && q.variantIds.length) {
      const rows = await this.db.tx
        .select({ variantId: schema.variantPrices.variantId, priceMinor: schema.variantPrices.priceMinor })
        .from(schema.variantPrices)
        .where(and(inArray(schema.variantPrices.variantId, q.variantIds), eq(schema.variantPrices.level, level)));
      for (const r of rows) prices[r.variantId] = r.priceMinor;
    }
    const levelName = level ? ((await this.details.levelNames()).find((l) => l.level === level)?.name ?? `Price ${level}`) : null;
    return { priceLevel: level, levelName, discountBps: c.discountBps || null, prices };
  }

  /** A customer with their recent sales. */
  @RequirePermission('customers.use')
  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const c = schema.customers;
    const [customer] = await this.db.tx
      .select({
        id: c.id,
        name: c.name,
        email: c.email,
        phone: c.phone,
        note: c.note,
        createdAt: c.createdAt,
        priceLevel: c.priceLevel,
        discountBps: c.discountBps,
        chargeLimitMinor: c.chargeLimitMinor,
        ...stats,
      })
      .from(c)
      .where(eq(c.id, id));
    if (!customer) throw new NotFoundException('Customer not found');
    const s = schema.sales;
    const sales = await this.db.tx
      .select({
        id: s.id,
        status: s.status,
        receiptNumber: s.receiptNumber,
        totalMinor: s.totalMinor,
        currency: s.currency,
        locationId: s.locationId,
        locationName: schema.locations.name,
        createdAt: s.createdAt,
        completedAt: s.completedAt,
        refundedMinor: sql<number>`(select coalesce(sum(amount_minor), 0) from refunds r where r.sale_id = sales.id)`.mapWith(Number),
      })
      .from(s)
      .innerJoin(schema.locations, eq(schema.locations.id, s.locationId))
      .where(and(eq(s.customerId, id), sql`${s.status} <> 'open'`))
      .orderBy(desc(s.createdAt))
      .limit(100);
    // Purchases imported from the previous system, summed per receipt.
    const h = schema.salesHistory;
    const history = await this.db.tx
      .select({
        receipt: h.receipt,
        soldOn: h.soldOn,
        items: sql<number>`sum(${h.quantity})`.mapWith(Number),
        totalMinor: sql<number>`sum(${h.totalMinor} + ${h.taxMinor})`.mapWith(Number),
        description: sql<string>`string_agg(${h.description}, ', ' order by ${h.id})`,
      })
      .from(h)
      .where(eq(h.customerId, id))
      .groupBy(h.soldOn, sql`coalesce(${h.receipt}, ${h.id}::text)`, h.receipt)
      .orderBy(desc(h.soldOn))
      .limit(100);
    return { ...customer, sales, importedHistory: history, accounts: await this.accounts.balance(id), accountEntries: await this.accounts.history(id, 50) };
  }

  /** Gives or takes store credit, or changes what they owe on account, with a reason. */
  @RequirePermission('customers.manage')
  @Post(':id/accounts/:account/adjust')
  @HttpCode(200)
  async adjust(@Param('id', ParseUUIDPipe) id: string, @Param('account') account: string, @Body(new ZodPipe(adjustBody)) body: z.infer<typeof adjustBody>) {
    if (!(CUSTOMER_ACCOUNTS as readonly string[]).includes(account)) throw new NotFoundException('No such account');
    const [customer] = await this.db.tx.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.id, id));
    if (!customer) throw new NotFoundException('Customer not found');
    const entry = await this.accounts.adjust({
      customerId: id,
      account: account as (typeof CUSTOMER_ACCOUNTS)[number],
      amountMinor: body.amountMinor,
      note: body.note,
    });
    await this.events.audit(
      'customer.account_adjusted',
      { type: 'customer', id },
      { account, amountMinor: body.amountMinor, note: body.note, entryId: entry.id },
    );
    return this.accounts.balance(id);
  }

  @RequirePermission('customers.manage')
  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateBody)) body: z.infer<typeof updateBody>) {
    const [customer] = await this.db.tx
      .transaction(async (sp) =>
        sp
          .update(schema.customers)
          .set({ ...body, updatedAt: new Date() })
          .where(eq(schema.customers.id, id))
          .returning(),
      )
      .catch(async (err) => {
        throw await this.duplicate(err, body);
      });
    if (!customer) throw new NotFoundException('Customer not found');
    await this.events.record('customer.updated', { type: 'customer', id }, { fields: Object.keys(body) });
    return customer;
  }

  /** Removes the customer's details for good. Their sales stay, without a customer. */
  @RequirePermission('customers.manage')
  @Delete(':id')
  @HttpCode(200)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    // Their account balances would vanish with them: settle those first.
    const { storeCreditMinor, chargeMinor } = await this.accounts.balance(id);
    if (storeCreditMinor !== 0 || chargeMinor !== 0) {
      throw new ConflictException(
        [
          storeCreditMinor ? `${(storeCreditMinor / 100).toFixed(2)} of store credit` : null,
          chargeMinor ? `${(chargeMinor / 100).toFixed(2)} owed on account` : null,
        ]
          .filter(Boolean)
          .join(' and ') + ' is still on this customer. Bring both balances to zero before deleting them.',
      );
    }
    const [gone] = await this.db.tx.delete(schema.customers).where(eq(schema.customers.id, id)).returning({ id: schema.customers.id });
    if (!gone) throw new NotFoundException('Customer not found');
    await this.events.record('customer.deleted', { type: 'customer', id });
    return { deleted: true };
  }

  /** A clear 409 naming the existing customer when an email or phone is already used. */
  private async duplicate(err: unknown, body: { email?: string | null; phone?: string | null }): Promise<unknown> {
    type PgError = { code?: string; constraint_name?: string };
    let pg: PgError | undefined;
    for (let e: unknown = err; e && typeof e === 'object' && !pg; e = (e as { cause?: unknown }).cause) {
      if (typeof (e as { code?: unknown }).code === 'string') pg = e as PgError;
    }
    if (pg?.code !== '23505') return err;
    const byPhone = pg.constraint_name === 'customers_phone';
    const value = byPhone ? body.phone : body.email;
    const [existing] = value
      ? await this.db.tx
          .select({ id: schema.customers.id, name: schema.customers.name })
          .from(schema.customers)
          .where(byPhone ? eq(schema.customers.phone, value) : eq(schema.customers.email, value))
      : [];
    return new ConflictException({
      code: 'customer_exists',
      message: `${existing?.name ?? 'Another customer'} already has this ${byPhone ? 'phone number' : 'email'}`,
      customer: existing ?? null,
    });
  }
}
