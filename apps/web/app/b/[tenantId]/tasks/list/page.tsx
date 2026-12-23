import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { PageTabs, taskPowers, taskTabs } from '@/components/page-tabs';
import { api } from '@/lib/api';
import { formatDay } from '@/lib/time';
import { can, type CurrentTenant, type Location } from '@/lib/types';
import { createTask, deleteTask, setTaskStatus, updateTask } from '../../workforce-actions';

interface Task {
  id: string;
  title: string;
  notes: string | null;
  priority: 'low' | 'normal' | 'high';
  status: 'open' | 'in_progress' | 'done';
  dueDate: string | null;
  assignee: { id: string; name: string | null };
  createdBy: { id: string; name: string | null };
  completed: { at: string; by: string | null } | null;
  canEdit: boolean;
  canWork: boolean;
}

type View = 'mine' | 'assigned' | 'all';
type Status = 'open' | 'done';

const PRIORITY = { high: 'High', normal: 'Normal', low: 'Low' } as const;
const STATUS = { open: 'To do', in_progress: 'In progress', done: 'Done' } as const;

/** One-off tasks: your own, the ones you gave out, and (for managers) everyone's. */
export default async function TaskListPage({ params, searchParams }: { params: Promise<{ tenantId: string }>; searchParams: Promise<{ view?: string; status?: string }> }) {
  const { tenantId } = await params;
  const sp = await searchParams;
  const current = await api<CurrentTenant>('/tenant', { tenantId });
  const perms = current.membership.permissions;
  const manager = can(perms, 'tasks.manage');
  const view: View = sp.view === 'assigned' || (sp.view === 'all' && manager) ? sp.view : 'mine';
  const status: Status = sp.status === 'done' ? 'done' : 'open';
  const [tasks, assignees, locations, me] = await Promise.all([
    api<Task[]>(`/tasks/items?view=${view}&status=${status}`, { tenantId }),
    api<{ id: string; name: string }[]>('/tasks/items/assignees', { tenantId }),
    api<Location[]>('/locations', { tenantId }),
    api<{ user: { id: string } }>('/me'),
  ]);
  // "Overdue" by the store's calendar (the first store's, when there are several).
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: locations[0]?.timezone ?? 'UTC' }).format(new Date());
  const meId = me.user.id;
  const href = (v: View, s: Status) => `?view=${v}&status=${s}`;
  const views: [View, string][] = [['mine', 'Given to me'], ['assigned', 'Given out by me'], ...(manager ? ([['all', 'Everyone’s']] as [View, string][]) : [])];

  return (
    <div className="max-w-3xl space-y-6">
      <h1 className="text-2xl font-semibold">Tasks</h1>
      <PageTabs label="Tasks" tabs={taskTabs(tenantId, taskPowers((p) => can(perms, p)))} current={`/b/${tenantId}/tasks/list`} />

      <ActionForm action={createTask.bind(null, tenantId)} className="card grid gap-3 sm:grid-cols-4">
        <h2 className="font-medium sm:col-span-4">New task</h2>
        <input name="title" placeholder="What needs doing?" required maxLength={200} className="input sm:col-span-4" />
        <textarea name="notes" placeholder="Notes (optional)" maxLength={2000} rows={2} className="input sm:col-span-4" />
        {assignees.length > 1 && (
          <label className="text-sm sm:col-span-2">
            Give to
            <select name="assigneeUserId" defaultValue={meId} className="input mt-1">
              {assignees.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.id === meId ? `${a.name} (me)` : a.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="text-sm">
          Due
          <input name="dueDate" type="date" className="input mt-1" />
        </label>
        <label className="text-sm">
          Priority
          <select name="priority" defaultValue="normal" className="input mt-1">
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </select>
        </label>
        <button className="btn sm:col-span-4 sm:justify-self-start">Add task</button>
      </ActionForm>

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <div className="flex gap-1">
          {views.map(([v, label]) => (
            <Link key={v} href={href(v, status)} aria-current={v === view ? 'page' : undefined} className={v === view ? 'rounded-lg bg-brand-soft px-3 py-1.5 font-medium text-brand' : 'rounded-lg px-3 py-1.5 text-stone-600 hover:bg-stone-100'}>
              {label}
            </Link>
          ))}
        </div>
        <div className="flex gap-1">
          {(['open', 'done'] as Status[]).map((s) => (
            <Link key={s} href={href(view, s)} aria-current={s === status ? 'page' : undefined} className={s === status ? 'rounded-lg bg-stone-200 px-3 py-1.5 font-medium' : 'rounded-lg px-3 py-1.5 text-stone-600 hover:bg-stone-100'}>
              {s === 'open' ? 'Open' : 'Done'}
            </Link>
          ))}
        </div>
      </div>

      <ul className="space-y-3">
        {tasks.map((t) => {
          const overdue = t.status !== 'done' && t.dueDate !== null && t.dueDate < today;
          return (
            <li key={t.id} className={`card space-y-2 ${t.status === 'done' ? 'opacity-75' : ''}`}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className={`font-medium ${t.status === 'done' ? 'line-through' : ''}`}>{t.title}</p>
                  <p className="text-xs text-stone-500">
                    {t.assignee.id === meId ? 'Yours' : `Given to ${t.assignee.name}`}
                    {t.createdBy.id !== t.assignee.id && ` · from ${t.createdBy.id === meId ? 'you' : t.createdBy.name}`}
                    {t.completed && ` · done by ${t.completed.by}`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {t.priority !== 'normal' && (
                    <span className={`rounded px-2 py-0.5 ${t.priority === 'high' ? 'bg-red-50 text-red-700' : 'bg-stone-100 text-stone-600'}`}>{PRIORITY[t.priority]} priority</span>
                  )}
                  {t.dueDate && <span className={`rounded px-2 py-0.5 ${overdue ? 'bg-red-50 font-medium text-red-700' : 'bg-stone-100 text-stone-700'}`}>{overdue ? 'Overdue · ' : 'Due '}{formatDay(t.dueDate)}</span>}
                  <span className={`rounded px-2 py-0.5 ${t.status === 'in_progress' ? 'bg-amber-50 text-amber-800' : t.status === 'done' ? 'bg-teal-50 text-brand' : 'bg-stone-100 text-stone-700'}`}>{STATUS[t.status]}</span>
                </div>
              </div>
              {t.notes && <p className="text-sm whitespace-pre-line text-stone-700">{t.notes}</p>}
              <div className="flex flex-wrap items-center gap-2">
                {t.canWork && t.status === 'open' && (
                  <ActionForm action={setTaskStatus.bind(null, tenantId, t.id, 'in_progress')}>
                    <button className="btn-secondary text-sm">Start</button>
                  </ActionForm>
                )}
                {t.canWork && t.status !== 'done' && (
                  <ActionForm action={setTaskStatus.bind(null, tenantId, t.id, 'done')}>
                    <button className="btn text-sm">Mark done</button>
                  </ActionForm>
                )}
                {t.canWork && t.status === 'done' && (
                  <ActionForm action={setTaskStatus.bind(null, tenantId, t.id, 'open')}>
                    <button className="btn-secondary text-sm">Reopen</button>
                  </ActionForm>
                )}
                {t.canEdit && (
                  <details className="w-full text-sm">
                    <summary className="cursor-pointer text-stone-600 hover:underline">Edit</summary>
                    <ActionForm action={updateTask.bind(null, tenantId, t.id)} className="mt-2 grid gap-2 sm:grid-cols-4">
                      <input name="title" defaultValue={t.title} required maxLength={200} className="input sm:col-span-4" />
                      <textarea name="notes" defaultValue={t.notes ?? ''} maxLength={2000} rows={2} className="input sm:col-span-4" />
                      {assignees.length > 1 && (
                        <select name="assigneeUserId" defaultValue={t.assignee.id} className="input sm:col-span-2" aria-label="Give to">
                          {/* Keep the current person listed even if they've since left the team. */}
                          {!assignees.some((a) => a.id === t.assignee.id) && <option value={t.assignee.id}>{t.assignee.name}</option>}
                          {assignees.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.id === meId ? `${a.name} (me)` : a.name}
                            </option>
                          ))}
                        </select>
                      )}
                      <input name="dueDate" type="date" defaultValue={t.dueDate ?? ''} className="input" aria-label="Due" />
                      <select name="priority" defaultValue={t.priority} className="input" aria-label="Priority">
                        <option value="high">High</option>
                        <option value="normal">Normal</option>
                        <option value="low">Low</option>
                      </select>
                      <div className="flex items-center gap-3 sm:col-span-4">
                        <button className="btn">Save</button>
                      </div>
                    </ActionForm>
                    <ActionForm action={deleteTask.bind(null, tenantId, t.id)} className="mt-2">
                      <button className="text-sm text-red-700 hover:underline">Delete task</button>
                    </ActionForm>
                  </details>
                )}
              </div>
            </li>
          );
        })}
        {tasks.length === 0 && (
          <li className="text-sm text-stone-500">
            {status === 'done' ? 'Nothing finished here yet.' : view === 'mine' ? 'Nothing on your list. Add a task above.' : 'No open tasks here.'}
          </li>
        )}
      </ul>
    </div>
  );
}
