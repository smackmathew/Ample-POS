import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import type { CurrentTenant, Location, ReorderGroup, Supplier } from '@/lib/types';
import { orderFromSuggestions } from '../../purchasing-actions';

/** Items at or below their reorder point at a location, by supplier, ready to become draft orders. */
export default async function ReorderPage({ params, searchParams }: { params: Promise<{ tenantId: string }>; searchParams: Promise<{ location?: string }> }) {
  const { tenantId } = await params;
  const sp = await searchParams;
  const [current, locations, suppliers] = await Promise.all([
    api<CurrentTenant>('/tenant', { tenantId }),
    api<Location[]>('/locations', { tenantId }),
    api<Supplier[]>('/suppliers', { tenantId }),
  ]);
  const money = (n: number) => formatMoney(n, current.tenant.currency);
  const location = locations.find((l) => l.id === sp.location) ?? locations[0];
  const groups = location ? await api<ReorderGroup[]>(`/purchase-orders/reorder?locationId=${location.id}`, { tenantId }) : [];
  const count = groups.reduce((n, g) => n + g.items.length, 0);

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <Link href={`/b/${tenantId}/purchasing`} className="text-sm text-stone-500 hover:underline">
          ← Purchase orders
        </Link>
        <h1 className="mt-1 text-2xl font-semibold">Reorder</h1>
        <p className="max-w-3xl text-stone-600">
          Items at or below their reorder point, counting what’s already on order. Set reorder points on each product’s page, or import them from QuickBooks
          POS.
        </p>
      </div>

      {locations.length > 1 && (
        <form className="flex gap-2">
          <select name="location" defaultValue={location?.id} className="input w-56">
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          <button className="btn-secondary">Show</button>
        </form>
      )}

      {!location ? (
        <p className="card text-stone-600">Add a location first.</p>
      ) : count === 0 ? (
        <p className="card text-stone-600">Nothing at {location.name} needs reordering right now.</p>
      ) : (
        groups.map((g) => {
          const total = g.items.reduce((n, i) => n + i.unitCostMinor * i.suggestedQuantity, 0);
          return (
            <ActionForm key={g.supplier?.id ?? 'none'} action={orderFromSuggestions.bind(null, tenantId, location.id)} className="card space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-lg font-semibold">{g.supplier?.name ?? 'No supplier yet'}</h2>
                <span className="text-sm text-stone-500">
                  {g.items.length} {g.items.length === 1 ? 'item' : 'items'} · about {money(total)}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-stone-500">
                    <tr>
                      <th className="pb-2 font-medium">Order</th>
                      <th className="pb-2 font-medium">Item</th>
                      <th className="pb-2 text-right font-medium">On hand</th>
                      <th className="pb-2 text-right font-medium">On order</th>
                      <th className="pb-2 text-right font-medium">Reorder at</th>
                      <th className="pb-2 pl-3 font-medium">Quantity</th>
                      <th className="pb-2 text-right font-medium">Cost each</th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.items.map((i) => (
                      <tr key={i.variantId} className="border-t border-stone-100">
                        <td className="py-2">
                          <input type="checkbox" name={`include.${i.variantId}`} defaultChecked aria-label={`Order ${i.description}`} />
                          <input type="hidden" name={`cost.${i.variantId}`} value={i.unitCostMinor} />
                        </td>
                        <td className="py-2">
                          {i.description}
                          <div className="text-xs text-stone-500">{[i.sku, i.supplierSku && `their # ${i.supplierSku}`].filter(Boolean).join(' · ')}</div>
                        </td>
                        <td className={`py-2 text-right tabular-nums ${i.onHand <= 0 ? 'font-medium text-red-700' : 'text-amber-800'}`}>{i.onHand}</td>
                        <td className="py-2 text-right tabular-nums text-stone-500">{i.onOrder || '—'}</td>
                        <td className="py-2 text-right tabular-nums text-stone-500">{i.reorderPoint}</td>
                        <td className="py-2 pl-3">
                          <input
                            name={`qty.${i.variantId}`}
                            defaultValue={i.suggestedQuantity}
                            inputMode="numeric"
                            className="input w-24"
                            aria-label={`Quantity of ${i.description}`}
                          />
                        </td>
                        <td className="py-2 text-right tabular-nums">{money(i.unitCostMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {g.supplier ? (
                  <input type="hidden" name="supplierId" value={g.supplier.id} />
                ) : (
                  <select name="supplierId" defaultValue="" className="input w-56" aria-label="Supplier">
                    <option value="">Order from…</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                )}
                <button className="btn">Make a draft order{g.supplier ? ` for ${g.supplier.name}` : ''}</button>
                <span className="text-xs text-stone-500">You can still change it before placing it.</span>
              </div>
            </ActionForm>
          );
        })
      )}
    </div>
  );
}
