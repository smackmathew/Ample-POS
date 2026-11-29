import { ActionForm } from '@/components/action-form';
import { api } from '@/lib/api';
import { formatMoney, moneyInput } from '@/lib/money';
import type { Supplier, Variant, VariantDetails as Details } from '@/lib/types';
import { setLevelPrices, setReorderPoints, setVariantSuppliers } from '../../catalog-actions';

/** Price levels 2–5, suppliers and per-store reorder points for one variant. */
export async function VariantDetails(props: {
  tenantId: string;
  variant: Variant;
  currency: string;
  canManage: boolean;
  canAdjust: boolean;
  suppliers: Supplier[] | null;
}) {
  const { tenantId, variant, currency, canManage, canAdjust, suppliers } = props;
  const d = await api<Details>(`/catalog/variants/${variant.id}/details`, { tenantId });
  const levelPrice = (level: number) => d.prices[String(level) as '2'];
  const setLevels = d.levels.filter((l) => levelPrice(l.level) !== undefined);
  const rows = [...d.suppliers, ...Array.from({ length: suppliers ? 2 : 0 }, () => null)];
  const low = d.reorderPoints.filter((r) => r.reorderPoint !== null && r.onHand <= r.reorderPoint);

  return (
    <details className="rounded-lg border border-stone-200 bg-white">
      <summary className="cursor-pointer px-4 py-2 text-sm">
        <span className="font-medium">{variant.name}: prices, suppliers and reordering</span>
        <span className="ml-2 text-stone-500">
          {setLevels.length > 0 && `${setLevels.length} level ${setLevels.length === 1 ? 'price' : 'prices'}`}
          {d.suppliers.length > 0 && ` · ${d.suppliers.length} ${d.suppliers.length === 1 ? 'supplier' : 'suppliers'}`}
        </span>
        {low.length > 0 && (
          <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">
            Low at {low.map((r) => r.locationName).join(', ')}
          </span>
        )}
      </summary>
      <div className="space-y-5 border-t border-stone-100 px-4 py-4">
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Price levels</h3>
          <p className="text-xs text-stone-500">
            Regular price is {formatMoney(variant.priceMinor, currency)}. Leave a level blank to use the regular price for customers on that level.
          </p>
          {canManage ? (
            <ActionForm action={setLevelPrices.bind(null, tenantId, variant.id)} className="grid gap-2 sm:grid-cols-5">
              {d.levels.map((l) => (
                <label key={l.level} className="text-xs text-stone-500">
                  {l.name}
                  <input name={`price${l.level}`} defaultValue={moneyInput(levelPrice(l.level) ?? null)} inputMode="decimal" className="input mt-1" />
                </label>
              ))}
              <button className="btn-secondary self-end">Save prices</button>
            </ActionForm>
          ) : (
            <ul className="text-sm">
              {d.levels.map((l) => (
                <li key={l.level}>
                  {l.name}: {levelPrice(l.level) !== undefined ? formatMoney(levelPrice(l.level)!, currency) : 'regular price'}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Suppliers</h3>
          {suppliers && canManage ? (
            suppliers.length === 0 ? (
              <p className="text-sm text-stone-500">Add suppliers under Purchasing first.</p>
            ) : (
              <ActionForm action={setVariantSuppliers.bind(null, tenantId, variant.id)} className="space-y-2">
                {rows.map((s, i) => (
                  <div key={i} className="grid items-center gap-2 sm:grid-cols-[2fr_1fr_1fr_auto]">
                    <select name={`s${i}.supplier`} defaultValue={s?.supplierId ?? ''} className="input" aria-label="Supplier">
                      <option value="">{s ? 'Remove this supplier' : 'Add a supplier…'}</option>
                      {suppliers.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.name}
                        </option>
                      ))}
                    </select>
                    <input name={`s${i}.sku`} defaultValue={s?.supplierSku ?? ''} placeholder="Their part number" className="input" />
                    <input name={`s${i}.cost`} defaultValue={moneyInput(s?.costMinor ?? null)} placeholder="Their cost" inputMode="decimal" className="input" />
                    <label className="flex items-center gap-1 text-xs text-stone-600">
                      <input type="radio" name="primary" value={String(i)} defaultChecked={s?.isPrimary ?? false} /> Main
                    </label>
                  </div>
                ))}
                <button className="btn-secondary">Save suppliers</button>
              </ActionForm>
            )
          ) : d.suppliers.length === 0 ? (
            <p className="text-sm text-stone-500">{suppliers ? 'None yet.' : 'Turn on Purchasing to keep suppliers for items.'}</p>
          ) : (
            <ul className="text-sm">
              {d.suppliers.map((s) => (
                <li key={s.supplierId}>
                  {s.name}
                  {s.isPrimary && <span className="text-stone-500"> (main)</span>}
                  {s.supplierSku && ` · ${s.supplierSku}`}
                  {s.costMinor !== null && ` · ${formatMoney(s.costMinor, currency)}`}
                </li>
              ))}
            </ul>
          )}
        </div>

        {variant.trackInventory && (
          <div className="space-y-2">
            <h3 className="text-sm font-medium">Reorder points</h3>
            <p className="text-xs text-stone-500">
              When stock at a store drops to its reorder point, Stock levels flags it as low. Leave blank for no reorder point.
            </p>
            <ActionForm
              action={setReorderPoints.bind(
                null,
                tenantId,
                variant.id,
                d.reorderPoints.map((r) => r.locationId),
              )}
              className="space-y-2"
            >
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-stone-500">
                  <tr>
                    <th className="pb-1 font-medium">Location</th>
                    <th className="pb-1 text-right font-medium">On hand</th>
                    <th className="pb-1 pl-3 font-medium">Reorder point</th>
                    <th className="pb-1 pl-3 font-medium">Order quantity</th>
                  </tr>
                </thead>
                <tbody>
                  {d.reorderPoints.map((r) => {
                    const isLow = r.reorderPoint !== null && r.onHand <= r.reorderPoint;
                    return (
                      <tr key={r.locationId} className="border-t border-stone-100">
                        <td className="py-1.5">{r.locationName}</td>
                        <td className={`py-1.5 text-right tabular-nums ${isLow ? 'font-medium text-amber-800' : ''}`}>{r.onHand}</td>
                        <td className="py-1.5 pl-3">
                          <input
                            name={`${r.locationId}.point`}
                            defaultValue={r.reorderPoint ?? ''}
                            inputMode="numeric"
                            disabled={!canAdjust}
                            className="input w-28"
                          />
                        </td>
                        <td className="py-1.5 pl-3">
                          <input
                            name={`${r.locationId}.qty`}
                            defaultValue={r.reorderQuantity ?? ''}
                            inputMode="numeric"
                            disabled={!canAdjust}
                            className="input w-28"
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {canAdjust && <button className="btn-secondary">Save reorder points</button>}
            </ActionForm>
          </div>
        )}
      </div>
    </details>
  );
}
