import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HELCIM_FETCH, type HelcimTransaction } from '../src/payments/helcim.provider';
import { Client, createTestApp, unique } from './helpers';

const TOKEN = 'helcim-api-token-good-1234';
const PARTNER = 'f29104118c0d65';
const PARTNER_API = 'partner-api-token-5678';

/**
 * A fake Helcim: connection test, devices, terminal purchases (put on a
 * reader, then "paid" by the test), card transactions, refunds and partner
 * prefill. Records every call.
 */
function fakeHelcim() {
  const calls: { method: string; path: string; token: string; partner: string | null; idempotency: string | null; body: Record<string, unknown> | null }[] = [];
  const devices = new Set(['AB12', 'CD34', 'EF56']);
  const busy = new Set<string>();
  /** What's showing on each reader: amount (dollars) and invoice number. */
  const onReader = new Map<string, { amount: number; invoiceNumber: string }>();
  /** Debit refunds waiting on a reader for the customer's card. */
  const refundOnReader = new Map<string, { amount: number; originalTransactionId: number }>();
  const transactions: HelcimTransaction[] = [];
  let n = 1000;
  const json = (body: unknown, status = 200) => new Response(body === null ? '' : JSON.stringify(body), { status });
  const impl = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v2/, '');
    const headers = init.headers as Record<string, string>;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({
      method: String(init.method),
      path: path + u.search,
      token: headers['api-token'] ?? headers.Authorization ?? '',
      partner: headers['partner-token'] ?? null,
      idempotency: headers['idempotency-key'] ?? null,
      body,
    });
    if (path === '/applications/prefill')
      return headers.Authorization === `Bearer ${PARTNER_API}` ? json({ ok: true }) : json({ errors: ['Unauthorized'] }, 401);
    if (headers['api-token'] !== TOKEN) return json({ errors: ['Unauthorized'] }, 401);
    if (path === '/connection-test') return json({ message: 'Connected' });
    if (path === '/devices') {
      const code = u.searchParams.get('code');
      return json(devices.has(code!) ? [{ code, dateCreated: '2026-01-01' }] : []);
    }
    const purchase = /^\/devices\/([^/]+)\/payment\/purchase$/.exec(path);
    if (purchase) {
      const code = purchase[1]!;
      if (!devices.has(code)) return json({ errors: ['Device not found'] }, 404);
      if (busy.has(code)) return json({ errors: ['Device not listening'] }, 409);
      onReader.set(code, { amount: Number(body!.transactionAmount), invoiceNumber: String(body!.invoiceNumber) });
      return json(null, 202);
    }
    const refund = /^\/devices\/([^/]+)\/payment\/refund$/.exec(path);
    if (refund) {
      const code = refund[1]!;
      if (!devices.has(code)) return json({ errors: ['Device not found'] }, 404);
      if (busy.has(code)) return json({ errors: ['Device not listening'] }, 409);
      refundOnReader.set(code, { amount: Number(body!.transactionAmount), originalTransactionId: Number(body!.originalTransactionId) });
      return json(null, 202);
    }
    if (path === '/card-transactions') {
      const inv = u.searchParams.get('invoiceNumber');
      return json(transactions.filter((t) => !inv || t.invoiceNumber === inv));
    }
    const one = /^\/card-transactions\/(\d+)$/.exec(path);
    if (one) {
      const t = transactions.find((t) => t.transactionId === Number(one[1]));
      return t ? json(t) : json({ errors: ['Not found'] }, 404);
    }
    if (path === '/payment/refund') {
      const t: HelcimTransaction = { transactionId: ++n, status: 'APPROVED', type: 'refund', amount: Number(body!.amount), invoiceNumber: undefined };
      transactions.push(t);
      return json(t);
    }
    return json({ errors: [`unhandled ${path}`] }, 404);
  }) as unknown as typeof fetch;

  /** The customer taps (or the card is declined) on a reader: returns the new transaction id. */
  const present = (code: string, outcome: 'APPROVED' | 'DECLINED', cardType = 'VI') => {
    const p = onReader.get(code)!;
    onReader.delete(code);
    const t: HelcimTransaction = {
      transactionId: ++n,
      status: outcome,
      type: 'purchase',
      amount: p.amount,
      currency: 'USD',
      cardType,
      cardNumber: '4242********4242',
      invoiceNumber: p.invoiceNumber,
    };
    transactions.push(t);
    return t.transactionId;
  };
  /** The customer's debit card on the reader for a refund. Helcim's refund carries the card, not our invoice number. */
  const presentRefund = (code: string, outcome: 'APPROVED' | 'DECLINED') => {
    const r = refundOnReader.get(code)!;
    refundOnReader.delete(code);
    const original = transactions.find((t) => t.transactionId === r.originalTransactionId)!;
    transactions.push({
      transactionId: ++n,
      status: outcome,
      type: 'refund',
      amount: r.amount,
      currency: 'USD',
      cardType: 'DB',
      cardNumber: original.cardNumber,
    });
  };
  return { calls, devices, busy, onReader, refundOnReader, transactions, impl, present, presentRefund };
}

const secretsKey = randomBytes(32).toString('base64');
const verifier = randomBytes(24).toString('base64');
const partnerVerifier = randomBytes(24).toString('base64');

function signed(secret: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const id = `msg_${randomUUID()}`;
  const t = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', Buffer.from(secret, 'base64')).update(`${id}.${t}.${body}`).digest('base64');
  return { body, headers: { 'webhook-id': id, 'webhook-timestamp': t, 'webhook-signature': `v1,${sig}` } };
}

describe('Helcim card payments', () => {
  const helcim = fakeHelcim();
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp({
      env: {
        SECRETS_KEY: secretsKey,
        WEB_URL: 'https://hub.example',
        HELCIM_PARTNER_TOKEN: PARTNER,
        HELCIM_PARTNER_API_TOKEN: PARTNER_API,
        HELCIM_PARTNER_VERIFIER_TOKEN: partnerVerifier,
      },
      providers: [[HELCIM_FETCH, helcim.impl]],
    });
  });
  afterAll(async () => {
    await app?.close();
  });

  async function shop() {
    const owner = await Client.signIn(app);
    await owner.createBusiness('Maple Hardware');
    for (const m of ['catalog', 'pos']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
    const location = (await owner.post('/locations', { name: 'Main St', timezone: 'America/Chicago' }).expect(201)).body;
    const hammer = (
      await owner.post('/catalog/products', { name: 'Hammer', variants: [{ priceMinor: 2599, sku: unique('H'), trackInventory: false }] }).expect(201)
    ).body.variants[0];
    const register = (await owner.post('/registers/sessions', { locationId: location.id, openingFloatMinor: 0 }).expect(201)).body;
    const sale = async () =>
      (await owner.post('/sales', { id: randomUUID(), registerSessionId: register.id, lines: [{ variantId: hammer.id, quantity: 1 }] }).expect(201)).body;
    return { owner, location, register, sale };
  }

  const hook = (tenantId: string, payload: unknown, secret = verifier) => {
    const { body, headers } = signed(secret, payload);
    return request(app.getHttpServer()).post(`/webhooks/helcim/merchant/${tenantId}`).set('Content-Type', 'application/json').set(headers).send(body);
  };

  it('connects with an API token, pairs a reader, and completes a card sale from the webhook', async () => {
    const { owner, location, sale } = await shop();
    await owner.put('/payments/merchant/helcim', { apiToken: 'wrong-token-123456' }).expect(409);
    let view = (await owner.put('/payments/merchant/helcim', { apiToken: TOKEN, verifierToken: verifier }).expect(200)).body;
    expect(view).toMatchObject({ mode: 'helcim', ready: true, helcim: { connected: true, webhookConfigured: true, partnerSignup: true } });
    expect(view.helcim.webhookUrl).toMatch(new RegExp(`/webhooks/helcim/merchant/${owner.tenantId}$`));
    expect(JSON.stringify(view)).not.toContain(TOKEN);

    // No reader yet: the register is told to pair one.
    const s0 = await sale();
    const none = await owner.post(`/sales/${s0.id}/payments`, { id: randomUUID(), method: 'card' }).expect(409);
    expect(none.body.code).toBe('card_reader');

    await owner.post('/payments/card-readers', { code: 'zz99', name: 'Counter', locationId: location.id }).expect(409);
    const reader = (await owner.post('/payments/card-readers', { code: 'ab12', name: 'Counter', locationId: location.id }).expect(201)).body;
    expect(reader.code).toBe('AB12');
    await owner.post('/payments/card-readers', { code: 'AB12', name: 'Again', locationId: location.id }).expect(409);

    const paymentId = randomUUID();
    const card = (await owner.post(`/sales/${s0.id}/payments`, { id: paymentId, method: 'card' }).expect(201)).body;
    expect(card.payment).toMatchObject({ status: 'pending', provider: 'helcim', providerRef: paymentId });
    expect(helcim.onReader.get('AB12')).toEqual({ amount: 25.99, invoiceNumber: paymentId });
    const put = helcim.calls.findLast((c) => c.path === '/devices/AB12/payment/purchase')!;
    expect(put).toMatchObject({ token: TOKEN, partner: PARTNER, body: { currency: 'USD', transactionAmount: 25.99, invoiceNumber: paymentId } });

    // Checking before the customer pays changes nothing.
    expect((await owner.post(`/sales/${s0.id}/payments/${paymentId}/sync`, {}).expect(201)).body.status).toBe('open');

    const txId = helcim.present('AB12', 'APPROVED');
    await hook(owner.tenantId!, { id: String(txId), type: 'cardTransaction' }, 'bm90LXRoZS1zZWNyZXQ=').expect(400);
    await hook(owner.tenantId!, { id: String(txId), type: 'cardTransaction' }).expect(200);
    const paid = (await owner.get(`/sales/${s0.id}`).expect(200)).body;
    expect(paid.status).toBe('completed');
    expect(paid.payments[0]).toMatchObject({ status: 'succeeded', provider: 'helcim' });

    // A credit card refund goes back through Helcim's Payment API.
    const refund = await owner
      .post(`/sales/${s0.id}/refunds`, { id: randomUUID(), lines: [{ saleLineId: paid.lines[0].id, quantity: 1 }], restock: false })
      .expect(201);
    expect(JSON.stringify(refund.body)).toContain('succeeded');
    const r = helcim.calls.findLast((c) => c.path === '/payment/refund')!;
    expect(r.body).toMatchObject({ originalTransactionId: txId, amount: 25.99 });
    expect(r.idempotency).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('records a decline, asks which reader when a store has several, and handles a cancel on the reader', async () => {
    const { owner, location, sale } = await shop();
    await owner.put('/payments/merchant/helcim', { apiToken: TOKEN, verifierToken: verifier }).expect(200);
    await owner.post('/payments/card-readers', { code: 'CD34', name: 'Front', locationId: location.id }).expect(201);
    const back = (await owner.post('/payments/card-readers', { code: 'EF56', name: 'Back', locationId: location.id }).expect(201)).body;
    expect((await owner.get('/payments/card-readers').expect(200)).body.readers.map((r: { name: string }) => r.name)).toEqual(['Back', 'Front']);

    const s = await sale();
    const ask = await owner.post(`/sales/${s.id}/payments`, { id: randomUUID(), method: 'card' }).expect(409);
    expect(ask.body).toMatchObject({ code: 'choose_card_reader' });
    expect(ask.body.readers).toHaveLength(2);

    // The reader is busy with something else.
    helcim.busy.add('EF56');
    const busy = await owner.post(`/sales/${s.id}/payments`, { id: randomUUID(), method: 'card', readerId: back.id }).expect(409);
    expect(busy.body.message).toMatch(/isn’t listening/);
    helcim.busy.delete('EF56');

    const declined = randomUUID();
    await owner.post(`/sales/${s.id}/payments`, { id: declined, method: 'card', readerId: back.id }).expect(201);
    const txId = helcim.present('EF56', 'DECLINED');
    await hook(owner.tenantId!, { id: String(txId), type: 'cardTransaction' }).expect(200);
    let now = (await owner.get(`/sales/${s.id}`).expect(200)).body;
    expect(now.status).toBe('open');
    expect(now.payments[0]).toMatchObject({ status: 'canceled', lastError: 'The card was declined' });

    // Canceled by the customer on the reader.
    const second = randomUUID();
    await owner.post(`/sales/${s.id}/payments`, { id: second, method: 'card', readerId: back.id }).expect(201);
    await hook(owner.tenantId!, {
      type: 'terminalCancel',
      data: { invoiceNumber: second, deviceCode: 'EF56', transactionAmount: 25.99, currency: 'USD' },
    }).expect(200);
    now = (await owner.get(`/sales/${s.id}`).expect(200)).body;
    expect(now.payments.find((p: { id: string }) => p.id === second)).toMatchObject({ status: 'canceled', lastError: 'Canceled on the card reader' });
  });

  it('keeps a payment approved after the cashier canceled it while the sale still needs it, and flags it otherwise', async () => {
    const { owner, location, sale } = await shop();
    await owner.put('/payments/merchant/helcim', { apiToken: TOKEN, verifierToken: verifier }).expect(200);
    await owner.post('/payments/card-readers', { code: 'AB12', name: 'Counter', locationId: location.id }).expect(201);

    const s = await sale();
    const first = randomUUID();
    await owner.post(`/sales/${s.id}/payments`, { id: first, method: 'card' }).expect(201);
    await owner.post(`/sales/${s.id}/payments/${first}/cancel`, {}).expect(201);
    const tx = helcim.present('AB12', 'APPROVED');
    await hook(owner.tenantId!, { id: String(tx), type: 'cardTransaction' }).expect(200);
    expect((await owner.get(`/sales/${s.id}`).expect(200)).body.status).toBe('completed');

    // This time the cashier took cash instead before the late approval arrived.
    const s2 = await sale();
    const late = randomUUID();
    await owner.post(`/sales/${s2.id}/payments`, { id: late, method: 'card' }).expect(201);
    await owner.post(`/sales/${s2.id}/payments/${late}/cancel`, {}).expect(201);
    await owner.post(`/sales/${s2.id}/payments`, { id: randomUUID(), method: 'cash', tenderedMinor: 3000 }).expect(201);
    const tx2 = helcim.present('AB12', 'APPROVED');
    await hook(owner.tenantId!, { id: String(tx2), type: 'cardTransaction' }).expect(200);
    const after = (await owner.get(`/sales/${s2.id}`).expect(200)).body;
    expect(after.payments.find((p: { id: string }) => p.id === late)).toMatchObject({
      status: 'canceled',
      lastError: expect.stringMatching(/Refund it in Helcim/),
    });
  });

  it('refunds Interac debit on the reader before recording the refund', async () => {
    const { owner, location, sale } = await shop();
    await owner.put('/payments/merchant/helcim', { apiToken: TOKEN }).expect(200);
    await owner.post('/payments/card-readers', { code: 'AB12', name: 'Counter', locationId: location.id }).expect(201);
    const s = await sale();
    const paymentId = randomUUID();
    await owner.post(`/sales/${s.id}/payments`, { id: paymentId, method: 'card' }).expect(201);
    helcim.present('AB12', 'APPROVED', 'DB');
    // No webhook set up: the register's check finds it.
    const paid = (await owner.post(`/sales/${s.id}/payments/${paymentId}/sync`, {}).expect(201)).body;
    expect(paid.status).toBe('completed');

    // The refund asks for the reader first, and records nothing.
    const creditRefunds = helcim.calls.filter((c) => c.path === '/payment/refund').length;
    const refundId = randomUUID();
    const body = { id: refundId, lines: [{ saleLineId: paid.lines[0].id, quantity: 1 }], restock: false };
    const ask = await owner.post(`/sales/${s.id}/refunds`, body).expect(409);
    expect(ask.body).toMatchObject({ code: 'refund_on_reader', paymentId, amountMinor: 2599 });
    expect(helcim.calls.filter((c) => c.path === '/payment/refund')).toHaveLength(creditRefunds);
    expect((await owner.get(`/sales/${s.id}`).expect(200)).body.refunds).toHaveLength(0);

    // Declined on the reader: try again.
    const first = randomUUID();
    let attempt = (await owner.post(`/sales/${s.id}/reader-refunds`, { id: first, paymentId, amountMinor: 2599 }).expect(201)).body;
    expect(attempt).toMatchObject({ status: 'pending', readerCode: 'AB12' });
    expect(helcim.refundOnReader.get('AB12')).toMatchObject({ amount: 25.99 });
    await owner.post(`/sales/${s.id}/reader-refunds`, { id: randomUUID(), paymentId, amountMinor: 2599 }).expect(409);
    expect((await owner.post(`/sales/${s.id}/reader-refunds/${first}/sync`, {}).expect(201)).body.status).toBe('pending');
    helcim.presentRefund('AB12', 'DECLINED');
    attempt = (await owner.post(`/sales/${s.id}/reader-refunds/${first}/sync`, {}).expect(201)).body;
    expect(attempt).toMatchObject({ status: 'failed', error: 'The refund was declined on the card reader' });

    const second = randomUUID();
    await owner.post(`/sales/${s.id}/reader-refunds`, { id: second, paymentId, amountMinor: 2599 }).expect(201);
    helcim.presentRefund('AB12', 'APPROVED');
    attempt = (await owner.post(`/sales/${s.id}/reader-refunds/${second}/sync`, {}).expect(201)).body;
    expect(attempt).toMatchObject({ status: 'succeeded', recorded: false });
    expect((await owner.get(`/sales/${s.id}/reader-refunds`).expect(200)).body.readerRefunds).toHaveLength(1);

    // Now the same refund goes through and uses that money.
    const done = (await owner.post(`/sales/${s.id}/refunds`, body).expect(201)).body;
    expect(done.refunds[0].payments[0]).toMatchObject({ paymentId, amountMinor: 2599, status: 'succeeded' });
    expect((await owner.get(`/sales/${s.id}/reader-refunds`).expect(200)).body.readerRefunds).toHaveLength(0);
    // Nothing left to refund on the reader.
    await owner.post(`/sales/${s.id}/reader-refunds`, { id: randomUUID(), paymentId, amountMinor: 1 }).expect(409);
  });

  it('picks up a debit refund that went through after the cashier stopped waiting', async () => {
    const { owner, location, sale } = await shop();
    await owner.put('/payments/merchant/helcim', { apiToken: TOKEN }).expect(200);
    await owner.post('/payments/card-readers', { code: 'CD34', name: 'Counter', locationId: location.id }).expect(201);
    const s = await sale();
    const paymentId = randomUUID();
    await owner.post(`/sales/${s.id}/payments`, { id: paymentId, method: 'card' }).expect(201);
    helcim.present('CD34', 'APPROVED', 'DB');
    await owner.post(`/sales/${s.id}/payments/${paymentId}/sync`, {}).expect(201);

    const id = randomUUID();
    await owner.post(`/sales/${s.id}/reader-refunds`, { id, paymentId, amountMinor: 1000 }).expect(201);
    expect((await owner.post(`/sales/${s.id}/reader-refunds/${id}/cancel`, {}).expect(201)).body).toMatchObject({ status: 'failed', error: 'Canceled' });
    helcim.presentRefund('CD34', 'APPROVED');
    expect((await owner.post(`/sales/${s.id}/reader-refunds/${id}/sync`, {}).expect(201)).body).toMatchObject({ status: 'succeeded' });
  });

  it('tells the tablet the server drives the reader, and uses the reader paired with that register', async () => {
    const { owner, location, register } = await shop();
    await owner.put('/payments/merchant/helcim', { apiToken: TOKEN, verifierToken: verifier }).expect(200);
    // The plan allows one open register per store: this test uses the tablet's.
    await owner.post(`/registers/sessions/${register.id}/close`, { countedCashMinor: 0 }).expect(201);
    const cashier = await owner.invite(await Client.signIn(app), 'staff');
    const { device, credential } = (await owner.post('/devices', { locationId: location.id, name: 'Front register', kind: 'register' }).expect(201)).body;
    cashier.deviceCredential = credential;
    expect((await cashier.get('/terminal/config').expect(200)).body).toEqual({
      provider: 'helcim',
      readers: 'server',
      location: { ready: true, problem: null },
    });

    await owner.post('/payments/card-readers', { code: 'AB12', name: 'Back office', locationId: location.id }).expect(201);
    await owner.post('/payments/card-readers', { code: 'CD34', name: 'Front', locationId: location.id, deviceId: device.id }).expect(201);
    // A register can only have one reader.
    const other = (await owner.post('/payments/card-readers', { code: 'EF56', name: 'Spare', locationId: location.id }).expect(201)).body;
    await owner.patch(`/payments/card-readers/${other.id}`, { deviceId: device.id }).expect(409);

    const hammer = (
      await owner.post('/catalog/products', { name: 'Saw', variants: [{ priceMinor: 1000, sku: unique('S'), trackInventory: false }] }).expect(201)
    ).body.variants[0];
    const session = (await cashier.post('/registers/sessions', { locationId: location.id, openingFloatMinor: 0 }).expect(201)).body;
    const s = (await cashier.post('/sales', { id: randomUUID(), registerSessionId: session.id, lines: [{ variantId: hammer.id, quantity: 1 }] }).expect(201))
      .body;
    const id = randomUUID();
    await cashier.post(`/sales/${s.id}/payments`, { id, method: 'card' }).expect(201);
    expect(helcim.onReader.get('CD34')).toMatchObject({ invoiceNumber: id });
    helcim.present('CD34', 'APPROVED');
    expect((await cashier.post(`/sales/${s.id}/payments/${id}/sync`, {}).expect(201)).body.status).toBe('completed');
  });

  it('opens a Helcim account through the partner link and switches on when Helcim approves it', async () => {
    const { owner } = await shop();
    const { url } = (await owner.post('/payments/merchant/helcim/signup', {}).expect(200)).body;
    expect(url).toBe(`https://hub.helcim.com/signup/register?pt=${PARTNER}&cid=${owner.tenantId}`);
    const prefill = helcim.calls.findLast((c) => c.path === '/applications/prefill')!;
    expect(prefill.body).toMatchObject({ connectedAccountId: owner.tenantId, businessOperatingName: 'Maple Hardware', processingCurrency: 'USD' });
    expect((await owner.get('/payments/merchant').expect(200)).body.helcim.signupStartedAt).toBeTruthy();

    const approved = signed(partnerVerifier, { apiToken: TOKEN, event: 'approved', connectedAccountId: owner.tenantId });
    await request(app.getHttpServer())
      .post('/webhooks/helcim/partner')
      .set('Content-Type', 'application/json')
      .set(approved.headers)
      .set('webhook-signature', 'v1,bad')
      .send(approved.body)
      .expect(400);
    await request(app.getHttpServer())
      .post('/webhooks/helcim/partner')
      .set('Content-Type', 'application/json')
      .set(approved.headers)
      .send(approved.body)
      .expect(200);
    const view = (await owner.get('/payments/merchant').expect(200)).body;
    expect(view).toMatchObject({ mode: 'helcim', ready: true, helcim: { connected: true, signupStartedAt: null } });

    // An unknown business is ignored.
    const stray = signed(partnerVerifier, { apiToken: TOKEN, event: 'approved', connectedAccountId: randomUUID() });
    await request(app.getHttpServer()).post('/webhooks/helcim/partner').set('Content-Type', 'application/json').set(stray.headers).send(stray.body).expect(200);
  });

  it('handles a webhook delivery once, even when it is sent again', async () => {
    const { owner, location, sale } = await shop();
    await owner.put('/payments/merchant/helcim', { apiToken: TOKEN, verifierToken: verifier }).expect(200);
    await owner.post('/payments/card-readers', { code: 'AB12', name: 'Counter', locationId: location.id }).expect(201);
    const s = await sale();
    const paymentId = randomUUID();
    await owner.post(`/sales/${s.id}/payments`, { id: paymentId, method: 'card' }).expect(201);
    const txId = helcim.present('AB12', 'APPROVED');
    const delivery = signed(verifier, { id: String(txId), type: 'cardTransaction' });
    const send = () =>
      request(app.getHttpServer())
        .post(`/webhooks/helcim/merchant/${owner.tenantId}`)
        .set('Content-Type', 'application/json')
        .set(delivery.headers)
        .send(delivery.body);
    const lookups = () => helcim.calls.filter((c) => c.path === `/card-transactions/${txId}`).length;

    await send().expect(200);
    expect((await owner.get(`/sales/${s.id}`).expect(200)).body.status).toBe('completed');
    const after = lookups();
    await send().expect(200);
    expect(lookups()).toBe(after);
  });

  it('keeps one business out of another business’s readers, refunds and webhooks', async () => {
    const a = await shop();
    await a.owner.put('/payments/merchant/helcim', { apiToken: TOKEN, verifierToken: verifier }).expect(200);
    const reader = (await a.owner.post('/payments/card-readers', { code: 'AB12', name: 'Counter', locationId: a.location.id }).expect(201)).body;
    const s = await a.sale();
    const paymentId = randomUUID();
    await a.owner.post(`/sales/${s.id}/payments`, { id: paymentId, method: 'card' }).expect(201);
    const txId = helcim.present('AB12', 'APPROVED', 'DB');
    await hook(a.owner.tenantId!, { id: String(txId), type: 'cardTransaction' }).expect(200);

    const b = await shop();
    const otherVerifier = randomBytes(24).toString('base64');
    await b.owner.put('/payments/merchant/helcim', { apiToken: TOKEN, verifierToken: otherVerifier }).expect(200);

    // Readers.
    expect((await b.owner.get('/payments/card-readers').expect(200)).body.readers).toEqual([]);
    await b.owner.patch(`/payments/card-readers/${reader.id}`, { name: 'Mine now' }).expect(404);
    await b.owner.delete(`/payments/card-readers/${reader.id}`).expect(404);
    expect((await a.owner.get('/payments/card-readers').expect(200)).body.readers).toMatchObject([{ id: reader.id, name: 'Counter' }]);

    // The sale, its payments and reader refunds.
    await b.owner.get(`/sales/${s.id}`).expect(404);
    await b.owner.get(`/sales/${s.id}/reader-refunds`).expect(404);
    await b.owner.post(`/sales/${s.id}/reader-refunds`, { id: randomUUID(), paymentId, amountMinor: 100 }).expect(404);
    await b.owner.post(`/sales/${s.id}/payments/${paymentId}/sync`, {}).expect(404);
    expect(helcim.refundOnReader.size).toBe(0);

    // Webhooks: B's address doesn't take A's signature, and B's own webhooks can't reach A's payment.
    await hook(b.owner.tenantId!, { id: String(txId), type: 'cardTransaction' }).expect(400);
    await hook(b.owner.tenantId!, { id: String(txId), type: 'cardTransaction' }, otherVerifier).expect(200);
    const sale = (await a.owner.get(`/sales/${s.id}`).expect(200)).body;
    expect(sale.payments).toMatchObject([{ id: paymentId, status: 'succeeded' }]);
  });

  // Last: it uses up this address's allowance of failed signatures.
  it('turns away an address that keeps sending bad signatures', async () => {
    const { owner } = await shop();
    await owner.put('/payments/merchant/helcim', { apiToken: TOKEN, verifierToken: verifier }).expect(200);
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await hook(owner.tenantId!, { id: '1', type: 'cardTransaction' }, 'bm90LXRoZS1zZWNyZXQ=')).status);
    expect(statuses).toContain(400);
    expect(statuses.at(-1)).toBe(429);
    // Until the window passes, even a good signature from that address waits.
    await hook(owner.tenantId!, { id: '1', type: 'cardTransaction' }).expect(429);
  });
});
