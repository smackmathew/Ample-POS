import { DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { CatalogController } from './catalog/catalog.controller';
import { CustomersController } from './customers/customers.controller';
import { ItemDetailsController } from './catalog/item-details.controller';
import { ItemDetails } from './catalog/item-details.service';
import { CustomerAccounts } from './customers/customer-accounts.service';
import { GiftCardsController } from './gift-cards/gift-cards.controller';
import { PurchaseOrdersController, SuppliersController } from './purchasing/purchasing.controller';
import { PurchasingService } from './purchasing/purchasing.service';
import { GiftCardService } from './gift-cards/gift-cards.service';
import { LoyaltyController } from './loyalty/loyalty.controller';
import { LoyaltyService } from './loyalty/loyalty.service';
import { AuthGuard } from './core/auth.guard';
import { AuthService } from './core/auth.service';
import { EmailVerification } from './core/email-verification';
import { TwoFactor } from './core/two-factor';
import { TwoFactorController } from './platform/two-factor.controller';
import { MAIL_FETCH, Mailer } from './core/mailer';
import { RateLimiter } from './core/rate-limit';
import { AuthController } from './platform/auth.controller';
import { APP_CONFIG, type AppConfig } from './core/config';
import { Db, DB_HANDLE, dbHandleFactory } from './core/database';
import { Events } from './core/events';
import { TenantContextInterceptor } from './core/tenant-context.interceptor';
import { CountsController } from './inventory/counts.controller';
import { InventoryController } from './inventory/inventory.controller';
import { LedgerService } from './inventory/ledger.service';
import { SECRET_BOX, SecretBox } from './core/secrets';
import { SHOPIFY_FETCH } from './integrations/shopify/client';
import { ShopifyController, ShopifyWebhookController } from './integrations/shopify/shopify.controller';
import { ShopifyJobs } from './integrations/shopify/shopify.jobs';
import { ShopifySyncService } from './integrations/shopify/shopify-sync.service';
import { CARD_PROVIDER } from './payments/provider';
import { CardProviders } from './payments/card-providers';
import { HELCIM_FETCH } from './payments/helcim.provider';
import { MERCHANT_CONNECT, SimulatedConnect, STRIPE_FETCH, StripeConnect, type MerchantConnect } from './payments/connect';
import { MerchantController } from './payments/merchant.controller';
import { CardReadersController } from './payments/card-readers.controller';
import { MerchantService } from './payments/merchant.service';
import { ReceiptsController } from './sales/receipts.controller';
import { SalesHistoryController } from './sales/sales-history.controller';
import { TerminalController } from './terminal/terminal.controller';
import { BillingController, BillingWebhookController } from './billing/billing.controller';
import { BillingJobs } from './billing/billing.jobs';
import { BillingService } from './billing/billing.service';
import { BILLING_PROVIDER } from './billing/provider';
import { SimulatedBillingProvider } from './billing/simulated.provider';
import { StripeBillingProvider } from './billing/stripe-billing.provider';
import { SimulatedCardProvider } from './payments/simulated.provider';
import { StripeCardProvider } from './payments/stripe.provider';
import { WebhooksController } from './payments/webhooks.controller';
import { RegistersController, SalesController } from './sales/sales.controller';
import { ReportsController } from './reports/reports.controller';
import { SalesService } from './sales/sales.service';
import { ScheduleController } from './workforce/schedule.controller';
import { TaskItemsController } from './workforce/task-items.controller';
import { TasksController } from './workforce/tasks.controller';
import { TimeClockController } from './workforce/timeclock.controller';
import { OutboxWorker } from './worker/outbox.worker';
import { AuditController } from './platform/audit.controller';
import { PlatformAdminController } from './platform/platform-admin.controller';
import { PlatformAccess } from './platform/platform-access';
import { PlatformDb } from './core/platform-db';
import { PricingController } from './billing/pricing.controller';
import { PlatformPeopleController } from './platform/platform-people.controller';
import { PlatformEmailController } from './platform/platform-email.controller';
import { PrintersController } from './platform/printers.controller';
import { ScannersController } from './platform/scanners.controller';
import { ImportsController } from './imports/imports.controller';
import { AssistantController } from './imports/assistant.controller';
import { ImportsService } from './imports/imports.service';
import { ImportReconciliation } from './imports/reconciliation';
import { ApiEvents } from './core/api-events';
import { ApiKeysController } from './developer/api-keys.controller';
import { EventsController } from './developer/events.controller';
import { IntegrationsController } from './developer/integrations.controller';
import { safeWebhookFetch, WEBHOOK_FETCH, WebhookDispatcher } from './developer/webhook-dispatcher';
import { WebhookEndpointsController } from './developer/webhooks.controller';
import { DeviceSessionController } from './platform/device-session.controller';
import { DevicesController } from './platform/devices.controller';
import { IdentityController } from './platform/identity.controller';
import { InvitationsController } from './platform/invitations.controller';
import { LocationsController } from './platform/locations.controller';
import { MembersController } from './platform/members.controller';
import { ModulesController } from './platform/modules.controller';
import { RolesController } from './platform/roles.controller';
import { TenantController } from './platform/tenant.controller';

@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        IdentityController,
        AuthController,
        TwoFactorController,
        TenantController,
        CustomersController,
        ItemDetailsController,
        MerchantController,
        CardReadersController,
        PlatformAdminController,
        PlatformEmailController,
        PlatformPeopleController,
        LoyaltyController,
        GiftCardsController,
        SuppliersController,
        PurchaseOrdersController,
        ModulesController,
        LocationsController,
        RolesController,
        MembersController,
        InvitationsController,
        DevicesController,
        DeviceSessionController,
        PrintersController,
        ScannersController,
        ImportsController,
        AssistantController,
        AuditController,
        CatalogController,
        InventoryController,
        CountsController,
        RegistersController,
        SalesController,
        ReceiptsController,
        SalesHistoryController,
        WebhooksController,
        ShopifyController,
        ShopifyWebhookController,
        TimeClockController,
        ScheduleController,
        TaskItemsController,
        TasksController,
        ReportsController,
        BillingController,
        BillingWebhookController,
        PricingController,
        ApiKeysController,
        EventsController,
        WebhookEndpointsController,
        IntegrationsController,
        TerminalController,
      ],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: DB_HANDLE, useFactory: () => dbHandleFactory(config.DATABASE_URL) },
        Db,
        AuthService,
        RateLimiter,
        Mailer,
        EmailVerification,
        TwoFactor,
        { provide: MAIL_FETCH, useValue: ((url, init) => fetch(url, init)) satisfies typeof fetch },
        Events,
        ApiEvents,
        ImportsService,
        CustomerAccounts,
        ItemDetails,
        ImportReconciliation,
        WebhookDispatcher,
        { provide: WEBHOOK_FETCH, useFactory: () => safeWebhookFetch(config) },
        LedgerService,
        SalesService,
        LoyaltyService,
        GiftCardService,
        PurchasingService,
        PlatformAccess,
        PlatformDb,
        OutboxWorker,
        ShopifySyncService,
        ShopifyJobs,
        BillingService,
        BillingJobs,
        { provide: SECRET_BOX, useFactory: () => (config.SECRETS_KEY ? new SecretBox(config.SECRETS_KEY) : null) },
        { provide: SHOPIFY_FETCH, useValue: ((url, init) => fetch(url, init)) satisfies typeof fetch },
        { provide: STRIPE_FETCH, useValue: ((url, init) => fetch(url, init)) satisfies typeof fetch },
        { provide: HELCIM_FETCH, useValue: ((url, init) => fetch(url, init)) satisfies typeof fetch },
        {
          provide: CARD_PROVIDER,
          inject: [STRIPE_FETCH],
          useFactory: (stripeFetch: typeof fetch) =>
            config.PAYMENTS_PROVIDER === 'stripe'
              ? new StripeCardProvider(config.STRIPE_SECRET_KEY!, { account: config.STRIPE_ACCOUNT, fetch: stripeFetch })
              : new SimulatedCardProvider(),
        },
        {
          provide: MERCHANT_CONNECT,
          inject: [STRIPE_FETCH],
          useFactory: (stripeFetch: typeof fetch): MerchantConnect =>
            config.PAYMENTS_PROVIDER === 'stripe'
              ? new StripeConnect(config.STRIPE_SECRET_KEY!, stripeFetch)
              : new SimulatedConnect(new StripeConnect('', stripeFetch)),
        },
        CardProviders,
        MerchantService,
        {
          provide: BILLING_PROVIDER,
          useFactory: () =>
            config.BILLING_PROVIDER === 'stripe' ? new StripeBillingProvider(config.BILLING_STRIPE_SECRET_KEY!) : new SimulatedBillingProvider(),
        },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },
      ],
    };
  }
}
