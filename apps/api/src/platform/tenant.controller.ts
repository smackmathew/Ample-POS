import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Patch, Put, Res, StreamableFile } from '@nestjs/common';
import { schema } from '@pos/db';
import { hasPermission, MODULES } from '@pos/modules';
import { eq } from 'drizzle-orm';
import type { Response } from 'express';
import { z } from 'zod';
import { Db } from '../core/database';
import { RequireModule, RequirePermission } from '../core/decorators';
import { Events } from '../core/events';
import { currentTenant, currentUserId } from '../core/request-context';
import { ZodPipe } from '../core/zod';
import { standing } from '../billing/standing';
import { prepareReceiptLogo } from '../sales/receipt-logo';
import { layoutText, RECEIPT_BLOCK_TYPES, resolveReceiptLayout } from '@pos/receipts';
import { enabledModuleIds } from './modules.controller';

/** Logos are capped at 1 MB; base64 adds a third, so the text may be up to about 1.4 MB. */
export const LOGO_MAX_BYTES = 1024 * 1024;
const logoBody = z.object({ data: z.string().min(1).max(Math.ceil((LOGO_MAX_BYTES * 4) / 3) + 4) });

/** The image type, read from the file's own first bytes (never from its name or a declared type). */
export function sniffLogoType(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const updateTenantBody = z.object({ name: z.string().trim().min(1).max(100) });
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);
const receiptBlock = z.object({
  id: z.string().trim().min(1).max(40),
  type: z.enum(RECEIPT_BLOCK_TYPES),
  hidden: z.boolean().optional(),
  text: z.string().max(300).optional(),
  labels: z.record(z.string().max(20), z.string().max(40)).optional(),
});
/** The receipt layout from the Receipts page; the older phone / website / message fields still work alone. */
const receiptSettingsBody = z.object({
  layout: z.array(receiptBlock).max(40).optional(),
  footer: optionalText(300),
  phone: optionalText(40),
  website: optionalText(200),
});

/**
 * The sidebar, grouped by job rather than by tool: the cashier's work first, then the back office, the team's hours and tasks, Misc, and Settings last.
 * A tool's pages appear only while it is turned on, wherever they sit. A tool page not placed here lands in Misc, which is hidden while empty.
 */
const NAV_GROUPS = ['Point of Sale', 'Inventory', 'Customers', 'End of Day', 'Reports', 'Team', 'Misc', 'Settings'] as const;
type NavGroup = (typeof NAV_GROUPS)[number];

/** Where each tool page goes, by path. */
const TOOL_PAGE_GROUP: Record<string, NavGroup> = {
  '/sales': 'Point of Sale',
  '/sales-history': 'Point of Sale',
  '/catalog': 'Inventory',
  '/inventory': 'Inventory',
  '/inventory/counts': 'Inventory',
  '/purchasing': 'Inventory',
  '/purchasing/suppliers': 'Inventory',
  '/customers': 'Customers',
  '/loyalty': 'Customers',
  '/gift-cards': 'Customers',
  // Closing out the day: the register shifts and their cash counts. Pages added here should need
  // pos.register.manage ("Open, close and reconcile registers") like Registers does.
  '/registers': 'End of Day',
  '/payments': 'Settings',
  '/reports': 'Reports',
  '/clock': 'Team',
  '/timecards': 'Team',
  '/schedule': 'Team',
  '/tasks': 'Team',
  '/receipts': 'Point of Sale',
  '/sync': 'Settings',
};

/** Pages that are part of every business, not of a tool. */
const BUSINESS_PAGES: { group: NavGroup; label: string; path: string; permission?: string; alsoActive?: string[] }[] = [
  { group: 'Settings', label: 'Modules', path: '/tools', permission: 'modules.manage' },
  { group: 'Settings', label: 'Devices', path: '/devices', permission: 'devices.manage' },
  { group: 'Settings', label: 'API & webhooks', path: '/developers', permission: 'api.manage' },
  // Everyone may look; only tenant.manage and locations.manage may change things. Locations & taxes is its second tab.
  { group: 'Settings', label: 'Business details', path: '/business', alsoActive: ['/locations'] },
  { group: 'Team', label: 'Team', path: '/team', permission: 'members.read' },
  { group: 'Team', label: 'Roles', path: '/roles', permission: 'roles.manage' },
  { group: 'Settings', label: 'Billing', path: '/billing', permission: 'billing.manage' },
  { group: 'Settings', label: 'Import & export', path: '/import', permission: 'data.manage' },
  { group: 'Settings', label: 'Audit log', path: '/audit', permission: 'audit.read' },
];

/** Page order within a group, where it matters; pages not listed keep their order after these. */
const GROUP_ORDER: Partial<Record<NavGroup, string[]>> = {
  // The people and what they may do first, then their hours and tasks.
  Team: ['/team', '/roles', '/clock', '/timecards', '/schedule', '/tasks'],
  // The business's own setup first, then tool settings, then billing and data, then the record of who did what.
  Settings: ['/business', '/tools', '/devices', '/payments', '/sync', '/billing', '/import', '/developers', '/audit'],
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
    const [logo] = await this.db.tx.select({ updatedAt: schema.tenantLogos.updatedAt }).from(schema.tenantLogos);
    return {
      tenant,
      // When the logo last changed, so pages can show it and refresh their copy; null without one.
      logoUpdatedAt: logo?.updatedAt ?? null,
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

  /** The business's logo, for its members only. */
  @Get('tenant/logo')
  async logo(@Res({ passthrough: true }) res: Response) {
    const [logo] = await this.db.tx.select().from(schema.tenantLogos);
    if (!logo) throw new NotFoundException('This business has no logo');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    return new StreamableFile(Buffer.from(logo.bytes), { type: logo.contentType, length: logo.bytes.length });
  }

  /** Sets the logo from a base64 PNG, JPEG or WebP of at most 1 MB. */
  @RequirePermission('tenant.manage')
  @Put('tenant/logo')
  async setLogo(@Body(new ZodPipe(logoBody)) body: z.infer<typeof logoBody>) {
    const { tenantId } = currentTenant();
    const text = body.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new BadRequestException('The logo didn’t upload properly. Try again.');
    const bytes = Buffer.from(text, 'base64');
    if (bytes.length > LOGO_MAX_BYTES) throw new BadRequestException('The logo must be 1 MB or smaller');
    const contentType = sniffLogoType(bytes);
    if (!contentType) throw new BadRequestException('The logo must be a PNG, JPEG or WebP image');
    // It must also open as an image, since receipts print it.
    await prepareReceiptLogo(bytes).catch(() => {
      throw new BadRequestException('That image couldn’t be read. Try saving it again as a PNG or JPEG.');
    });
    const row = { tenantId, contentType, bytes, updatedBy: currentUserId(), updatedAt: new Date() };
    const [saved] = await this.db.tx
      .insert(schema.tenantLogos)
      .values(row)
      .onConflictDoUpdate({ target: schema.tenantLogos.tenantId, set: { contentType, bytes, updatedBy: row.updatedBy, updatedAt: row.updatedAt } })
      .returning({ updatedAt: schema.tenantLogos.updatedAt });
    await this.events.audit('tenant.logo_updated', { type: 'tenant', id: tenantId }, { contentType, bytes: bytes.length });
    return { contentType, bytes: bytes.length, updatedAt: saved!.updatedAt };
  }

  @RequirePermission('tenant.manage')
  @Delete('tenant/logo')
  @HttpCode(204)
  async removeLogo() {
    const { tenantId } = currentTenant();
    const removed = await this.db.tx.delete(schema.tenantLogos).where(eq(schema.tenantLogos.tenantId, tenantId)).returning({ tenantId: schema.tenantLogos.tenantId });
    if (removed.length) await this.events.audit('tenant.logo_removed', { type: 'tenant', id: tenantId });
  }

  /** What every receipt prints under the business name and at the bottom. */
  @RequireModule('pos')
  @RequirePermission('pos.receipts.manage')
  @Patch('tenant/receipt-settings')
  async updateReceiptSettings(@Body(new ZodPipe(receiptSettingsBody)) body: z.infer<typeof receiptSettingsBody>) {
    const { tenantId } = currentTenant();
    const [current] = await this.db.tx.select({ settings: schema.tenants.receiptSettings }).from(schema.tenants);
    let layout = resolveReceiptLayout(body.layout ? { layout: body.layout } : current?.settings);
    if (!body.layout) {
      // The older fields alone set those blocks' words.
      const words = { phone: body.phone, website: body.website, message: body.footer } as const;
      layout = layout.map((b) => (b.type in words ? { ...b, text: words[b.type as keyof typeof words] || undefined } : b));
      layout = resolveReceiptLayout({ layout });
    }
    const derived = { phone: layoutText(layout, 'phone'), website: layoutText(layout, 'website'), footer: layoutText(layout, 'message') };
    const settings = { layout, ...Object.fromEntries(Object.entries(derived).filter(([, v]) => v)) };
    await this.db.tx.update(schema.tenants).set({ receiptSettings: settings }).where(eq(schema.tenants.id, tenantId));
    await this.events.audit('tenant.receipt_settings_updated', { type: 'tenant', id: tenantId }, settings);
    return settings;
  }

  /** Navigation for the admin hub: pages of enabled tools and of the business, grouped by job and filtered by permission. */
  @Get('navigation')
  async navigation() {
    const { permissions } = currentTenant();
    const enabled = await enabledModuleIds(this.db);
    const visible = (item: { permission?: string; anyOf?: readonly string[] }) =>
      (!item.permission || hasPermission(permissions, item.permission)) && (!item.anyOf || item.anyOf.some((p) => hasPermission(permissions, p)));
    type Item = { label: string; path: string; moduleId?: string; alsoActive?: string[] };
    const groups = new Map<NavGroup, Item[]>(NAV_GROUPS.map((g) => [g, []]));
    for (const m of MODULES) {
      if (!enabled.has(m.id)) continue;
      for (const item of m.nav.filter(visible)) {
        groups.get(TOOL_PAGE_GROUP[item.path] ?? 'Misc')!.push({ label: item.label, path: item.path, moduleId: m.id });
      }
    }
    for (const { group, label, path, permission, alsoActive } of BUSINESS_PAGES) {
      if (visible({ permission })) groups.get(group)!.push({ label, path, ...(alsoActive ? { alsoActive } : {}) });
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
