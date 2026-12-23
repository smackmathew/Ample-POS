import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp } from './helpers';

let app: INestApplication;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

const me = async (c: Client) => (await c.get('/me').expect(200)).body.user.id as string;

/** A business with the Tasks module on, a manager and two staff. */
async function team() {
  const owner = await Client.signIn(app);
  await owner.createBusiness();
  await owner.put('/modules/tasks', { enabled: true }).expect(200);
  const manager = await owner.invite(await Client.signIn(app), 'manager');
  const sam = await owner.invite(await Client.signIn(app), 'staff');
  const lee = await owner.invite(await Client.signIn(app), 'staff');
  return { owner, manager, sam, lee, ids: { manager: await me(manager), sam: await me(sam), lee: await me(lee) } };
}

const titles = (res: { body: { title: string }[] }) => res.body.map((t) => t.title).sort();

describe('tasks', () => {
  it('lets anyone give themselves a task, and only managers give tasks to others', async () => {
    const { manager, sam, lee, ids } = await team();

    // Staff: a task for themselves, given to them by default.
    const own = (await sam.post('/tasks/items', { title: 'Reorder receipt paper', priority: 'high' }).expect(201)).body;
    expect(own).toMatchObject({ status: 'open', priority: 'high', assignee: { id: ids.sam }, createdBy: { id: ids.sam }, canEdit: true, canWork: true });
    await sam.post('/tasks/items', { title: 'Give Lee a job', assigneeUserId: ids.lee }).expect(403);
    await sam.get('/tasks/items/assignees').expect(200).expect((r) => expect(r.body.map((a: { id: string }) => a.id)).toEqual([ids.sam]));

    // A manager gives Sam a task, with a due date and notes.
    const given = (await manager.post('/tasks/items', { title: 'Clean the espresso machine', notes: 'Use the blue tablets', dueDate: '2026-12-31', assigneeUserId: ids.sam }).expect(201)).body;
    expect(given).toMatchObject({ assignee: { id: ids.sam }, createdBy: { id: ids.manager }, dueDate: '2026-12-31', notes: 'Use the blue tablets' });
    expect((await manager.get('/tasks/items/assignees').expect(200)).body.map((a: { id: string }) => a.id)).toEqual(expect.arrayContaining([ids.manager, ids.sam, ids.lee]));

    // Sam sees both as theirs; the manager sees the one they gave out; Lee sees neither.
    expect(titles(await sam.get('/tasks/items').expect(200))).toEqual(['Clean the espresso machine', 'Reorder receipt paper']);
    expect(titles(await manager.get('/tasks/items?view=assigned').expect(200))).toEqual(['Clean the espresso machine']);
    expect(titles(await lee.get('/tasks/items').expect(200))).toEqual([]);
    expect(titles(await lee.get('/tasks/items?view=assigned').expect(200))).toEqual([]);
    await lee.get('/tasks/items?view=all').expect(403);
    expect(titles(await manager.get('/tasks/items?view=all').expect(200))).toEqual(['Clean the espresso machine', 'Reorder receipt paper']);

    // Sam can move the manager's task along but not rewrite, reassign or delete it.
    const view = (await sam.get('/tasks/items').expect(200)).body.find((t: { id: string }) => t.id === given.id);
    expect(view).toMatchObject({ canEdit: false, canWork: true });
    expect((await sam.patch(`/tasks/items/${given.id}`, { status: 'in_progress' }).expect(200)).body.status).toBe('in_progress');
    await sam.patch(`/tasks/items/${given.id}`, { title: 'Skip it' }).expect(403);
    await sam.patch(`/tasks/items/${given.id}`, { assigneeUserId: ids.sam }).expect(403);
    await sam.delete(`/tasks/items/${given.id}`).expect(403);
    const done = (await sam.patch(`/tasks/items/${given.id}`, { status: 'done' }).expect(200)).body;
    expect(done.status).toBe('done');
    expect(done.completed.by).toBeTruthy();

    // Done tasks leave the open list; reopening clears who finished it.
    expect(titles(await sam.get('/tasks/items').expect(200))).toEqual(['Reorder receipt paper']);
    expect(titles(await sam.get('/tasks/items?status=done').expect(200))).toEqual(['Clean the espresso machine']);
    expect((await manager.patch(`/tasks/items/${given.id}`, { status: 'open' }).expect(200)).body.completed).toBeNull();

    // Lee can't touch tasks that aren't theirs: they read as not found.
    await lee.patch(`/tasks/items/${own.id}`, { status: 'done' }).expect(404);
    await lee.delete(`/tasks/items/${own.id}`).expect(404);

    // The manager can reassign, edit and delete anyone's.
    expect((await manager.patch(`/tasks/items/${own.id}`, { assigneeUserId: ids.lee, title: 'Reorder receipt paper (2 boxes)' }).expect(200)).body.assignee.id).toBe(ids.lee);
    expect(titles(await lee.get('/tasks/items').expect(200))).toEqual(['Reorder receipt paper (2 boxes)']);
    // Sam made it, so Sam still sees it under the tasks they gave out and can still change it.
    expect(titles(await sam.get('/tasks/items?view=assigned').expect(200))).toEqual(['Reorder receipt paper (2 boxes)']);
    await sam.patch(`/tasks/items/${own.id}`, { notes: 'Thermal, 80mm' }).expect(200);
    await manager.delete(`/tasks/items/${own.id}`).expect(200);
    await lee.patch(`/tasks/items/${own.id}`, { status: 'done' }).expect(404);
  });

  it('checks who a task is given to, and what is sent', async () => {
    const { manager } = await team();
    const outsider = await Client.signIn(app);
    await outsider.createBusiness('Other Shop');
    await manager.post('/tasks/items', { title: 'For a stranger', assigneeUserId: await me(outsider) }).expect(400);
    await manager.post('/tasks/items', { title: 'For nobody', assigneeUserId: '00000000-0000-4000-8000-000000000000' }).expect(400);
    await manager.post('/tasks/items', { title: '   ' }).expect(400);
    await manager.post('/tasks/items', { title: 'x'.repeat(201) }).expect(400);
    await manager.post('/tasks/items', { title: 'Bad date', dueDate: '31/12/2026' }).expect(400);
    await manager.post('/tasks/items', { title: 'Odd priority', priority: 'urgent' }).expect(400);
    const t = (await manager.post('/tasks/items', { title: 'Fine' }).expect(201)).body;
    await manager.patch(`/tasks/items/${t.id}`, {}).expect(400);
    await manager.patch(`/tasks/items/${t.id}`, { status: 'finished' }).expect(400);
  });

  it('keeps tasks inside their business', async () => {
    const { owner, sam, ids } = await team();
    const t = (await owner.post('/tasks/items', { title: 'Count the safe', assigneeUserId: ids.sam }).expect(201)).body;
    const other = await Client.signIn(app);
    await other.createBusiness('Other Shop');
    await other.put('/modules/tasks', { enabled: true }).expect(200);
    expect((await other.get('/tasks/items?view=all').expect(200)).body).toEqual([]);
    await other.patch(`/tasks/items/${t.id}`, { status: 'done' }).expect(404);
    await other.delete(`/tasks/items/${t.id}`).expect(404);
    expect((await sam.get('/tasks/items').expect(200)).body[0].status).toBe('open');
  });

  it('follows the role: manage-only roles can still give tasks, roles with neither permission cannot', async () => {
    const { owner } = await team();
    const lead = (await owner.post('/roles', { name: 'Task lead', permissions: ['tasks.manage'] }).expect(201)).body;
    const cashier = (await owner.post('/roles', { name: 'Cashier only', permissions: ['pos.sell'] }).expect(201)).body;
    const a = await owner.invite(await Client.signIn(app), lead.key);
    const b = await owner.invite(await Client.signIn(app), cashier.key);
    await a.post('/tasks/items', { title: 'Plan the week', assigneeUserId: await me(b) }).expect(201);
    await b.get('/tasks/items').expect(403);
    await b.post('/tasks/items', { title: 'Mine' }).expect(403);

    // With the module off, nobody can use it.
    await owner.put('/modules/tasks', { enabled: false }).expect(200);
    await a.get('/tasks/items').expect(403);
  });
});
