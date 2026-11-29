import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { formatDate, formatDateTime, homeTimeZone, zoneFinder } from '@/lib/time';
import { can, type CurrentTenant, type Customer, type CustomerPoints, type Location, type PriceLevelName } from '@/lib/types';
import { adjustPoints } from '../../loyalty-actions';
import { adjustAccount, deleteCustomer, updateCustomer, updateCustomerPricing } from '../../customer-actions';

export default async function CustomerPage({ params }: { params: Promise<{ tenantId: string; customerId: string }> }) {
  const { tenantId, customerId } = await params;
  const [current, customer, locations] = await Promise.all([
    api<CurrentTenant>('/tenant', { tenantId }),
    api<Customer>(`/customers/${customerId}`, { tenantId }),
    api<Location[]>('/locations?includeArchived=true', { tenantId }),
  ]);
  const loyaltyOn = current.enabledModules.includes('loyalty');
  const points = loyaltyOn ? await api<CustomerPoints>(`/loyalty/customers/${customerId}`, { tenantId }) : null;
  const tz = homeTimeZone(locations);
  const zoneOf = zoneFinder(locations);
  const money = (n: number) => formatMoney(n, current.tenant.currency);
  const canManage = can(current.membership.permissions, 'customers.manage');
  const levels = current.enabledModules.includes('catalog')
    ? await api<PriceLevelName[]>('/catalog/price-levels', { tenantId })
    : [2, 3, 4, 5].map((level) => ({ level, name: `Price ${level}` }));
  const levelName = (n: number) => (n === 1 ? 'Regular price' : (levels.find((l) => l.level === n)?.name ?? `Price ${n}`));
  const { storeCreditMinor, chargeMinor } = customer.accounts;
  const hasAccounts = storeCreditMinor !== 0 || chargeMinor !== 0 || customer.accountEntries.length > 0 || customer.chargeLimitMinor !== null;

  return (
    <div className="max-w-4xl space-y-6">
      <Link href={`/b/${tenantId}/customers`} className="text-sm text-stone-500 hover:underline">
        ← Customers
      </Link>
      <div className="card space-y-1">
        <h1 className="text-xl font-semibold">{customer.name}</h1>
        <p className="text-sm text-stone-600">{[customer.email, customer.phone].filter(Boolean).join(' · ') || 'No contact details'}</p>
        {customer.note && <p className="text-sm">{customer.note}</p>}
        <dl className="grid grid-cols-3 gap-4 pt-3 text-sm">
          <Stat label="Visits" value={String(customer.visits)} />
          <Stat label="Spent (after refunds)" value={money(customer.spentMinor)} />
          <Stat label="Last visit" value={customer.lastVisitAt ? formatDate(customer.lastVisitAt, tz) : '—'} />
        </dl>
      </div>

      {(hasAccounts || canManage || customer.priceLevel || customer.discountBps) && (
        <section className="space-y-2">
          <h2 className="font-medium">Store credit and account</h2>
          <div className="card space-y-4">
            <dl className="grid gap-4 text-sm sm:grid-cols-3">
              <Stat label="Store credit (theirs to spend)" value={money(storeCreditMinor)} />
              <Stat
                label={chargeMinor < 0 ? 'Charge account (in credit)' : 'Owed on charge account'}
                value={`${money(Math.abs(chargeMinor))}${customer.chargeLimitMinor !== null ? ` of ${money(customer.chargeLimitMinor)}` : ''}`}
              />
              <Stat
                label="Pricing"
                value={[
                  customer.priceLevel ? levelName(customer.priceLevel) : 'Regular price',
                  customer.discountBps ? `${customer.discountBps / 100}% off` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              />
            </dl>
            {customer.accountEntries.length > 0 && (
              <table className="w-full text-sm">
                <tbody>
                  {customer.accountEntries.map((e) => (
                    <tr key={e.id} className="border-t border-stone-100">
                      <td className="py-1.5 text-stone-500">{formatDate(e.createdAt, tz)}</td>
                      <td>
                        {e.account === 'store_credit' ? 'Store credit' : 'Charge account'}: {accountEntryLabel(e)}
                        {e.saleId && (
                          <>
                            {' '}
                            <Link href={`/b/${tenantId}/sales/${e.saleId}`} className="text-brand hover:underline">
                              {e.receiptNumber ? `#${e.receiptNumber}` : 'sale'}
                            </Link>
                          </>
                        )}
                        {e.by && <span className="text-stone-500"> · {e.by}</span>}
                      </td>
                      <td className={`text-right tabular-nums ${e.amountMinor < 0 ? 'text-red-700' : 'text-teal-700'}`}>
                        {e.amountMinor > 0 ? '+' : '−'}
                        {money(Math.abs(e.amountMinor))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {canManage && (
              <div className="space-y-2 border-t border-stone-100 pt-3">
                <ActionForm action={adjustAccount.bind(null, tenantId, customer.id, 'store_credit')} className="grid gap-2 sm:grid-cols-[9rem_1fr_13rem]">
                  <input name="amount" inputMode="decimal" placeholder="Credit (+ or −)" required className="input" />
                  <input name="note" placeholder="Reason" required className="input" />
                  <button className="btn-secondary">Adjust store credit</button>
                </ActionForm>
                <ActionForm action={adjustAccount.bind(null, tenantId, customer.id, 'charge')} className="grid gap-2 sm:grid-cols-[9rem_1fr_13rem]">
                  <input name="amount" inputMode="decimal" placeholder="Owed (+ or −)" required className="input" />
                  <input name="note" placeholder="Reason, e.g. paid by check" required className="input" />
                  <button className="btn-secondary">Adjust charge account</button>
                </ActionForm>
                <p className="text-xs text-stone-500">
                  Positive gives store credit or adds to what they owe; negative takes credit away or records a payment made elsewhere (a check by mail). At the
                  register, they can pay with store credit, charge to their account, or pay on account.
                </p>
              </div>
            )}
          </div>
        </section>
      )}

      {points && (
        <section className="space-y-2">
          <h2 className="font-medium">Loyalty points</h2>
          <div className="card space-y-3">
            <p>
              <span className="text-2xl font-semibold tabular-nums">{points.balance.toLocaleString('en-US')}</span> points
              <span className="ml-2 text-sm text-stone-500">
                {points.rewardsAvailable > 0
                  ? `${points.rewardsAvailable} reward${points.rewardsAvailable === 1 ? '' : 's'} of ${money(points.program.rewardValueMinor)} ready to use`
                  : `${points.program.rewardPoints - Math.max(0, points.balance)} more for ${money(points.program.rewardValueMinor)} off`}
              </span>
            </p>
            {points.entries.length > 0 && (
              <table className="w-full text-sm">
                <tbody>
                  {points.entries.map((e) => (
                    <tr key={e.id} className="border-t border-stone-100">
                      <td className="py-1.5 text-stone-500">{formatDate(e.createdAt, tz)}</td>
                      <td>
                        {e.kind === 'adjust' ? (
                          `Adjusted: ${e.note}`
                        ) : (
                          <>
                            {e.kind === 'earn' ? (e.points > 0 ? 'Earned on ' : 'Taken back on ') : e.points < 0 ? 'Reward used on ' : 'Reward returned on '}
                            {e.saleId ? (
                              <Link href={`/b/${tenantId}/sales/${e.saleId}`} className="hover:underline">
                                {e.receiptNumber ? `receipt #${e.receiptNumber}` : 'a sale'}
                              </Link>
                            ) : (
                              'a sale'
                            )}
                            {e.note && e.kind === 'redeem' && e.points > 0 && <span className="text-stone-500"> ({e.note.toLowerCase()})</span>}
                          </>
                        )}
                      </td>
                      <td className={`text-right tabular-nums ${e.points < 0 ? 'text-red-700' : 'text-teal-700'}`}>
                        {e.points > 0 ? '+' : ''}
                        {e.points}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {can(current.membership.permissions, 'loyalty.manage') && (
              <ActionForm action={adjustPoints.bind(null, tenantId, customer.id)} className="flex flex-wrap items-start gap-2 border-t border-stone-100 pt-3">
                <input name="points" inputMode="numeric" placeholder="Points (+ or −)" required className="input w-36" />
                <input name="note" placeholder="Reason, e.g. moved from paper card" required className="input min-w-48 flex-1" />
                <button className="btn-secondary">Adjust points</button>
              </ActionForm>
            )}
          </div>
        </section>
      )}

      <section className="space-y-2">
        <h2 className="font-medium">Purchases</h2>
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-stone-500">
              <tr>
                <th className="pb-2">Receipt</th>
                <th className="pb-2">When</th>
                <th className="pb-2">Location</th>
                <th className="pb-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {customer.sales.map((s) => (
                <tr key={s.id} className="border-t border-stone-100">
                  <td className="py-2">
                    <Link href={`/b/${tenantId}/sales/${s.id}`} className="font-medium hover:underline">
                      {s.receiptNumber ? `#${s.receiptNumber}` : 'View'}
                    </Link>
                    {s.status === 'voided' && <span className="ml-2 text-xs text-stone-500">voided</span>}
                  </td>
                  <td className="text-stone-500">{formatDateTime(s.completedAt ?? s.createdAt, zoneOf(s.locationId))}</td>
                  <td>{s.locationName}</td>
                  <td className="text-right tabular-nums">
                    {money(s.totalMinor)}
                    {s.refundedMinor > 0 && <span className="block text-xs text-red-700">refunded {money(s.refundedMinor)}</span>}
                  </td>
                </tr>
              ))}
              {customer.sales.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-4 text-stone-500">
                    {customer.importedHistory.length ? 'No purchases in Ample POS yet.' : 'No purchases yet.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {customer.importedHistory.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-medium">Before Ample POS</h2>
          <p className="text-sm text-stone-500">Purchases imported from your previous system.</p>
          <div className="card overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-stone-500">
                <tr>
                  <th className="pb-2">Receipt</th>
                  <th className="pb-2">Date</th>
                  <th className="pb-2">Items</th>
                  <th className="pb-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody>
                {customer.importedHistory.map((h, i) => (
                  <tr key={`${h.receipt ?? i}-${h.soldOn}`} className="border-t border-stone-100 align-top">
                    <td className="py-2 font-medium">{h.receipt ? `#${h.receipt}` : '—'}</td>
                    <td className="py-2 text-stone-500">{formatDate(`${h.soldOn}T12:00:00Z`, 'UTC')}</td>
                    <td className="py-2 text-stone-600">
                      <span className="line-clamp-2">{h.description}</span>
                    </td>
                    <td className="py-2 text-right tabular-nums">{money(h.totalMinor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {canManage && (
        <>
          <ActionForm
            key={`${customer.name}|${customer.email}|${customer.phone}|${customer.note}`}
            action={updateCustomer.bind(null, tenantId, customer.id)}
            className="card grid gap-3 sm:grid-cols-2"
          >
            <h2 className="font-medium sm:col-span-2">Edit details</h2>
            <label className="text-sm">
              Name
              <input name="name" defaultValue={customer.name} required className="input mt-1" />
            </label>
            <label className="text-sm">
              Email
              <input name="email" type="email" defaultValue={customer.email ?? ''} className="input mt-1" />
            </label>
            <label className="text-sm">
              Phone
              <input name="phone" type="tel" defaultValue={customer.phone ?? ''} className="input mt-1" />
            </label>
            <label className="text-sm">
              Note
              <input name="note" defaultValue={customer.note ?? ''} className="input mt-1" />
            </label>
            <div>
              <button className="btn">Save</button>
            </div>
          </ActionForm>

          <ActionForm
            key={`${customer.priceLevel}|${customer.discountBps}|${customer.chargeLimitMinor}`}
            action={updateCustomerPricing.bind(null, tenantId, customer.id)}
            className="card grid gap-3 sm:grid-cols-3"
          >
            <h2 className="font-medium sm:col-span-3">Pricing and account limit</h2>
            <label className="text-sm">
              Price level
              <select name="priceLevel" defaultValue={customer.priceLevel ? String(customer.priceLevel) : ''} className="input mt-1">
                <option value="">Regular price</option>
                {levels.map((l) => (
                  <option key={l.level} value={l.level}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              Discount %
              <input
                name="discount"
                inputMode="decimal"
                defaultValue={customer.discountBps ? String(customer.discountBps / 100) : ''}
                placeholder="None"
                className="input mt-1"
              />
            </label>
            <label className="text-sm">
              Charge account limit
              <input
                name="chargeLimit"
                inputMode="decimal"
                defaultValue={customer.chargeLimitMinor !== null ? (customer.chargeLimitMinor / 100).toFixed(2) : ''}
                placeholder="No limit set"
                className="input mt-1"
              />
            </label>
            <div className="sm:col-span-3">
              <button className="btn">Save pricing</button>
            </div>
          </ActionForm>

          <ActionForm action={deleteCustomer.bind(null, tenantId, customer.id)} className="card space-y-2 border-red-200">
            <h2 className="font-medium">Delete customer</h2>
            <p className="text-sm text-stone-600">
              Removes their name and contact details for good. Their past sales stay in your records, without a customer.
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="confirm" /> Delete {customer.name}’s details
            </label>
            <button className="btn-secondary text-red-700">Delete</button>
          </ActionForm>
        </>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-stone-500">{label}</dt>
      <dd className="text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function accountEntryLabel(e: Customer['accountEntries'][number]): string {
  if (e.kind === 'sale') return e.account === 'store_credit' ? 'Used on sale' : 'Charged on sale';
  if (e.kind === 'payment') return 'Payment on account';
  if (e.kind === 'refund') return e.note ?? (e.account === 'store_credit' ? 'Credit returned' : 'Charge taken off');
  return e.note ?? 'Adjusted';
}
