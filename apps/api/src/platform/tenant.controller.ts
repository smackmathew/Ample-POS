import { Body, Controller, Get, Patch } from '@nestjs/common';
import { schema } from '@pos/db';
import { hasPermission, MODULES } from '@pos/modules';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { Db } from '../core/database';
import { RequireModule, RequirePermission } from '../core/decorators';
import { Events } from '../core/events';
import { currentTenant } from '../core/request-context';
import { ZodPipe } from '../core/zod';
import { standing } from '../billing/standing';
import { enabledModuleIds } from './modules.controller';

const updateTenantBody = z.object({ name: z.string().trim().min(1).max(100) });
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);
const receiptSettingsBody = z.object({ footer: optionalText(300), phone: optionalText(40), website: optionalText(200) });

/**
 * The sidebar, grouped by job rather than by tool: the cashier's work first, then the back office, the team's hours and tasks, Misc, and Settings last.
 * A tool's pages appear only while it is turned on, wherever they sit. A tool page not placed here lands in Misc, which is hidden while empty.
 */
const NAV_GROUPS = ['Checkout', 'Products', 'Inventory', 'Customers', 'Payments & cash', 'Reports', 'Team', 'Misc', 'Settings'] as const;
type NavGroup = (typeof NAV_GROUPS)[number];

/** Where each tool page goes, by path. */
const TOOL_PAGE_GROUP: Record<string, NavGroup> = {
  '/sales': 'Checkout',
  '/catalog': 'Products',
  '/inventory': 'Inventory',
  '/inventory/counts': 'Inventory',
  '/purchasing': 'Inventory',
  '/purchasing/suppliers': 'Inventory',
  '/customers': 'Customers',
  '/loyalty': 'Customers',
  '/gift-cards': 'Customers',
  '/registers': 'Payments & cash',
  '/payments': 'Payments & cash',
  '/reports': 'Reports',
  '/clock': 'Team',
  '/timecards': 'Team',
  '/schedule': 'Team',
  '/tasks': 'Team',
  '/tasks/manage': 'Team',
  '/receipts': 'Settings',
  '/sync': 'Settings',
};

/** Pages that are part of every business, not of a tool. */
const BUSINESS_PAGES: { group: NavGroup; label: string; path: string; permission?: string }[] = [
  { group: 'Settings', label: 'Tools', path: '/tools', permission: 'modules.manage' },
  { group: 'Settings', label: 'Devices', path: '/devices', permission: 'devices.manage' },
  { group: 'Settings', label: 'API & webhooks', path: '/developers', permission: 'api.manage' },
  { group: 'Settings', label: 'Business details', path: '/business', permission: 'tenant.manage' },
  { group: 'Settings', label: 'Locations & taxes', path: '/locations' },
  { group: 'Team', label: 'Team', path: '/team', permission: 'members.read' },
  { group: 'Team', label: 'Roles', path: '/roles', permission: 'roles.manage' },
  { group: 'Settings', label: 'Billing', path: '/billing', permission: 'billing.manage' },
  { group: 'Settings', label: 'Import & export', path: '/import', permission: 'data.manage' },
  { group: 'Team', label: 'Audit log', path: '/audit', permission: 'audit.read' },
];

/** Page order within a group, where it matters; pages not listed keep their order after these. */
const GROUP_ORDER: Partial<Record<NavGroup, string[]>> = {
  // The people and what they may do first, then their hours and tasks, then the record of what they did.
  Team: ['/team', '/roles', '/clock', '/timecards', '/schedule', '/tasks', '/tasks/manage', '/audit'],
  // The business's own setup first, then tool settings, then billing and data.
  Settings: ['/business', '/locations', '/tools', '/receipts', '/devices', '/sync', '/billing', '/import', '/developers'],
};

@Controller()
export class TenantController {
  constructor(
    private readonly db: Db,
    private readonly events: Events,
  ) {}

  @Get('tenant')
  async current() {
    const membership = currentTenant();
    const [tenant] = await this.db.tx.select().from(schema.tenants);
    const [billing] = await this.db.tx.select().from(schema.tenantBilling);
    return {
      tenant,
      membership: {
        id: membership.membershipId,
        role: { id: membership.roleId, key: membership.roleKey },
        permissions: membership.permissions,
      },
      enabledModules: [...(await enabledModuleIds(this.db))],
      // Ample POS staff viewing read-only (the support view), and until when.
      support: membership.supportSessionId
        ? ((
            await this.db.tx
              .select({ expiresAt: schema.platformSupportSessions.expiresAt, reason: schema.platformSupportSessions.reason })
              .from(schema.platformSupportSessions)
              .where(eq(schema.platformSupportSessions.id, membership.supportSessionId))
          )[0] ?? null)
        : null,
      // Every member sees whether paid tools are read-only; only billing.manage sees the details.
      billing: billing
        ? {
            standing: standing(billing),
            trialEndsAt: billing.trialEndsAt,
            cancelAtPeriodEnd: billing.cancelAtPeriodEnd,
            currentPeriodEnd: billing.currentPeriodEnd,
          }
        : null,
    };
  }

  @RequirePermission('tenant.manage')
  @Patch('tenant')
  async update(@Body(new ZodPipe(updateTenantBody)) body: z.infer<typeof updateTenantBody>) {
    const { tenantId } = currentTenant();
    const [tenant] = await this.db.tx.update(schema.tenants).set({ name: body.name }).where(eq(schema.tenants.id, tenantId)).returning();
    await this.events.record('tenant.updated', { type: 'tenant', id: tenantId }, { name: body.name });
    return tenant;
  }

  /** What every receipt prints under the business name and at the bottom. */
  @RequireModule('pos')
  @RequirePermission('pos.receipts.manage')
  @Patch('tenant/receipt-settings')
  async updateReceiptSettings(@Body(new ZodPipe(receiptSettingsBody)) body: z.infer<typeof receiptSettingsBody>) {
    const { tenantId } = currentTenant();
    const settings = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
    await this.db.tx.update(schema.tenants).set({ receiptSettings: settings }).where(eq(schema.tenants.id, tenantId));
    await this.events.audit('tenant.receipt_settings_updated', { type: 'tenant', id: tenantId }, settings);
    return settings;
  }

  /** Navigation for the admin hub: pages of enabled tools and of the business, grouped by job and filtered by permission. */
  @Get('navigation')
  async navigation() {
    const { permissions } = currentTenant();
    const enabled = await enabledModuleIds(this.db);
    const visible = (item: { permission?: string }) => !item.permission || hasPermission(permissions, item.permission);
    type Item = { label: string; path: string; moduleId?: string };
    const groups = new Map<NavGroup, Item[]>(NAV_GROUPS.map((g) => [g, []]));
    for (const m of MODULES) {
      if (!enabled.has(m.id)) continue;
      for (const item of m.nav.filter(visible)) {
        groups.get(TOOL_PAGE_GROUP[item.path] ?? 'Misc')!.push({ label: item.label, path: item.path, moduleId: m.id });
      }
    }
    for (const { group, label, path, permission } of BUSINESS_PAGES) {
      if (visible({ permission })) groups.get(group)!.push({ label, path });
    }
    for (const [group, order] of Object.entries(GROUP_ORDER) as [NavGroup, string[]][]) {
      const rank = (path: string) => (order.includes(path) ? order.indexOf(path) : order.length);
      groups.get(group)!.sort((a, b) => rank(a.path) - rank(b.path));
    }
    return {
      sections: NAV_GROUPS.map((title) => ({ title, items: groups.get(title)! })).filter((s) => s.items.length > 0),
    };
  }
}
