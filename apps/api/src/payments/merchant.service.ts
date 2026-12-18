import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { schema } from '@pos/db';
import { APP_CONFIG, type AppConfig } from '../core/config';
import { Db } from '../core/database';
import { Events } from '../core/events';
import { asc, isNull } from 'drizzle-orm';
import { currentTenant } from '../core/request-context';
import { SECRET_BOX, type SecretBox } from '../core/secrets';
import { CardProviders } from './card-providers';
import { MERCHANT_CONNECT, type MerchantConnect, type MerchantStatus } from './connect';
import { CardReaderError, HelcimApiError, helcimPrefill } from './helcim.provider';
import { ProviderUnavailableError } from './provider';
import { StripeApiError } from './stripe.provider';

type Merchant = typeof schema.merchantAccounts.$inferSelect;

/** Setting up and checking how the current business takes card payments. */
@Injectable()
export class MerchantService {
  constructor(
    private readonly db: Db,
    private readonly cards: CardProviders,
    private readonly events: Events,
    @Inject(MERCHANT_CONNECT) private readonly connect: MerchantConnect,
    @Inject(SECRET_BOX) private readonly box: SecretBox | null,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** What the business sees: never its keys. */
  async view() {
    const m = await this.cards.merchant();
    const setup = await this.cards.current();
    const { tenantId } = currentTenant();
    return {
      mode: m?.mode ?? 'off',
      ready: Boolean(setup.provider),
      message: setup.provider ? null : setup.message,
      simulated: this.cards.simulated,
      ownKeysSupported: Boolean(this.box),
      platform: m?.connectAccountId
        ? {
            accountId: m.connectAccountId,
            chargesEnabled: m.mode === 'platform' ? m.chargesEnabled : null,
            payoutsEnabled: m.mode === 'platform' ? m.payoutsEnabled : null,
            requirementsDue: m.mode === 'platform' ? m.requirementsDue : [],
            disabledReason: m.mode === 'platform' ? m.disabledReason : null,
          }
        : null,
      own: m?.ownAccountId
        ? {
            accountId: m.ownAccountId,
            businessName: m.mode === 'own' ? m.businessName : null,
            livemode: m.livemode,
            webhookConfigured: Boolean(m.ownWebhookSecret),
          }
        : null,
      ownWebhookUrl: `${this.apiUrl}/webhooks/stripe/merchant/${tenantId}`,
      helcim: {
        connected: Boolean(m?.helcimApiToken),
        webhookConfigured: Boolean(m?.helcimVerifierToken),
        webhookUrl: `${this.apiUrl}/webhooks/helcim/merchant/${tenantId}`,
        signupStartedAt: m?.helcimSignupAt ?? null,
        /** Ample POS is a Helcim partner here, so a new Helcim account can be opened from Ample. */
        partnerSignup: Boolean(this.config.HELCIM_PARTNER_TOKEN),
      },
      statusSyncedAt: m?.statusSyncedAt ?? null,
    };
  }

  /** Starts (or continues) built-in onboarding: an Express account, then Stripe's hosted form. */
  async startPlatform(email: string | null): Promise<{ url: string }> {
    const { tenantId } = currentTenant();
    const m = await this.lock();
    const [tenant] = await this.db.tx.select({ name: schema.tenants.name }).from(schema.tenants);
    const accountId =
      m?.connectAccountId ??
      (await this.guard(() => this.connect.createExpressAccount({ tenantId, email, businessName: tenant!.name, idempotencyKey: `express-${tenantId}` })));
    const status = await this.guard(() => this.connect.account(accountId));
    await this.save({ mode: 'platform', connectAccountId: accountId, ...this.statusFields(status) });
    await this.events.audit('payments.merchant_platform_started', { type: 'merchant', id: accountId });
    const page = `${this.config.WEB_URL}/b/${tenantId}/payments`;
    const url = await this.guard(() =>
      this.connect.onboardingLink(accountId, { returnUrl: `${page}?onboarding=done`, refreshUrl: `${page}?onboarding=retry` }),
    );
    return { url };
  }

  /** Connects the business's own Stripe account by its secret key. */
  async connectOwn(secretKey: string, webhookSecret: string | null) {
    if (!this.box)
      throw new ConflictException({ code: 'secrets_key_missing', message: 'Connecting your own Stripe account needs SECRETS_KEY set on the server' });
    await this.lock();
    const status = await this.guard(() => this.connect.ownAccount(secretKey), 'Stripe didn’t accept that key');
    await this.save({
      mode: 'own',
      ownAccountId: status.id,
      ownSecretKey: this.box.seal(secretKey),
      ownWebhookSecret: webhookSecret ? this.box.seal(webhookSecret) : null,
      ...this.statusFields(status),
    });
    await this.events.audit('payments.merchant_own_connected', { type: 'merchant', id: status.id }, { livemode: status.livemode });
    return this.view();
  }

  /** Connects the business's Helcim account by its API token (Helcim → All Tools → Integrations → API Access Configuration). */
  async connectHelcim(apiToken: string, verifierToken: string | null) {
    if (!this.box) throw new ConflictException({ code: 'secrets_key_missing', message: 'Connecting Helcim needs SECRETS_KEY set on the server' });
    const m = await this.lock();
    await this.helcimGuard(() => this.cards.helcimWith(apiToken).check(), 'Helcim didn’t accept that API token');
    await this.save({
      mode: 'helcim',
      helcimApiToken: this.box.seal(apiToken),
      // Leaving the verifier token blank keeps the one saved before.
      helcimVerifierToken: verifierToken ? this.box.seal(verifierToken) : (m?.helcimVerifierToken ?? null),
    });
    await this.events.audit(
      'payments.merchant_helcim_connected',
      { type: 'merchant', id: 'helcim' },
      { webhook: Boolean(verifierToken ?? m?.helcimVerifierToken) },
    );
    return this.view();
  }

  /**
   * Opens a new Helcim account through Ample POS (Helcim partner sign-up).
   * With the partner API token, the form is filled in with what Ample already
   * knows; Helcim sends the new account's token back to the partner webhook
   * once it approves the business.
   */
  async startHelcimSignup(user: { email: string | null }): Promise<{ url: string }> {
    const partnerToken = this.config.HELCIM_PARTNER_TOKEN;
    if (!partnerToken)
      throw new ConflictException({ code: 'helcim_partner_missing', message: 'Opening a Helcim account from Ample POS isn’t set up on this server' });
    const { tenantId } = currentTenant();
    await this.lock();
    if (this.config.HELCIM_PARTNER_API_TOKEN && user.email) {
      const [tenant] = await this.db.tx
        .select({ name: schema.tenants.name, currency: schema.tenants.currency, receipt: schema.tenants.receiptSettings })
        .from(schema.tenants);
      const [store] = await this.db.tx
        .select({ address: schema.locations.address })
        .from(schema.locations)
        .where(isNull(schema.locations.archivedAt))
        .orderBy(asc(schema.locations.createdAt))
        .limit(1);
      const a = store?.address;
      const country = a?.country === 'CA' ? 'CANADA' : a?.country === 'US' ? 'USA' : null;
      const application: Record<string, unknown> = {
        connectedAccountId: tenantId,
        emailAddress: user.email,
        businessOperatingName: tenant?.name,
        processingCurrency: tenant?.currency === 'CAD' ? 'CAD' : 'USD',
        ...(tenant?.receipt?.phone ? { businessPhoneNumber: tenant.receipt.phone } : {}),
        ...(tenant?.receipt?.website ? { businessWebsite: tenant.receipt.website } : {}),
        ...(a && country
          ? { businessAddress: { street1: a.line1, street2: a.line2 ?? '', city: a.city, province: a.state ?? '', country, postalCode: a.postalCode } }
          : {}),
      };
      // Prefilling is a convenience: if Helcim refuses it, the business fills in the form itself.
      try {
        await helcimPrefill(this.config.HELCIM_PARTNER_API_TOKEN, application, { apiUrl: this.config.HELCIM_API_URL, fetch: this.cards.helcimFetchFn });
      } catch (err) {
        if (!(err instanceof HelcimApiError) && !(err instanceof ProviderUnavailableError)) throw err;
      }
    }
    await this.save({ helcimSignupAt: new Date() });
    await this.events.audit('payments.merchant_helcim_signup_started', { type: 'merchant', id: 'helcim' });
    const url = new URL('https://hub.helcim.com/signup/register');
    url.searchParams.set('pt', partnerToken);
    url.searchParams.set('cid', tenantId);
    return { url: url.toString() };
  }

  /** Helcim approved a business that signed up through Ample (partner webhook): store its token and, if cards were off, start using it. */
  async helcimApproved(apiToken: string) {
    if (!this.box) throw new Error('SECRETS_KEY is needed to store a Helcim token');
    const m = await this.lock();
    const mode = !m || m.mode === 'off' || m.mode === 'helcim' ? 'helcim' : m.mode;
    await this.save({ mode, helcimApiToken: this.box.seal(apiToken), helcimSignupAt: null });
    await this.events.audit('payments.merchant_helcim_approved', { type: 'merchant', id: 'helcim' }, { switched: mode === 'helcim' });
  }

  /** Re-reads the account in use from Stripe (after onboarding, and from webhooks). */
  async refresh() {
    const m = await this.lock();
    if (m?.mode === 'platform') await this.save(this.statusFields(await this.guard(() => this.connect.account(m.connectAccountId!))));
    else if (m?.mode === 'own' && this.box)
      await this.save(this.statusFields(await this.guard(() => this.connect.ownAccount(this.box!.open<string>(m.ownSecretKey!)))));
    return this.view();
  }

  async dashboardLink(): Promise<{ url: string }> {
    const m = await this.cards.merchant();
    if (m?.mode !== 'platform') throw new ConflictException('The Stripe dashboard link is for built-in card payments');
    return { url: await this.guard(() => this.connect.dashboardLink(m.connectAccountId!)) };
  }

  /** Stops card payments. Earlier payments can still be refunded; the setup is kept to turn back on. */
  async turnOff() {
    const m = await this.lock();
    if (m && m.mode !== 'off') {
      await this.save({ mode: 'off' });
      await this.events.audit('payments.merchant_off', {
        type: 'merchant',
        id: m.connectAccountId ?? m.ownAccountId ?? (m.mode === 'helcim' ? 'helcim' : 'none'),
      });
    }
    return this.view();
  }

  private get apiUrl(): string {
    return (this.config.PUBLIC_API_URL ?? `${this.config.WEB_URL}/api`).replace(/\/+$/, '');
  }

  private statusFields(s: MerchantStatus) {
    return {
      chargesEnabled: s.chargesEnabled,
      payoutsEnabled: s.payoutsEnabled,
      detailsSubmitted: s.detailsSubmitted,
      requirementsDue: s.requirementsDue,
      disabledReason: s.disabledReason,
      businessName: s.businessName,
      livemode: s.livemode,
      statusSyncedAt: new Date(),
    };
  }

  private async lock(): Promise<Merchant | null> {
    const [row] = await this.db.tx.select().from(schema.merchantAccounts).for('update');
    return row ?? null;
  }

  private async save(fields: Partial<typeof schema.merchantAccounts.$inferInsert>) {
    const { tenantId, membershipId: _m } = currentTenant();
    const values = { ...fields, updatedAt: new Date() };
    await this.db.tx
      .insert(schema.merchantAccounts)
      .values({ tenantId, ...values })
      .onConflictDoUpdate({ target: schema.merchantAccounts.tenantId, set: values });
  }

  private async helcimGuard<T>(fn: () => Promise<T>, prefix: string): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HelcimApiError || err instanceof CardReaderError)
        throw new ConflictException({ code: 'helcim_error', message: `${prefix}: ${err.message}` });
      if (err instanceof ProviderUnavailableError) throw new ConflictException({ code: 'helcim_unavailable', message: err.message });
      throw err;
    }
  }

  private async guard<T>(fn: () => Promise<T>, prefix?: string): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof StripeApiError) throw new ConflictException({ code: 'stripe_error', message: prefix ? `${prefix}: ${err.message}` : err.message });
      if (err instanceof ProviderUnavailableError) throw new ConflictException({ code: 'stripe_unavailable', message: err.message });
      throw err;
    }
  }
}
