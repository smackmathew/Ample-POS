import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { schema } from '@pos/db';
import { hasPermission } from '@pos/modules';
import { and, eq, ne, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { Db } from '../core/database';
import { RequireModule, RequirePermission } from '../core/decorators';
import { Events } from '../core/events';
import { currentTenant, currentUserId } from '../core/request-context';
import { ZodPipe } from '../core/zod';

type Task = typeof schema.tasks.$inferSelect;

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const title = z.string().trim().min(1).max(200);
const notes = z.string().trim().max(2000);
const priority = z.enum(['low', 'normal', 'high']);
const status = z.enum(['open', 'in_progress', 'done']);

const listQuery = z.object({
  /** mine: given to me. assigned: ones I gave to someone else. all: everyone's (managers only). */
  view: z.enum(['mine', 'assigned', 'all']).default('mine'),
  /** open includes in progress. */
  status: z.enum(['open', 'done', 'all']).default('open'),
});
const createBody = z.object({
  title,
  notes: notes.optional(),
  priority: priority.default('normal'),
  dueDate: isoDate.nullable().default(null),
  /** Leave out to give the task to yourself. */
  assigneeUserId: uuid.optional(),
});
const updateBody = z
  .object({ title, notes: notes.nullable(), priority, dueDate: isoDate.nullable(), assigneeUserId: uuid, status })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');

const isManager = () => hasPermission(currentTenant().permissions, 'tasks.manage');

/**
 * One-off tasks. Anyone who does tasks can give themselves one and work on what
 * they've been given; managers (tasks.manage) can give tasks to others and see
 * everyone's.
 */
@Controller('tasks/items')
@RequireModule('tasks')
@RequirePermission('tasks.complete', 'tasks.manage')
export class TaskItemsController {
  constructor(
    private readonly db: Db,
    private readonly events: Events,
  ) {}

  @Get()
  async list(@Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    const me = currentUserId();
    const t = schema.tasks;
    if (q.view === 'all' && !isManager()) throw new ForbiddenException('Only managers can see everyone’s tasks');
    const where: (SQL | undefined)[] = [
      q.view === 'mine' ? eq(t.assigneeUserId, me) : q.view === 'assigned' ? and(eq(t.createdBy, me), ne(t.assigneeUserId, me)) : undefined,
      q.status === 'open' ? ne(t.status, 'done') : q.status === 'done' ? eq(t.status, 'done') : undefined,
    ];
    const rows = await this.rows(and(...where));
    return rows.map((r) => this.view(r));
  }

  /** Who you can give a task to: yourself, and for managers everyone active on the team. */
  @Get('assignees')
  async assignees() {
    const rows = await this.db.tx
      .select({ id: schema.users.id, name: sql<string>`coalesce(${schema.users.displayName}, ${schema.users.email})` })
      .from(schema.memberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
      .where(and(eq(schema.memberships.status, 'active'), isManager() ? undefined : eq(schema.memberships.userId, currentUserId())))
      .orderBy(sql`2`);
    return rows;
  }

  @Post()
  async create(@Body(new ZodPipe(createBody)) body: z.infer<typeof createBody>) {
    const me = currentUserId();
    const assignee = body.assigneeUserId ?? me;
    await this.assertCanAssign(assignee);
    const [task] = await this.db.tx
      .insert(schema.tasks)
      .values({
        tenantId: currentTenant().tenantId,
        title: body.title,
        notes: body.notes || null,
        priority: body.priority,
        dueDate: body.dueDate,
        assigneeUserId: assignee,
        createdBy: me,
      })
      .returning();
    await this.events.audit('task.created', { type: 'task', id: task!.id }, { title: task!.title, assigneeUserId: assignee });
    return this.one(task!.id);
  }

  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateBody)) body: z.infer<typeof updateBody>) {
    const task = await this.visible(id);
    const { status: newStatus, ...details } = body;
    if (Object.keys(details).length && !this.canEdit(task)) throw new ForbiddenException('Only whoever created this task, or a manager, can change it');
    if (newStatus && !this.canWork(task)) throw new ForbiddenException('This task is someone else’s');
    if (details.assigneeUserId && details.assigneeUserId !== task.assigneeUserId) await this.assertCanAssign(details.assigneeUserId);

    const done = newStatus === undefined ? {} : newStatus === 'done'
      ? task.status === 'done' ? {} : { completedAt: new Date(), completedBy: currentUserId() }
      : { completedAt: null, completedBy: null };
    await this.db.tx
      .update(schema.tasks)
      .set({ ...details, ...(details.notes !== undefined ? { notes: details.notes || null } : {}), ...(newStatus ? { status: newStatus } : {}), ...done, updatedAt: new Date() })
      .where(eq(schema.tasks.id, id));
    await this.events.audit('task.updated', { type: 'task', id }, { ...body, notes: body.notes === undefined ? undefined : '(changed)' });
    return this.one(id);
  }

  @Delete(':id')
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    const task = await this.visible(id);
    if (!this.canEdit(task)) throw new ForbiddenException('Only whoever created this task, or a manager, can delete it');
    await this.db.tx.delete(schema.tasks).where(eq(schema.tasks.id, id));
    await this.events.audit('task.deleted', { type: 'task', id }, { title: task.title });
    return { id, deleted: true };
  }

  // Rules -----------------------------------------------------------------------

  /** You may see a task given to you or made by you; managers see all. Anything else reads as not found. */
  private async visible(id: string) {
    const [task] = await this.db.tx.select().from(schema.tasks).where(eq(schema.tasks.id, id));
    const me = currentUserId();
    if (!task || !(isManager() || task.assigneeUserId === me || task.createdBy === me)) throw new NotFoundException('Task not found');
    return task;
  }

  /** Change the details or delete: whoever made it, or a manager. */
  private canEdit(task: Task) {
    return isManager() || task.createdBy === currentUserId();
  }

  /** Move it along (open, in progress, done): also whoever it's given to. */
  private canWork(task: Task) {
    return this.canEdit(task) || task.assigneeUserId === currentUserId();
  }

  /**
   * Anyone may give a task to themselves; only managers may give one to someone
   * else, and only to an active member of the team. When the management
   * structure exists, this is where a manager is limited to their own reports.
   */
  private async assertCanAssign(userId: string) {
    if (userId === currentUserId()) return;
    if (!isManager()) throw new ForbiddenException('Only managers can give tasks to other people');
    const [m] = await this.db.tx
      .select({ id: schema.memberships.id })
      .from(schema.memberships)
      .where(and(eq(schema.memberships.userId, userId), eq(schema.memberships.status, 'active')));
    if (!m) throw new BadRequestException('That person is not on your team');
  }

  // Reading ---------------------------------------------------------------------

  private async one(id: string) {
    const [row] = await this.rows(eq(schema.tasks.id, id));
    return this.view(row!);
  }

  private rows(where: SQL | undefined) {
    const assignee = alias(schema.users, 'assignee');
    const creator = alias(schema.users, 'creator');
    const finisher = alias(schema.users, 'finisher');
    const name = (u: { displayName: AnyColumn; email: AnyColumn }) => sql<string | null>`coalesce(${u.displayName}, ${u.email})`;
    const me = currentUserId();
    const t = schema.tasks;
    return this.db.tx
      .select({ task: t, assigneeName: name(assignee), creatorName: name(creator), completedByName: name(finisher) })
      .from(t)
      .leftJoin(assignee, eq(assignee.id, t.assigneeUserId))
      .leftJoin(creator, eq(creator.id, t.createdBy))
      .leftJoin(finisher, eq(finisher.id, t.completedBy))
      .where(and(where, isManager() ? undefined : or(eq(t.assigneeUserId, me), eq(t.createdBy, me))))
      // Unfinished first, soonest due, most urgent, then newest.
      .orderBy(
        sql`${t.status} = 'done'`,
        sql`${t.dueDate} asc nulls last`,
        sql`case ${t.priority} when 'high' then 0 when 'normal' then 1 else 2 end`,
        sql`${t.createdAt} desc`,
      )
      .limit(500);
  }

  private view(r: Awaited<ReturnType<TaskItemsController['rows']>>[number]) {
    const { task } = r;
    return {
      id: task.id,
      title: task.title,
      notes: task.notes,
      priority: task.priority,
      status: task.status,
      dueDate: task.dueDate,
      assignee: { id: task.assigneeUserId, name: r.assigneeName },
      createdBy: { id: task.createdBy, name: r.creatorName },
      completed: task.completedAt ? { at: task.completedAt, by: r.completedByName } : null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      canEdit: this.canEdit(task),
      canWork: this.canWork(task),
    };
  }
}
