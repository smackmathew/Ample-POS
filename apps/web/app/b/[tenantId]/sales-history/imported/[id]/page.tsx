import Link from 'next/link';
import { notFound } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import type { CurrentTenant, ImportedSale } from '@/lib/types';

/** One sale imported from the previous system: its lines and totals. */
export default async function ImportedSalePage({ params }: { params: Promise<{ tenantId: string; id: string }> }) {
  const { tenantId, id } = await params;
  if (!/^\d{1,18}$/.test(id)) notFound();
  const [current, sale] = await Promise.all([
    api<CurrentTenant>('/tenant', { tenantId }),
    api<ImportedSale>(`/sales-history/imported/${id}`, { tenantId }).catch((e) => {
      if (e instanceof ApiError && e.status === 404) notFound();
      throw e;
    }),
  ]);
  const money = (n: number) => formatMoney(n, current.tenant.currency);
  const day = new Date(`${sale.soldOn}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' });
  return (
    <div className="max-w-3xl space-y-6">
      <Link href={`/b/${tenantId}/sales-history`} className="text-sm text-stone-600 hover:underline">
        ← Sales history
      </Link>
      <div>
        <h1 className="text-2xl font-semibold">
          {sale.receipt ? `Receipt #${sale.receipt}` : 'Imported sale'}
          <span className="ml-3 rounded bg-stone-100 px-2 py-0.5 align-middle text-xs font-normal text-stone-600">Imported</span>
        </h1>
        <p className="mt-1 text-sm text-stone-600">
          {day} · {sale.locationName}
          {sale.customerId && (
            <>
              {' · '}
              <Link href={`/b/${tenantId}/customers/${sale.customerId}`} className="hover:underline">
                {sale.customerName}
              </Link>
            </>
          )}
        </p>
        {(sale.cashier || sale.paidWith) && (
          <p className="mt-1 text-sm text-stone-600">
            {sale.cashier && <>Cashier {sale.cashier}</>}
            {sale.cashier && sale.paidWith && ' · '}
            {sale.paidWith && <>Paid with {sale.paidWith}</>}
          </p>
        )}
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-stone-500">
            <tr>
              <th className="pb-2">Item</th>
              <th className="pb-2">SKU</th>
              <th className="pb-2 text-right">Qty</th>
              <th className="pb-2 text-right">Tax</th>
              <th className="pb-2 text-right">Amount</th>
            </tr>
          </thead>
          <tbody>
            {sale.lines.map((l, i) => (
              <tr key={i} className="border-t border-stone-100">
                <td className="py-2">{l.description}</td>
                <td className="py-2 text-stone-500">{l.sku ?? '—'}</td>
                <td className="py-2 text-right tabular-nums">{l.quantity}</td>
                <td className="py-2 text-right tabular-nums">{money(l.taxMinor)}</td>
                <td className="py-2 text-right tabular-nums">{money(l.totalMinor)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t border-stone-200">
            <tr>
              <td colSpan={4} className="pt-2 text-right text-stone-500">
                Subtotal
              </td>
              <td className="pt-2 text-right tabular-nums">{money(sale.subtotalMinor)}</td>
            </tr>
            <tr>
              <td colSpan={4} className="text-right text-stone-500">
                Tax
              </td>
              <td className="text-right tabular-nums">{money(sale.taxMinor)}</td>
            </tr>
            <tr className="font-semibold">
              <td colSpan={4} className="text-right">
                Total
              </td>
              <td className="text-right tabular-nums">{money(sale.totalMinor)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="text-xs text-stone-500">Imported from your previous system, so it can’t be refunded or reprinted here.</p>
    </div>
  );
}
