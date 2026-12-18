import { describe, expect, it } from 'vitest';
import {
  ApiClient,
  Cart,
  CatalogIndex,
  Checkout,
  formatMoney,
  parseMoney,
  priceCart,
  quickCashAmounts,
  rewardsUsable,
  type CardReader,
  type CatalogVariant,
  type CollectResult,
} from './index';

const variant = (id: string, priceMinor: number, name = 'Default'): CatalogVariant => ({
  id,
  productId: `p-${id}`,
  productName: `Item ${id}`,
  name,
  sku: null,
  priceMinor,
  trackInventory: true,
  barcodes: [],
});

describe('Cart', () => {
  it('adds, merges repeat scans, changes quantities and totals before tax', () => {
    let cart = Cart.empty()
      .add(variant('a', 350))
      .add(variant('b', 1200, 'Large'))
      .add(variant('a', 350));
    expect(cart.lines.map((l) => [l.label, l.quantity])).toEqual([
      ['Item a', 2],
      ['Item b — Large', 1],
    ]);
    expect(cart.subtotalMinor).toBe(1900);
    cart = cart.setQuantity('b', 3).setQuantity('a', 0);
    expect(cart.lines).toEqual([{ variantId: 'b', label: 'Item b — Large', unitMinor: 1200, quantity: 3 }]);
    expect(cart.itemCount).toBe(3);
  });
});

describe('register helpers', () => {
  it('parses and formats money in cents', () => {
    expect(parseMoney('12')).toBe(1200);
    expect(parseMoney('$1,012.5')).toBe(101250);
    expect(parseMoney('1.234')).toBeNull();
    expect(formatMoney(101250)).toBe('$1,012.50');
  });

  it('searches the catalog by every word', () => {
    const index = new CatalogIndex([variant('mug', 1200, 'Blue'), variant('tee', 2000, 'Large')]);
    expect(index.search('item blu').map((v) => v.id)).toEqual(['mug']);
    expect(index.search('item').map((v) => v.id)).toEqual(['mug', 'tee']);
    expect(index.search('  ')).toEqual([]);
  });
});

describe('quickCashAmounts', () => {
  it('offers exact change and the next round amounts', () => {
    expect(quickCashAmounts(1337)).toEqual([1337, 1400, 1500, 2000]);
    expect(quickCashAmounts(2000)).toEqual([2000, 5000, 10_000]);
  });
});

/** A server holding one sale, with card payments that the test settles. */
function fakeServer() {
  const sale = {
    id: 'sale-1',
    status: 'open' as 'open' | 'completed',
    receiptNumber: null as number | null,
    currency: 'USD',
    subtotalMinor: 1000,
    discountMinor: 0,
    taxMinor: 100,
    totalMinor: 1100,
    paidMinor: 0,
    pendingMinor: 0,
    dueMinor: 1100,
    lines: [],
    payments: [] as {
      id: string;
      method: 'card' | 'cash';
      status: 'pending' | 'succeeded' | 'canceled';
      amountMinor: number;
      tenderedMinor: number | null;
      changeMinor: number | null;
      lastError: string | null;
    }[],
  };
  const state = {
    processorOutcome: 'pending' as 'pending' | 'succeeded' | 'declined',
    declineMessage: null as string | null,
    dropSyncs: 0,
    calls: [] as string[],
    /** Helcim: the store has several readers and none was chosen. */
    readers: null as { id: string; name: string; code: string }[] | null,
    /** Helcim: syncs before the reader's answer arrives. */
    syncsUntilAnswer: 0,
  };
  const complete = () => {
    sale.paidMinor = sale.payments.filter((p) => p.status === 'succeeded').reduce((t, p) => t + p.amountMinor, 0);
    sale.pendingMinor = sale.payments.filter((p) => p.status === 'pending').reduce((t, p) => t + p.amountMinor, 0);
    sale.dueMinor = Math.max(0, sale.totalMinor - sale.paidMinor - sale.pendingMinor);
    if (sale.paidMinor >= sale.totalMinor) Object.assign(sale, { status: 'completed', receiptNumber: 42 });
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const impl = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    state.calls.push(`${init?.method} ${path}`);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === '/sales/sale-1' && init?.method !== 'POST') return json(sale);
    if (path === '/sales/sale-1/payments') {
      if (state.readers && body.method === 'card' && !body.readerId)
        return json({ code: 'choose_card_reader', message: 'Choose the card reader', readers: state.readers }, 409);
      let p = sale.payments.find((x) => x.id === body.id);
      if (!p) {
        p =
          body.method === 'cash'
            ? {
                id: body.id,
                method: 'cash',
                status: 'succeeded',
                amountMinor: Math.min(body.tenderedMinor, sale.dueMinor),
                tenderedMinor: body.tenderedMinor,
                changeMinor: Math.max(0, body.tenderedMinor - sale.dueMinor),
                lastError: null,
              }
            : { id: body.id, method: 'card', status: 'pending', amountMinor: sale.dueMinor, tenderedMinor: null, changeMinor: null, lastError: null };
        sale.payments.push(p);
        complete();
      }
      return json({ payment: p, clientSecret: p.method === 'card' && p.status === 'pending' ? `${p.id}_secret` : null, sale });
    }
    const m = /^\/sales\/sale-1\/payments\/([^/]+)\/(sync|cancel)$/.exec(path);
    if (m) {
      if (m[2] === 'sync' && state.dropSyncs > 0) {
        state.dropSyncs--;
        throw new TypeError('Network request failed');
      }
      const p = sale.payments.find((x) => x.id === m[1])!;
      if (m[2] === 'sync' && state.syncsUntilAnswer > 0) {
        state.syncsUntilAnswer--;
        return json(sale);
      }
      if (p.status === 'pending' && state.processorOutcome === 'declined') {
        p.status = 'canceled';
        p.lastError = 'The card was declined';
      } else if (p.status === 'pending') {
        if (state.processorOutcome === 'succeeded') p.status = 'succeeded';
        else if (m[2] === 'cancel') p.status = 'canceled';
        p.lastError = state.declineMessage;
      }
      complete();
      if (m[2] === 'cancel' && p.status === 'succeeded') return json({ message: 'The card payment had already gone through', sale }, 409);
      return json(sale);
    }
    return json({ message: `unhandled ${path}` }, 404);
  }) as unknown as typeof fetch;
  let n = 0;
  return { sale, state, checkout: new Checkout(new ApiClient({ baseUrl: 'http://pos.test', fetch: impl }), () => `pay-${++n}`) };
}

function reader(...results: CollectResult[]): CardReader & { secrets: string[] } {
  const secrets: string[] = [];
  return {
    secrets,
    async collect(secret) {
      secrets.push(secret);
      return results.shift()!;
    },
    async cancelCollect() {},
  };
}

describe('Checkout card payments', () => {
  it('marks the sale paid only once the server confirms it with the processor', async () => {
    const server = fakeServer();
    const r = reader({ status: 'approved' });
    server.state.processorOutcome = 'succeeded';
    const outcome = await server.checkout.payCard('sale-1', r);
    expect(outcome).toMatchObject({ status: 'paid', sale: { status: 'completed', receiptNumber: 42 } });
    expect(r.secrets).toEqual(['pay-1_secret']);
    expect(server.state.calls).toEqual(['POST /sales/sale-1/payments', 'POST /sales/sale-1/payments/pay-1/sync']);
  });

  it('does not trust a reader that says approved when the processor disagrees', async () => {
    const server = fakeServer();
    const outcome = await server.checkout.payCard('sale-1', reader({ status: 'approved' }));
    expect(outcome).toMatchObject({ status: 'retry', paymentId: 'pay-1' });
  });

  it('keeps a declined payment open so the same payment can be retried', async () => {
    const server = fakeServer();
    server.state.declineMessage = 'Your card was declined.';
    const r = reader({ status: 'declined', message: 'Declined by reader' }, { status: 'approved' });
    const first = await server.checkout.payCard('sale-1', r);
    expect(first).toEqual(expect.objectContaining({ status: 'retry', paymentId: 'pay-1', message: 'Your card was declined.' }));

    server.state.processorOutcome = 'succeeded';
    server.state.declineMessage = null;
    const second = await server.checkout.payCard('sale-1', r, 'pay-1');
    expect(second.status).toBe('paid');
    expect(r.secrets).toEqual(['pay-1_secret', 'pay-1_secret']);
    expect(server.sale.payments).toHaveLength(1);
  });

  it('cancels the payment when the card is not presented, unless it went through anyway', async () => {
    const server = fakeServer();
    const canceled = await server.checkout.payCard('sale-1', reader({ status: 'canceled', message: 'Canceled' }));
    expect(canceled.status).toBe('canceled');
    expect(server.sale.payments[0]!.status).toBe('canceled');
    expect(server.sale.dueMinor).toBe(1100);

    server.state.processorOutcome = 'succeeded';
    const raced = await server.checkout.payCard('sale-1', reader({ status: 'canceled', message: 'Canceled' }));
    expect(raced.status).toBe('canceled');
    expect(raced.sale.status).toBe('completed');
  });

  it('retries the confirmation when the connection drops right after the tap', async () => {
    const server = fakeServer();
    server.state.processorOutcome = 'succeeded';
    server.state.dropSyncs = 2;
    expect((await server.checkout.payCard('sale-1', reader({ status: 'approved' }))).status).toBe('paid');
  });

  it('waits for a server-driven reader (Helcim) until the customer pays', async () => {
    const server = fakeServer();
    server.state.processorOutcome = 'succeeded';
    server.state.syncsUntilAnswer = 2;
    const outcome = await server.checkout.payOnServerReader('sale-1', 'pay-9', { shouldStop: () => false, intervalMs: 1 });
    expect(outcome).toMatchObject({ status: 'paid', sale: { status: 'completed' } });
    expect(server.state.calls.filter((c) => c.endsWith('/sync'))).toHaveLength(3);
  });

  it('reports a decline on a server-driven reader as a released payment with the reason', async () => {
    const server = fakeServer();
    server.state.processorOutcome = 'declined';
    const outcome = await server.checkout.payOnServerReader('sale-1', 'pay-9', { shouldStop: () => false, intervalMs: 1 });
    expect(outcome).toMatchObject({ status: 'canceled', message: 'The card was declined' });
  });

  it('asks which reader when the store has several, then uses the one picked', async () => {
    const server = fakeServer();
    server.state.readers = [
      { id: 'r1', name: 'Front', code: 'AB12' },
      { id: 'r2', name: 'Back', code: 'CD34' },
    ];
    const ask = await server.checkout.payOnServerReader('sale-1', 'pay-9', { shouldStop: () => false, intervalMs: 1 });
    expect(ask).toMatchObject({ status: 'choose_reader', readers: [{ id: 'r1' }, { id: 'r2' }] });
    expect(server.sale.payments).toHaveLength(0);

    server.state.processorOutcome = 'succeeded';
    expect((await server.checkout.payOnServerReader('sale-1', 'pay-9', { readerId: 'r2', shouldStop: () => false, intervalMs: 1 })).status).toBe('paid');
  });

  it('cancels a server-driven reader payment when the cashier stops waiting', async () => {
    const server = fakeServer();
    server.state.syncsUntilAnswer = 100;
    let polls = 0;
    const outcome = await server.checkout.payOnServerReader('sale-1', 'pay-9', { shouldStop: () => ++polls > 3, intervalMs: 1 });
    expect(outcome.status).toBe('canceled');
    expect(server.sale.payments[0]!.status).toBe('canceled');
    expect(server.state.calls.at(-1)).toBe('POST /sales/sale-1/payments/pay-9/cancel');
  });

  it('records cash and returns the change', async () => {
    const server = fakeServer();
    const res = await server.checkout.payCash('sale-1', 2000);
    expect(res.changeMinor).toBe(900);
    expect(res.sale.status).toBe('completed');
  });
});

describe('Checkout customers', () => {
  it('picks the customer already on file instead of failing on a duplicate', async () => {
    const calls: string[] = [];
    const impl = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(`${init?.method} ${path}`);
      if (path === '/customers' && init?.method === 'POST') {
        return new Response(JSON.stringify({ code: 'customer_exists', message: 'Ana already has this email', customer: { id: 'c-1', name: 'Ana' } }), {
          status: 409,
        });
      }
      if (path === '/customers/c-1')
        return new Response(JSON.stringify({ id: 'c-1', name: 'Ana', email: 'ana@example.com', phone: null, visits: 3, sales: [] }));
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const checkout = new Checkout(new ApiClient({ baseUrl: 'http://pos.test', fetch: impl }), () => 'id');
    const result = await checkout.addCustomer({ name: 'Ana L', email: 'ana@example.com' });
    expect(result).toEqual({ existing: true, customer: { id: 'c-1', name: 'Ana', email: 'ana@example.com', phone: null } });
    expect(calls).toEqual(['POST /customers', 'GET /customers/c-1']);
  });

  it('knows whether this person can use customers', async () => {
    const tenant = (modules: string[], permissions: string[]) =>
      new Checkout(
        new ApiClient({
          baseUrl: 'http://pos.test',
          fetch: (async () => new Response(JSON.stringify({ enabledModules: modules, membership: { permissions } }))) as unknown as typeof fetch,
        }),
        () => 'id',
      );
    expect(await tenant(['pos', 'customers'], ['customers.use']).customersAvailable()).toBe(true);
    expect(await tenant(['pos', 'customers'], ['*']).customersAvailable()).toBe(true);
    expect(await tenant(['pos'], ['*']).customersAvailable()).toBe(false);
    expect(await tenant(['pos', 'customers'], ['pos.sell']).customersAvailable()).toBe(false);
  });
});

describe('rewardsUsable', () => {
  const loyalty = { pointsPerDollar: 1, rewardPoints: 100, rewardValueMinor: 500, balance: 350, earnedPoints: 0, rewardsAvailable: 3 };
  it('is limited by points and by what the items are worth', () => {
    expect(rewardsUsable({ subtotalMinor: 5000, discountMinor: 0, loyalty })).toBe(3);
    expect(rewardsUsable({ subtotalMinor: 1200, discountMinor: 100, loyalty })).toBe(2);
    expect(rewardsUsable({ subtotalMinor: 400, discountMinor: 0, loyalty })).toBe(0);
    expect(rewardsUsable({ subtotalMinor: 5000, discountMinor: 0, loyalty: null })).toBe(0);
  });
  it('carries a payment on account through cart changes', () => {
    const cart = Cart.empty().withAccountPayment(5000);
    expect(cart.isEmpty).toBe(false);
    const more = cart.add(variant('a', 350)).setQuantity('a', 2);
    expect(more.accountPaymentMinor).toBe(5000);
    expect(more.subtotalMinor).toBe(700);
    expect(more.withAccountPayment(null).accountPaymentMinor).toBeNull();
    expect(Cart.empty().withAccountPayment(0).isEmpty).toBe(true);
  });
  it('prices the cart at the customer’s level and discount, rounding like the server', () => {
    const cart = Cart.empty().add(variant('a', 10000)).add(variant('b', 1999)).add(variant('b', 1999));
    const priced = priceCart(cart, { priceLevel: 2, levelName: 'Wholesale', discountBps: 1000, prices: { a: 8000 } });
    expect(priced.lines.map((l) => [l.priceMinor, l.onLevel, l.customerDiscountMinor])).toEqual([
      [8000, true, 800],
      [1999, false, 400], // 10% of 39.98 = 3.998, rounded half up
    ]);
    expect(priced).toMatchObject({ subtotalMinor: 11998, customerDiscountMinor: 1200 });
    expect(priceCart(cart, null)).toMatchObject({ subtotalMinor: 13998, customerDiscountMinor: 0 });
  });
});
