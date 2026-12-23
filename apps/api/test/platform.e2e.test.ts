import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql, appDatabaseUrl, Client, createTestApp } from './helpers';
import postgres from 'postgres';

let app: INestApplication;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

describe('authentication', () => {
  it('serves health publicly and rejects unauthenticated requests', async () => {
    await request(app.getHttpServer()).get('/health').expect(200, { ok: true });
    await request(app.getHttpServer()).get('/me').expect(401);
    await request(app.getHttpServer()).get('/me').set('Authorization', 'Bearer not-a-jwt').expect(401);
  });

  it('requires a business id on tenant-scoped routes', async () => {
    const user = await Client.signIn(app);
    await user.get('/locations').expect(400);
  });
});

describe('creating a business', () => {
  it('makes the creator the owner and lists the business on /me', async () => {
    const owner = await Client.signIn(app);
    const tenantId = await owner.createBusiness('Corner Store');

    const me = await owner.get('/me').expect(200);
    expect(me.body.user.email).toBe(owner.email);
    expect(me.body.tenants).toEqual([expect.objectContaining({ id: tenantId, name: 'Corner Store', role: { key: 'owner', name: 'Owner' } })]);

    const current = await owner.get('/tenant').expect(200);
    expect(current.body.membership.permissions).toEqual(['*']);
    expect(current.body.enabledModules).toEqual([]);

    const roles = await owner.get('/roles').expect(200);
    expect(roles.body.map((r: { key: string }) => r.key)).toEqual(['owner', 'manager', 'staff']);
  });

  it('rejects duplicate slugs with 409', async () => {
    const owner = await Client.signIn(app);
    await owner.post('/tenants', { name: 'A', slug: 'same-slug-shop' }).expect(201);
    await owner.post('/tenants', { name: 'B', slug: 'same-slug-shop' }).expect(409);
  });
});

describe('tenant isolation', () => {
  it('blocks non-members and never leaks another business’s rows', async () => {
    const alice = await Client.signIn(app);
    const bob = await Client.signIn(app);
    const aliceTenant = await alice.createBusiness('Alice Co');
    const bobTenant = await bob.createBusiness('Bob Co');
    await alice.post('/locations', { name: 'Main St', timezone: 'America/Chicago' }).expect(201);
    await bob.post('/locations', { name: 'Harbor', timezone: 'America/New_York' }).expect(201);

    // Bob pointing at Alice's business is refused outright.
    bob.tenantId = aliceTenant;
    await bob.get('/locations').expect(403);
    await bob.post('/locations', { name: 'Sneaky', timezone: 'UTC' }).expect(403);
    bob.tenantId = bobTenant;
    const bobs = await bob.get('/locations').expect(200);
    expect(bobs.body.map((l: { name: string }) => l.name)).toEqual(['Harbor']);
  });

  it('enforces isolation in the database itself for the app role', async () => {
    const owner = await Client.signIn(app);
    const tenantId = await owner.createBusiness();
    await owner.post('/locations', { name: 'Only Mine', timezone: 'UTC' }).expect(201);

    const sql = postgres(appDatabaseUrl(), { max: 1, onnotice: () => {} });
    try {
      // No business selected: RLS hides every row.
      const none = await sql`select count(*)::int as n from locations`;
      expect(none[0]!.n).toBe(0);

      const scoped = await sql.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', ${tenantId}, true)`;
        return tx`select name from locations`;
      });
      expect(scoped.map((r) => r.name)).toEqual(['Only Mine']);

      // Writing a row for another business is rejected by the policy's check.
      await expect(
        sql.begin(async (tx) => {
          await tx`select set_config('app.tenant_id', ${tenantId}, true)`;
          await tx`insert into locations (tenant_id, name, timezone) values (gen_random_uuid(), 'x', 'UTC')`;
        }),
      ).rejects.toThrow(/row-level security/);

      // The audit log is append-only for the app.
      await expect(sql`update audit_log set action = 'tampered'`).rejects.toThrow(/permission denied/);
    } finally {
      await sql.end();
    }
  });
});

describe('modules', () => {
  it('enforces dependencies when turning tools on and off', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();

    const blocked = await owner.put('/modules/inventory', { enabled: true }).expect(409);
    expect(blocked.body.modules).toEqual(['catalog']);

    await owner.put('/modules/catalog', { enabled: true }).expect(200);
    await owner.put('/modules/inventory', { enabled: true }).expect(200);
    const dependents = await owner.put('/modules/catalog', { enabled: false }).expect(409);
    expect(dependents.body.modules).toEqual(['inventory']);

    const list = await owner.get('/modules').expect(200);
    const enabled = list.body.filter((m: { enabled: boolean }) => m.enabled).map((m: { id: string }) => m.id);
    expect(enabled.sort()).toEqual(['catalog', 'inventory']);

    await owner.put('/modules/not-a-module', { enabled: true }).expect(404);
  });

  it('builds navigation from enabled modules and the member’s permissions', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    await owner.put('/billing/website', { addon: 'simple' }).expect(200);
    for (const m of ['catalog', 'pos', 'customers', 'gift-cards', 'time-clock', 'scheduling', 'tasks', 'ecommerce-sync']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);

    const ownerNav = await owner.get('/navigation').expect(200);
    const titles = ownerNav.body.sections.map((s: { title: string }) => s.title);
    // Grouped by job, cashier work first, Settings at the bottom; empty groups (here Misc) are left out.
    expect(titles).toEqual(['Point of Sale', 'Inventory', 'Customers', 'End of Day', 'Team', 'Settings']);
    type Nav = { body: { sections: { title: string; items: { label: string; moduleId?: string }[] }[] } };
    const items = (title: string, nav: Nav) => nav.body.sections.find((s) => s.title === title)!.items.map((i) => i.label);
    expect(items('Point of Sale', ownerNav)).toEqual(['Sales', 'Sales history', 'Receipts']);
    expect(items('Inventory', ownerNav)[0]).toBe('Products');
    expect(items('Customers', ownerNav)).toEqual(['Customers', 'Gift cards']);
    expect(items('End of Day', ownerNav)).toEqual(['Registers']);
    expect(items('Team', ownerNav)).toEqual(['Team', 'Roles', 'Clock in / out', 'Timecards', 'Schedule', 'Tasks']);
    expect(items('Settings', ownerNav)).toEqual([
      'Business details',
      'Modules',
      'Devices',
      'Card payments',
      'Website sync',
      'Billing',
      'Import & export',
      'API & webhooks',
      'Audit log',
    ]);
    // Locations & taxes is a tab of Business details, so that entry stays lit there.
    const business = (ownerNav as { body: { sections: { items: { label: string; alsoActive?: string[] }[] }[] } }).body.sections
      .flatMap((s) => s.items)
      .find((i) => i.label === 'Business details')!;
    expect(business.alsoActive).toEqual(['/locations']);
    // Tool pages say which tool they belong to; the business's own pages don't.
    const all = (ownerNav as Nav).body.sections.flatMap((s) => s.items);
    expect(all.find((i) => i.label === 'Gift cards')!.moduleId).toBe('gift-cards');
    expect(all.find((i) => i.label === 'Team')!.moduleId).toBeUndefined();

    // Staff see only what their role allows.
    const staff = await owner.invite(await Client.signIn(app), 'staff');
    const staffNav = await staff.get('/navigation').expect(200);
    expect(staffNav.body.sections.map((s: { title: string }) => s.title)).toEqual(['Point of Sale', 'Inventory', 'Customers', 'Team', 'Settings']);
    expect(items('Team', staffNav)).toEqual(['Clock in / out', 'Schedule', 'Tasks']);
    // No register permission, so no End of Day group; Business details stays open to look at, as Locations was.
    expect(items('Settings', staffNav)).toEqual(['Business details']);
  });

  it('records module changes in the audit log and outbox', async () => {
    const owner = await Client.signIn(app);
    const tenantId = await owner.createBusiness();
    await owner.put('/modules/tasks', { enabled: true }).expect(200);

    const audit = await owner.get('/audit').expect(200);
    expect(audit.body.entries.map((e: { action: string }) => e.action)).toEqual(['module.enabled', 'tenant.created']);

    const sql = adminSql();
    try {
      const events = await sql`select topic, payload from outbox where tenant_id = ${tenantId}`;
      expect(events).toEqual([{ topic: 'module.enabled', payload: { moduleId: 'tasks' } }]);
    } finally {
      await sql.end();
    }
  });
});

describe('permissions and roles', () => {
  it('limits staff to what their role allows', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    const staff = await owner.invite(await Client.signIn(app), 'staff');

    await staff.get('/locations').expect(200);
    await staff.post('/locations', { name: 'Nope', timezone: 'UTC' }).expect(403);
    await staff.put('/modules/catalog', { enabled: true }).expect(403);
    await staff.get('/members').expect(403);
    await staff.get('/audit').expect(403);
  });

  it('prevents members from granting access they do not hold', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    const roleRes = await owner.post('/roles', { name: 'Shift lead', permissions: ['members.read', 'members.manage', 'pos.sell'] }).expect(201);
    expect(roleRes.body.key).toBe('custom-shift-lead');

    const lead = await owner.invite(await Client.signIn(app), 'custom-shift-lead');
    const roles = (await owner.get('/roles').expect(200)).body as { id: string; key: string }[];
    const ownerRole = roles.find((r) => r.key === 'owner')!;
    const managerRole = roles.find((r) => r.key === 'manager')!;

    const members = (await lead.get('/members').expect(200)).body as { id: string; user: { email: string } }[];
    const leadMembership = members.find((m) => m.user.email === lead.email)!;
    const ownerMembership = members.find((m) => m.user.email === owner.email)!;

    // Cannot promote themselves, invite at a higher role, or act on the owner.
    await lead.patch(`/members/${leadMembership.id}`, { roleId: ownerRole.id }).expect(403);
    await lead.patch(`/members/${leadMembership.id}`, { roleId: managerRole.id }).expect(403);
    await lead.post('/invitations', { roleId: managerRole.id }).expect(403);
    await lead.patch(`/members/${ownerMembership.id}`, { status: 'suspended' }).expect(403);

    await owner.post('/roles', { name: 'Bad', permissions: ['*'] }).expect(400);
    await owner.post('/roles', { name: 'Typo', permissions: ['pos.sel'] }).expect(400);
    await owner.patch(`/roles/${ownerRole.id}`, { name: 'Boss' }).expect(403);
  });

  it('saves the permission grid in one go, all or nothing', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    const lead = (await owner.post('/roles', { name: 'Shift lead', permissions: ['members.read', 'roles.manage'] }).expect(201)).body;
    type R = { id: string; key: string; permissions: string[] };
    const roles = async (c: Client) => (await c.get('/roles').expect(200)).body as R[];
    const [ownerRole, manager, staff] = await roles(owner);
    const grid = (list: R[]) => ({ roles: list.map((r) => ({ id: r.id, permissions: r.permissions })) });

    // Saving the grid unchanged touches nothing, owner column included.
    expect((await owner.put('/roles/permissions', grid(await roles(owner))).expect(200)).body).toEqual({ updated: 0 });

    // One save changes several roles.
    const next = (await roles(owner)).map((r) =>
      r.key === 'staff' ? { ...r, permissions: [...r.permissions, 'members.read'] } : r.key === lead.key ? { ...r, permissions: ['members.read', 'roles.manage', 'audit.read'] } : r,
    );
    expect((await owner.put('/roles/permissions', grid(next)).expect(200)).body).toEqual({ updated: 2 });
    const after = await roles(owner);
    expect(after.find((r) => r.key === 'staff')!.permissions).toContain('members.read');
    expect(after.find((r) => r.key === lead.key)!.permissions).toContain('audit.read');

    // A bad entry rolls the whole save back.
    const bad = after.map((r) => (r.key === 'staff' ? { ...r, permissions: [] } : r.key === 'manager' ? { ...r, permissions: ['pos.sel'] } : r));
    await owner.put('/roles/permissions', grid(bad)).expect(400);
    expect((await roles(owner)).find((r) => r.key === 'staff')!.permissions).toContain('members.read');
    await owner.put('/roles/permissions', { roles: [{ id: ownerRole!.id, permissions: [] }] }).expect(403);
    await owner.put('/roles/permissions', { roles: [{ id: staff!.id, permissions: [] }, { id: staff!.id, permissions: [] }] }).expect(400);

    // A member who manages roles can save the grid as long as they leave alone what they may not change.
    const member = await owner.invite(await Client.signIn(app), lead.key);
    const seen = await roles(member);
    expect((await member.put('/roles/permissions', grid(seen)).expect(200)).body).toEqual({ updated: 0 });
    const helper = (await owner.post('/roles', { name: 'Helper', permissions: ['members.read'] }).expect(201)).body;
    const giveHelperAudit = (await roles(member)).map((r) => (r.id === helper.id ? { ...r, permissions: ['audit.read', 'members.read'] } : r));
    expect((await member.put('/roles/permissions', grid(giveHelperAudit)).expect(200)).body).toEqual({ updated: 1 });
    // ...but not grant what they don't hold, or change a role holding more than they do (Staff can sell; they can't).
    await member.put('/roles/permissions', { roles: [{ id: helper.id, permissions: ['billing.manage'] }] }).expect(403);
    await member.put('/roles/permissions', { roles: [{ id: staff!.id, permissions: [...staff!.permissions, 'audit.read'] }] }).expect(403);
    await member.put('/roles/permissions', { roles: [{ id: manager!.id, permissions: [] }] }).expect(403);

    // Another business's role is not found.
    const other = await Client.signIn(app);
    await other.createBusiness('Other Shop');
    await other.put('/roles/permissions', { roles: [{ id: staff!.id, permissions: [] }] }).expect(404);
    expect((await roles(owner)).find((r) => r.key === 'staff')!.permissions).toContain('members.read');
  });

  it('keeps at least one active owner', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    const members = (await owner.get('/members').expect(200)).body;
    await owner.patch(`/members/${members[0].id}`, { status: 'suspended' }).expect(409);
  });
});

describe('invitations', () => {
  it('can be used once and only by the intended email', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    const roles = (await owner.get('/roles').expect(200)).body as { id: string; key: string }[];
    const staffRole = roles.find((r) => r.key === 'staff')!;

    const invitee = await Client.signIn(app);
    const stranger = await Client.signIn(app);
    const inv = await owner.post('/invitations', { roleId: staffRole.id, email: invitee.email }).expect(201);

    await stranger.post('/invitations/accept', { code: inv.body.code }).expect(403);
    await invitee.post('/invitations/accept', { code: inv.body.code }).expect(201);
    await invitee.post('/invitations/accept', { code: inv.body.code }).expect(410);

    const revoked = await owner.post('/invitations', { roleId: staffRole.id }).expect(201);
    await owner.post(`/invitations/${revoked.body.invitation.id}/revoke`).expect(201);
    await stranger.post('/invitations/accept', { code: revoked.body.code }).expect(410);
  });
});

describe('devices', () => {
  it('registers a device, returns its credential once, and revokes it', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    const location = (await owner.post('/locations', { name: 'Front', timezone: 'UTC' }).expect(201)).body;

    const reg = await owner.post('/devices', { locationId: location.id, name: 'Register 1', kind: 'register' }).expect(201);
    expect(reg.body.credential).toMatch(new RegExp(`^${reg.body.device.id}\\.`));
    expect(reg.body.device.secretHash).toBeUndefined();

    const list = await owner.get('/devices').expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].secretHash).toBeUndefined();

    await owner.post(`/devices/${reg.body.device.id}/revoke`).expect(201);
    await owner.post(`/devices/${reg.body.device.id}/revoke`).expect(404);
  });

  it('rejects devices for another business’s location', async () => {
    const alice = await Client.signIn(app);
    const bob = await Client.signIn(app);
    await alice.createBusiness();
    await bob.createBusiness();
    const aliceLoc = (await alice.post('/locations', { name: 'A', timezone: 'UTC' }).expect(201)).body;
    await bob.post('/devices', { locationId: aliceLoc.id, name: 'x', kind: 'handheld' }).expect(404);
  });
});
