import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { schema } from '@pos/db';
import { layoutText, receiptHtml, receiptText, resolveReceiptLayout, type Receipt } from '@pos/receipts';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { Db } from '../core/database';
import { RequireModule, RequirePermission } from '../core/decorators';
import { Events } from '../core/events';
import { Mailer } from '../core/mailer';
import { RateLimiter } from '../core/rate-limit';
import { ZodPipe } from '../core/zod';
import { formatCode } from '../gift-cards/gift-cards.service';
import { ItemDetails } from '../catalog/item-details.service';
import { CustomerAccounts } from '../customers/customer-accounts.service';
import { currentTenant } from '../core/request-context';
import { cachedReceiptLogo } from './receipt-logo';
import { SalesService } from './sales.service';

/** Without an email, the receipt goes to the sale's customer. */
const emailBody = z.object({ email: z.string().trim().email('Enter a valid email').max(254).optional() });

/** Receipts for a sale: the data every receipt layout uses, and sending it by email. */
@Controller('sales')
@RequireModule('pos')
@RequirePermission('pos.sell')
export class ReceiptsController {
  constructor(
    private readonly db: Db,
    private readonly sales: SalesService,
    private readonly mailer: Mailer,
    private readonly limiter: RateLimiter,
    private readonly events: Events,
    private readonly accounts: CustomerAccounts,
    private readonly details: ItemDetails,
  ) {}

  @Get(':id/receipt')
  async receipt(@Param('id', ParseUUIDPipe) id: string): Promise<Receipt> {
    return this.build(await this.sales.getSale(id));
  }

  /** Emails the receipt to the customer. The address isn't kept, only that a receipt was sent. */
  @Post(':id/receipt/email')
  @HttpCode(200)
  async email(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(emailBody)) body: z.infer<typeof emailBody>) {
    if (!this.mailer.enabled)
      throw new ConflictException({ code: 'email_off', message: 'Email isn’t set up for this business yet, so receipts can only be printed.' });
    const sale = await this.sales.getSale(id);
    const to = body.email ?? sale.customer?.email;
    if (!to) throw new BadRequestException('Enter an email address to send the receipt to');
    const receipt = await this.build(sale);
    if (receipt.status !== 'completed') throw new ConflictException('Only completed sales have a receipt to send');
    this.limiter.check(`receipt:${id}`, 5, 'This receipt was just sent several times. Try again in a few minutes.');
    this.limiter.hit(`receipt:${id}`, 60 * 60_000);
    const subject = `Your receipt from ${receipt.business.name}${receipt.receiptNumber ? ` (#${receipt.receiptNumber})` : ''}`;
    // Email apps block images written into the message, so the logo goes along as an inline attachment.
    const attachments = receipt.logo ? [{ filename: 'logo.png', content: receipt.logo.png, contentId: 'logo' }] : [];
    await this.mailer.send(to, subject, receiptText(receipt), receiptHtml(receipt, { title: subject, logoSrc: 'cid:logo' }), attachments);
    await this.events.audit(
      'sale.receipt_emailed',
      { type: 'sale', id },
      { to: to.replace(/^(.).*(@.*)$/, '$1…$2'), ...(body.email ? {} : { toCustomer: true }) },
    );
    return { sent: true };
  }

  /** A logo that can't be read is left off the receipt rather than stopping it. */
  private async logoFor(row: { updatedAt: Date; bytes: Buffer }) {
    try {
      return await cachedReceiptLogo(currentTenant().tenantId, row.updatedAt, row.bytes);
    } catch {
      return null;
    }
  }

  private async build(sale: Awaited<ReturnType<SalesService['getSale']>>): Promise<Receipt> {
    const tx = this.db.tx;
    const [[tenant], [location], [cashier], [logoRow]] = await Promise.all([
      tx.select({ name: schema.tenants.name, settings: schema.tenants.receiptSettings }).from(schema.tenants),
      tx
        .select({ name: schema.locations.name, address: schema.locations.address, timezone: schema.locations.timezone })
        .from(schema.locations)
        .where(eq(schema.locations.id, sale.locationId)),
      tx.select({ name: schema.users.displayName, email: schema.users.email }).from(schema.users).where(eq(schema.users.id, sale.createdBy)),
      tx.select().from(schema.tenantLogos),
    ]);
    const logo = logoRow ? await this.logoFor(logoRow) : null;
    const layout = resolveReceiptLayout(tenant!.settings);
    // Balances go on the receipt when this sale touched the customer's account.
    const paid = sale.payments.filter((p) => p.status === 'succeeded');
    const usedCredit = paid.some((p) => p.method === 'store_credit');
    const usedCharge = paid.some((p) => p.method === 'charge') || sale.lines.some((l) => l.kind === 'account_payment');
    const levelName = sale.priceLevel ? ((await this.details.levelNames()).find((l) => l.level === sale.priceLevel)?.name ?? null) : null;
    const balances = sale.customerId && (usedCredit || usedCharge) ? await this.accounts.balance(sale.customerId) : null;
    return {
      saleId: sale.id,
      business: { name: tenant!.name, phone: layoutText(layout, 'phone'), website: layoutText(layout, 'website'), footer: layoutText(layout, 'message') },
      logo,
      layout,
      location: { name: location!.name, address: location!.address, timezone: location!.timezone },
      receiptNumber: sale.receiptNumber,
      status: sale.status,
      issuedAt: (sale.completedAt ?? sale.createdAt).toISOString(),
      // First name only: receipts go home with customers.
      cashier: cashier?.name?.split(/\s+/)[0] ?? null,
      currency: sale.currency,
      // Lines before tax, so they add up to the subtotal; tax is its own row.
      // A loyalty reward is its own row, so lines show only their own discounts.
      lines: sale.lines.map((l) => ({
        // A new gift card's code goes on its own line, where it's easy to read and copy.
        ...(l.kind === 'gift_card' && l.description.startsWith('Gift card ') && !l.description.includes('reload')
          ? { description: 'Gift card', detail: `Code ${formatCode(l.giftCardCode!)}` }
          : { description: l.description }),
        quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor,
        discountMinor: l.discountMinor - l.rewardMinor,
        totalMinor: l.unitPriceMinor * l.quantity - (l.discountMinor - l.rewardMinor),
      })),
      subtotalMinor: sale.subtotalMinor,
      discountMinor: sale.discountMinor,
      rewardMinor: sale.rewardMinor,
      loyalty: sale.loyalty && sale.status === 'completed' ? { earned: sale.loyalty.earnedPoints, balance: sale.loyalty.balance } : null,
      taxMinor: sale.taxMinor,
      totalMinor: sale.totalMinor,
      payments: sale.payments
        .filter((p) => p.status === 'succeeded')
        .map((p) => ({
          method: p.method,
          amountMinor: p.amountMinor,
          tenderedMinor: p.tenderedMinor,
          changeMinor: p.changeMinor,
          giftCard: p.giftCard ? { last4: p.giftCard.last4, balanceMinor: p.giftCard.balanceMinor } : null,
        })),
      refunds: sale.refunds.map((r) => ({ createdAt: r.createdAt.toISOString(), amountMinor: r.amountMinor, reason: r.reason })),
      pricing: sale.priceLevel || sale.customerDiscountBps ? { levelName, discountBps: sale.customerDiscountBps } : null,
      account: balances ? { storeCreditMinor: usedCredit ? balances.storeCreditMinor : null, chargeMinor: usedCharge ? balances.chargeMinor : null } : null,
    };
  }
}
