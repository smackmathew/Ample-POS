import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp, unique } from './helpers';

let app: INestApplication;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

async function shop() {
  const owner = await Client.signIn(app);
  await owner.createBusiness();
  for (const m of ['catalog', 'pos', 'customers']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
  const location = (await owner.post('/locations', { name: 'Main', timezone: 'UTC', taxRateBps: 0 }).expect(201)).body;
  const product = (await owner.post('/catalog/products', { name: 'Socks', variants: [{ priceMinor: 1000, sku: unique('SK') }] }).expect(201)).body;
  const register = (await owner.post('/registers/sessions', { locationId: location.id, openingFloatMinor: 0 }).expect(201)).body;
  const customer = async (name: string) => (await owner.post('/customers', { name, email: `${unique('c')}@example.com` }).expect(201)).body.id as string;
  const ring = async (customerId: string | null, lines: unknown[] = [{ variantId: product.variants[0].id, quantity: 1 }]) =>
    (await owner.post('/sales', { id: randomUUID(), registerSessionId: register.id, customerId, lines }).expect(201)).body;
  const pay = (saleId: string, body: Record<string, unknown>) => owner.post(`/sales/${saleId}/payments`, { id: randomUUID(), ...body });
  const balances = async (id: string) => (await owner.get(`/customers/${id}`).expect(200)).body.accounts as { storeCreditMinor: number; chargeMinor: number };
  return { owner, register, customer, ring, pay, balances };
}

describe('paying with store credit', () => {
  it('spends credit up to the balance, and gives it back on cancel, void and refund', async () => {
    const { owner, register, customer, ring, pay, balances } = await shop();
    const ana = await customer('Ana');
    await owner.post(`/customers/${ana}/accounts/store_credit/adjust`, { amountMinor: 600, note: 'Return' }).expect(200);

    // No customer, no credit.
    const anon = await ring(null);
    expect((await pay(anon.id, { method: 'store_credit' }).expect(400)).body.message).toMatch(/Add the customer/);

    // $6 of credit on a $10 sale: takes $6, $4 left to pay.
    const sale = await ring(ana);
    const used = (await pay(sale.id, { method: 'store_credit' }).expect(201)).body;
    expect(used.payment).toMatchObject({ method: 'store_credit', amountMinor: 600, customerId: ana });
    expect(used.sale).toMatchObject({ status: 'open', dueMinor: 400 });
    expect(await balances(ana)).toEqual({ storeCreditMinor: 0, chargeMinor: 0 });
    expect((await pay(sale.id, { method: 'store_credit' }).expect(409)).body.message).toMatch(/no store credit/);
    // The sale stays with Ana while her credit is on it.
    expect((await owner.post(`/sales/${sale.id}/customer`, { customerId: null }).expect(409)).body.message).toMatch(/paid from the customer’s account/);

    // Canceling the payment puts the credit back.
    await owner.post(`/sales/${sale.id}/payments/${used.payment.id}/cancel`).expect(201);
    expect(await balances(ana)).toEqual({ storeCreditMinor: 600, chargeMinor: 0 });

    // Voiding does too.
    await pay(sale.id, { method: 'store_credit', amountMinor: 250 }).expect(201);
    expect((await balances(ana)).storeCreditMinor).toBe(350);
    await owner.post(`/sales/${sale.id}/void`).expect(201);
    expect((await balances(ana)).storeCreditMinor).toBe(600);

    // Paid in full with credit and cash, then refunded: the credit comes back (the last payment is refunded first).
    const full = await ring(ana);
    await pay(full.id, { method: 'store_credit', amountMinor: 500 }).expect(201);
    const done = (await pay(full.id, { method: 'cash', tenderedMinor: 500 }).expect(201)).body.sale;
    expect(done.status).toBe('completed');
    const receipt = (await owner.get(`/sales/${full.id}/receipt`).expect(200)).body;
    expect(receipt.payments.map((p: { method: string }) => p.method)).toEqual(['store_credit', 'cash']);
    expect(receipt.account).toEqual({ storeCreditMinor: 100, chargeMinor: null });
    await owner
      .post(`/sales/${full.id}/refunds`, {
        id: randomUUID(),
        lines: [{ saleLineId: done.lines[0].id, quantity: 1 }],
        restock: false,
        registerSessionId: register.id,
      })
      .expect(201);
    expect((await balances(ana)).storeCreditMinor).toBe(600);

    const summary = (await owner.get(`/registers/sessions/${register.id}`).expect(200)).body;
    expect(summary.totals).toMatchObject({ storeCreditMinor: 500, chargeMinor: 0 });
  });
});

describe('charging to an account', () => {
  it('needs an account limit, stays under it, and comes off the account on refund', async () => {
    const { owner, register, customer, ring, pay, balances } = await shop();
    const bo = await customer('Bo');
    const sale = await ring(bo, [{ variantId: (await owner.get('/catalog/products').expect(200)).body.products[0].variants[0].id, quantity: 3 }]);
    expect((await pay(sale.id, { method: 'charge' }).expect(409)).body.message).toMatch(/doesn’t have a charge account/);

    await owner.patch(`/customers/${bo}`, { chargeLimitMinor: 2500 }).expect(200);
    expect((await pay(sale.id, { method: 'charge' }).expect(409)).body.message).toMatch(/only 25\.00 more/);
    const charged = (await pay(sale.id, { method: 'charge', amountMinor: 2500 }).expect(201)).body;
    expect(await balances(bo)).toEqual({ storeCreditMinor: 0, chargeMinor: 2500 });
    expect((await pay(sale.id, { method: 'charge', amountMinor: 100 }).expect(409)).body.message).toMatch(/at their account limit/);
    const done = (await pay(sale.id, { method: 'cash', tenderedMinor: 500 }).expect(201)).body.sale;
    expect(done.status).toBe('completed');
    expect(charged.payment.method).toBe('charge');
    expect((await owner.get(`/sales/${sale.id}/receipt`).expect(200)).body.account).toEqual({ storeCreditMinor: null, chargeMinor: 2500 });

    // Refunding one of three ($10): the last payment, $5 cash, goes back first, then $5 comes off the account.
    await owner
      .post(`/sales/${sale.id}/refunds`, {
        id: randomUUID(),
        lines: [{ saleLineId: done.lines[0].id, quantity: 1 }],
        restock: false,
        registerSessionId: register.id,
      })
      .expect(201);
    expect((await balances(bo)).chargeMinor).toBe(2000);

    const history = (await owner.get(`/customers/${bo}`).expect(200)).body.accountEntries;
    expect(history.map((e: { kind: string; amountMinor: number }) => [e.kind, e.amountMinor])).toEqual([
      ['refund', -500],
      ['sale', 2500],
    ]);
    expect(history[1].receiptNumber).toBe(done.receiptNumber);

    // A customer with a balance can't be deleted.
    expect((await owner.delete(`/customers/${bo}`).expect(409)).body.message).toMatch(/20\.00 owed on account/);
  });
});

describe('payments on account', () => {
  it('takes money in by any tender and lowers what the customer owes', async () => {
    const { owner, register, customer, ring, pay, balances } = await shop();
    const cy = await customer('Cy');
    await owner.patch(`/customers/${cy}`, { chargeLimitMinor: 100000 }).expect(200);
    // Nothing owed yet: nothing to pay.
    await owner
      .post('/sales', { id: randomUUID(), registerSessionId: register.id, customerId: cy, lines: [{ accountPayment: { amountMinor: 100 } }] })
      .expect(400);
    await owner.post(`/customers/${cy}/accounts/charge/adjust`, { amountMinor: 14050, note: 'Opening balance' }).expect(200);
    await owner.post('/sales', { id: randomUUID(), registerSessionId: register.id, lines: [{ accountPayment: { amountMinor: 100 } }] }).expect(400);
    expect(
      (
        await owner
          .post('/sales', { id: randomUUID(), registerSessionId: register.id, customerId: cy, lines: [{ accountPayment: { amountMinor: 20000 } }] })
          .expect(400)
      ).body.message,
    ).toMatch(/up to the 140\.50 they owe/);

    const payment = await ring(cy, [{ accountPayment: { amountMinor: 5000 } }]);
    expect(payment.lines[0]).toMatchObject({ kind: 'account_payment', description: 'Payment on account', taxMinor: 0, totalMinor: 5000 });
    // Can't charge a payment on account to the same account, or move it to someone else.
    expect((await pay(payment.id, { method: 'charge' }).expect(400)).body.message).toMatch(/can’t be charged to the same account/);
    await owner.post(`/sales/${payment.id}/customer`, { customerId: await customer('Dee') }).expect(409);
    // Nothing comes off until it's paid.
    expect((await balances(cy)).chargeMinor).toBe(14050);
    const done = (await pay(payment.id, { method: 'cash', tenderedMinor: 5000 }).expect(201)).body.sale;
    expect(done.status).toBe('completed');
    expect((await balances(cy)).chargeMinor).toBe(9050);
    expect((await owner.get(`/sales/${payment.id}/receipt`).expect(200)).body.account).toEqual({ storeCreditMinor: null, chargeMinor: 9050 });
    // It's cash in the drawer.
    expect((await owner.get(`/registers/sessions/${register.id}`).expect(200)).body.totals.expectedCashMinor).toBe(5000);

    // Refunded: they owe it again.
    await owner
      .post(`/sales/${payment.id}/refunds`, {
        id: randomUUID(),
        lines: [{ saleLineId: done.lines[0].id, quantity: 1 }],
        restock: false,
        registerSessionId: register.id,
      })
      .expect(201);
    expect((await balances(cy)).chargeMinor).toBe(14050);
  });
});
