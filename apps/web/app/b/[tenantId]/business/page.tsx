import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { businessTabs, PageTabs } from '@/components/page-tabs';
import { api } from '@/lib/api';
import { can, type CurrentTenant } from '@/lib/types';
import { removeLogo, renameBusiness, uploadLogo } from '../actions';

/** Who the business is: its name, and where the rest of setting it up lives. */
export default async function BusinessPage({ params }: { params: Promise<{ tenantId: string }> }) {
  const { tenantId } = await params;
  const current = await api<CurrentTenant>('/tenant', { tenantId });
  const perms = current.membership.permissions;
  const base = `/b/${tenantId}`;
  const steps = [
    { href: `${base}/billing`, label: 'Billing', what: 'Your Ample POS plan and payment.', show: can(perms, 'billing.manage') },
    {
      href: `${base}/import`,
      label: 'Import & export',
      what: 'Bring in products, customers and history from your old system.',
      show: can(perms, 'data.manage'),
    },
  ].filter((s) => s.show);
  return (
    <div className="max-w-xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Business details</h1>
        <p className="mt-1 text-sm text-stone-600">Your business name shows on receipts, the register and everywhere your team signs in.</p>
      </div>
      <PageTabs label="Business details" tabs={businessTabs(tenantId)} current={`${base}/business`} />
      {can(perms, 'tenant.manage') && !current.support ? (
        <ActionForm action={renameBusiness.bind(null, tenantId)} className="card grid gap-3">
          <label className="block text-sm">
            Business name
            <input name="name" defaultValue={current.tenant.name} required maxLength={100} className="input mt-1" />
          </label>
          <p className="text-sm text-stone-600">Currency: {current.tenant.currency}</p>
          <button className="btn justify-self-start">Save</button>
        </ActionForm>
      ) : (
        <div className="card space-y-1 text-sm">
          <p className="font-medium">{current.tenant.name}</p>
          <p className="text-stone-600">Currency: {current.tenant.currency}</p>
        </div>
      )}
      <div className="card space-y-3">
        <h2 className="font-semibold">Logo</h2>
        {current.logoUpdatedAt ? (
          // eslint-disable-next-line @next/next/no-img-element -- served by our own route with the session
          <img
            src={`${base}/business/logo?v=${encodeURIComponent(current.logoUpdatedAt)}`}
            alt={`${current.tenant.name} logo`}
            className="max-h-32 max-w-full rounded border border-stone-200 bg-white object-contain p-2"
          />
        ) : (
          <p className="text-sm text-stone-600">No logo yet.</p>
        )}
        {can(perms, 'tenant.manage') && !current.support && (
          <>
            <ActionForm action={uploadLogo.bind(null, tenantId)} className="grid gap-3">
              <label className="block text-sm">
                {current.logoUpdatedAt ? 'Replace logo' : 'Upload a logo'}
                <input name="logo" type="file" accept="image/png,image/jpeg,image/webp" required className="mt-1 block text-sm" />
              </label>
              <p className="text-xs text-stone-500">PNG, JPEG or WebP, up to 1 MB.</p>
              <button className="btn justify-self-start">Save logo</button>
            </ActionForm>
            {current.logoUpdatedAt && (
              <ActionForm action={removeLogo.bind(null, tenantId)}>
                <button className="text-sm text-red-700 hover:underline">Remove logo</button>
              </ActionForm>
            )}
          </>
        )}
      </div>
      {steps.length > 0 && (
        <div className="card space-y-3">
          <h2 className="font-semibold">Setting up</h2>
          <ul className="space-y-2 text-sm">
            {steps.map((s) => (
              <li key={s.href}>
                <Link href={s.href} className="font-medium text-brand hover:underline">
                  {s.label}
                </Link>
                <span className="text-stone-600"> — {s.what}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
