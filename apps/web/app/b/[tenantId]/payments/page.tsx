import { ActionForm } from '@/components/action-form';
import { api } from '@/lib/api';
import type { Device, Location } from '@/lib/types';
import {
  addCardReader,
  connectHelcim,
  connectOwn,
  openDashboard,
  pairCardReader,
  refreshMerchant,
  removeCardReader,
  startHelcimSignup,
  startPlatform,
  turnOffCards,
} from '../payments-actions';

interface MerchantView {
  mode: 'off' | 'platform' | 'own' | 'helcim';
  ready: boolean;
  message: string | null;
  simulated: boolean;
  ownKeysSupported: boolean;
  platform: {
    accountId: string;
    chargesEnabled: boolean | null;
    payoutsEnabled: boolean | null;
    requirementsDue: string[];
    disabledReason: string | null;
  } | null;
  own: { accountId: string; businessName: string | null; livemode: boolean | null; webhookConfigured: boolean } | null;
  ownWebhookUrl: string;
  helcim: { connected: boolean; webhookConfigured: boolean; webhookUrl: string; signupStartedAt: string | null; partnerSignup: boolean };
  statusSyncedAt: string | null;
}

interface CardReader {
  id: string;
  code: string;
  name: string;
  locationId: string;
  locationName: string;
  deviceId: string | null;
  deviceName: string | null;
}

/** Stripe's requirement codes, in words. */
const DUE: Record<string, string> = {
  external_account: 'a bank account for payouts',
  'business_profile.url': 'your website',
  'business_profile.mcc': 'what your business sells',
  tos_acceptance: 'accepting Stripe’s terms',
  'individual.verification.document': 'a photo ID',
  'individual.id_number': 'your tax ID',
};
const due = (code: string) => DUE[code] ?? code.replace(/[._]/g, ' ');

export default async function PaymentsPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ onboarding?: string }>;
}) {
  const { tenantId } = await params;
  const { onboarding } = await searchParams;
  // Back from Stripe's form: read the latest status first.
  if (onboarding) await api('/payments/merchant/refresh', { tenantId, method: 'POST' }).catch(() => null);
  const m = await api<MerchantView>('/payments/merchant', { tenantId });
  const platformOn = m.mode === 'platform';
  const ownOn = m.mode === 'own';
  const helcimOn = m.mode === 'helcim';
  const [readers, locations, devices] = m.helcim.connected
    ? await Promise.all([
        api<{ readers: CardReader[] }>('/payments/card-readers', { tenantId }).then((r) => r.readers),
        api<Location[]>('/locations', { tenantId }),
        // Seeing registers needs devices.manage; without it, readers simply aren't paired.
        api<Device[]>('/devices', { tenantId }).catch(() => [] as Device[]),
      ])
    : [[], [], []];
  const stores = locations.filter((l) => l.kind === 'store');
  const registers = devices.filter((d) => d.status === 'active');

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Card payments</h1>
        <p className="mt-1 text-stone-600">Choose how your registers take cards. Cash and gift cards work either way.</p>
      </div>

      <section className={`card ${m.ready ? 'border-teal-200 bg-teal-50' : 'border-amber-200 bg-amber-50'}`}>
        <p className="font-medium">
          {m.ready
            ? m.simulated && m.mode !== 'own' && m.mode !== 'helcim'
              ? 'Test mode: cards go to the payment simulator'
              : `Taking cards with ${helcimOn ? 'Helcim' : ownOn ? 'your own Stripe account' : 'Ample POS payments'}`
            : 'Not taking cards yet'}
        </p>
        {m.message && <p className="text-sm">{m.message}</p>}
        {onboarding === 'retry' && <p className="text-sm">The Stripe link expired. Continue setup to get a fresh one.</p>}
      </section>

      <section className={`card space-y-3 ${platformOn ? 'border-brand' : ''}`}>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-medium">Ample POS payments</h2>
          <span className="text-xs text-stone-500">Recommended · powered by Stripe</span>
        </div>
        <p className="text-sm text-stone-600">
          Stripe sets up an account for your business in a few minutes: your details, a bank account for payouts and an ID check, on Stripe’s secure form. Money
          goes straight to your bank. Ample POS takes no fee; Stripe’s standard card fees apply.
        </p>
        {platformOn && m.platform && (
          <div className="rounded-md bg-stone-50 p-3 text-sm">
            <p>
              Taking cards: <strong>{m.platform.chargesEnabled ? 'yes' : 'not yet'}</strong> · Payouts to your bank:{' '}
              <strong>{m.platform.payoutsEnabled ? 'yes' : 'not yet'}</strong>
            </p>
            {m.platform.requirementsDue.length > 0 && <p className="mt-1">Stripe still needs: {m.platform.requirementsDue.map(due).join(', ')}.</p>}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <ActionForm action={startPlatform.bind(null, tenantId)}>
            <button className={platformOn ? 'btn-secondary' : 'btn'}>
              {platformOn
                ? m.platform?.requirementsDue.length || !m.platform?.chargesEnabled
                  ? 'Continue setup with Stripe'
                  : 'Update details with Stripe'
                : m.platform
                  ? 'Switch back to Ample POS payments'
                  : 'Set up with Stripe'}
            </button>
          </ActionForm>
          {platformOn && m.platform?.chargesEnabled && !m.simulated && (
            <ActionForm action={openDashboard.bind(null, tenantId)}>
              <button className="btn-secondary">Payouts and balance (Stripe)</button>
            </ActionForm>
          )}
          {(platformOn || ownOn) && (
            <ActionForm action={refreshMerchant.bind(null, tenantId)}>
              <button className="btn-secondary">Check status</button>
            </ActionForm>
          )}
        </div>
      </section>

      <section className={`card space-y-3 ${ownOn ? 'border-brand' : ''}`}>
        <h2 className="font-medium">Use your own Stripe account</h2>
        <p className="text-sm text-stone-600">
          Already have Stripe? Connect it with a secret key from Stripe → Developers → API keys. The key is stored encrypted and never shown again.
        </p>
        {ownOn && m.own && (
          <div className="rounded-md bg-stone-50 p-3 text-sm">
            Connected: <strong>{m.own.businessName ?? m.own.accountId}</strong> ({m.own.accountId}) · {m.own.livemode ? 'live' : 'test mode'}
            {!m.own.webhookConfigured && <p className="mt-1 text-amber-800">Add a webhook (below) so payments finished on the reader update right away.</p>}
          </div>
        )}
        {m.ownKeysSupported ? (
          <ActionForm action={connectOwn.bind(null, tenantId)} className="space-y-2">
            <input name="secretKey" placeholder="sk_live_… or rk_live_…" required autoComplete="off" className="input" />
            <input name="webhookSecret" placeholder="Webhook signing secret, whsec_… (optional)" autoComplete="off" className="input" />
            <p className="text-xs text-stone-500">
              For the webhook, add an endpoint in Stripe → Developers → Webhooks at <code className="break-all">{m.ownWebhookUrl}</code> for the events
              payment_intent.succeeded, payment_intent.payment_failed and payment_intent.canceled, then paste its signing secret here.
            </p>
            <button className={ownOn ? 'btn-secondary' : 'btn'}>{ownOn ? 'Replace key' : 'Connect my Stripe account'}</button>
          </ActionForm>
        ) : (
          <p className="text-sm text-stone-500">Not available on this server yet (it needs SECRETS_KEY).</p>
        )}
      </section>

      <section className={`card space-y-3 ${helcimOn ? 'border-brand' : ''}`}>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-medium">Helcim</h2>
          <span className="text-xs text-stone-500">Interchange-plus pricing · Smart Terminal and Card Reader</span>
        </div>
        <p className="text-sm text-stone-600">
          Take cards on Helcim readers. Ample POS sends the amount to the reader by the code it shows in Pairing mode; the customer taps, inserts or swipes, and
          the sale completes on its own.
        </p>
        {m.helcim.connected && (
          <div className="rounded-md bg-stone-50 p-3 text-sm">
            Helcim account connected{helcimOn ? '' : ' (not in use: connect it again to switch to Helcim)'}.
            {!m.helcim.webhookConfigured && <p className="mt-1 text-amber-800">Add the webhook (below) so sales complete the moment the card is approved.</p>}
          </div>
        )}
        {!m.helcim.connected && m.helcim.partnerSignup && (
          <div className="space-y-2">
            {m.helcim.signupStartedAt && (
              <p className="text-sm text-stone-600">
                You started a Helcim application. Helcim reviews it (usually within a business day) and Ample POS switches on as soon as it’s approved.
              </p>
            )}
            <ActionForm action={startHelcimSignup.bind(null, tenantId)}>
              <button className="btn">{m.helcim.signupStartedAt ? 'Continue my Helcim application' : 'Open a Helcim account'}</button>
            </ActionForm>
          </div>
        )}
        {m.ownKeysSupported ? (
          <details open={!m.helcim.partnerSignup && !m.helcim.connected} className="text-sm">
            <summary className="cursor-pointer text-stone-700">
              {m.helcim.connected ? 'Replace the API token or webhook' : 'Already have Helcim? Connect it'}
            </summary>
            <ActionForm action={connectHelcim.bind(null, tenantId)} className="mt-2 space-y-2">
              <input name="apiToken" placeholder="Helcim API token" required autoComplete="off" className="input" />
              <p className="text-xs text-stone-500">
                In Helcim: All Tools → Integrations → API Access Configuration → New API Access. Give it access to General, Transaction Processing (Admin) and
                Payment Hardware.
              </p>
              <input name="verifierToken" placeholder="Webhook verifier token (optional)" autoComplete="off" className="input" />
              <p className="text-xs text-stone-500">
                For the webhook: Helcim → All Tools → Integrations → Webhooks. Turn it on, set the URL to{' '}
                <code className="break-all">{m.helcim.webhookUrl}</code>, tick Card Transaction and Terminal Cancel, and paste the verifier token here.
              </p>
              <button className={helcimOn ? 'btn-secondary' : 'btn'}>{m.helcim.connected ? (helcimOn ? 'Save' : 'Switch to Helcim') : 'Connect Helcim'}</button>
            </ActionForm>
          </details>
        ) : (
          <p className="text-sm text-stone-500">Not available on this server yet (it needs SECRETS_KEY).</p>
        )}
      </section>

      {m.helcim.connected && (
        <section className="card space-y-3">
          <h2 className="font-medium">Card readers</h2>
          <p className="text-sm text-stone-600">
            Sign in on each Helcim reader and put it in Pairing mode to see its 4-character code. Pair a reader with a register and that register always uses
            it; otherwise registers use the store’s only reader, or ask which one.
          </p>
          {readers.length > 0 && (
            <ul className="divide-y divide-stone-100">
              {readers.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <div>
                    <p className="font-medium">
                      {r.name} <span className="font-mono text-stone-500">{r.code}</span>
                    </p>
                    <p className="text-stone-500">{r.locationName}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <ActionForm action={pairCardReader.bind(null, tenantId, r.id)} className="flex items-center gap-2">
                      <select name="deviceId" defaultValue={r.deviceId ?? ''} className="input py-1">
                        <option value="">Any register at this store</option>
                        {registers
                          .filter((d) => d.locationId === r.locationId)
                          .map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.name}
                            </option>
                          ))}
                      </select>
                      <button className="btn-secondary py-1">Save</button>
                    </ActionForm>
                    <ActionForm action={removeCardReader.bind(null, tenantId, r.id)}>
                      <button className="btn-secondary py-1 text-red-700">Remove</button>
                    </ActionForm>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <ActionForm action={addCardReader.bind(null, tenantId)} className="grid gap-2 sm:grid-cols-2">
            <input name="code" placeholder="Reader code, e.g. A1B2" required maxLength={4} autoComplete="off" className="input font-mono uppercase" />
            <input name="name" placeholder="Name, e.g. Front counter" required maxLength={80} className="input" />
            <select name="locationId" required className="input" defaultValue={stores[0]?.id}>
              {stores.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
            <select name="deviceId" className="input" defaultValue="">
              <option value="">Any register at the store</option>
              {registers.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({stores.find((l) => l.id === d.locationId)?.name ?? 'other store'})
                </option>
              ))}
            </select>
            <div className="sm:col-span-2">
              <button className="btn">Add card reader</button>
            </div>
          </ActionForm>
        </section>
      )}

      {(platformOn || ownOn || helcimOn) && (
        <ActionForm action={turnOffCards.bind(null, tenantId)} className="card space-y-2 border-red-200">
          <h2 className="font-medium">Stop taking cards</h2>
          <p className="text-sm text-stone-600">
            Registers stop offering card payments. Earlier card sales can still be refunded, and you can turn cards back on without setting up again.
          </p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="confirm" /> Turn off card payments
          </label>
          <button className="btn-secondary text-red-700">Turn off</button>
        </ActionForm>
      )}
    </div>
  );
}
