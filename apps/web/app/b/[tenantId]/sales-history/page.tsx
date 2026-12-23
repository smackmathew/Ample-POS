import Link from 'next/link';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { formatDate, formatDateTime, zoneFinder } from '@/lib/time';
import type { CurrentTenant, Location, SalesHistoryPage } from '@/lib/types';

const METHOD: Record<string, string> = { cash: 'Cash', card: 'Card', gift_card: 'Gift card', store_credit: 'Store credit', charge: 'On account' };
const isDay = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);

/** Every sale the business has made, newest first, from the first imported receipt to today. */
export default async function SalesHistory({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ from?: string; to?: string; q?: string; location?: string; source?: string; after?: string }>;
}) {
  const { tenantId } = await params;
  const sp = await searchParams;
  const filters = {
    from: isDay(sp.from),
    to: isDay(sp.to),
    q: sp.q?.trim().slice(0, 100) || undefined,
    locationId: sp.location && /^[0-9a-f-]{36}$/i.test(sp.location) ? sp.location : undefined,
    source: sp.source === 'ample' || sp.source === 'imported' ? sp.source : undefined,
  };
  const qs = new URLSearchParams(Object.entries({ ...filters, cursor: sp.after }).filter((e): e is [string, string] => !!e[1]));
  const [current, locations, page] = await Promise.all([
    api<CurrentTenant>('/tenant', { tenantId }),
    api<Location[]>('/locations?includeArchived=true', { tenantId }),
    api<SalesHistoryPage>(`/sales-history?${qs}`, { tenantId }),
  ]);
  const zoneOf = zoneFinder(locations);
  const money = (n: number) => formatMoney(n, current.tenant.currency);
  const base = `/b/${tenantId}/sales-history`;
  // The same filters, for the next and first pages.
  const link = (extra: Record<string, string | undefined>) => {
    const p = new URLSearchParams(
      Object.entries({ from: filters.from, to: filters.to, q: filters.q, location: filters.locationId, source: filters.source, ...extra }).filter(
        (e): e is [string, string] => !!e[1],
      ),
    );
    return `${base}${p.size ? `?${p}` : ''}`;
  };
  const filtered = Object.values(filters).some(Boolean);

  return (
    <div className="max-w-6xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Sales history</h1>
        <p className="mt-1 text-sm text-stone-600">Every sale, newest first: sales rung up in Ample POS and sales imported from your previous system.</p>
      </div>

      <form className="card grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_2fr_1.3fr_1.3fr_auto] lg:items-end">
        <label className="block text-sm">
          From
          <input type="date" name="from" defaultValue={filters.from} className="input mt-1" />
        </label>
        <label className="block text-sm">
          To
          <input type="date" name="to" defaultValue={filters.to} className="input mt-1" />
        </label>
        <label className="block text-sm">
          Search
          <input name="q" defaultValue={filters.q} placeholder="Receipt #, customer or cashier" className="input mt-1" />
        </label>
        <label className="block text-sm">
          Store
          <select name="location" defaultValue={filters.locationId ?? ''} className="input mt-1">
            <option value="">All stores</option>
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
                {l.archivedAt ? ' (archived)' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm">
          Sales
          <select name="source" defaultValue={filters.source ?? ''} className="input mt-1">
            <option value="">All sales</option>
            <option value="ample">Rung up in Ample POS</option>
            <option value="imported">Imported</option>
          </select>
        </label>
        <div className="flex gap-2">
          <button className="btn">Show</button>
          {filtered && (
            <Link href={base} className="btn-secondary">
              Clear
            </Link>
          )}
        </div>
      </form>

      {page.summary && (
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="card">
            <p className="text-sm text-stone-500">Sales</p>
            <p className="text-2xl font-semibold tabular-nums">{page.summary.sales.toLocaleString('en-US')}</p>
          </div>
          <div className="card">
            <p className="text-sm text-stone-500">Total, with tax</p>
            <p className="text-2xl font-semibold tabular-nums">{money(page.summary.totalMinor)}</p>
            <p className="text-xs text-stone-500">Tax {money(page.summary.taxMinor)} · voided sales left out</p>
          </div>
          <div className="card">
            <p className="text-sm text-stone-500">Refunded</p>
            <p className="text-2xl font-semibold tabular-nums">{money(page.summary.refundedMinor)}</p>
          </div>
        </div>
      )}

      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-stone-500">
            <tr>
              <th className="pb-2">Date</th>
              <th className="pb-2">Receipt</th>
              <th className="pb-2">Store</th>
              <th className="pb-2">Customer</th>
              <th className="pb-2">Cashier</th>
              <th className="pb-2">Paid with</th>
              <th className="pb-2 text-right">Items</th>
              <th className="pb-2 text-right">Tax</th>
              <th className="pb-2 text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {page.rows.map((r) => {
              const href = r.source === 'ample' ? `/b/${tenantId}/sales/${r.id}` : `${base}/imported/${r.id}`;
              return (
                <tr key={`${r.source}-${r.id}`} className="border-t border-stone-100 align-top">
                  <td className="py-2 whitespace-nowrap text-stone-600">
                    {r.dateOnly ? formatDate(r.at, zoneOf(r.locationId)) : formatDateTime(r.at, zoneOf(r.locationId))}
                  </td>
                  <td className="py-2">
                    <Link href={href} className="font-medium hover:underline">
                      {r.receipt ? `#${r.receipt}` : 'View'}
                    </Link>
                    {r.source === 'imported' && <span className="ml-2 rounded bg-stone-100 px-1.5 py-0.5 text-xs text-stone-600">Imported</span>}
                    {r.status === 'voided' && <span className="ml-2 rounded bg-stone-100 px-1.5 py-0.5 text-xs text-stone-500">Voided</span>}
                    {r.description && <p className="max-w-xs truncate text-xs text-stone-500">{r.description}</p>}
                  </td>
                  <td className="py-2">{r.locationName}</td>
                  <td className="py-2">
                    {r.customerId ? (
                      <Link href={`/b/${tenantId}/customers/${r.customerId}`} className="hover:underline">
                        {r.customerName}
                      </Link>
                    ) : (
                      <span className="text-stone-400">—</span>
                    )}
                  </td>
                  <td className="py-2">{r.cashier ?? <span className="text-stone-400">—</span>}</td>
                  <td className="py-2">
                    {r.paymentMethods.length ? r.paymentMethods.map((m) => METHOD[m] ?? m).join(', ') : <span className="text-stone-400">—</span>}
                  </td>
                  <td className="py-2 text-right tabular-nums">{r.items}</td>
                  <td className="py-2 text-right tabular-nums">{money(r.taxMinor)}</td>
                  <td className={`py-2 text-right tabular-nums ${r.status === 'voided' ? 'text-stone-400 line-through' : ''}`}>
                    {money(r.totalMinor)}
                    {r.refundedMinor > 0 && <p className="text-xs text-red-700 no-underline">refunded {money(r.refundedMinor)}</p>}
                  </td>
                </tr>
              );
            })}
            {page.rows.length === 0 && (
              <tr>
                <td colSpan={9} className="py-4 text-stone-500">
                  {filtered ? 'No sales match these filters.' : 'No sales yet.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between text-sm">
        {sp.after ? (
          <Link href={link({})} className="text-stone-600 hover:underline">
            ← Newest sales
          </Link>
        ) : (
          <span />
        )}
        {page.nextCursor && (
          <Link href={link({ after: page.nextCursor })} className="btn-secondary">
            Older sales →
          </Link>
        )}
      </div>
      <p className="text-xs text-stone-500">
        Imported sales show what your previous system sent: the day, receipt number, customer, items, tax and total, and the cashier and how it was paid when
        it sent those. Sales imported before the Migration Assistant read them get them when the Assistant sends the same sales again.
      </p>
    </div>
  );
}
