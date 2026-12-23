import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { MAIL_FETCH } from '../src/core/mailer';
import { Client, createTestApp, unique } from './helpers';

const outbox: { to: string[]; subject: string; text: string; html?: string; attachments?: { filename: string; content: string; content_id?: string }[] }[] = [];
const fakeResend = (async (_url: string, init: RequestInit) => {
  outbox.push(JSON.parse(String(init.body)));
  return new Response('{"id":"email_1"}', { status: 200 });
}) as unknown as typeof fetch;

let app: INestApplication;
let quiet: INestApplication;

beforeAll(async () => {
  app = await createTestApp({ env: { RESEND_API_KEY: 're_test' }, providers: [[MAIL_FETCH, fakeResend]] });
  quiet = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await quiet.close();
});

async function paidSale(a: INestApplication) {
  const owner = await Client.signIn(a);
  await owner.createBusiness('Corner Cafe');
  for (const m of ['catalog', 'pos']) await owner.put(`/modules/${m}`, { enabled: true }).expect(200);
  const location = (
    await owner
      .post('/locations', {
        name: 'Main St',
        timezone: 'America/Chicago',
        taxRateBps: 1000,
        address: { line1: '100 Main St', city: 'Chicago', state: 'IL', postalCode: '60601', country: 'US' },
      })
      .expect(201)
  ).body;
  const latte = (await owner.post('/catalog/products', { name: 'Latte', variants: [{ priceMinor: 450, sku: unique('L'), trackInventory: false }] }).expect(201)).body.variants[0];
  const register = (await owner.post('/registers/sessions', { locationId: location.id, openingFloatMinor: 0 }).expect(201)).body;
  const sale = (await owner.post('/sales', { id: randomUUID(), registerSessionId: register.id, lines: [{ variantId: latte.id, quantity: 2 }] }).expect(201)).body;
  return { owner, register, latte, sale };
}

describe('receipts', () => {
  it('builds the receipt with the business’s settings, lines before tax and change', async () => {
    const { owner, sale } = await paidSale(app);
    await owner.patch('/tenant/receipt-settings', { footer: 'Thanks for visiting!', phone: '(312) 555-0100', website: '' }).expect(200);
    await owner.post(`/sales/${sale.id}/payments`, { id: randomUUID(), method: 'cash', tenderedMinor: 2000 }).expect(201);

    const receipt = (await owner.get(`/sales/${sale.id}/receipt`).expect(200)).body;
    expect(receipt).toMatchObject({
      business: { name: 'Corner Cafe', phone: '(312) 555-0100', website: null, footer: 'Thanks for visiting!' },
      location: { name: 'Main St', timezone: 'America/Chicago', address: { city: 'Chicago' } },
      receiptNumber: 1,
      status: 'completed',
      lines: [{ description: 'Latte', quantity: 2, unitPriceMinor: 450, totalMinor: 900 }],
      subtotalMinor: 900,
      taxMinor: 90,
      totalMinor: 990,
      payments: [{ method: 'cash', tenderedMinor: 2000, changeMinor: 1010 }],
    });
  });

  it('saves the receipt layout from the editor and every receipt follows it', async () => {
    const { owner, sale } = await paidSale(app);
    await owner.post(`/sales/${sale.id}/payments`, { id: randomUUID(), method: 'card', amountMinor: 990 }).expect(201);
    // Before any change: the default layout, signature line last.
    const before = (await owner.get(`/sales/${sale.id}/receipt`).expect(200)).body;
    expect(before.layout.at(-1)).toMatchObject({ type: 'signature' });

    const layout = [
      { id: 'businessName', type: 'businessName', text: 'Corner Cafe & Bakery' },
      { id: 'phone', type: 'phone', text: '(312) 555-0199' },
      { id: 'items', type: 'items' },
      { id: 'totals', type: 'totals', labels: { total: 'Amount due' } },
      { id: 'signature', type: 'signature', text: 'Sign for your purchase' },
      { id: 'logo', type: 'logo', hidden: true },
      { id: 'website', type: 'website', text: 'cornercafe.example', hidden: true },
    ];
    const saved = (await owner.patch('/tenant/receipt-settings', { layout }).expect(200)).body;
    expect(saved).toMatchObject({ phone: '(312) 555-0199' });
    expect(saved.website).toBeUndefined(); // hidden

    const receipt = (await owner.get(`/sales/${sale.id}/receipt`).expect(200)).body;
    expect(receipt.layout.map((b: { type: string }) => b.type)).toEqual(['businessName', 'phone', 'items', 'totals', 'signature', 'logo', 'website']);
    expect(receipt.business).toMatchObject({ phone: '(312) 555-0199', website: null });

    // Unknown blocks are refused; staff can't change it.
    await owner.patch('/tenant/receipt-settings', { layout: [{ id: 'x', type: 'script' }] }).expect(400);
    const staff = await owner.invite(await Client.signIn(app), 'staff');
    await staff.patch('/tenant/receipt-settings', { layout }).expect(403);

    // The older fields still set the words, keeping the layout.
    await owner.patch('/tenant/receipt-settings', { phone: '(312) 555-0100' }).expect(200);
    const after = (await owner.get(`/sales/${sale.id}/receipt`).expect(200)).body;
    expect(after.layout.find((b: { type: string }) => b.type === 'phone').text).toBe('(312) 555-0100');
    expect(after.layout[0]).toMatchObject({ text: 'Corner Cafe & Bakery' });
  });

  it('puts the business logo on the receipt: a small image and thermal-printer dots, and inline in the email', async () => {
    const { owner, sale } = await paidSale(app);
    await owner.post(`/sales/${sale.id}/payments`, { id: randomUUID(), method: 'cash', tenderedMinor: 990 }).expect(201);
    expect((await owner.get(`/sales/${sale.id}/receipt`).expect(200)).body.logo).toBeNull();

    // A wide, partly transparent logo: black left half, transparent right half.
    const wide = await sharp({ create: { width: 800, height: 200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: { create: { width: 400, height: 200, channels: 4, background: '#000000' } }, left: 0, top: 0 }])
      .png()
      .toBuffer();
    await owner.put('/tenant/logo', { data: wide.toString('base64') }).expect(200);

    const { logo } = (await owner.get(`/sales/${sale.id}/receipt`).expect(200)).body;
    // Shrunk to fit a 58mm printer (384 dots), keeping its shape.
    expect(logo.raster).toMatchObject({ width: 384, height: 96 });
    const dots = Buffer.from(logo.raster.data, 'base64');
    expect(dots.length).toBe(48 * 96);
    // Black prints, transparent stays paper.
    expect(dots[0]).toBe(0xff);
    expect(dots[47]).toBe(0x00);
    const meta = await sharp(Buffer.from(logo.png, 'base64')).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['png', 384, 96]);

    await owner.post(`/sales/${sale.id}/receipt/email`, { email: 'customer@example.com' }).expect(200);
    const mail = outbox.at(-1)!;
    expect(mail.html).toContain('src="cid:logo"');
    expect(mail.attachments).toEqual([{ filename: 'logo.png', content: logo.png, content_id: 'logo' }]);
  });

  it('emails a completed sale’s receipt, without keeping the address', async () => {
    const { owner, sale } = await paidSale(app);
    await owner.post(`/sales/${sale.id}/receipt/email`, { email: 'customer@example.com' }).expect(409);
    await owner.post(`/sales/${sale.id}/payments`, { id: randomUUID(), method: 'cash', tenderedMinor: 990 }).expect(201);
    await owner.post(`/sales/${sale.id}/receipt/email`, { email: 'not an email' }).expect(400);
    await owner.post(`/sales/${sale.id}/receipt/email`, { email: 'customer@example.com' }).expect(200);

    const mail = outbox.at(-1)!;
    expect(mail.to).toEqual(['customer@example.com']);
    expect(mail.subject).toBe('Your receipt from Corner Cafe (#1)');
    expect(mail.text).toContain('2 × Latte');
    expect(mail.html).toContain('Receipt #1');

    const audit = (await owner.get('/audit').expect(200)).body.entries.find((e: { action: string }) => e.action === 'sale.receipt_emailed');
    expect(audit.data).toEqual({ to: 'c…@example.com' });

    for (let i = 0; i < 4; i++) await owner.post(`/sales/${sale.id}/receipt/email`, { email: 'customer@example.com' }).expect(200);
    await owner.post(`/sales/${sale.id}/receipt/email`, { email: 'customer@example.com' }).expect(429);
  });

  it('only lets people who can sell see receipts, and owners change the settings', async () => {
    const { owner, sale } = await paidSale(app);
    const staff = await owner.invite(await Client.signIn(app), 'staff');
    await staff.get(`/sales/${sale.id}/receipt`).expect(200);
    await staff.patch('/tenant/receipt-settings', { footer: 'Hi' }).expect(403);
    const outsider = await Client.signIn(app);
    await outsider.createBusiness();
    await outsider.get(`/sales/${sale.id}/receipt`).expect(403); // Point of sale is off there
    for (const m of ['catalog', 'pos']) await outsider.put(`/modules/${m}`, { enabled: true }).expect(200);
    // Another business's sale doesn't exist as far as this one can tell.
    await outsider.get(`/sales/${sale.id}/receipt`).expect(404);
  });

  it('says so when email isn’t set up', async () => {
    const { owner, sale } = await paidSale(quiet);
    await owner.post(`/sales/${sale.id}/payments`, { id: randomUUID(), method: 'cash', tenderedMinor: 990 }).expect(201);
    const res = await owner.post(`/sales/${sale.id}/receipt/email`, { email: 'customer@example.com' }).expect(409);
    expect(res.body.code).toBe('email_off');
  });
});
