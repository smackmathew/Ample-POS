import Link from "next/link";
import { ActionForm } from "@/components/action-form";
import { api } from "@/lib/api";
import {
  addDays,
  formatDay,
  formatTime,
  localDate,
  mondayOf,
  zonedToUtc,
} from "@/lib/time";
import {
  can,
  type CurrentTenant,
  type Location,
  type Member,
} from "@/lib/types";
import { addShift, deleteShift, publishWeek } from "../workforce-actions";

interface Shift {
  id: string;
  locationId: string;
  locationName: string;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  startsAt: string;
  endsAt: string;
  position: string | null;
  status: "draft" | "published";
}

/** "2026-12" plus n months, e.g. ("2026-12", 1) → "2027-01". */
const addMonths = (month: string, n: number) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1 + n, 1)).toISOString().slice(0, 7);
};
const monthLabel = (month: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  }).format(new Date(`${month}-01T00:00:00Z`));
/** How many shifts a month-view day shows before "+N more". */
const MONTH_CELL_LIMIT = 4;

export default async function SchedulePage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ week?: string; view?: string; month?: string }>;
}) {
  const { tenantId } = await params;
  const sp = await searchParams;
  const [current, locations] = await Promise.all([
    api<CurrentTenant>("/tenant", { tenantId }),
    api<Location[]>("/locations", { tenantId }),
  ]);
  const tz = locations[0]?.timezone ?? "UTC";
  const today = localDate(new Date(), tz);
  const view: "week" | "month" = sp.view === "month" ? "month" : "week";

  // Week view: Monday to Sunday. Month view: the month (for publishing and counting drafts),
  // drawn as whole weeks from the Monday on or before the 1st to the Sunday on or after the last day.
  const month =
    sp.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month)
      ? sp.month
      : today.slice(0, 7);
  const firstOfMonth = `${month}-01`;
  const firstOfNext = `${addMonths(month, 1)}-01`;
  const monday =
    view === "month"
      ? mondayOf(firstOfMonth)
      : mondayOf(
          sp.week && /^\d{4}-\d{2}-\d{2}$/.test(sp.week) ? sp.week : today,
        );
  const gridEnd =
    view === "month"
      ? mondayOf(firstOfNext) === firstOfNext
        ? firstOfNext
        : addDays(mondayOf(firstOfNext), 7)
      : addDays(monday, 7);
  const days = Array.from(
    { length: (Date.parse(gridEnd) - Date.parse(monday)) / 86_400_000 },
    (_, i) => addDays(monday, i),
  );
  const utc = (date: string) => zonedToUtc(`${date}T00:00`, tz).toISOString();
  const [from, to] =
    view === "month"
      ? [utc(firstOfMonth), utc(firstOfNext)]
      : [utc(monday), utc(gridEnd)];
  const canManage = can(current.membership.permissions, "scheduling.manage");
  const [shifts, members] = await Promise.all([
    // The whole grid, so the days before and after the month show their shifts too.
    api<Shift[]>(
      `/schedule?from=${encodeURIComponent(utc(monday))}&to=${encodeURIComponent(utc(gridEnd))}`,
      { tenantId },
    ),
    canManage
      ? api<Member[]>("/members", { tenantId })
      : Promise.resolve([] as Member[]),
  ]);
  const timezones = Object.fromEntries(
    locations.map((l) => [l.id, l.timezone]),
  );
  const dayOf = (s: Shift) =>
    localDate(new Date(s.startsAt), timezones[s.locationId] ?? tz);
  const inRange = (s: Shift) => s.startsAt >= from && s.startsAt < to;
  const rows = [
    ...new Map(
      shifts
        .filter((s) => s.userId)
        .map((s) => [s.userId!, s.userName ?? s.userEmail ?? "Unknown"]),
    ),
    ...(shifts.some((s) => !s.userId)
      ? [[null, "Open shifts"] as [null, string]]
      : []),
  ];
  const drafts = shifts.filter(
    (s) => s.status === "draft" && inRange(s),
  ).length;
  const period = view === "month" ? "month" : "week";
  const step =
    view === "month"
      ? {
          prev: `?view=month&month=${addMonths(month, -1)}`,
          next: `?view=month&month=${addMonths(month, 1)}`,
        }
      : {
          prev: `?week=${addDays(monday, -7)}`,
          next: `?week=${addDays(monday, 7)}`,
        };
  // Switching keeps your place: the week holding today (if it's this month) or the 1st; the month holding the week's Monday.
  const toWeek = `?week=${view === "month" ? mondayOf(today.startsWith(month) ? today : firstOfMonth) : monday}`;
  const toMonth = `?view=month&month=${view === "month" ? month : addDays(monday, 3).slice(0, 7)}`;
  const toggle = (active: boolean) =>
    active
      ? "rounded-md bg-white px-3 py-1 font-medium shadow-sm"
      : "rounded-md px-3 py-1 text-stone-600 hover:text-stone-900";

  return (
    <div className="max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Schedule</h1>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <nav
            aria-label="Schedule view"
            className="flex rounded-lg bg-stone-100 p-0.5"
          >
            <Link
              href={toWeek}
              aria-current={view === "week" ? "page" : undefined}
              className={toggle(view === "week")}
            >
              Week
            </Link>
            <Link
              href={toMonth}
              aria-current={view === "month" ? "page" : undefined}
              className={toggle(view === "month")}
            >
              Month
            </Link>
          </nav>
          <Link className="btn-secondary" href={step.prev}>
            ← Previous
          </Link>
          <span className="min-w-36 text-center font-medium">
            {view === "month"
              ? monthLabel(month)
              : `Week of ${formatDay(monday)}`}
          </span>
          <Link className="btn-secondary" href={step.next}>
            Next →
          </Link>
        </div>
      </div>
      {canManage && (
        <ActionForm
          action={addShift.bind(null, tenantId, timezones)}
          className="card grid gap-2 sm:grid-cols-7"
        >
          <h2 className="font-medium sm:col-span-7">Add a shift</h2>
          <select name="userId" className="input sm:col-span-2">
            <option value="">Open shift</option>
            {members
              .filter((m) => m.status === "active")
              .map((m) => (
                <option key={m.user.id} value={m.user.id}>
                  {m.user.displayName ?? m.user.email}
                </option>
              ))}
          </select>
          <input
            name="date"
            type="date"
            defaultValue={
              view === "month"
                ? today.startsWith(month)
                  ? today
                  : firstOfMonth
                : monday
            }
            required
            className="input"
          />
          <input
            name="start"
            type="time"
            defaultValue="09:00"
            required
            className="input"
          />
          <input
            name="end"
            type="time"
            defaultValue="17:00"
            required
            className="input"
          />
          <input name="position" placeholder="Position" className="input" />
          <select name="locationId" className="input">
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          <button className="btn sm:col-span-7 sm:justify-self-start">
            Add as draft
          </button>
        </ActionForm>
      )}
      {canManage && drafts > 0 && (
        <ActionForm
          action={publishWeek.bind(null, tenantId, from, to)}
          className="card flex flex-wrap items-center justify-between gap-3 border-amber-200 bg-amber-50"
        >
          <span className="text-sm">
            {drafts === 1
              ? "1 draft shift isn’t"
              : `${drafts} draft shifts aren’t`}{" "}
            visible to your team yet.
          </span>
          <button className="btn">Publish this {period}</button>
        </ActionForm>
      )}

      {view === "month" ? (
        <div className="card overflow-x-auto">
          <div className="grid min-w-[44rem] grid-cols-7 border-l border-t border-stone-200 text-xs">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
              <div
                key={d}
                className="border-b border-r border-stone-200 bg-stone-50 px-2 py-1.5 font-medium text-stone-500"
              >
                {d}
              </div>
            ))}
            {days.map((d) => {
              const dayShifts = shifts.filter((s) => dayOf(s) === d);
              const outside = !d.startsWith(month);
              return (
                <div
                  key={d}
                  className={`min-h-28 space-y-1 border-b border-r border-stone-200 p-1.5 ${outside ? "bg-stone-50 text-stone-400" : ""}`}
                >
                  <Link
                    href={`?week=${mondayOf(d)}`}
                    title="Open this week"
                    className={`inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1 font-medium hover:bg-stone-200 ${d === today ? "bg-brand text-white hover:bg-brand" : ""}`}
                  >
                    {Number(d.slice(8))}
                  </Link>
                  {dayShifts.slice(0, MONTH_CELL_LIMIT).map((s) => (
                    <div
                      key={s.id}
                      title={`${s.userName ?? s.userEmail ?? "Open shift"} · ${formatTime(s.startsAt, timezones[s.locationId] ?? tz)}–${formatTime(s.endsAt, timezones[s.locationId] ?? tz)}${s.position ? ` · ${s.position}` : ""}${locations.length > 1 ? ` · ${s.locationName}` : ""}${s.status === "draft" ? " · draft" : ""}`}
                      className={`truncate rounded border px-1.5 py-0.5 ${s.status === "draft" ? "border-dashed border-amber-400 bg-amber-50" : "border-teal-200 bg-teal-50"} ${outside ? "opacity-60" : "text-stone-800"}`}
                    >
                      <span className="font-medium">
                        {formatTime(s.startsAt, timezones[s.locationId] ?? tz)}
                      </span>{" "}
                      {s.userName ?? s.userEmail ?? "Open shift"}
                    </div>
                  ))}
                  {dayShifts.length > MONTH_CELL_LIMIT && (
                    <Link
                      href={`?week=${mondayOf(d)}`}
                      className="block px-1 text-stone-600 hover:underline"
                    >
                      +{dayShifts.length - MONTH_CELL_LIMIT} more
                    </Link>
                  )}
                </div>
              );
            })}
          </div>
          {!shifts.some(inRange) && (
            <p className="pt-3 text-sm text-stone-500">
              {canManage
                ? "No shifts this month yet."
                : "No published shifts this month."}
            </p>
          )}
        </div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full table-fixed text-sm">
            <thead className="text-left text-stone-500">
              <tr>
                <th className="w-40 pb-2">Person</th>
                {days.map((d) => (
                  <th key={d} className="pb-2">
                    {formatDay(d).split(",")[0]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(([userId, label]) => (
                <tr
                  key={userId ?? "open"}
                  className="border-t border-stone-100 align-top"
                >
                  <td className="py-2 font-medium">{label}</td>
                  {days.map((d) => (
                    <td key={d} className="space-y-1 py-2 pr-1">
                      {shifts
                        .filter((s) => s.userId === userId && dayOf(s) === d)
                        .map((s) => (
                          <div
                            key={s.id}
                            className={`rounded border px-2 py-1 text-xs ${s.status === "draft" ? "border-dashed border-amber-400 bg-amber-50" : "border-teal-200 bg-teal-50"}`}
                          >
                            <div className="font-medium">
                              {formatTime(
                                s.startsAt,
                                timezones[s.locationId] ?? tz,
                              )}
                              –
                              {formatTime(
                                s.endsAt,
                                timezones[s.locationId] ?? tz,
                              )}
                            </div>
                            <div className="text-stone-600">
                              {s.position ?? ""}{" "}
                              {locations.length > 1
                                ? `· ${s.locationName}`
                                : ""}
                            </div>
                            {canManage && (
                              <form
                                action={deleteShift.bind(null, tenantId, s.id)}
                              >
                                <button className="text-red-700 hover:underline">
                                  Remove
                                </button>
                              </form>
                            )}
                          </div>
                        ))}
                    </td>
                  ))}
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-4 text-stone-500">
                    {canManage
                      ? "No shifts this week yet."
                      : "No published shifts this week."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
