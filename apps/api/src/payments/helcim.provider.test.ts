import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CardReaderError, HelcimApiError, HelcimCardProvider, helcimIdempotencyKey, verifyHelcimWebhook } from './helcim.provider';
import { ProviderUnavailableError } from './provider';

const respond = (status: number, body: unknown) => (async () => new Response(body === null ? '' : JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('verifyHelcimWebhook', () => {
  const secret = Buffer.from('a-verifier-token-from-helcim').toString('base64');
  const sign = (id: string, t: string, body: string, key = secret) =>
    createHmac('sha256', Buffer.from(key, 'base64')).update(`${id}.${t}.${body}`).digest('base64');
  const now = 1_800_000_000;
  const body = JSON.stringify({ id: '123', type: 'cardTransaction' });

  it('accepts a good signature, also among several and with a whsec_ prefix', () => {
    const sig = sign('msg_1', String(now), body);
    expect(verifyHelcimWebhook(body, { id: 'msg_1', timestamp: String(now), signature: `v1,${sig}` }, secret, now)).toEqual({
      id: '123',
      type: 'cardTransaction',
    });
    expect(verifyHelcimWebhook(body, { id: 'msg_1', timestamp: String(now), signature: `v1,AAAA v1,${sig}` }, `whsec_${secret}`, now)).not.toBeNull();
  });

  it('rejects a wrong key, a changed body, a stale timestamp and missing headers', () => {
    const sig = sign('msg_1', String(now), body);
    const other = Buffer.from('someone-else').toString('base64');
    expect(verifyHelcimWebhook(body, { id: 'msg_1', timestamp: String(now), signature: `v1,${sig}` }, other, now)).toBeNull();
    expect(verifyHelcimWebhook(body.replace('123', '124'), { id: 'msg_1', timestamp: String(now), signature: `v1,${sig}` }, secret, now)).toBeNull();
    expect(verifyHelcimWebhook(body, { id: 'msg_1', timestamp: String(now), signature: `v1,${sig}` }, secret, now + 301)).toBeNull();
    expect(verifyHelcimWebhook(body, { timestamp: String(now), signature: `v1,${sig}` }, secret, now)).toBeNull();
  });
});

describe('helcimIdempotencyKey', () => {
  it('keeps a UUID and turns anything else into the same UUID-shaped key every time', () => {
    const uuid = '0b6c3c55-6f0e-4a0e-9d55-2f1d2a9e8c11';
    expect(helcimIdempotencyKey(uuid)).toBe(uuid);
    const k = helcimIdempotencyKey(`refund-${uuid}-${uuid}`);
    expect(k).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(helcimIdempotencyKey(`refund-${uuid}-${uuid}`)).toBe(k);
  });
});

describe('HelcimCardProvider', () => {
  const tx = (status: string, invoiceNumber = 'pay-1', type = 'purchase') => ({ transactionId: 1, status, type, amount: 10, invoiceNumber });

  it('reads a payment as paid, declined or still waiting from its transactions', async () => {
    expect((await new HelcimCardProvider('t', { fetch: respond(200, [tx('APPROVED')]) }).retrieve('pay-1')).status).toBe('succeeded');
    expect(await new HelcimCardProvider('t', { fetch: respond(200, [tx('DECLINED')]) }).retrieve('pay-1')).toMatchObject({
      status: 'canceled',
      error: 'The card was declined',
    });
    expect((await new HelcimCardProvider('t', { fetch: respond(200, []) }).retrieve('pay-1')).status).toBe('pending');
    // Transactions for other invoices (Helcim matches loosely) don't count.
    expect((await new HelcimCardProvider('t', { fetch: respond(200, [tx('APPROVED', 'pay-10')]) }).retrieve('pay-1')).status).toBe('pending');
  });

  it('turns reader problems into messages the cashier can act on', async () => {
    const pay = (status: number) =>
      new HelcimCardProvider('t', {
        fetch: (async (url: string) =>
          new Response(url.includes('card-transactions') ? '[]' : JSON.stringify({ errors: ['x'] }), {
            status: url.includes('card-transactions') ? 200 : status,
          })) as unknown as typeof fetch,
      }).createCardPayment({ amountMinor: 1000, currency: 'usd', idempotencyKey: 'pay-1', metadata: {}, readerCode: 'AB12' });
    await expect(pay(404)).rejects.toThrow(CardReaderError);
    await expect(pay(409)).rejects.toThrow(/isn’t listening/);
    await expect(pay(403)).rejects.toThrow(/API token/);
    await expect(pay(503)).rejects.toThrow(ProviderUnavailableError);
    await expect(
      new HelcimCardProvider('t', { fetch: respond(200, []) }).createCardPayment({ amountMinor: 1000, currency: 'usd', idempotencyKey: 'p', metadata: {} }),
    ).rejects.toThrow(/No card reader/);
  });

  it('reports Helcim errors with their text', async () => {
    await expect(new HelcimCardProvider('t', { fetch: respond(401, { errors: { token: ['Invalid api-token'] } }) }).check()).rejects.toThrow(
      new HelcimApiError(401, 'Invalid api-token'),
    );
  });
});
