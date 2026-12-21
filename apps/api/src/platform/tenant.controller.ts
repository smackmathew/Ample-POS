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

/** Setting the business up: who it is, where it sells and what tax it charges, its plan, and bringing its data in. Listed last. */
const BUSINESS_NAV = [
  { label: 'Business details', path: '/business', permission: 'tenant.manage' },
  { label: 'Locations & taxes', path: '/locations' },
  { label: 'Billing', path: '/billing', permission: 'billing.manage' },
  { label: 'Import & export', path: '/import', permission: 'data.manage' },
];

/** Everything else that isn't part of a tool yet, gathered here until each finds its place. */
const MISC_NAV = [
  { label: 'Tools', path: '/tools', permission: 'modules.manage' },
  { label: 'Devices', path: '/devices', permission: 'devices.manage' },
  { label: 'Team', path: '/team', permission: 'members.read' },
  { label: 'Roles', path: '/roles', permission: 'roles.manage' },
  { label: 'Audit log', path: '/audit', permission: 'audit.read' },
  { label: 'API & webhooks', path: '/developers', permission: 'api.manage' },
];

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

  /** Navigation for the admin hub: platform pages plus enabled modules, filtered by permission. */
  @Get('navigation')
  async navigation() {
    const { permissions } = currentTenant();
    const enabled = await enabledModuleIds(this.db);
    const visible = (item: { permission?: string }) => !item.permission || hasPermission(permissions, item.permission);
    return {
      sections: [
        ...MODULES.filter((m) => enabled.has(m.id)).map((m) => ({ title: m.name, moduleId: m.id, items: m.nav.filter(visible) })),
        { title: 'Misc', items: MISC_NAV.filter(visible) },
        { title: 'Business', items: BUSINESS_NAV.filter(visible) },
      ].filter((s) => s.items.length > 0),
    };
  }
}
