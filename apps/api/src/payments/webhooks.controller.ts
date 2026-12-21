import {
  BadRequestException,
  Controller,
  HttpCode,
  Inject,
  Logger,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '../core/config';
import { RateLimiter } from '../core/rate-limit';
import { Db } from '../core/database';
import { Public } from '../core/decorators';
import { runAsSystem } from '../core/system-context';
import { SalesService } from '../sales/sales.service';
import { SECRET_BOX, type SecretBox } from '../core/secrets';
import { CardProviders } from './card-providers';
import { MerchantService } from './merchant.service';
import { verifyStripeWebhook } from './stripe.provider';
import { verifyHelcimWebhook } from './helcim.provider';

@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger('Webhooks');

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly db: Db,
    private readonly sales: SalesService,
    private readonly merchant: MerchantService,
    private readonly cards: CardProviders,
    @Inject(SECRET_BOX) private readonly box: SecretBox | null,
    private readonly limiter: RateLimiter,
  ) {}

  /**
   * Webhooks are public, so each address is held to a request budget, and a
   * much smaller one for deliveries that fail their signature check (checking
   * a business's signature means reading and decrypting its secret).
   */
  private throttle(req: Request) {
    this.limiter.check(`webhook:${req.ip}`, WEBHOOK_LIMIT, 'Too many webhook requests. Try again in a few minutes.');
    this.limiter.check(`webhook-bad:${req.ip}`, BAD_SIGNATURE_LIMIT, 'Too many webhook requests. Try again in a few minutes.');
    this.limiter.hit(`webhook:${req.ip}`, 60_000);
  }

  private badSignature(req: Request): never {
    this.limiter.hit(`webhook-bad:${req.ip}`, 10 * 60_000);
    throw new BadRequestException('Invalid signature');
  }

  /** False when this signed delivery was already handled (inside the current transaction, so a failed attempt can be retried). */
  private async firstDelivery(source: string, webhookId: string) {
    const [row] = await this.db.tx.execute<{ first: boolean }>(sql`select app_webhook_first(${source}, ${webhookId.slice(0, 200)}) as first`);
    return Boolean(row?.first);
  }

  /**
   * Stripe payment events. We don't trust the event body for state: we look
   * up which business owns the PaymentIntent and re-read it from Stripe.
   */
  @Public()
  @Post('stripe')
  @HttpCode(200)
  async stripe(@Req() req: RawBodyRequest<Request>) {
    this.throttle(req);
    if (this.config.PAYMENTS_PROVIDER !== 'stripe') throw new NotFoundException();
    const event = verifyStripeWebhook(
      req.rawBody?.toString('utf8') ?? '',
      req.headers['stripe-signature'] as string | undefined,
      this.config.STRIPE_WEBHOOK_SECRET!,
    );
    if (!event) this.badSignature(req);
    const object = event.data?.object;
    if (object?.object !== 'payment_intent') return { received: true };

    const [row] = await this.db.pool.execute<{ tenant_id: string | null }>(sql`select app_payment_tenant('stripe', ${object.id}) as tenant_id`);
    if (!row?.tenant_id) {
      this.logger.warn(`No payment for ${object.id}; ignoring ${event.type}`);
      return { received: true };
    }
    await runAsSystem(this.db, row.tenant_id, () => this.sales.syncByProviderRef(object.id));
    return { received: true };
  }

  /**
   * Stripe Connect events from businesses' Express accounts: onboarding
   * progress (account.updated) and their card payments. As above, state is
   * re-read from Stripe rather than taken from the event.
   */
  @Public()
  @Post('stripe-connect')
  @HttpCode(200)
  async stripeConnect(@Req() req: RawBodyRequest<Request>) {
    this.throttle(req);
    if (!this.config.STRIPE_CONNECT_WEBHOOK_SECRET) throw new NotFoundException();
    const event = verifyStripeWebhook(
      req.rawBody?.toString('utf8') ?? '',
      req.headers['stripe-signature'] as string | undefined,
      this.config.STRIPE_CONNECT_WEBHOOK_SECRET,
    ) as (ReturnType<typeof verifyStripeWebhook> & { account?: string }) | null;
    if (!event) this.badSignature(req);
    const object = event.data?.object;
    if (object?.object === 'account' && event.account) {
      const [row] = await this.db.pool.execute<{ tenant_id: string | null }>(sql`select app_merchant_tenant(${event.account}) as tenant_id`);
      if (row?.tenant_id) await runAsSystem(this.db, row.tenant_id, () => this.merchant.refresh());
    } else if (object?.object === 'payment_intent') {
      const [row] = await this.db.pool.execute<{ tenant_id: string | null }>(sql`select app_payment_tenant('stripe', ${object.id}) as tenant_id`);
      if (row?.tenant_id) await runAsSystem(this.db, row.tenant_id, () => this.sales.syncByProviderRef(object.id));
    }
    return { received: true };
  }

  /** Events from a business's own Stripe account, signed with the secret it gave us. */
  @Public()
  @Post('stripe/merchant/:tenantId')
  @HttpCode(200)
  async ownStripe(@Param('tenantId', ParseUUIDPipe) tenantId: string, @Req() req: RawBodyRequest<Request>) {
    this.throttle(req);
    return runAsSystem(this.db, tenantId, async () => {
      const m = await this.cards.merchant();
      if (m?.mode !== 'own' || !m.ownWebhookSecret || !this.box) throw new NotFoundException();
      const event = verifyStripeWebhook(
        req.rawBody?.toString('utf8') ?? '',
        req.headers['stripe-signature'] as string | undefined,
        this.box.open<string>(m.ownWebhookSecret),
      );
      if (!event) this.badSignature(req);
      if (event.data?.object?.object === 'payment_intent') await this.sales.syncByProviderRef(event.data.object.id);
      return { received: true };
    });
  }

  /**
   * Events from a business's Helcim account (set up by the business in Helcim
   * → Integrations → Webhooks, signed with its verifier token). The body only
   * says which transaction or reader; what happened is read back from Helcim.
   */
  @Public()
  @Post('helcim/merchant/:tenantId')
  @HttpCode(200)
  async helcim(@Param('tenantId', ParseUUIDPipe) tenantId: string, @Req() req: RawBodyRequest<Request>) {
    this.throttle(req);
    return runAsSystem(this.db, tenantId, async () => {
      const m = await this.cards.merchant();
      if (!m?.helcimApiToken || !m.helcimVerifierToken || !this.box) throw new NotFoundException();
      const event = verifyHelcimWebhook(req.rawBody?.toString('utf8') ?? '', helcimHeaders(req), this.box.open<string>(m.helcimVerifierToken));
      if (!event) this.badSignature(req);
      // Sent again (a replay, or a retry after we answered): already handled.
      if (!(await this.firstDelivery(`helcim:${tenantId}`, helcimHeaders(req).id!))) return { received: true };
      let invoiceNumber: unknown = null;
      let kind: 'transaction' | 'reader_canceled' = 'transaction';
      let isRefund = false;
      if (event.type === 'cardTransaction' && (typeof event.id === 'string' || typeof event.id === 'number')) {
        const t = await this.cards.helcim(m).transaction(event.id);
        invoiceNumber = t.invoiceNumber;
        isRefund = t.type === 'refund';
      } else if (event.type === 'terminalCancel') {
        invoiceNumber = (event.data as { invoiceNumber?: unknown } | undefined)?.invoiceNumber;
        kind = 'reader_canceled';
      }
      // Only payments Ample put on a reader carry our payment id; anything else (sales rung up in Helcim) is ignored.
      if (typeof invoiceNumber === 'string' && UUID.test(invoiceNumber)) {
        // A debit refund on the reader: check the refunds waiting for the customer's card.
        if (isRefund) await this.sales.syncReaderRefundsFor(invoiceNumber);
        else await this.sales.syncHelcim(invoiceNumber, kind);
      }
      return { received: true };
    });
  }

  /** Helcim partner events: a business that signed up through Ample was approved, and Helcim sends its API token. */
  @Public()
  @Post('helcim/partner')
  @HttpCode(200)
  async helcimPartner(@Req() req: RawBodyRequest<Request>) {
    this.throttle(req);
    if (!this.config.HELCIM_PARTNER_VERIFIER_TOKEN) throw new NotFoundException();
    const event = verifyHelcimWebhook(req.rawBody?.toString('utf8') ?? '', helcimHeaders(req), this.config.HELCIM_PARTNER_VERIFIER_TOKEN);
    if (!event) this.badSignature(req);
    const { event: kind, apiToken, connectedAccountId } = event as { event?: unknown; apiToken?: unknown; connectedAccountId?: unknown };
    if (kind !== 'approved' || typeof apiToken !== 'string' || !apiToken || typeof connectedAccountId !== 'string' || !UUID.test(connectedAccountId)) {
      return { received: true };
    }
    const [row] = await this.db.pool.execute<{ ok: boolean }>(sql`select app_tenant_exists(${connectedAccountId}::uuid) as ok`);
    if (!row?.ok) {
      this.logger.warn(`Helcim approved ${connectedAccountId}, which is not a business here; ignoring`);
      return { received: true };
    }
    await runAsSystem(this.db, connectedAccountId, async () => {
      if (await this.firstDelivery('helcim-partner', helcimHeaders(req).id!)) await this.merchant.helcimApproved(apiToken);
    });
    return { received: true };
  }
}

/** Requests per address per minute, and failed signatures per address per 10 minutes. */
const WEBHOOK_LIMIT = 600;
const BAD_SIGNATURE_LIMIT = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function helcimHeaders(req: Request) {
  const h = (name: string) => {
    const v = req.headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
  return { id: h('webhook-id'), timestamp: h('webhook-timestamp'), signature: h('webhook-signature') };
}
