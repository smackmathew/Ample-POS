// Drizzle table definitions mirroring migrations/*.sql. The SQL files are the
// source of truth (they also carry RLS policies and grants); keep these in step.
import { sql } from 'drizzle-orm';
import { bigint, boolean, customType, date, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  currency: text('currency').notNull().default('USD'),
  /** Printed on every receipt; empty fields are left off. */
  receiptSettings: jsonb('receipt_settings').$type<ReceiptSettings>().notNull().default({}),
  /** Set by a platform admin: nobody can use the business until it is restored. */
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  suspendedReason: text('suspended_reason'),
  createdAt: createdAt(),
});

export interface ReceiptSettings {
  /** Kept in step with the layout's blocks, for things that only need these (Helcim signup). */
  footer?: string;
  phone?: string;
  website?: string;
  /** The receipt's blocks in order (see @pos/receipts' ReceiptBlock); without one, the default layout. */
  layout?: unknown[];
}

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  authSubject: text('auth_subject').notNull().unique(),
  email: text('email'),
  displayName: text('display_name'),
  createdAt: createdAt(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  /** Turned off by Ample POS staff: can't sign in (migration 0029). */
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  disabledReason: text('disabled_reason'),
});

export const roles = pgTable('roles', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  key: text('key').notNull(),
  name: text('name').notNull(),
  permissions: text('permissions')
    .array()
    .notNull()
    .default(sql`'{}'`),
  isSystem: boolean('is_system').notNull().default(false),
  createdAt: createdAt(),
});

export const memberships = pgTable('memberships', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  roleId: uuid('role_id').notNull(),
  status: text('status', { enum: ['active', 'suspended'] })
    .notNull()
    .default('active'),
  createdAt: createdAt(),
});

export const locations = pgTable('locations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind', { enum: ['store', 'warehouse', 'office'] })
    .notNull()
    .default('store'),
  timezone: text('timezone').notNull(),
  taxRateBps: integer('tax_rate_bps').notNull().default(0),
  address: jsonb('address').$type<LocationAddress>(),
  terminalLocation: jsonb('terminal_location').$type<{ provider: string; ref: string; addressHash: string }>(),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: createdAt(),
});

export interface LocationAddress {
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2, e.g. "US". */
  country: string;
}

export const devices = pgTable('devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind', { enum: ['register', 'handheld', 'kiosk'] }).notNull(),
  status: text('status', { enum: ['active', 'revoked'] })
    .notNull()
    .default('active'),
  secretHash: text('secret_hash').notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  createdAt: createdAt(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const tenantModules = pgTable(
  'tenant_modules',
  {
    tenantId: uuid('tenant_id').notNull(),
    moduleId: text('module_id').notNull(),
    enabled: boolean('enabled').notNull(),
    /** On, but not billed (set by a platform admin). */
    comped: boolean('comped').notNull().default(false),
    /** The business can't turn it on (set by a platform admin). */
    blocked: boolean('blocked').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.moduleId] })],
);

export const auditLog = pgTable('audit_log', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: uuid('tenant_id').notNull(),
  actorUserId: uuid('actor_user_id'),
  actorDeviceId: uuid('actor_device_id'),
  actorApiKeyId: uuid('actor_api_key_id'),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
});

export const outbox = pgTable('outbox', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: uuid('tenant_id').notNull(),
  topic: text('topic').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
});

export const invitations = pgTable('invitations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  roleId: uuid('role_id').notNull(),
  email: text('email'),
  codeHash: text('code_hash').notNull().unique(),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  acceptedBy: uuid('accepted_by'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  category: text('category'),
  status: text('status', { enum: ['active', 'archived'] })
    .notNull()
    .default('active'),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const productVariants = pgTable('product_variants', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  productId: uuid('product_id').notNull(),
  name: text('name').notNull().default('Default'),
  sku: text('sku'),
  priceMinor: bigint('price_minor', { mode: 'number' }).notNull(),
  costMinor: bigint('cost_minor', { mode: 'number' }),
  trackInventory: boolean('track_inventory').notNull().default(true),
  status: text('status', { enum: ['active', 'archived'] })
    .notNull()
    .default('active'),
  position: integer('position').notNull().default(0),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const variantBarcodes = pgTable(
  'variant_barcodes',
  {
    tenantId: uuid('tenant_id').notNull(),
    barcode: text('barcode').notNull(),
    variantId: uuid('variant_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.barcode] })],
);

export const MOVEMENT_REASONS = ['receive', 'sale', 'return', 'transfer_out', 'transfer_in', 'adjustment', 'count_adjustment'] as const;
export type MovementReason = (typeof MOVEMENT_REASONS)[number];

export const inventoryOperations = pgTable('inventory_operations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  kind: text('kind', { enum: ['receipt', 'adjustment', 'transfer', 'count', 'sale', 'refund'] }).notNull(),
  idempotencyKey: text('idempotency_key'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
});

export const stockMovements = pgTable('stock_movements', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  variantId: uuid('variant_id').notNull(),
  quantityDelta: integer('quantity_delta').notNull(),
  reason: text('reason', { enum: MOVEMENT_REASONS }).notNull(),
  operationId: uuid('operation_id').notNull(),
  referenceType: text('reference_type'),
  referenceId: text('reference_id'),
  note: text('note'),
  actorUserId: uuid('actor_user_id'),
  actorDeviceId: uuid('actor_device_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: createdAt(),
});

export const stockLevels = pgTable(
  'stock_levels',
  {
    tenantId: uuid('tenant_id').notNull(),
    locationId: uuid('location_id').notNull(),
    variantId: uuid('variant_id').notNull(),
    onHand: integer('on_hand').notNull(),
    lastMovementId: bigint('last_movement_id', { mode: 'number' }).notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.locationId, t.variantId] })],
);

export const countSessions = pgTable('count_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  name: text('name').notNull(),
  status: text('status', { enum: ['open', 'submitted', 'approved', 'cancelled'] })
    .notNull()
    .default('open'),
  startedBy: uuid('started_by').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  submittedBy: uuid('submitted_by'),
  submittedAt: timestamp('submitted_at', { withTimezone: true }),
  closedBy: uuid('closed_by'),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  operationId: uuid('operation_id'),
});

export const countEntries = pgTable('count_entries', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  sessionId: uuid('session_id').notNull(),
  variantId: uuid('variant_id').notNull(),
  quantity: integer('quantity').notNull(),
  countedAt: timestamp('counted_at', { withTimezone: true }).notNull(),
  countedBy: uuid('counted_by').notNull(),
  deviceId: uuid('device_id'),
  voidedAt: timestamp('voided_at', { withTimezone: true }),
  voidedBy: uuid('voided_by'),
  createdAt: createdAt(),
});

const money = (name: string) => bigint(name, { mode: 'number' });

export const tenantCounters = pgTable(
  'tenant_counters',
  {
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    value: bigint('value', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.name] })],
);

export const registerSessions = pgTable('register_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  deviceId: uuid('device_id'),
  status: text('status', { enum: ['open', 'closed'] })
    .notNull()
    .default('open'),
  openingFloatMinor: money('opening_float_minor').notNull(),
  openedBy: uuid('opened_by').notNull(),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  countedCashMinor: money('counted_cash_minor'),
  expectedCashMinor: money('expected_cash_minor'),
  closedBy: uuid('closed_by'),
  closedAt: timestamp('closed_at', { withTimezone: true }),
});

export const sales = pgTable('sales', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  registerSessionId: uuid('register_session_id').notNull(),
  deviceId: uuid('device_id'),
  status: text('status', { enum: ['open', 'completed', 'voided'] })
    .notNull()
    .default('open'),
  currency: text('currency').notNull(),
  subtotalMinor: money('subtotal_minor').notNull(),
  discountMinor: money('discount_minor').notNull(),
  taxMinor: money('tax_minor').notNull(),
  totalMinor: money('total_minor').notNull(),
  taxRateBps: integer('tax_rate_bps').notNull(),
  receiptNumber: bigint('receipt_number', { mode: 'number' }),
  /** The customer's price level and discount % this sale was priced with (null: none). */
  priceLevel: smallint('price_level'),
  customerDiscountBps: integer('customer_discount_bps'),
  customerId: uuid('customer_id'),
  rewardMinor: money('reward_minor').notNull().default(0),
  rewardPoints: integer('reward_points').notNull().default(0),
  note: text('note'),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  voidedAt: timestamp('voided_at', { withTimezone: true }),
});

export const saleLines = pgTable('sale_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  saleId: uuid('sale_id').notNull(),
  position: integer('position').notNull(),
  /** item: a product. gift_card: selling (or reloading) a gift card. account_payment: a payment on the customer's charge account. Neither has a product. */
  kind: text('kind', { enum: ['item', 'gift_card', 'account_payment'] })
    .notNull()
    .default('item'),
  variantId: uuid('variant_id'),
  giftCardCode: text('gift_card_code'),
  description: text('description').notNull(),
  sku: text('sku'),
  quantity: integer('quantity').notNull(),
  unitPriceMinor: money('unit_price_minor').notNull(),
  discountMinor: money('discount_minor').notNull().default(0),
  /** This line's share of a loyalty reward; already part of discountMinor. */
  rewardMinor: money('reward_minor').notNull().default(0),
  /** The level (2-5) whose price was used; null for the regular price. */
  priceLevel: smallint('price_level'),
  /** The customer's discount % on this line; already part of discountMinor. */
  customerDiscountMinor: money('customer_discount_minor').notNull().default(0),
  taxMinor: money('tax_minor').notNull(),
  totalMinor: money('total_minor').notNull(),
  trackInventory: boolean('track_inventory').notNull(),
});

export const PAYMENT_STATUSES = ['pending', 'succeeded', 'failed', 'canceled'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_METHODS = ['cash', 'card', 'gift_card', 'store_credit', 'charge'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const payments = pgTable('payments', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  saleId: uuid('sale_id').notNull(),
  method: text('method', { enum: PAYMENT_METHODS }).notNull(),
  status: text('status', { enum: PAYMENT_STATUSES }).notNull(),
  amountMinor: money('amount_minor').notNull(),
  tenderedMinor: money('tendered_minor'),
  giftCardId: uuid('gift_card_id'),
  /** Store credit and charge: the customer whose account paid (null only if they were deleted since). */
  customerId: uuid('customer_id'),
  /** The Stripe account that took a card payment (null: the platform's own account, or simulated). */
  providerAccount: text('provider_account'),
  changeMinor: money('change_minor'),
  provider: text('provider'),
  providerRef: text('provider_ref'),
  lastError: text('last_error'),
  createdBy: uuid('created_by').notNull(),
  deviceId: uuid('device_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const refunds = pgTable('refunds', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  saleId: uuid('sale_id').notNull(),
  amountMinor: money('amount_minor').notNull(),
  restock: boolean('restock').notNull(),
  reason: text('reason'),
  registerSessionId: uuid('register_session_id'),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
});

export const refundLines = pgTable(
  'refund_lines',
  {
    refundId: uuid('refund_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    saleLineId: uuid('sale_line_id').notNull(),
    quantity: integer('quantity').notNull(),
    amountMinor: money('amount_minor').notNull(),
  },
  (t) => [primaryKey({ columns: [t.refundId, t.saleLineId] })],
);

export const refundPayments = pgTable(
  'refund_payments',
  {
    refundId: uuid('refund_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    paymentId: uuid('payment_id').notNull(),
    amountMinor: money('amount_minor').notNull(),
    status: text('status', { enum: ['pending', 'succeeded', 'failed'] }).notNull(),
    providerRef: text('provider_ref'),
  },
  (t) => [primaryKey({ columns: [t.refundId, t.paymentId] })],
);

export const integrationConnections = pgTable('integration_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  provider: text('provider', { enum: ['shopify'] }).notNull(),
  status: text('status', { enum: ['active', 'error', 'disconnected'] })
    .notNull()
    .default('active'),
  shopDomain: text('shop_domain').notNull(),
  credentials: text('credentials').notNull(),
  settings: jsonb('settings').$type<{ onlineOrdersLocationId?: string }>().notNull().default({}),
  statusMessage: text('status_message'),
  lastImportAt: timestamp('last_import_at', { withTimezone: true }),
  lastPushAt: timestamp('last_push_at', { withTimezone: true }),
  ordersCheckedAt: timestamp('orders_checked_at', { withTimezone: true }),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
});

export const externalMappings = pgTable(
  'external_mappings',
  {
    tenantId: uuid('tenant_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    kind: text('kind', { enum: ['product', 'variant', 'location'] }).notNull(),
    externalId: text('external_id').notNull(),
    internalId: uuid('internal_id').notNull(),
    data: jsonb('data').$type<{ inventoryItemId?: string }>().notNull().default({}),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.kind, t.externalId] })],
);

export const inventoryPushState = pgTable(
  'inventory_push_state',
  {
    tenantId: uuid('tenant_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    variantId: uuid('variant_id').notNull(),
    locationId: uuid('location_id').notNull(),
    lastPushed: integer('last_pushed'),
    pushSeq: integer('push_seq').notNull().default(0),
    lastPushedAt: timestamp('last_pushed_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.variantId, t.locationId] })],
);

export const syncIssues = pgTable('sync_issues', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: uuid('tenant_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  kind: text('kind').notNull(),
  message: text('message').notNull(),
  externalRef: text('external_ref'),
  createdAt: createdAt(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
});

export const processedWebhooks = pgTable(
  'processed_webhooks',
  {
    tenantId: uuid('tenant_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    webhookId: text('webhook_id').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.webhookId] })],
);

export const PUNCH_KINDS = ['in', 'out', 'break_start', 'break_end'] as const;
export type PunchKind = (typeof PUNCH_KINDS)[number];

export const timePunches = pgTable('time_punches', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  locationId: uuid('location_id').notNull(),
  kind: text('kind', { enum: PUNCH_KINDS }).notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  source: text('source', { enum: ['self', 'manager'] }).notNull(),
  reason: text('reason'),
  createdBy: uuid('created_by').notNull(),
  deviceId: uuid('device_id'),
  voidedAt: timestamp('voided_at', { withTimezone: true }),
  voidedBy: uuid('voided_by'),
  voidReason: text('void_reason'),
});

export const timecardApprovals = pgTable(
  'timecard_approvals',
  {
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    weekStart: date('week_start', { mode: 'string' }).notNull(),
    workedMinutes: integer('worked_minutes').notNull(),
    approvedBy: uuid('approved_by').notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.userId, t.weekStart] })],
);

export const shifts = pgTable('shifts', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  userId: uuid('user_id'),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  position: text('position'),
  notes: text('notes'),
  status: text('status', { enum: ['draft', 'published'] })
    .notNull()
    .default('draft'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const checklists = pgTable('checklists', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id'),
  title: text('title').notNull(),
  recurrence: text('recurrence', { enum: ['once', 'daily', 'weekly'] }).notNull(),
  weekdays: smallint('weekdays')
    .array()
    .notNull()
    .default(sql`'{}'`),
  dueDate: date('due_date', { mode: 'string' }),
  assigneeUserId: uuid('assignee_user_id'),
  assigneeRoleKey: text('assignee_role_key'),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
});

export const checklistItems = pgTable('checklist_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  checklistId: uuid('checklist_id').notNull(),
  position: integer('position').notNull(),
  label: text('label').notNull(),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
});

export const checklistRuns = pgTable('checklist_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  checklistId: uuid('checklist_id').notNull(),
  runDate: date('run_date', { mode: 'string' }).notNull(),
  createdAt: createdAt(),
});

export const checklistCompletions = pgTable('checklist_completions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  runId: uuid('run_id').notNull(),
  itemId: uuid('item_id').notNull(),
  completedBy: uuid('completed_by').notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }).notNull().defaultNow(),
  note: text('note'),
  undoneAt: timestamp('undone_at', { withTimezone: true }),
  undoneBy: uuid('undone_by'),
});

/** One-off tasks, given to one person; recurring work lives in checklists. */
export const tasks = pgTable('tasks', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  title: text('title').notNull(),
  notes: text('notes'),
  priority: text('priority', { enum: ['low', 'normal', 'high'] }).notNull().default('normal'),
  status: text('status', { enum: ['open', 'in_progress', 'done'] }).notNull().default('open'),
  dueDate: date('due_date', { mode: 'string' }),
  assigneeUserId: uuid('assignee_user_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  completedBy: uuid('completed_by'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Billing ---------------------------------------------------------------------

export interface BilledItem {
  moduleId: string;
  quantity: number;
  /** Monthly price per unit when billed; absent on items saved before prices could change. */
  unitMinor?: number;
}

/** The business's logo: PNG, JPEG or WebP, at most 1 MB, readable only by its members. */
export const tenantLogos = pgTable('tenant_logos', {
  tenantId: uuid('tenant_id').primaryKey(),
  contentType: text('content_type').notNull(),
  bytes: bytea('bytes').notNull(),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const tenantBilling = pgTable('tenant_billing', {
  tenantId: uuid('tenant_id').primaryKey(),
  trialEndsAt: timestamp('trial_ends_at', { withTimezone: true }).notNull(),
  provider: text('provider').$type<'simulated' | 'stripe'>(),
  customerId: text('customer_id'),
  subscriptionId: text('subscription_id'),
  status: text('status'),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  items: jsonb('items').$type<BilledItem[]>().notNull().default([]),
  /** starter, growth or pro (see PLANS in @pos/modules). */
  plan: text('plan', { enum: ['starter', 'growth', 'pro'] })
    .notNull()
    .default('starter'),
  /** The website option: sync an existing site, or a simple or complex online store. */
  websiteAddon: text('website_addon', { enum: ['sync', 'simple', 'complex'] }),
  /** Setup fees paid (or given) so far, so a switch only charges the difference. */
  websiteSetupPaidMinor: bigint('website_setup_paid_minor', { mode: 'number' }).notNull().default(0),
  websiteSetupChargedAt: timestamp('website_setup_charged_at', { withTimezone: true }),
  syncedAt: timestamp('synced_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  /** Made free by Ample POS (migration 0030): never billed, never read-only. */
  freeSince: timestamp('free_since', { withTimezone: true }),
  freeReason: text('free_reason'),
});

// Customers ---------------------------------------------------------------------

export const customers = pgTable('customers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  email: text('email'),
  phone: text('phone'),
  note: text('note'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  /** Price level 1-5 they buy at (null: regular price). Migration 0033. */
  priceLevel: smallint('price_level'),
  /** Their standing discount, in basis points (1000 = 10%). */
  discountBps: integer('discount_bps'),
  /** How much they may owe on their charge account (null: no charge account limit set). */
  chargeLimitMinor: bigint('charge_limit_minor', { mode: 'number' }),
});

export const loyaltyPrograms = pgTable('loyalty_programs', {
  tenantId: uuid('tenant_id').primaryKey(),
  pointsPerDollar: integer('points_per_dollar').notNull().default(1),
  rewardPoints: integer('reward_points').notNull().default(100),
  rewardValueMinor: money('reward_value_minor').notNull().default(500),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const loyaltyEntries = pgTable('loyalty_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  customerId: uuid('customer_id').notNull(),
  saleId: uuid('sale_id'),
  kind: text('kind', { enum: ['earn', 'redeem', 'adjust'] }).notNull(),
  points: integer('points').notNull(),
  note: text('note'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
});

export const giftCards = pgTable('gift_cards', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  code: text('code').notNull(),
  status: text('status', { enum: ['active', 'void'] })
    .notNull()
    .default('active'),
  createdAt: createdAt(),
});

export const giftCardEntries = pgTable('gift_card_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  giftCardId: uuid('gift_card_id').notNull(),
  kind: text('kind', { enum: ['load', 'redeem', 'refund', 'adjust', 'void'] }).notNull(),
  amountMinor: money('amount_minor').notNull(),
  saleId: uuid('sale_id'),
  paymentId: uuid('payment_id'),
  refundId: uuid('refund_id'),
  note: text('note'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
});

export const suppliers = pgTable('suppliers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  contactName: text('contact_name'),
  email: text('email'),
  phone: text('phone'),
  notes: text('notes'),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const PURCHASE_ORDER_STATUSES = ['draft', 'ordered', 'partially_received', 'received', 'canceled'] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

export const purchaseOrders = pgTable('purchase_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  number: bigint('number', { mode: 'number' }).notNull(),
  supplierId: uuid('supplier_id').notNull(),
  locationId: uuid('location_id').notNull(),
  status: text('status', { enum: PURCHASE_ORDER_STATUSES }).notNull().default('draft'),
  note: text('note'),
  expectedOn: date('expected_on', { mode: 'string' }),
  orderedAt: timestamp('ordered_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const purchaseOrderLines = pgTable('purchase_order_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  purchaseOrderId: uuid('purchase_order_id').notNull(),
  position: integer('position').notNull(),
  variantId: uuid('variant_id').notNull(),
  quantityOrdered: integer('quantity_ordered').notNull(),
  quantityReceived: integer('quantity_received').notNull().default(0),
  unitCostMinor: money('unit_cost_minor').notNull(),
});

export const purchaseOrderReceipts = pgTable('purchase_order_receipts', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  purchaseOrderId: uuid('purchase_order_id').notNull(),
  inventoryOperationId: uuid('inventory_operation_id').notNull(),
  note: text('note'),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
});

export const purchaseOrderReceiptLines = pgTable('purchase_order_receipt_lines', {
  tenantId: uuid('tenant_id').notNull(),
  receiptId: uuid('receipt_id').notNull(),
  lineId: uuid('line_id').notNull(),
  quantity: integer('quantity').notNull(),
});

export const platformModules = pgTable('platform_modules', {
  moduleId: text('module_id').primaryKey(),
  available: boolean('available').notNull().default(true),
  monthlyPriceMinor: money('monthly_price_minor'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
});

export const platformAudit = pgTable('platform_audit', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  actorUserId: uuid('actor_user_id'),
  action: text('action').notNull(),
  tenantId: uuid('tenant_id'),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
});

export const MERCHANT_MODES = ['off', 'platform', 'own', 'helcim'] as const;
export type MerchantMode = (typeof MERCHANT_MODES)[number];

export const merchantAccounts = pgTable('merchant_accounts', {
  tenantId: uuid('tenant_id').primaryKey(),
  mode: text('mode', { enum: MERCHANT_MODES }).notNull().default('off'),
  connectAccountId: text('connect_account_id'),
  ownAccountId: text('own_account_id'),
  /** Sealed with SECRETS_KEY. */
  ownSecretKey: text('own_secret_key'),
  ownWebhookSecret: text('own_webhook_secret'),
  chargesEnabled: boolean('charges_enabled').notNull().default(false),
  payoutsEnabled: boolean('payouts_enabled').notNull().default(false),
  detailsSubmitted: boolean('details_submitted').notNull().default(false),
  requirementsDue: jsonb('requirements_due').$type<string[]>().notNull().default([]),
  disabledReason: text('disabled_reason'),
  businessName: text('business_name'),
  livemode: boolean('livemode'),
  statusSyncedAt: timestamp('status_synced_at', { withTimezone: true }),
  /** Helcim: the account's API token and webhook verifier token, sealed with SECRETS_KEY. */
  helcimApiToken: text('helcim_api_token'),
  helcimVerifierToken: text('helcim_verifier_token'),
  helcimSignupAt: timestamp('helcim_signup_at', { withTimezone: true }),
  updatedBy: uuid('updated_by'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A Helcim card reader, paired by the code it shows in Pairing mode. */
export const cardReaders = pgTable('card_readers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  deviceId: uuid('device_id'),
  createdAt: createdAt(),
});

/** Interac debit refunds on a Helcim reader: the money goes back first, then a sale refund uses it. */
export const cardReaderRefunds = pgTable('card_reader_refunds', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  saleId: uuid('sale_id').notNull(),
  paymentId: uuid('payment_id').notNull(),
  amountMinor: money('amount_minor').notNull(),
  readerCode: text('reader_code').notNull(),
  originalTransactionId: bigint('original_transaction_id', { mode: 'number' }).notNull(),
  cardNumber: text('card_number'),
  status: text('status', { enum: ['pending', 'succeeded', 'failed'] })
    .notNull()
    .default('pending'),
  error: text('error'),
  providerRef: text('provider_ref'),
  refundId: uuid('refund_id'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const platformPlans = pgTable('platform_plans', {
  planId: text('plan_id').primaryKey(),
  baseMinor: money('base_minor'),
  extraLocationMinor: money('extra_location_minor'),
  registersPerLocation: integer('registers_per_location'),
  websiteMaintenanceMinor: money('website_maintenance_minor'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
});

export const platformWebsiteAddons = pgTable('platform_website_addons', {
  addonId: text('addon_id').primaryKey(),
  setupMinor: money('setup_minor'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
});

// Public API (migration 0022): keys for other apps, the change feed and webhooks.
export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  hint: text('hint').notNull(),
  secretHash: text('secret_hash').notNull(),
  permissions: text('permissions').array().notNull(),
  readOnly: boolean('read_only').notNull().default(false),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const apiEvents = pgTable('api_events', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: uuid('tenant_id').notNull(),
  type: text('type').notNull(),
  data: jsonb('data').$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
});

export const webhookEndpoints = pgTable('webhook_endpoints', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  url: text('url').notNull(),
  description: text('description'),
  events: text('events').array().notNull(),
  secret: text('secret').notNull(),
  active: boolean('active').notNull().default(true),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: uuid('tenant_id').notNull(),
  endpointId: uuid('endpoint_id').notNull(),
  eventId: bigint('event_id', { mode: 'number' }),
  type: text('type').notNull(),
  body: jsonb('body').$type<Record<string, unknown>>().notNull(),
  status: text('status', { enum: ['pending', 'delivered', 'failed'] })
    .notNull()
    .default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  responseStatus: integer('response_status'),
  lastError: text('last_error'),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  createdAt: createdAt(),
});

// Printers (migration 0025): receipt and tag printers per location, assigned to a register.
export const PRINTER_KINDS = ['receipt', 'tag'] as const;
export const PRINTER_CONNECTIONS = ['usb', 'network_share', 'ip'] as const;
export const PRINTER_LANGUAGES = ['escpos', 'star', 'zpl', 'epl', 'tspl', 'system'] as const;

export const printers = pgTable('printers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind', { enum: PRINTER_KINDS }).notNull(),
  connection: text('connection', { enum: PRINTER_CONNECTIONS }).notNull(),
  address: text('address'),
  port: integer('port'),
  language: text('language', { enum: PRINTER_LANGUAGES }).notNull(),
  paper: text('paper'),
  registerId: uuid('register_id'),
  status: text('status', { enum: ['active', 'archived'] })
    .notNull()
    .default('active'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Barcode scanners (migration 0026), attached to any device.
export const SCANNER_CONNECTIONS = ['usb', 'bluetooth', 'serial'] as const;

export const scanners = pgTable('scanners', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  name: text('name').notNull(),
  brand: text('brand'),
  model: text('model'),
  connection: text('connection', { enum: SCANNER_CONNECTIONS }).notNull(),
  deviceId: uuid('device_id'),
  status: text('status', { enum: ['active', 'archived'] })
    .notNull()
    .default('active'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Import & export center (migration 0027).
export const IMPORT_KINDS = ['products', 'customers', 'suppliers', 'gift_cards', 'loyalty', 'sales'] as const;
export const IMPORT_SOURCES = ['qbpos', 'ample', 'other'] as const;

export const importBatches = pgTable('import_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  kind: text('kind', { enum: IMPORT_KINDS }).notNull(),
  source: text('source', { enum: IMPORT_SOURCES }).notNull(),
  fileName: text('file_name').notNull(),
  locationId: uuid('location_id'),
  status: text('status', { enum: ['preview', 'running', 'committed', 'undone'] })
    .notNull()
    .default('preview'),
  headers: text('headers').array().notNull(),
  rows: jsonb('rows').$type<string[][] | null>(),
  mapping: jsonb('mapping').$type<Record<string, string | null>>().notNull(),
  stats: jsonb('stats').$type<Record<string, number | string[]>>().notNull().default({}),
  operationId: uuid('operation_id'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
  committedAt: timestamp('committed_at', { withTimezone: true }),
  undoneAt: timestamp('undone_at', { withTimezone: true }),
  // A run in the background: when it started, why it last failed, and the rows it couldn't import.
  startedAt: timestamp('started_at', { withTimezone: true }),
  // Touched while the run is alive; a run that stops touching it was cut off.
  heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
  error: text('error'),
  failures: jsonb('failures').$type<{ line: number; error: string }[] | null>(),
});

export const importBatchItems = pgTable('import_batch_items', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: uuid('tenant_id').notNull(),
  batchId: uuid('batch_id').notNull(),
  entityType: text('entity_type', {
    enum: [
      'product',
      'variant',
      'barcode',
      'customer',
      'supplier',
      'gift_card',
      'loyalty',
      'customer_account',
      'variant_price',
      'supplier_product',
      'reorder_point',
    ],
  }).notNull(),
  entityId: text('entity_id').notNull(),
  action: text('action', { enum: ['created', 'updated'] }).notNull(),
  before: jsonb('before').$type<Record<string, unknown> | null>(),
});

// Sales from before Ample POS (migration 0028), for reports and customer history.
export const salesHistory = pgTable('sales_history', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: uuid('tenant_id').notNull(),
  batchId: uuid('batch_id').notNull(),
  locationId: uuid('location_id').notNull(),
  soldOn: date('sold_on', { mode: 'string' }).notNull(),
  receipt: text('receipt'),
  customerId: uuid('customer_id'),
  variantId: uuid('variant_id'),
  sku: text('sku'),
  description: text('description').notNull(),
  quantity: integer('quantity').notNull(),
  totalMinor: bigint('total_minor', { mode: 'number' }).notNull(),
  taxMinor: bigint('tax_minor', { mode: 'number' }).notNull().default(0),
  /** Who rang it up and how it was paid ("Cash, Visa"), as the previous system had them (migration 0044). */
  cashier: text('cashier'),
  paidWith: text('paid_with'),
  createdAt: createdAt(),
});

// A platform admin viewing a business read-only, as its owner (migration 0029).
export const platformSupportSessions = pgTable('platform_support_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  adminUserId: uuid('admin_user_id').notNull(),
  reason: text('reason').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
});

// The owner's sign-off on a migration's reconciliation report (migration 0031).
export const migrationSignoffs = pgTable('migration_signoffs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  signedBy: uuid('signed_by').notNull(),
  signedAt: timestamp('signed_at', { withTimezone: true }).notNull().defaultNow(),
  note: text('note'),
  report: jsonb('report').$type<Record<string, unknown>>().notNull(),
});

// Pairing codes for the Migration Assistant (migration 0032).
export const assistantPairings = pgTable('assistant_pairings', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  codeHash: text('code_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  apiKeyId: uuid('api_key_id'),
  computer: text('computer'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// QuickBooks POS data (migration 0033) -----------------------------------------------------

export const CUSTOMER_ACCOUNTS = ['store_credit', 'charge'] as const;
export type CustomerAccount = (typeof CUSTOMER_ACCOUNTS)[number];

/** Store credit (owed to the customer) and charge account (owed by the customer), as ledgers. */
export const customerAccountEntries = pgTable('customer_account_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  customerId: uuid('customer_id').notNull(),
  account: text('account', { enum: CUSTOMER_ACCOUNTS }).notNull(),
  /** adjust: by hand or import. sale: used to pay. refund: given back. payment: paid on account. */
  kind: text('kind', { enum: ['adjust', 'sale', 'refund', 'payment'] }).notNull(),
  amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
  saleId: uuid('sale_id'),
  paymentId: uuid('payment_id'),
  refundId: uuid('refund_id'),
  note: text('note'),
  createdBy: uuid('created_by'),
  createdAt: createdAt(),
});

/** Names for price levels 2-5 (level 1 is the regular price). */
export const priceLevels = pgTable('price_levels', {
  tenantId: uuid('tenant_id').notNull(),
  level: smallint('level').notNull(),
  name: text('name').notNull(),
});

export const variantPrices = pgTable('variant_prices', {
  tenantId: uuid('tenant_id').notNull(),
  variantId: uuid('variant_id').notNull(),
  level: smallint('level').notNull(),
  priceMinor: bigint('price_minor', { mode: 'number' }).notNull(),
});

export const supplierProducts = pgTable('supplier_products', {
  tenantId: uuid('tenant_id').notNull(),
  supplierId: uuid('supplier_id').notNull(),
  variantId: uuid('variant_id').notNull(),
  supplierSku: text('supplier_sku'),
  costMinor: bigint('cost_minor', { mode: 'number' }),
  isPrimary: boolean('is_primary').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const reorderPoints = pgTable('reorder_points', {
  tenantId: uuid('tenant_id').notNull(),
  locationId: uuid('location_id').notNull(),
  variantId: uuid('variant_id').notNull(),
  reorderPoint: integer('reorder_point').notNull(),
  reorderQuantity: integer('reorder_quantity'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
