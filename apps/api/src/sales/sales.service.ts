import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { schema, type CustomerAccount } from '@pos/db';
import { hasPermission } from '@pos/modules';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Db } from '../core/database';
import { Events } from '../core/events';
import { currentContext, currentTenant, currentUserId } from '../core/request-context';
import { LedgerService } from '../inventory/ledger.service';
import { formatCode, GIFT_CARD_MAX_MINOR, GiftCardService, last4 } from '../gift-cards/gift-cards.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { CustomerAccounts } from '../customers/customer-accounts.service';
import { CardProviders } from '../payments/card-providers';
import { planSettings } from '../core/plan-settings';
import { ProviderUnavailableError, type ProviderPayment } from '../payments/provider';
import { CardReaderError, HelcimApiError, HelcimCardProvider } from '../payments/helcim.provider';
import { SimulatedCardProvider } from '../payments/simulated.provider';
import { allocateProportionally, allocateRefund, customerDiscount, priceLine, refundAmountForLine, sumPrices } from './pricing';

type Session = typeof schema.registerSessions.$inferSelect;
type Sale = typeof schema.sales.$inferSelect;
type Payment = typeof schema.payments.$inferSelect;

export interface SaleInput {
  id: string;
  registerSessionId: string;
  /**
   * Products; gift cards being sold (a new code, an existing card to reload, or none to make one up);
   * and a payment on the customer's charge account.
   */
  lines: (
    | { variantId: string; quantity: number; discountMinor: number }
    | { giftCard: { code?: string; amountMinor: number } }
    | { accountPayment: { amountMinor: number } }
  )[];
  note?: string;
  customerId?: string | null;
}

export interface PaymentInput {
  id: string;
  method: 'cash' | 'card' | 'gift_card' | 'store_credit' | 'charge';
  /** Card, gift card, store credit and charge: amount to take (defaults to the amount due, or what the card or credit holds if less). */
  amountMinor?: number;
  /** Gift card: its code. */
  code?: string;
  /** Cash: what the customer handed over. */
  tenderedMinor?: number;
  /** Card on Helcim: the card reader to use, when the store has more than one and none is paired with this register. */
  readerId?: string;
}

export interface RefundInput {
  id: string;
  lines: { saleLineId: string; quantity: number }[];
  restock: boolean;
  reason?: string;
  /** Required when any of the refund is paid back in cash: the drawer it comes from. */
  registerSessionId?: string;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

@Injectable()
export class SalesService {
  constructor(
    private readonly db: Db,
    private readonly events: Events,
    private readonly ledger: LedgerService,
    private readonly loyalty: LoyaltyService,
    private readonly giftCards: GiftCardService,
    private readonly cards: CardProviders,
    private readonly accounts: CustomerAccounts,
  ) {}

  /** Which card processor this business uses ("none" until set up), so registers can offer the simulator. */
  async providerName(): Promise<string> {
    return (await this.cards.current()).provider?.name ?? 'none';
  }

  // Register sessions --------------------------------------------------------

  async openRegister(input: { locationId: string; openingFloatMinor: number }) {
    const { device } = currentContext();
    const [location] = await this.db.tx
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, input.locationId), isNull(schema.locations.archivedAt)));
    if (!location) throw new NotFoundException('Location not found or archived');
    if (device && device.locationId !== input.locationId) throw new BadRequestException('This device belongs to a different location');

    const [existing] = await this.db.tx
      .select()
      .from(schema.registerSessions)
      .where(
        and(
          eq(schema.registerSessions.status, 'open'),
          device
            ? eq(schema.registerSessions.deviceId, device.id)
            : and(isNull(schema.registerSessions.deviceId), eq(schema.registerSessions.openedBy, currentUserId())),
        ),
      );
    if (existing) throw new ConflictException({ message: 'A register is already open here. Close it first.', sessionId: existing.id });

    // The plan sets how many registers can be open at once at each location.
    await this.db.tx.select({ id: schema.locations.id }).from(schema.locations).where(eq(schema.locations.id, input.locationId)).for('update');
    const [billing] = await this.db.tx.select({ plan: schema.tenantBilling.plan }).from(schema.tenantBilling);
    if (billing) {
      const plan = (await planSettings(this.db.tx)).get(billing.plan)!;
      const [{ open }] = (await this.db.tx
        .select({ open: sql<number>`count(*)`.mapWith(Number) })
        .from(schema.registerSessions)
        .where(and(eq(schema.registerSessions.locationId, input.locationId), eq(schema.registerSessions.status, 'open')))) as [{ open: number }];
      if (open >= plan.registersPerLocation) {
        throw new ConflictException({
          code: 'register_limit',
          message: `The ${plan.name} plan allows ${plan.registersPerLocation} open register${plan.registersPerLocation === 1 ? '' : 's'} per location. Close one, or move to a bigger plan in Billing.`,
        });
      }
    }

    const [session] = await this.db.tx
      .insert(schema.registerSessions)
      .values({
        tenantId: currentTenant().tenantId,
        locationId: input.locationId,
        deviceId: device?.id ?? null,
        openingFloatMinor: input.openingFloatMinor,
        openedBy: currentUserId(),
      })
      .returning();
    await this.events.record('register.opened', { type: 'registerSession', id: session!.id }, input);
    return this.registerSummary(session!.id);
  }

  /** The caller's open register: this device's, or on the web the one this person opened. */
  async currentRegister() {
    const { device } = currentContext();
    const [session] = await this.db.tx
      .select({ id: schema.registerSessions.id })
      .from(schema.registerSessions)
      .where(
        and(
          eq(schema.registerSessions.status, 'open'),
          device
            ? eq(schema.registerSessions.deviceId, device.id)
            : and(isNull(schema.registerSessions.deviceId), eq(schema.registerSessions.openedBy, currentUserId())),
        ),
      );
    return session ? this.registerSummary(session.id) : null;
  }

  async registerSummary(id: string) {
    const [session] = await this.db.tx
      .select({ session: schema.registerSessions, locationName: schema.locations.name })
      .from(schema.registerSessions)
      .innerJoin(schema.locations, eq(schema.locations.id, schema.registerSessions.locationId))
      .where(eq(schema.registerSessions.id, id));
    if (!session) throw new NotFoundException('Register session not found');
    const [totals] = await this.db.tx.execute<{
      sales_count: string;
      gross_minor: string;
      cash_minor: string;
      card_minor: string;
      gift_card_minor: string;
      store_credit_minor: string;
      charge_minor: string;
      cash_refunds_minor: string;
    }>(sql`
      select
        (select count(*) from sales where register_session_id = ${id} and status = 'completed') as sales_count,
        (select coalesce(sum(total_minor), 0) from sales where register_session_id = ${id} and status = 'completed') as gross_minor,
        (select coalesce(sum(p.amount_minor), 0) from payments p join sales s on s.id = p.sale_id
           where s.register_session_id = ${id} and p.method = 'cash' and p.status = 'succeeded') as cash_minor,
        (select coalesce(sum(p.amount_minor), 0) from payments p join sales s on s.id = p.sale_id
           where s.register_session_id = ${id} and p.method = 'card' and p.status = 'succeeded') as card_minor,
        (select coalesce(sum(p.amount_minor), 0) from payments p join sales s on s.id = p.sale_id
           where s.register_session_id = ${id} and p.method = 'gift_card' and p.status = 'succeeded') as gift_card_minor,
        (select coalesce(sum(p.amount_minor), 0) from payments p join sales s on s.id = p.sale_id
           where s.register_session_id = ${id} and p.method = 'store_credit' and p.status = 'succeeded') as store_credit_minor,
        (select coalesce(sum(p.amount_minor), 0) from payments p join sales s on s.id = p.sale_id
           where s.register_session_id = ${id} and p.method = 'charge' and p.status = 'succeeded') as charge_minor,
        (select coalesce(sum(rp.amount_minor), 0) from refund_payments rp
           join refunds r on r.id = rp.refund_id join payments p on p.id = rp.payment_id
           where r.register_session_id = ${id} and p.method = 'cash' and rp.status = 'succeeded') as cash_refunds_minor
    `);
    const n = (v: string | undefined) => Number(v ?? 0);
    const cash = n(totals?.cash_minor);
    const cashRefunds = n(totals?.cash_refunds_minor);
    const expectedCashMinor = session.session.openingFloatMinor + cash - cashRefunds;
    return {
      ...session.session,
      locationName: session.locationName,
      totals: {
        salesCount: n(totals?.sales_count),
        grossMinor: n(totals?.gross_minor),
        cashMinor: cash,
        cardMinor: n(totals?.card_minor),
        giftCardMinor: n(totals?.gift_card_minor),
        storeCreditMinor: n(totals?.store_credit_minor),
        chargeMinor: n(totals?.charge_minor),
        cashRefundsMinor: cashRefunds,
        expectedCashMinor: session.session.status === 'closed' ? session.session.expectedCashMinor : expectedCashMinor,
      },
      varianceMinor:
        session.session.status === 'closed' && session.session.countedCashMinor !== null && session.session.expectedCashMinor !== null
          ? session.session.countedCashMinor - session.session.expectedCashMinor
          : null,
    };
  }

  async closeRegister(id: string, countedCashMinor: number) {
    const session = await this.lockSession(id);
    if (session.status !== 'open') throw new ConflictException('This register is already closed');
    if (!this.canUseSession(session) && !hasPermission(currentTenant().permissions, 'pos.register.manage')) {
      throw new ForbiddenException('Only the cashier who opened this register, or a manager, can close it');
    }
    const unfinished = await this.db.tx
      // Written as sales.id: Drizzle leaves columns unqualified in a single-table select list,
      // which would make "id" resolve to the subquery's own payments.id.
      .select({
        id: schema.sales.id,
        paid: sql<number>`(select count(*) from payments p where p.sale_id = sales.id and p.status in ('pending', 'succeeded'))`.mapWith(Number),
      })
      .from(schema.sales)
      .where(and(eq(schema.sales.registerSessionId, id), eq(schema.sales.status, 'open')));
    if (unfinished.some((s) => s.paid > 0)) throw new ConflictException('Finish or void the sales in progress before closing');
    // Abandoned carts with no payments can simply be voided.
    if (unfinished.length) {
      await this.db.tx
        .update(schema.sales)
        .set({ status: 'voided', voidedAt: new Date() })
        .where(
          inArray(
            schema.sales.id,
            unfinished.map((s) => s.id),
          ),
        );
    }

    const summary = await this.registerSummary(id);
    const expected = summary.totals.expectedCashMinor!;
    await this.db.tx
      .update(schema.registerSessions)
      .set({ status: 'closed', countedCashMinor, expectedCashMinor: expected, closedAt: new Date(), closedBy: currentUserId() })
      .where(eq(schema.registerSessions.id, id));
    await this.events.record(
      'register.closed',
      { type: 'registerSession', id },
      {
        countedCashMinor,
        expectedCashMinor: expected,
        varianceMinor: countedCashMinor - expected,
      },
    );
    return this.registerSummary(id);
  }

  /** Device registers are used from that device; web registers only by the person who opened them. */
  private canUseSession(session: Session): boolean {
    const { device, user } = currentContext();
    return session.deviceId ? device?.id === session.deviceId : !device && session.openedBy === user?.userId;
  }

  private async lockSession(id: string): Promise<Session> {
    const [session] = await this.db.tx.select().from(schema.registerSessions).where(eq(schema.registerSessions.id, id)).for('update');
    if (!session) throw new NotFoundException('Register session not found');
    return session;
  }

  // Sales --------------------------------------------------------------------

  async createSale(input: SaleInput) {
    const [existing] = await this.db.tx.select({ id: schema.sales.id }).from(schema.sales).where(eq(schema.sales.id, input.id));
    if (existing) return this.getSale(input.id);

    const session = await this.lockSession(input.registerSessionId);
    if (session.status !== 'open') throw new ConflictException('This register is closed');
    if (!this.canUseSession(session)) throw new ForbiddenException('This register belongs to another cashier or device');
    const itemInputs = input.lines.flatMap((line, position) => ('variantId' in line ? [{ line, position }] : []));
    const cardInputs = input.lines.flatMap((line, position) => ('giftCard' in line ? [{ card: line.giftCard, position }] : []));
    const accountInputs = input.lines.flatMap((line, position) =>
      'accountPayment' in line ? [{ amountMinor: line.accountPayment.amountMinor, position }] : [],
    );
    if (itemInputs.some(({ line }) => line.discountMinor > 0) && !hasPermission(currentTenant().permissions, 'pos.discount')) {
      throw new ForbiddenException('Missing permission: pos.discount');
    }

    if (input.customerId) await this.checkCustomer(input.customerId);

    // Gift cards sold on this sale: checked now, put on the card when the sale is paid.
    if (cardInputs.length && !(await this.giftCards.enabled())) throw new ForbiddenException('Gift cards are turned off for this business');
    const cards: { code: string; reload: boolean; position: number; amountMinor: number }[] = [];
    for (const { card, position } of cardInputs) {
      if (card.amountMinor < 100 || card.amountMinor > GIFT_CARD_MAX_MINOR) throw new BadRequestException('A gift card can be sold for $1.00 to $10,000');
      const { code, reload } = await this.giftCards.codeForSale(card.code, card.amountMinor);
      if (cards.some((c) => c.code === code)) throw new BadRequestException('The same gift card is on this sale twice');
      cards.push({ code, reload, position, amountMinor: card.amountMinor });
    }

    // A payment on account: what's paid comes off what the customer owes once the sale is paid.
    if (accountInputs.length > 1) throw new BadRequestException('Take one payment on account per sale');
    for (const a of accountInputs) {
      if (!input.customerId) throw new BadRequestException('Add the customer to the sale to take a payment on their account');
      const { chargeMinor } = await this.accounts.balance(input.customerId);
      if (chargeMinor <= 0) throw new BadRequestException('This customer doesn’t owe anything on their account');
      if (a.amountMinor < 1 || a.amountMinor > chargeMinor) {
        throw new BadRequestException(`A payment on account can be 0.01 up to the ${(chargeMinor / 100).toFixed(2)} they owe`);
      }
    }

    const variantIds = [...new Set(itemInputs.map(({ line }) => line.variantId))];
    const variants = await this.db.tx
      .select({ variant: schema.productVariants, productName: schema.products.name, productStatus: schema.products.status })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(variantIds.length ? inArray(schema.productVariants.id, variantIds) : sql`false`);
    const byId = new Map(variants.map((v) => [v.variant.id, v]));
    const unavailable = variantIds.filter((id) => {
      const v = byId.get(id);
      return !v || v.variant.status !== 'active' || v.productStatus !== 'active';
    });
    if (unavailable.length) throw new BadRequestException('Some items are no longer for sale. Refresh the catalog and try again.');

    const [location] = await this.db.tx
      .select({ taxRateBps: schema.locations.taxRateBps })
      .from(schema.locations)
      .where(eq(schema.locations.id, session.locationId));
    const [tenant] = await this.db.tx.select({ currency: schema.tenants.currency }).from(schema.tenants);
    const taxRateBps = location!.taxRateBps;

    // A customer on a price level pays that level's price; their discount % comes off after any cashier discount.
    const pricing = await this.customerPricing(input.customerId ?? null, variantIds);
    const priced = itemInputs.map(({ line, position }) => {
      const v = byId.get(line.variantId)!;
      try {
        return { line, v, position, ...this.priceItem(v.variant, line.quantity, line.discountMinor, pricing, taxRateBps) };
      } catch (err) {
        throw new BadRequestException(`${v.productName}: ${(err as Error).message}`);
      }
    });
    // Gift cards aren't taxed or discounted: the money is spent (and taxed) later.
    const totals = sumPrices([
      ...priced.map((p) => p.price),
      ...cards.map((c) => ({ subtotalMinor: c.amountMinor, discountMinor: 0, taxMinor: 0, totalMinor: c.amountMinor })),
      ...accountInputs.map((a) => ({ subtotalMinor: a.amountMinor, discountMinor: 0, taxMinor: 0, totalMinor: a.amountMinor })),
    ]);

    await this.db.tx.insert(schema.sales).values({
      id: input.id,
      tenantId: session.tenantId,
      locationId: session.locationId,
      registerSessionId: session.id,
      deviceId: currentContext().device?.id ?? null,
      currency: tenant!.currency,
      subtotalMinor: totals.subtotalMinor,
      discountMinor: totals.discountMinor,
      taxMinor: totals.taxMinor,
      totalMinor: totals.totalMinor,
      taxRateBps,
      priceLevel: pricing.priceLevel,
      customerDiscountBps: pricing.discountBps,
      note: input.note ?? null,
      customerId: input.customerId ?? null,
      createdBy: currentUserId(),
    });
    await this.db.tx.insert(schema.saleLines).values([
      ...priced.map(({ line, v, position, price, unitPriceMinor, priceLevel, customerDiscountMinor }) => ({
        tenantId: session.tenantId,
        saleId: input.id,
        position,
        variantId: v.variant.id,
        description: v.variant.name === 'Default' ? v.productName : `${v.productName} — ${v.variant.name}`,
        sku: v.variant.sku,
        quantity: line.quantity,
        unitPriceMinor,
        priceLevel,
        customerDiscountMinor,
        discountMinor: price.discountMinor,
        taxMinor: price.taxMinor,
        totalMinor: price.totalMinor,
        trackInventory: v.variant.trackInventory,
      })),
      ...cards.map((c) => ({
        tenantId: session.tenantId,
        saleId: input.id,
        position: c.position,
        kind: 'gift_card' as const,
        variantId: null,
        giftCardCode: c.code,
        // A new card's full code is on the receipt: it's how the buyer gets it.
        description: c.reload ? `Gift card reload ••••${last4(c.code)}` : `Gift card ${formatCode(c.code)}`,
        sku: null,
        quantity: 1,
        unitPriceMinor: c.amountMinor,
        discountMinor: 0,
        taxMinor: 0,
        totalMinor: c.amountMinor,
        trackInventory: false,
      })),
      ...accountInputs.map((a) => ({
        tenantId: session.tenantId,
        saleId: input.id,
        position: a.position,
        kind: 'account_payment' as const,
        variantId: null,
        giftCardCode: null,
        description: 'Payment on account',
        sku: null,
        quantity: 1,
        unitPriceMinor: a.amountMinor,
        discountMinor: 0,
        taxMinor: 0,
        totalMinor: a.amountMinor,
        trackInventory: false,
      })),
    ]);
    if (totals.totalMinor === 0) await this.tryComplete(await this.lockSale(input.id));
    return this.getSale(input.id);
  }

  /** Attaches a customer to a sale (or takes it off with null), at any point in the sale's life. */
  async setCustomer(saleId: string, customerId: string | null) {
    const sale = await this.lockSale(saleId);
    if (customerId) await this.checkCustomer(customerId);
    else if (!hasPermission(currentTenant().permissions, 'customers.use')) throw new ForbiddenException('Missing permission: customers.use');
    if (sale.customerId !== customerId) {
      if (sale.rewardPoints > 0)
        throw new ConflictException('This sale used the customer’s reward points, so its customer can’t change. Take the reward off first.');
      await this.assertNoAccountUse(saleId);
      await this.db.tx.update(schema.sales).set({ customerId }).where(eq(schema.sales.id, saleId));
      // Before anything is paid, the sale takes the new customer's prices (or the regular ones without a customer).
      if (sale.status === 'open' && (await this.paidAndPending(saleId)) === 0) await this.repriceForCustomer(sale, customerId);
      await this.events.audit(
        customerId ? 'sale.customer_set' : 'sale.customer_removed',
        { type: 'sale', id: saleId },
        { customerId: customerId ?? sale.customerId },
      );
      // A completed sale's points move to the new customer.
      await this.loyalty.syncEarned({ ...sale, customerId }, await this.refundedMinor(saleId));
    }
    return this.getSale(saleId);
  }

  // Customer pricing -----------------------------------------------------------

  /** The customer's price level and discount, and their level's prices for these variants. */
  private async customerPricing(customerId: string | null, variantIds: string[]) {
    const none = { priceLevel: null as number | null, discountBps: null as number | null, levelPrices: new Map<string, number>() };
    if (!customerId) return none;
    const [c] = await this.db.tx
      .select({ priceLevel: schema.customers.priceLevel, discountBps: schema.customers.discountBps })
      .from(schema.customers)
      .where(eq(schema.customers.id, customerId));
    if (!c) return none;
    const priceLevel = c.priceLevel && c.priceLevel > 1 ? c.priceLevel : null;
    const levelPrices = new Map<string, number>();
    if (priceLevel && variantIds.length) {
      const rows = await this.db.tx
        .select({ variantId: schema.variantPrices.variantId, priceMinor: schema.variantPrices.priceMinor })
        .from(schema.variantPrices)
        .where(and(inArray(schema.variantPrices.variantId, variantIds), eq(schema.variantPrices.level, priceLevel)));
      for (const r of rows) levelPrices.set(r.variantId, r.priceMinor);
    }
    return { priceLevel, discountBps: c.discountBps || null, levelPrices };
  }

  /** One item line at the customer's prices. `manualDiscountMinor` is what the cashier took off. */
  private priceItem(
    variant: { id: string; priceMinor: number },
    quantity: number,
    manualDiscountMinor: number,
    pricing: Awaited<ReturnType<SalesService['customerPricing']>>,
    taxRateBps: number,
  ) {
    const levelPrice = pricing.levelPrices.get(variant.id);
    const unitPriceMinor = levelPrice ?? variant.priceMinor;
    const gross = unitPriceMinor * quantity;
    if (manualDiscountMinor > gross) throw new RangeError('Discount must be between zero and the line amount');
    const customerDiscountMinor = customerDiscount(gross - manualDiscountMinor, pricing.discountBps);
    return {
      unitPriceMinor,
      priceLevel: levelPrice !== undefined ? pricing.priceLevel : null,
      customerDiscountMinor,
      price: priceLine({ unitPriceMinor, quantity, discountMinor: manualDiscountMinor + customerDiscountMinor }, taxRateBps),
    };
  }

  /** Prices an unpaid sale's items again for its (new) customer, keeping the cashier's own discounts. */
  private async repriceForCustomer(sale: Sale, customerId: string | null) {
    const lines = await this.db.tx.select().from(schema.saleLines).where(eq(schema.saleLines.saleId, sale.id));
    const items = lines.filter((l) => l.kind === 'item' && l.variantId);
    if (!items.length) return;
    const variants = await this.db.tx
      .select({ id: schema.productVariants.id, priceMinor: schema.productVariants.priceMinor })
      .from(schema.productVariants)
      .where(
        inArray(
          schema.productVariants.id,
          items.map((l) => l.variantId!),
        ),
      );
    const byId = new Map(variants.map((v) => [v.id, v]));
    const pricing = await this.customerPricing(customerId, [...byId.keys()]);
    for (const l of items) {
      const manual = l.discountMinor - l.customerDiscountMinor - l.rewardMinor;
      const p = this.priceItem(byId.get(l.variantId!)!, l.quantity, manual, pricing, sale.taxRateBps);
      await this.db.tx
        .update(schema.saleLines)
        .set({
          unitPriceMinor: p.unitPriceMinor,
          priceLevel: p.priceLevel,
          customerDiscountMinor: p.customerDiscountMinor,
          discountMinor: p.price.discountMinor,
          taxMinor: p.price.taxMinor,
          totalMinor: p.price.totalMinor,
        })
        .where(eq(schema.saleLines.id, l.id));
    }
    const after = await this.db.tx.select().from(schema.saleLines).where(eq(schema.saleLines.saleId, sale.id));
    const totals = sumPrices(
      after.map((l) => ({ subtotalMinor: l.unitPriceMinor * l.quantity, discountMinor: l.discountMinor, taxMinor: l.taxMinor, totalMinor: l.totalMinor })),
    );
    await this.db.tx
      .update(schema.sales)
      .set({ ...totals, priceLevel: pricing.priceLevel, customerDiscountBps: pricing.discountBps })
      .where(eq(schema.sales.id, sale.id));
  }

  /** A sale that used a customer's account, or pays on it, stays with that customer. */
  private async assertNoAccountUse(saleId: string) {
    const [line] = await this.db.tx
      .select({ id: schema.saleLines.id })
      .from(schema.saleLines)
      .where(and(eq(schema.saleLines.saleId, saleId), eq(schema.saleLines.kind, 'account_payment')));
    if (line) throw new ConflictException('This sale is a payment on the customer’s account, so its customer can’t change');
    const [payment] = await this.db.tx
      .select({ id: schema.payments.id })
      .from(schema.payments)
      .where(and(eq(schema.payments.saleId, saleId), inArray(schema.payments.method, ['store_credit', 'charge']), eq(schema.payments.status, 'succeeded')));
    if (payment) throw new ConflictException('This sale was paid from the customer’s account, so its customer can’t change. Cancel that payment first.');
  }

  /** Customers must be turned on, the cashier allowed to use them, and the customer must exist in this business. */
  private async checkCustomer(customerId: string) {
    const [on] = await this.db.tx
      .select({ enabled: schema.tenantModules.enabled })
      .from(schema.tenantModules)
      .where(and(eq(schema.tenantModules.moduleId, 'customers'), eq(schema.tenantModules.enabled, true)));
    if (!on) throw new ForbiddenException('The Customers module is turned off for this business');
    if (!hasPermission(currentTenant().permissions, 'customers.use')) throw new ForbiddenException('Missing permission: customers.use');
    const [customer] = await this.db.tx.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.id, customerId));
    if (!customer) throw new BadRequestException('That customer no longer exists');
  }

  async getSale(id: string) {
    const [sale] = await this.db.tx.select().from(schema.sales).where(eq(schema.sales.id, id));
    if (!sale) throw new NotFoundException('Sale not found');
    const [customer] = sale.customerId
      ? await this.db.tx
          .select({
            id: schema.customers.id,
            name: schema.customers.name,
            email: schema.customers.email,
            phone: schema.customers.phone,
            chargeLimitMinor: schema.customers.chargeLimitMinor,
          })
          .from(schema.customers)
          .where(eq(schema.customers.id, sale.customerId))
      : [];
    const [lines, payments, refunds, refundLines, refundPayments] = await Promise.all([
      this.db.tx.select().from(schema.saleLines).where(eq(schema.saleLines.saleId, id)).orderBy(asc(schema.saleLines.position)),
      this.db.tx.select().from(schema.payments).where(eq(schema.payments.saleId, id)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id)),
      this.db.tx.select().from(schema.refunds).where(eq(schema.refunds.saleId, id)).orderBy(asc(schema.refunds.createdAt)),
      this.db.tx
        .select({
          refundId: schema.refundLines.refundId,
          saleLineId: schema.refundLines.saleLineId,
          quantity: schema.refundLines.quantity,
          amountMinor: schema.refundLines.amountMinor,
        })
        .from(schema.refundLines)
        .innerJoin(schema.refunds, eq(schema.refunds.id, schema.refundLines.refundId))
        .where(eq(schema.refunds.saleId, id)),
      this.db.tx
        .select({
          refundId: schema.refundPayments.refundId,
          paymentId: schema.refundPayments.paymentId,
          amountMinor: schema.refundPayments.amountMinor,
          status: schema.refundPayments.status,
        })
        .from(schema.refundPayments)
        .innerJoin(schema.refunds, eq(schema.refunds.id, schema.refundPayments.refundId))
        .where(eq(schema.refunds.saleId, id)),
    ]);
    const paidMinor = sum(payments.filter((p) => p.status === 'succeeded').map((p) => p.amountMinor));
    const pendingMinor = sum(payments.filter((p) => p.status === 'pending').map((p) => p.amountMinor));
    return {
      ...sale,
      // The register offers store credit and the charge account from these.
      customer: customer ? { ...customer, accounts: await this.accounts.balance(customer.id) } : null,
      loyalty: customer ? await this.saleLoyalty(sale.id, customer.id) : null,
      lines: lines.map((l) => {
        const refunded = refundLines.filter((r) => r.saleLineId === l.id);
        return { ...l, refundedQuantity: sum(refunded.map((r) => r.quantity)), refundedMinor: sum(refunded.map((r) => r.amountMinor)) };
      }),
      payments: await Promise.all(
        payments.map(async ({ createdBy: _c, ...p }) => ({ ...p, giftCard: p.giftCardId ? await this.giftCards.summary(p.giftCardId) : null })),
      ),
      refunds: refunds.map((r) => ({
        ...r,
        lines: refundLines.filter((l) => l.refundId === r.id),
        payments: refundPayments.filter((p) => p.refundId === r.id),
      })),
      paidMinor,
      pendingMinor,
      dueMinor: Math.max(0, sale.totalMinor - paidMinor - pendingMinor),
      refundedMinor: sum(refunds.map((r) => r.amountMinor)),
    };
  }

  async addPayment(saleId: string, input: PaymentInput) {
    const [existing] = await this.db.tx.select().from(schema.payments).where(eq(schema.payments.id, input.id));
    if (existing) {
      if (existing.saleId !== saleId) throw new ConflictException('Payment id already used for another sale');
      // A retry after a lost response still needs the secret to drive the reader.
      const clientSecret =
        existing.method === 'card' && existing.status === 'pending' && existing.providerRef
          ? (await this.callProvider(async () => (await this.cards.forPayment(existing)).retrieve(existing.providerRef!))).clientSecret
          : null;
      return { payment: existing, clientSecret, sale: await this.getSale(saleId) };
    }

    const sale = await this.lockSale(saleId);
    if (sale.status !== 'open') throw new ConflictException(`This sale is ${sale.status}`);
    const session = await this.lockSession(sale.registerSessionId);
    if (!this.canUseSession(session)) throw new ForbiddenException('This sale belongs to another register');
    const due = sale.totalMinor - (await this.paidAndPending(saleId));
    if (due <= 0) throw new ConflictException('Nothing left to pay on this sale');

    const base = {
      id: input.id,
      tenantId: sale.tenantId,
      saleId,
      createdBy: currentUserId(),
      deviceId: currentContext().device?.id ?? null,
    };

    if (input.method === 'cash') {
      const tendered = input.tenderedMinor;
      if (!tendered || tendered < 1) throw new BadRequestException('Enter the cash amount received');
      const amount = Math.min(tendered, due);
      const [payment] = await this.db.tx
        .insert(schema.payments)
        .values({ ...base, method: 'cash', status: 'succeeded', amountMinor: amount, tenderedMinor: tendered, changeMinor: tendered - amount })
        .returning();
      await this.tryComplete(sale);
      return { payment: payment!, clientSecret: null, sale: await this.getSale(saleId) };
    }

    if (input.method === 'gift_card') {
      if (!(await this.giftCards.enabled())) throw new ForbiddenException('Gift cards are turned off for this business');
      const card = input.code ? await this.giftCards.lockByCode(input.code) : null;
      if (!card) throw new NotFoundException('No gift card has that code');
      if (card.status !== 'active') throw new ConflictException('This gift card was voided');
      const [own] = await this.db.tx
        .select({ id: schema.saleLines.id })
        .from(schema.saleLines)
        .where(and(eq(schema.saleLines.saleId, saleId), eq(schema.saleLines.giftCardCode, card.code)));
      if (own) throw new ConflictException('A gift card can’t pay for its own reload');
      const balance = await this.giftCards.balance(card.id);
      if (balance <= 0) throw new ConflictException('This gift card has no balance left');
      if (input.amountMinor !== undefined && (input.amountMinor < 1 || input.amountMinor > due))
        throw new BadRequestException('Gift card amount must be between 0.01 and the amount due');
      const amount = Math.min(input.amountMinor ?? due, balance, due);
      const [payment] = await this.db.tx
        .insert(schema.payments)
        .values({ ...base, method: 'gift_card', status: 'succeeded', amountMinor: amount, giftCardId: card.id })
        .returning();
      await this.giftCards.record({ giftCardId: card.id, kind: 'redeem', amountMinor: -amount, saleId, paymentId: input.id });
      await this.tryComplete(sale);
      return { payment: payment!, clientSecret: null, sale: await this.getSale(saleId) };
    }

    if (input.method === 'store_credit' || input.method === 'charge') {
      if (!sale.customerId) throw new BadRequestException('Add the customer to the sale first');
      await this.checkCustomer(sale.customerId);
      const customer = await this.accounts.lock(sale.customerId);
      if (!customer) throw new BadRequestException('That customer no longer exists');
      if (input.amountMinor !== undefined && (input.amountMinor < 1 || input.amountMinor > due))
        throw new BadRequestException('The amount must be between 0.01 and the amount due');
      const { storeCreditMinor, chargeMinor } = await this.accounts.balance(customer.id);
      let amount: number;
      if (input.method === 'store_credit') {
        if (storeCreditMinor <= 0) throw new ConflictException(`${customer.name} has no store credit`);
        amount = Math.min(input.amountMinor ?? due, storeCreditMinor, due);
      } else {
        const [paysAccount] = await this.db.tx
          .select({ id: schema.saleLines.id })
          .from(schema.saleLines)
          .where(and(eq(schema.saleLines.saleId, saleId), eq(schema.saleLines.kind, 'account_payment')));
        if (paysAccount) throw new BadRequestException('A payment on account can’t be charged to the same account');
        if (customer.chargeLimitMinor === null) {
          throw new ConflictException(`${customer.name} doesn’t have a charge account. Set an account limit on their customer page to open one.`);
        }
        amount = input.amountMinor ?? due;
        const room = customer.chargeLimitMinor - chargeMinor;
        if (amount > room) {
          throw new ConflictException(
            room > 0
              ? `That’s over ${customer.name}’s account limit: only ${(room / 100).toFixed(2)} more can be charged`
              : `${customer.name} is at their account limit and can’t charge more`,
          );
        }
      }
      const [payment] = await this.db.tx
        .insert(schema.payments)
        .values({ ...base, method: input.method, status: 'succeeded', amountMinor: amount, customerId: customer.id })
        .returning();
      await this.accounts.record({
        customerId: customer.id,
        account: input.method,
        kind: 'sale',
        amountMinor: input.method === 'store_credit' ? -amount : amount,
        saleId,
        paymentId: input.id,
      });
      await this.tryComplete(sale);
      return { payment: payment!, clientSecret: null, sale: await this.getSale(saleId) };
    }

    const amount = input.amountMinor ?? due;
    if (amount < 1 || amount > due) throw new BadRequestException(`Card amount must be between 0.01 and the ${due} due`);
    const setup = await this.cards.current();
    if (!setup.provider) throw new ConflictException({ code: 'card_payments_not_set_up', message: setup.message });
    const provider = setup.provider;
    // Helcim readers are driven from here, so pick the reader now.
    const readerCode = provider.name === 'helcim' ? await this.readerFor(sale.locationId, input.readerId) : null;
    // The payment id doubles as the provider idempotency key: a retried request reuses the same intent.
    const intent = await this.callProvider(() =>
      provider.createCardPayment({
        amountMinor: amount,
        currency: sale.currency,
        idempotencyKey: input.id,
        metadata: { tenantId: sale.tenantId, saleId, paymentId: input.id },
        readerCode,
      }),
    );
    const [payment] = await this.db.tx
      .insert(schema.payments)
      .values({
        ...base,
        method: 'card',
        status: intent.status === 'canceled' ? 'canceled' : intent.status,
        amountMinor: amount,
        provider: provider.name,
        providerAccount: provider.account ?? null,
        providerRef: intent.ref,
        lastError: intent.error,
      })
      .returning();
    if (intent.status === 'succeeded') await this.tryComplete(sale);
    return { payment: payment!, clientSecret: intent.clientSecret, sale: await this.getSale(saleId) };
  }

  /** Asks the provider for the current state of a card payment and records it. */
  async syncPayment(saleId: string, paymentId: string) {
    const sale = await this.lockSale(saleId);
    const payment = await this.findPayment(saleId, paymentId);
    if (payment.method === 'card' && payment.status === 'pending' && payment.providerRef) {
      await this.applyProviderState(sale, payment, await this.callProvider(async () => (await this.cards.forPayment(payment)).retrieve(payment.providerRef!)));
    }
    return this.getSale(saleId);
  }

  async cancelPayment(saleId: string, paymentId: string) {
    const sale = await this.lockSale(saleId);
    const payment = await this.findPayment(saleId, paymentId);
    if (payment.method === 'gift_card') {
      if (sale.status !== 'open') throw new ConflictException('The sale is paid, so refund it instead');
      await this.returnGiftCardPayment(payment, 'Payment canceled');
      return this.getSale(saleId);
    }
    if (payment.method === 'store_credit' || payment.method === 'charge') {
      if (sale.status !== 'open') throw new ConflictException('The sale is paid, so refund it instead');
      await this.returnAccountPayment(payment, 'Payment canceled');
      return this.getSale(saleId);
    }
    if (payment.method !== 'card') throw new BadRequestException('Cash payments cannot be canceled; refund the sale instead');
    if (payment.status === 'pending') {
      const state = await this.callProvider(async () => (await this.cards.forPayment(payment)).cancel(payment.providerRef!));
      await this.applyProviderState(sale, payment, state);
      if (state.status === 'succeeded') throw new ConflictException({ message: 'The card payment had already gone through', sale: await this.getSale(saleId) });
    }
    return this.getSale(saleId);
  }

  /** Development only: pretend the customer tapped a card on the simulated reader. */
  async simulateCardPresent(saleId: string, paymentId: string, outcome: 'approve' | 'decline') {
    const payment = await this.findPayment(saleId, paymentId);
    const provider = await this.cards.forPayment(payment);
    if (!(provider instanceof SimulatedCardProvider)) throw new NotFoundException();
    if (!payment.providerRef) throw new BadRequestException('Not a card payment');
    provider.present(payment.providerRef, outcome);
    return this.syncPayment(saleId, paymentId);
  }

  /** Webhook entry point: the provider says something changed for this payment. */
  async syncByProviderRef(ref: string) {
    const [payment] = await this.db.tx
      .select()
      .from(schema.payments)
      .where(and(eq(schema.payments.provider, 'stripe'), eq(schema.payments.providerRef, ref)));
    if (!payment) return null;
    return this.syncPayment(payment.saleId, payment.id);
  }

  /**
   * Helcim webhook entry point: a reader reported a transaction (or a cancel)
   * for one of our payments, by its invoice number, which is the payment id.
   * Helcim is always asked what actually happened; the webhook only says when.
   */
  async syncHelcim(paymentId: string, event: 'transaction' | 'reader_canceled') {
    const [found] = await this.db.tx
      .select({ saleId: schema.payments.saleId })
      .from(schema.payments)
      .where(and(eq(schema.payments.id, paymentId), eq(schema.payments.provider, 'helcim')));
    if (!found) return null;
    const sale = await this.lockSale(found.saleId);
    const payment = await this.findPayment(found.saleId, paymentId);
    if (payment.status === 'succeeded' || !payment.providerRef) return this.getSale(sale.id);
    const state = await this.callProvider(async () => (await this.cards.forPayment(payment)).retrieve(payment.providerRef!));
    if (payment.status === 'pending') {
      if (state.status === 'pending' && event === 'reader_canceled') {
        await this.applyProviderState(sale, payment, { ...state, status: 'canceled', error: 'Canceled on the card reader' });
      } else {
        await this.applyProviderState(sale, payment, state);
      }
    } else if (payment.status === 'canceled' && state.status === 'succeeded') {
      // The customer paid on the reader after the cashier canceled. Keep the money on the sale if it still needs it.
      const due = sale.status === 'open' ? sale.totalMinor - (await this.paidAndPending(sale.id)) : 0;
      if (due >= payment.amountMinor) {
        await this.applyProviderState(sale, payment, { ...state, error: null });
      } else {
        const error = 'Approved on the card reader after it was canceled. Refund it in Helcim';
        if (payment.lastError !== error) {
          await this.db.tx.update(schema.payments).set({ lastError: error, updatedAt: new Date() }).where(eq(schema.payments.id, payment.id));
          await this.events.record('payment.late_approval', { type: 'sale', id: sale.id }, { paymentId: payment.id, amountMinor: payment.amountMinor });
        }
      }
    }
    return this.getSale(sale.id);
  }

  async voidSale(id: string) {
    const sale = await this.lockSale(id);
    if (sale.status === 'voided') return this.getSale(id);
    if (sale.status !== 'open') throw new ConflictException('Completed sales are refunded, not voided');
    const payments = await this.db.tx.select().from(schema.payments).where(eq(schema.payments.saleId, id));
    for (const p of payments.filter((p) => p.status === 'pending' && p.providerRef)) {
      const state = await this.callProvider(async () => (await this.cards.forPayment(p)).cancel(p.providerRef!));
      await this.applyProviderState(sale, p, state);
    }
    // Gift card money goes straight back on the card.
    for (const p of payments.filter((p) => p.method === 'gift_card' && p.status === 'succeeded')) await this.returnGiftCardPayment(p, 'Sale voided');
    // So does store credit, and a charge comes off the account.
    for (const p of payments.filter((p) => (p.method === 'store_credit' || p.method === 'charge') && p.status === 'succeeded')) {
      await this.returnAccountPayment(p, 'Sale voided');
    }
    const [{ paid }] = (await this.db.tx
      .select({ paid: sql<number>`coalesce(sum(${schema.payments.amountMinor}), 0)`.mapWith(Number) })
      .from(schema.payments)
      .where(and(eq(schema.payments.saleId, id), eq(schema.payments.status, 'succeeded')))) as [{ paid: number }];
    if (paid > 0) throw new ConflictException('Money was already taken on this sale. Complete it and issue a refund instead.');
    await this.db.tx.update(schema.sales).set({ status: 'voided', voidedAt: new Date() }).where(eq(schema.sales.id, id));
    // The reward wasn't used after all: give the points back.
    if (sale.rewardPoints > 0 && sale.customerId) {
      await this.loyalty.record({ customerId: sale.customerId, saleId: id, kind: 'redeem', points: sale.rewardPoints, note: 'Sale voided' });
    }
    await this.events.record('sale.voided', { type: 'sale', id });
    return this.getSale(id);
  }

  async refund(saleId: string, input: RefundInput) {
    const [existing] = await this.db.tx.select({ saleId: schema.refunds.saleId }).from(schema.refunds).where(eq(schema.refunds.id, input.id));
    if (existing) {
      if (existing.saleId !== saleId) throw new ConflictException('Refund id already used for another sale');
      return this.getSale(saleId);
    }
    const sale = await this.lockSale(saleId);
    if (sale.status !== 'completed') throw new ConflictException('Only completed sales can be refunded');
    const current = await this.getSale(saleId);

    if (new Set(input.lines.map((l) => l.saleLineId)).size !== input.lines.length) throw new BadRequestException('Each line may appear once');
    const lines = input.lines.map((req) => {
      const line = current.lines.find((l) => l.id === req.saleLineId);
      if (!line) throw new NotFoundException('Sale line not found');
      try {
        const amountMinor = refundAmountForLine(line, { quantity: line.refundedQuantity, amountMinor: line.refundedMinor }, req.quantity);
        return { line, quantity: req.quantity, amountMinor };
      } catch (err) {
        throw new BadRequestException(`${line.description}: ${(err as Error).message}`);
      }
    });
    const amountMinor = sum(lines.map((l) => l.amountMinor));
    if (amountMinor <= 0) throw new BadRequestException('Nothing to refund');

    // What each original payment can still give back.
    const refundable = current.payments
      .filter((p) => p.status === 'succeeded')
      .map((p) => ({
        id: p.id,
        method: p.method,
        refundableMinor:
          p.amountMinor -
          sum(
            current.refunds
              .flatMap((r) => r.payments)
              .filter((rp) => rp.paymentId === p.id && rp.status !== 'failed')
              .map((rp) => rp.amountMinor),
          ),
      }));
    const allocation = allocateRefund(amountMinor, refundable);

    // Refunding a gift card that was sold takes its money back off the card, so it must still be there.
    const soldCards = lines.filter((l) => l.line.kind === 'gift_card');
    for (const l of soldCards) {
      const card = await this.giftCards.lockByCode(l.line.giftCardCode!);
      const balance = card ? await this.giftCards.balance(card.id) : 0;
      if (!card || balance < l.amountMinor) {
        throw new ConflictException(`Only ${(balance / 100).toFixed(2)} is left on gift card ••••${last4(l.line.giftCardCode!)}, so it can’t be refunded`);
      }
    }
    // Account payments go back to the account they came from, so that customer must still exist.
    for (const a of allocation.filter((a) => a.method === 'store_credit' || a.method === 'charge')) {
      const payment = current.payments.find((p) => p.id === a.paymentId)!;
      if (!payment.customerId || !(await this.accounts.lock(payment.customerId))) {
        throw new ConflictException('This sale was paid from an account whose customer has been deleted, so it can’t be refunded here');
      }
    }
    // Refunding a payment on account means they owe it again.
    const accountLines = lines.filter((l) => l.line.kind === 'account_payment');
    if (accountLines.length && (!sale.customerId || !(await this.accounts.lock(sale.customerId)))) {
      throw new ConflictException('The customer this payment on account was for has been deleted, so it can’t be refunded');
    }
    const cashOut = sum(allocation.filter((a) => a.method === 'cash').map((a) => a.amountMinor));

    let registerSessionId: string | null = null;
    if (cashOut > 0) {
      if (!input.registerSessionId) throw new BadRequestException({ code: 'register_required', message: 'Open a register to pay this refund out in cash' });
      const session = await this.lockSession(input.registerSessionId);
      if (session.status !== 'open' || !this.canUseSession(session)) throw new ForbiddenException('Use your own open register for cash refunds');
      registerSessionId = session.id;
    }

    // Interac debit on Helcim goes back on the reader first (startReaderRefund), and this refund records that money.
    // Checked before any card is refunded, so nothing goes back to a card unless the whole refund can be recorded.
    const onReader = new Map<string, typeof schema.cardReaderRefunds.$inferSelect>();
    for (const a of allocation.filter((a) => a.method === 'card')) {
      const payment = current.payments.find((p) => p.id === a.paymentId)!;
      if (payment.provider !== 'helcim') continue;
      const provider = await this.cards.forPayment(payment);
      if (!(provider instanceof HelcimCardProvider) || !(await this.callProvider(() => provider.debitPurchase(payment.providerRef!)))) continue;
      const r = schema.cardReaderRefunds;
      const [ready] = await this.db.tx
        .select()
        .from(r)
        .where(and(eq(r.paymentId, a.paymentId), eq(r.status, 'succeeded'), isNull(r.refundId), eq(r.amountMinor, a.amountMinor)))
        .limit(1)
        .for('update');
      if (!ready) {
        throw new ConflictException({
          code: 'refund_on_reader',
          message: `${(a.amountMinor / 100).toFixed(2)} goes back to the customer’s Interac debit card on the card reader. Refund it on the reader first.`,
          paymentId: a.paymentId,
          amountMinor: a.amountMinor,
        });
      }
      onReader.set(a.paymentId, ready);
    }

    await this.db.tx.insert(schema.refunds).values({
      id: input.id,
      tenantId: sale.tenantId,
      saleId,
      amountMinor,
      restock: input.restock,
      reason: input.reason ?? null,
      registerSessionId,
      createdBy: currentUserId(),
    });
    await this.db.tx
      .insert(schema.refundLines)
      .values(lines.map((l) => ({ refundId: input.id, tenantId: sale.tenantId, saleLineId: l.line.id, quantity: l.quantity, amountMinor: l.amountMinor })));
    for (const l of soldCards) {
      const card = (await this.giftCards.findByCode(l.line.giftCardCode!))!;
      await this.giftCards.record({
        giftCardId: card.id,
        kind: 'refund',
        amountMinor: -l.amountMinor,
        saleId,
        refundId: input.id,
        note: 'Gift card purchase refunded',
      });
    }
    for (const l of accountLines) {
      await this.accounts.record({
        customerId: sale.customerId!,
        account: 'charge',
        kind: 'refund',
        amountMinor: l.amountMinor,
        saleId,
        refundId: input.id,
        note: 'Payment on account refunded',
      });
    }
    for (const a of allocation) {
      if (a.method === 'store_credit' || a.method === 'charge') {
        const payment = current.payments.find((p) => p.id === a.paymentId)!;
        await this.db.tx
          .insert(schema.refundPayments)
          .values({ refundId: input.id, tenantId: sale.tenantId, paymentId: a.paymentId, amountMinor: a.amountMinor, status: 'succeeded' });
        await this.accounts.record({
          customerId: payment.customerId!,
          account: a.method,
          kind: 'refund',
          // Store credit goes back on; a charge comes off what they owe.
          amountMinor: a.method === 'store_credit' ? a.amountMinor : -a.amountMinor,
          saleId,
          paymentId: a.paymentId,
          refundId: input.id,
        });
        continue;
      }
      if (a.method === 'gift_card') {
        const payment = current.payments.find((p) => p.id === a.paymentId)!;
        await this.db.tx
          .insert(schema.refundPayments)
          .values({ refundId: input.id, tenantId: sale.tenantId, paymentId: a.paymentId, amountMinor: a.amountMinor, status: 'succeeded' });
        await this.giftCards.record({
          giftCardId: payment.giftCardId!,
          kind: 'refund',
          amountMinor: a.amountMinor,
          saleId,
          paymentId: a.paymentId,
          refundId: input.id,
        });
        continue;
      }
      if (a.method === 'cash') {
        await this.db.tx
          .insert(schema.refundPayments)
          .values({ refundId: input.id, tenantId: sale.tenantId, paymentId: a.paymentId, amountMinor: a.amountMinor, status: 'succeeded' });
        continue;
      }
      const payment = current.payments.find((p) => p.id === a.paymentId)!;
      const provider = await this.cards.forPayment(payment);
      const ready = onReader.get(a.paymentId);
      if (ready) {
        const r = schema.cardReaderRefunds;
        await this.db.tx.update(r).set({ refundId: input.id, updatedAt: new Date() }).where(eq(r.id, ready.id));
        await this.db.tx.insert(schema.refundPayments).values({
          refundId: input.id,
          tenantId: sale.tenantId,
          paymentId: a.paymentId,
          amountMinor: a.amountMinor,
          status: 'succeeded',
          providerRef: ready.providerRef,
        });
        continue;
      }
      const result = await this.callProvider(() =>
        provider.refund({ ref: payment.providerRef!, amountMinor: a.amountMinor, idempotencyKey: `${input.id}:${a.paymentId}` }),
      );
      if (result.status === 'failed') {
        // Nothing has been recorded yet (the transaction rolls back), so the refund can be retried or done another way.
        throw new BadGatewayException(`The card refund was declined: ${result.error ?? 'unknown reason'}`);
      }
      await this.db.tx.insert(schema.refundPayments).values({
        refundId: input.id,
        tenantId: sale.tenantId,
        paymentId: a.paymentId,
        amountMinor: a.amountMinor,
        status: result.status,
        providerRef: result.ref,
      });
    }

    if (input.restock && (await this.inventoryEnabled())) {
      const restockLines = lines.filter((l) => l.line.trackInventory && l.line.variantId);
      if (restockLines.length) {
        await this.ledger.record({
          kind: 'refund',
          reference: { type: 'refund', id: input.id },
          lines: restockLines.map((l) => ({ locationId: sale.locationId, variantId: l.line.variantId!, quantityDelta: l.quantity, reason: 'return' })),
        });
      }
    }
    await this.events.record(
      'sale.refunded',
      { type: 'sale', id: saleId },
      {
        refundId: input.id,
        amountMinor,
        restock: input.restock,
        lines: lines.map((l) => ({ saleLineId: l.line.id, variantId: l.line.variantId, quantity: l.quantity, amountMinor: l.amountMinor })),
      },
    );
    // Refunded spending stops counting toward points.
    await this.loyalty.syncEarned(sale, await this.refundedMinor(saleId));
    return this.getSale(saleId);
  }

  // Interac debit refunds on a Helcim reader -----------------------------------

  /**
   * Puts an Interac debit refund on a Helcim reader. Helcim refunds debit only
   * with the customer's card, so the money goes back first; once Helcim
   * confirms it, the sale's refund (same lines, same id) records it.
   */
  async startReaderRefund(saleId: string, input: { id: string; paymentId: string; amountMinor: number; readerId?: string }) {
    const r = schema.cardReaderRefunds;
    const [existing] = await this.db.tx.select().from(r).where(eq(r.id, input.id));
    if (existing) {
      if (existing.saleId !== saleId) throw new ConflictException('Refund id already used for another sale');
      return this.readerRefundView(existing);
    }
    const sale = await this.lockSale(saleId);
    if (sale.status !== 'completed') throw new ConflictException('Only completed sales can be refunded');
    const payment = await this.findPayment(saleId, input.paymentId);
    if (payment.method !== 'card' || payment.status !== 'succeeded' || payment.provider !== 'helcim') {
      throw new BadRequestException('Only Helcim card payments are refunded on a card reader');
    }
    const [{ used }] = (await this.db.tx
      .select({ used: sql<number>`coalesce(sum(${schema.refundPayments.amountMinor}), 0)`.mapWith(Number) })
      .from(schema.refundPayments)
      .where(and(eq(schema.refundPayments.paymentId, payment.id), inArray(schema.refundPayments.status, ['pending', 'succeeded'])))) as [{ used: number }];
    // Money already back on the card but not yet recorded counts too.
    const [{ waiting }] = (await this.db.tx
      .select({ waiting: sql<number>`coalesce(sum(${r.amountMinor}), 0)`.mapWith(Number) })
      .from(r)
      .where(and(eq(r.paymentId, payment.id), isNull(r.refundId), inArray(r.status, ['pending', 'succeeded'])))) as [{ waiting: number }];
    if (input.amountMinor > payment.amountMinor - used - waiting) {
      throw new ConflictException(
        waiting > 0
          ? 'A refund on the reader for this payment is already waiting to be recorded. Finish that refund first.'
          : 'That’s more than is left to refund on this payment',
      );
    }
    const provider = await this.cards.forPayment(payment);
    if (!(provider instanceof HelcimCardProvider)) throw new BadRequestException('Only Helcim card payments are refunded on a card reader');
    const original = await this.callProvider(() => provider.debitPurchase(payment.providerRef!));
    if (!original) throw new ConflictException('This payment wasn’t Interac debit, so it’s refunded to the card without the reader');
    const readerCode = await this.readerFor(sale.locationId, input.readerId);
    if (!readerCode) throw new ConflictException({ code: 'card_reader', message: 'Add a card reader in Card payments to refund Interac debit' });
    await this.callProvider(() => provider.startReaderRefund(readerCode, original, input.amountMinor));
    const [row] = await this.db.tx
      .insert(r)
      .values({
        id: input.id,
        tenantId: sale.tenantId,
        saleId,
        paymentId: payment.id,
        amountMinor: input.amountMinor,
        readerCode,
        originalTransactionId: original.transactionId,
        cardNumber: original.cardNumber ?? null,
        createdBy: currentUserId(),
      })
      .returning();
    await this.events.audit(
      'payments.reader_refund_started',
      { type: 'sale', id: saleId },
      { paymentId: payment.id, amountMinor: input.amountMinor, readerCode },
    );
    return this.readerRefundView(row!);
  }

  /** Asks Helcim whether the customer's card took the refund. A canceled attempt is checked too, in case the card went in anyway. */
  async syncReaderRefund(saleId: string, id: string) {
    const r = schema.cardReaderRefunds;
    const [row] = await this.db.tx
      .select()
      .from(r)
      .where(and(eq(r.id, id), eq(r.saleId, saleId)))
      .for('update');
    if (!row) throw new NotFoundException('Refund not found');
    if (row.status === 'succeeded' || row.providerRef) return this.readerRefundView(row);
    const [payment] = await this.db.tx.select().from(schema.payments).where(eq(schema.payments.id, row.paymentId));
    const provider = await this.cards.forPayment(payment!);
    if (!(provider instanceof HelcimCardProvider)) return this.readerRefundView(row);
    const claimed = await this.db.tx
      .select({ ref: r.providerRef })
      .from(r)
      .where(and(sql`${r.providerRef} is not null`, sql`${r.createdAt} > now() - interval '30 days'`));
    const state = await this.callProvider(() =>
      provider.readerRefundState({
        invoiceNumber: payment!.providerRef!,
        originalTransactionId: row.originalTransactionId,
        cardNumber: row.cardNumber,
        amountMinor: row.amountMinor,
        startedAt: row.createdAt,
        claimed: new Set(claimed.map((c) => c.ref!)),
      }),
    );
    if (state.status === 'pending') return this.readerRefundView(row);
    const [updated] = await this.db.tx
      .update(r)
      .set({ status: state.status, providerRef: state.ref, error: state.error, updatedAt: new Date() })
      .where(eq(r.id, row.id))
      .returning();
    if (state.status === 'succeeded' && row.status === 'failed') {
      await this.events.audit('payments.reader_refund_late', { type: 'sale', id: saleId }, { paymentId: row.paymentId, amountMinor: row.amountMinor });
    }
    return this.readerRefundView(updated!);
  }

  /** Stops waiting for the customer's card. Helcim can't take it off the reader, so a later check still picks up a refund that went through. */
  async cancelReaderRefund(saleId: string, id: string) {
    const r = schema.cardReaderRefunds;
    const [row] = await this.db.tx
      .update(r)
      .set({ status: 'failed', error: 'Canceled', updatedAt: new Date() })
      .where(and(eq(r.id, id), eq(r.saleId, saleId), eq(r.status, 'pending')))
      .returning();
    if (row) return this.readerRefundView(row);
    return this.syncReaderRefund(saleId, id);
  }

  /** Webhook: Helcim reported a refund for this payment; check the attempts still waiting. */
  async syncReaderRefundsFor(paymentId: string) {
    const r = schema.cardReaderRefunds;
    const waiting = await this.db.tx
      .select({ id: r.id, saleId: r.saleId })
      .from(r)
      .where(and(eq(r.paymentId, paymentId), eq(r.status, 'pending')));
    for (const w of waiting) await this.syncReaderRefund(w.saleId, w.id);
  }

  /** Reader refunds that went through but no sale refund has recorded yet: the sale page offers to record them. */
  async unrecordedReaderRefunds(saleId: string) {
    // Another business's sale (hidden by RLS) is "not found", not an empty list.
    const [sale] = await this.db.tx.select({ id: schema.sales.id }).from(schema.sales).where(eq(schema.sales.id, saleId));
    if (!sale) throw new NotFoundException('Sale not found');
    const r = schema.cardReaderRefunds;
    const rows = await this.db.tx
      .select()
      .from(r)
      .where(and(eq(r.saleId, saleId), eq(r.status, 'succeeded'), isNull(r.refundId)));
    return rows.map((row) => this.readerRefundView(row));
  }

  private readerRefundView(row: typeof schema.cardReaderRefunds.$inferSelect) {
    return {
      id: row.id,
      paymentId: row.paymentId,
      amountMinor: row.amountMinor,
      readerCode: row.readerCode,
      status: row.status,
      error: row.error,
      recorded: Boolean(row.refundId),
      createdAt: row.createdAt,
    };
  }

  // Loyalty rewards -----------------------------------------------------------

  /**
   * Takes rewards off an unpaid sale, spending the customer's points. The
   * money off is a discount spread over the lines, so tax is on what's left.
   */
  async redeemReward(saleId: string, rewards: number) {
    const sale = await this.lockSale(saleId);
    await this.requireLoyalty();
    if (sale.status !== 'open') throw new ConflictException('Rewards can only be used before the sale is paid');
    if (!sale.customerId) throw new BadRequestException('Add the customer to the sale first');
    if (sale.rewardPoints > 0) throw new ConflictException('This sale already has a reward. Take it off to change it.');
    if ((await this.paidAndPending(saleId)) > 0) throw new ConflictException('Use rewards before taking any payment');
    const program = await this.loyalty.program();
    if (!(await this.loyalty.lockCustomer(sale.customerId))) throw new BadRequestException('That customer no longer exists');
    const balance = await this.loyalty.balance(sale.customerId);
    const cost = rewards * program.rewardPoints;
    if (balance < cost) {
      throw new ConflictException(`Not enough points: ${rewards === 1 ? 'a reward needs' : `${rewards} rewards need`} ${cost} and the customer has ${balance}`);
    }
    const value = rewards * program.rewardValueMinor;
    const lines = await this.db.tx.select().from(schema.saleLines).where(eq(schema.saleLines.saleId, saleId)).orderBy(asc(schema.saleLines.position));
    // Rewards come off products, not gift cards being sold.
    const nets = lines.map((l) => (l.kind === 'item' ? l.unitPriceMinor * l.quantity - l.discountMinor : 0));
    if (value > sum(nets)) throw new BadRequestException('The reward is worth more than this sale. Add items or use fewer rewards.');
    const shares = allocateProportionally(value, nets);
    await this.reprice(
      sale,
      lines.map((l, i) => ({ line: l, discountMinor: l.discountMinor + shares[i]!, rewardMinor: shares[i]! })),
    );
    await this.db.tx.update(schema.sales).set({ rewardMinor: value, rewardPoints: cost }).where(eq(schema.sales.id, saleId));
    await this.loyalty.record({ customerId: sale.customerId, saleId, kind: 'redeem', points: -cost });
    await this.events.audit('sale.reward_redeemed', { type: 'sale', id: saleId }, { customerId: sale.customerId, rewards, points: cost, amountMinor: value });
    const updated = await this.lockSale(saleId);
    if (updated.totalMinor === 0) await this.tryComplete(updated);
    return this.getSale(saleId);
  }

  /** Puts the points back and the prices back, while the sale is still unpaid. */
  async removeReward(saleId: string) {
    const sale = await this.lockSale(saleId);
    await this.requireLoyalty();
    if (sale.rewardPoints === 0) return this.getSale(saleId);
    if (sale.status !== 'open') throw new ConflictException('The sale is already paid, so its reward stays');
    if ((await this.paidAndPending(saleId)) > 0) throw new ConflictException('A payment was already made on this sale, so its reward stays');
    const lines = await this.db.tx.select().from(schema.saleLines).where(eq(schema.saleLines.saleId, saleId)).orderBy(asc(schema.saleLines.position));
    await this.reprice(
      sale,
      lines.map((l) => ({ line: l, discountMinor: l.discountMinor - l.rewardMinor, rewardMinor: 0 })),
    );
    await this.db.tx.update(schema.sales).set({ rewardMinor: 0, rewardPoints: 0 }).where(eq(schema.sales.id, saleId));
    if (sale.customerId)
      await this.loyalty.record({ customerId: sale.customerId, saleId, kind: 'redeem', points: sale.rewardPoints, note: 'Reward taken off' });
    await this.events.audit('sale.reward_removed', { type: 'sale', id: saleId }, { points: sale.rewardPoints });
    return this.getSale(saleId);
  }

  private async requireLoyalty() {
    if (!(await this.loyalty.enabled())) throw new ForbiddenException('Loyalty rewards are turned off for this business');
    if (!hasPermission(currentTenant().permissions, 'customers.use')) throw new ForbiddenException('Missing permission: customers.use');
  }

  /** Re-prices lines with new discounts and updates the sale's totals. */
  private async reprice(sale: Sale, changes: { line: typeof schema.saleLines.$inferSelect; discountMinor: number; rewardMinor: number }[]) {
    const prices = [];
    for (const { line, discountMinor, rewardMinor } of changes) {
      const price = priceLine({ unitPriceMinor: line.unitPriceMinor, quantity: line.quantity, discountMinor }, sale.taxRateBps);
      prices.push(price);
      await this.db.tx
        .update(schema.saleLines)
        .set({ discountMinor: price.discountMinor, rewardMinor, taxMinor: price.taxMinor, totalMinor: price.totalMinor })
        .where(eq(schema.saleLines.id, line.id));
    }
    const totals = sumPrices(prices);
    await this.db.tx
      .update(schema.sales)
      .set({ subtotalMinor: totals.subtotalMinor, discountMinor: totals.discountMinor, taxMinor: totals.taxMinor, totalMinor: totals.totalMinor })
      .where(eq(schema.sales.id, sale.id));
  }

  /** The customer's points as the register needs them, or null while the tool is off. */
  private async saleLoyalty(saleId: string, customerId: string) {
    if (!(await this.loyalty.enabled())) return null;
    const [program, balance, earnedPoints] = await Promise.all([
      this.loyalty.program(),
      this.loyalty.balance(customerId),
      this.loyalty.earnedOnSale(saleId, customerId),
    ]);
    return { ...program, balance, earnedPoints, rewardsAvailable: Math.max(0, Math.floor(balance / program.rewardPoints)) };
  }

  private async refundedMinor(saleId: string): Promise<number> {
    const [row] = await this.db.tx
      .select({ total: sql<number>`coalesce(sum(${schema.refunds.amountMinor}), 0)`.mapWith(Number) })
      .from(schema.refunds)
      .where(eq(schema.refunds.saleId, saleId));
    return row?.total ?? 0;
  }

  // Internals ----------------------------------------------------------------

  private async lockSale(id: string): Promise<Sale> {
    const [sale] = await this.db.tx.select().from(schema.sales).where(eq(schema.sales.id, id)).for('update');
    if (!sale) throw new NotFoundException('Sale not found');
    return sale;
  }

  private async findPayment(saleId: string, paymentId: string): Promise<Payment> {
    const [payment] = await this.db.tx
      .select()
      .from(schema.payments)
      .where(and(eq(schema.payments.id, paymentId), eq(schema.payments.saleId, saleId)))
      .for('update');
    if (!payment) throw new NotFoundException('Payment not found');
    return payment;
  }

  private async paidAndPending(saleId: string): Promise<number> {
    const [{ total }] = (await this.db.tx
      .select({ total: sql<number>`coalesce(sum(${schema.payments.amountMinor}), 0)`.mapWith(Number) })
      .from(schema.payments)
      .where(and(eq(schema.payments.saleId, saleId), inArray(schema.payments.status, ['pending', 'succeeded'])))) as [{ total: number }];
    return total;
  }

  private async applyProviderState(sale: Sale, payment: Payment, state: ProviderPayment) {
    const status = state.status;
    if (status === payment.status && state.error === payment.lastError) return;
    await this.db.tx.update(schema.payments).set({ status, lastError: state.error, updatedAt: new Date() }).where(eq(schema.payments.id, payment.id));
    if (status === 'succeeded') await this.tryComplete(sale);
  }

  /** Completes the sale once succeeded payments cover the total. Caller holds the sale lock. */
  private async tryComplete(sale: Sale) {
    if (sale.status !== 'open') return;
    const [{ paid }] = (await this.db.tx
      .select({ paid: sql<number>`coalesce(sum(${schema.payments.amountMinor}), 0)`.mapWith(Number) })
      .from(schema.payments)
      .where(and(eq(schema.payments.saleId, sale.id), eq(schema.payments.status, 'succeeded')))) as [{ paid: number }];
    if (paid < sale.totalMinor) return;

    const [counter] = await this.db.tx
      .insert(schema.tenantCounters)
      .values({ tenantId: sale.tenantId, name: 'receipt', value: 1 })
      .onConflictDoUpdate({ target: [schema.tenantCounters.tenantId, schema.tenantCounters.name], set: { value: sql`${schema.tenantCounters.value} + 1` } })
      .returning({ value: schema.tenantCounters.value });
    await this.db.tx
      .update(schema.sales)
      .set({ status: 'completed', completedAt: new Date(), receiptNumber: counter!.value })
      .where(eq(schema.sales.id, sale.id));
    sale.status = 'completed';

    const lines = await this.db.tx.select().from(schema.saleLines).where(eq(schema.saleLines.saleId, sale.id));
    const tracked = lines.filter((l) => l.trackInventory && l.variantId);
    if (tracked.length && (await this.inventoryEnabled())) {
      await this.ledger.record({
        kind: 'sale',
        reference: { type: 'sale', id: sale.id },
        lines: tracked.map((l) => ({ locationId: sale.locationId, variantId: l.variantId!, quantityDelta: -l.quantity, reason: 'sale' })),
      });
    }
    await this.events.record(
      'sale.completed',
      { type: 'sale', id: sale.id },
      {
        receiptNumber: counter!.value,
        locationId: sale.locationId,
        totalMinor: sale.totalMinor,
        lines: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity, totalMinor: l.totalMinor })),
      },
    );
    // Gift cards sold on this sale now hold their money.
    for (const l of lines.filter((l) => l.kind === 'gift_card')) await this.giftCards.load(l.giftCardCode!, l.totalMinor, sale.id);
    // A payment on account now comes off what the customer owes.
    for (const l of lines.filter((l) => l.kind === 'account_payment')) {
      if (sale.customerId)
        await this.accounts.record({ customerId: sale.customerId, account: 'charge', kind: 'payment', amountMinor: -l.totalMinor, saleId: sale.id });
    }
    await this.loyalty.syncEarned(sale, 0);
  }

  /** Puts a gift card payment's money back on the card and cancels the payment. */
  private async returnGiftCardPayment(payment: Payment, note: string) {
    if (payment.status !== 'succeeded') return;
    await this.giftCards.lock(payment.giftCardId!);
    await this.db.tx.update(schema.payments).set({ status: 'canceled', updatedAt: new Date() }).where(eq(schema.payments.id, payment.id));
    await this.giftCards.record({
      giftCardId: payment.giftCardId!,
      kind: 'refund',
      amountMinor: payment.amountMinor,
      saleId: payment.saleId,
      paymentId: payment.id,
      note,
    });
  }

  /** Puts store credit back, or takes a charge off the account, and cancels the payment. */
  private async returnAccountPayment(payment: Payment, note: string) {
    if (payment.status !== 'succeeded') return;
    await this.db.tx.update(schema.payments).set({ status: 'canceled', updatedAt: new Date() }).where(eq(schema.payments.id, payment.id));
    if (!payment.customerId || !(await this.accounts.lock(payment.customerId))) return;
    const account = payment.method as CustomerAccount;
    await this.accounts.record({
      customerId: payment.customerId,
      account,
      kind: 'refund',
      amountMinor: account === 'store_credit' ? payment.amountMinor : -payment.amountMinor,
      saleId: payment.saleId,
      paymentId: payment.id,
      note,
    });
  }

  private async inventoryEnabled(): Promise<boolean> {
    const [row] = await this.db.tx
      .select({ enabled: schema.tenantModules.enabled })
      .from(schema.tenantModules)
      .where(eq(schema.tenantModules.moduleId, 'inventory'));
    return row?.enabled ?? false;
  }

  /**
   * The Helcim reader for a card payment: the one asked for, else the one
   * paired with this register, else the store's only reader. With several
   * and none chosen, the register is told to ask the cashier.
   */
  private async readerFor(locationId: string, readerId?: string): Promise<string | null> {
    const r = schema.cardReaders;
    if (readerId) {
      const [chosen] = await this.db.tx.select({ code: r.code }).from(r).where(eq(r.id, readerId));
      if (!chosen) throw new NotFoundException('That card reader no longer exists');
      return chosen.code;
    }
    const deviceId = currentContext().device?.id;
    if (deviceId) {
      const [paired] = await this.db.tx.select({ code: r.code }).from(r).where(eq(r.deviceId, deviceId));
      if (paired) return paired.code;
    }
    const here = await this.db.tx.select({ id: r.id, name: r.name, code: r.code }).from(r).where(eq(r.locationId, locationId)).orderBy(asc(r.name));
    if (here.length === 1) return here[0]!.code;
    if (here.length > 1) throw new ConflictException({ code: 'choose_card_reader', message: 'Choose the card reader for this payment', readers: here });
    return null;
  }

  private async callProvider<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof CardReaderError || err instanceof HelcimApiError) throw new ConflictException({ code: 'card_reader', message: err.message });
      if (err instanceof ProviderUnavailableError) {
        throw new BadGatewayException(`${err.message}. Nothing was recorded; retry with the same request.`);
      }
      throw err;
    }
  }
}
