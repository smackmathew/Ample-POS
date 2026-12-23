import type { PermissionDefinition } from './permissions';

export const MODULE_IDS = [
  'catalog',
  'inventory',
  'pos',
  'time-clock',
  'scheduling',
  'tasks',
  'ecommerce-sync',
  'reporting',
  'customers',
  'loyalty',
  'gift-cards',
  'purchasing',
] as const;

export type ModuleId = (typeof MODULE_IDS)[number];

export interface NavItem {
  label: string;
  /** Path relative to the business root in the admin hub, e.g. "/inventory". */
  path: string;
  /** Hide the item from members who lack this permission. */
  permission?: string;
  /** Or: show the item to members with any one of these. */
  anyOf?: readonly string[];
}

export interface ModuleDefinition {
  id: ModuleId;
  name: string;
  description: string;
  version: string;
  /** Modules that must be enabled before this one can be. */
  dependsOn: readonly ModuleId[];
  permissions: readonly PermissionDefinition[];
  nav: readonly NavItem[];
  /** Build phase that ships the module's functionality; the entitlement exists before then. */
  phase: number;
  /** Monthly price per active location, in US cents. 0 means included with every plan. */
  monthlyPriceMinor: number;
}

export const MODULES: readonly ModuleDefinition[] = [
  {
    id: 'catalog',
    name: 'Product catalog',
    description: 'Products, variants, barcodes and pricing.',
    version: '0.1.0',
    dependsOn: [],
    permissions: [
      { key: 'catalog.read', description: 'View products' },
      { key: 'catalog.manage', description: 'Create and edit products and prices' },
    ],
    nav: [{ label: 'Products', path: '/catalog', permission: 'catalog.read' }],
    phase: 2,
    monthlyPriceMinor: 0,
  },
  {
    id: 'inventory',
    name: 'Inventory',
    description: 'Stock movements, transfers and mobile count sessions.',
    version: '0.1.0',
    dependsOn: ['catalog'],
    permissions: [
      { key: 'inventory.read', description: 'View stock levels and movements' },
      { key: 'inventory.adjust', description: 'Receive, transfer and adjust stock' },
      { key: 'inventory.count', description: 'Record counts' },
      { key: 'inventory.count.approve', description: 'Approve count adjustments' },
    ],
    nav: [
      { label: 'Stock levels', path: '/inventory', permission: 'inventory.read' },
      { label: 'Counts', path: '/inventory/counts', permission: 'inventory.count' },
    ],
    phase: 2,
    monthlyPriceMinor: 499,
  },
  {
    id: 'pos',
    name: 'Point of sale',
    description: 'Checkout, card payments, refunds and register sessions.',
    version: '0.1.0',
    dependsOn: ['catalog'],
    permissions: [
      { key: 'pos.sell', description: 'Ring up sales' },
      { key: 'pos.refund', description: 'Issue refunds' },
      { key: 'pos.discount', description: 'Apply manual discounts' },
      { key: 'pos.register.manage', description: 'Open, close and reconcile registers' },
      { key: 'pos.receipts.manage', description: 'Change what receipts show' },
      { key: 'pos.history.read', description: 'View every past sale, including sales imported from another system' },
      { key: 'pos.payments.manage', description: 'Set up how the business takes card payments' },
    ],
    nav: [
      { label: 'Sales', path: '/sales', permission: 'pos.sell' },
      { label: 'Sales history', path: '/sales-history', permission: 'pos.history.read' },
      { label: 'Registers', path: '/registers', permission: 'pos.register.manage' },
      { label: 'Receipts', path: '/receipts', permission: 'pos.receipts.manage' },
      { label: 'Card payments', path: '/payments', permission: 'pos.payments.manage' },
    ],
    phase: 4,
    monthlyPriceMinor: 0,
  },
  {
    id: 'time-clock',
    name: 'Time clock',
    description: 'Clock-in, clock-out, breaks and timecard approval.',
    version: '0.1.0',
    dependsOn: [],
    permissions: [
      { key: 'timeclock.punch', description: 'Clock in and out' },
      { key: 'timeclock.manage', description: 'Edit and approve timecards' },
    ],
    nav: [
      { label: 'Clock in / out', path: '/clock', permission: 'timeclock.punch' },
      { label: 'Timecards', path: '/timecards', permission: 'timeclock.manage' },
    ],
    phase: 6,
    monthlyPriceMinor: 499,
  },
  {
    id: 'scheduling',
    name: 'Scheduling',
    description: 'Shifts, availability and shift assignment.',
    version: '0.1.0',
    dependsOn: [],
    permissions: [
      { key: 'scheduling.read', description: 'View the schedule' },
      { key: 'scheduling.manage', description: 'Build and publish schedules' },
    ],
    nav: [{ label: 'Schedule', path: '/schedule', permission: 'scheduling.read' }],
    phase: 6,
    monthlyPriceMinor: 499,
  },
  {
    id: 'tasks',
    name: 'Tasks',
    description: 'Checklists, assignments and completion records.',
    version: '0.1.0',
    dependsOn: [],
    permissions: [
      { key: 'tasks.complete', description: 'Complete assigned tasks' },
      { key: 'tasks.manage', description: 'Create and assign tasks' },
    ],
    nav: [
      // One entry: the Today tab for ticking tasks off, the Checklists tab for building them.
      { label: 'Tasks', path: '/tasks', anyOf: ['tasks.complete', 'tasks.manage'] },
    ],
    phase: 6,
    monthlyPriceMinor: 499,
  },
  {
    id: 'ecommerce-sync',
    name: 'Website sync',
    description: 'Keep products and stock in sync with your online store.',
    version: '0.1.0',
    dependsOn: ['catalog'],
    permissions: [{ key: 'sync.manage', description: 'Connect stores and resolve sync issues' }],
    nav: [{ label: 'Website sync', path: '/sync', permission: 'sync.manage' }],
    phase: 5,
    monthlyPriceMinor: 0,
  },
  {
    id: 'reporting',
    name: 'Reporting',
    description: 'Sales, inventory and labor reports across the modules you use.',
    version: '0.1.0',
    dependsOn: [],
    permissions: [{ key: 'reports.read', description: 'View reports' }],
    nav: [{ label: 'Reports', path: '/reports', permission: 'reports.read' }],
    phase: 6,
    monthlyPriceMinor: 0,
  },
  {
    id: 'customers',
    name: 'Customers',
    description: 'Customer profiles, purchase history and receipts by email.',
    version: '0.1.0',
    dependsOn: ['pos'],
    permissions: [
      { key: 'customers.use', description: 'Look up and add customers at checkout' },
      { key: 'customers.manage', description: 'Edit and delete customers' },
    ],
    nav: [{ label: 'Customers', path: '/customers', permission: 'customers.use' }],
    phase: 8,
    monthlyPriceMinor: 0,
  },
  {
    id: 'loyalty',
    name: 'Loyalty rewards',
    description: 'Customers earn points on what they spend and redeem them for money off.',
    version: '0.1.0',
    dependsOn: ['customers'],
    permissions: [{ key: 'loyalty.manage', description: 'Set up the rewards program and adjust points' }],
    nav: [{ label: 'Loyalty', path: '/loyalty', permission: 'loyalty.manage' }],
    phase: 9,
    monthlyPriceMinor: 0,
  },
  {
    id: 'gift-cards',
    name: 'Gift cards',
    description: 'Sell gift cards at the register and take them as payment.',
    version: '0.1.0',
    dependsOn: ['pos'],
    permissions: [{ key: 'giftcards.manage', description: 'See full gift card codes, adjust balances and void cards' }],
    nav: [{ label: 'Gift cards', path: '/gift-cards', permission: 'giftcards.manage' }],
    phase: 10,
    monthlyPriceMinor: 499,
  },
  {
    id: 'purchasing',
    name: 'Purchase orders',
    description: 'Suppliers, purchase orders, and receiving deliveries into stock.',
    version: '0.1.0',
    dependsOn: ['inventory'],
    permissions: [
      { key: 'purchasing.manage', description: 'Manage suppliers and create, send and cancel purchase orders' },
      { key: 'purchasing.receive', description: 'Receive deliveries against purchase orders' },
    ],
    nav: [
      { label: 'Purchase orders', path: '/purchasing', permission: 'purchasing.receive' },
      { label: 'Suppliers', path: '/purchasing/suppliers', permission: 'purchasing.manage' },
    ],
    phase: 11,
    monthlyPriceMinor: 0,
  },
];

const byId = new Map<ModuleId, ModuleDefinition>(MODULES.map((m) => [m.id, m]));

export function isModuleId(value: string): value is ModuleId {
  return byId.has(value as ModuleId);
}

export function getModule(id: ModuleId): ModuleDefinition {
  const mod = byId.get(id);
  if (!mod) throw new Error(`Unknown module: ${id}`);
  return mod;
}

/** Dependencies of `id` that are not in `enabled`. Empty means the module can be enabled. */
export function missingDependencies(id: ModuleId, enabled: ReadonlySet<ModuleId>): ModuleId[] {
  return getModule(id).dependsOn.filter((dep) => !enabled.has(dep));
}

/** Enabled modules that depend on `id`. Empty means the module can be disabled. */
export function enabledDependents(id: ModuleId, enabled: ReadonlySet<ModuleId>): ModuleId[] {
  return MODULES.filter((m) => enabled.has(m.id) && m.dependsOn.includes(id)).map((m) => m.id);
}

/** Currency every plan price is in. */
export const BILLING_CURRENCY = 'usd';

/** Paid modules among `enabled`; included ones are free and never billed. */
export function billableModules(enabled: Iterable<ModuleId>): ModuleDefinition[] {
  const set = new Set(enabled);
  return MODULES.filter((m) => set.has(m.id) && m.monthlyPriceMinor > 0);
}
