import { describe, expect, it } from 'vitest';
import { defaultReceiptLayout, receiptEscPos, receiptHtml, receiptText, resolveReceiptLayout, type Receipt, type ReceiptBlock } from './index';

const receipt: Receipt = {
  saleId: 's1',
  business: { name: 'Corner Cafe', phone: null, website: null, footer: null },
  location: { name: 'Main St', address: { line1: '1 Main St', city: 'Chicago', state: 'IL', postalCode: '60601', country: 'US' }, timezone: 'UTC' },
  receiptNumber: 3,
  status: 'completed',
  issuedAt: '2026-11-25T12:00:00Z',
  cashier: 'Ana',
  currency: 'USD',
  lines: [{ description: 'Latte', quantity: 1, unitPriceMinor: 450, discountMinor: 0, totalMinor: 450 }],
  subtotalMinor: 450,
  discountMinor: 0,
  taxMinor: 36,
  totalMinor: 486,
  payments: [{ method: 'card', amountMinor: 486, tenderedMinor: null, changeMinor: null }],
  refunds: [],
};

describe('receipt layout', () => {
  it('starts as the receipt always looked, carrying over the old phone, website and message, with a signature line at the bottom', () => {
    const layout = resolveReceiptLayout({ phone: '555-0100', website: 'cafe.example', footer: 'Thanks!' });
    expect(layout.map((b) => b.type)).toEqual(defaultReceiptLayout().map((b) => b.type));
    expect(layout.at(-1)).toMatchObject({ type: 'signature' });
    expect(layout.find((b) => b.type === 'phone')!.text).toBe('555-0100');
    const text = receiptText({ ...receipt, layout });
    expect(text).toContain('555-0100');
    expect(text).toContain('Thanks!');
    expect(text.trimEnd().split('\n').slice(-2).map((l) => l.trim())).toEqual([`X${'_'.repeat(39)}`, 'Customer signature']);
  });

  it('follows the order, hides what is hidden, and uses the business’s own words', () => {
    const layout: ReceiptBlock[] = [
      { id: 'sig', type: 'signature', text: 'Sign here' },
      { id: 't1', type: 'text', text: 'Follow us\n@cornercafe' },
      { id: 'divider-1', type: 'divider' },
      { id: 'businessName', type: 'businessName', text: 'CORNER CAFE & CO' },
      { id: 'address', type: 'address', hidden: true },
      { id: 'receiptInfo', type: 'receiptInfo', labels: { receipt: 'Ticket', servedBy: 'Your barista:' } },
      { id: 'items', type: 'items' },
      { id: 'totals', type: 'totals', labels: { total: 'Amount due' } },
    ];
    const text = receiptText({ ...receipt, layout });
    const lines = text.split('\n').map((l) => l.trim());
    expect(lines.indexOf('Sign here')).toBeLessThan(lines.indexOf('@cornercafe'));
    expect(lines.indexOf('@cornercafe')).toBeLessThan(lines.indexOf('CORNER CAFE & CO'));
    expect(text).not.toContain('1 Main St');
    expect(text).not.toContain('Main St\n'); // the store name block isn't in this layout
    expect(text).toContain('Ticket #3');
    expect(text).toContain('Your barista: Ana');
    expect(text).toContain('AMOUNT DUE');
    const html = receiptHtml({ ...receipt, layout });
    expect(html).toContain('<h1>CORNER CAFE &amp; CO</h1>');
    expect(html).toContain('class="sig-line"');
    expect(html.indexOf('class="sig"')).toBeLessThan(html.indexOf('<h1>'));
  });

  it('keeps dividers only between content', () => {
    const layout: ReceiptBlock[] = [
      { id: 'd1', type: 'divider' },
      { id: 'items', type: 'items' },
      { id: 'd2', type: 'divider' },
      { id: 'refunds', type: 'refunds' }, // empty: no refunds
      { id: 'd3', type: 'divider' },
      { id: 'totals', type: 'totals' },
      { id: 'd4', type: 'divider' },
    ];
    const text = receiptText({ ...receipt, layout }).split('\n');
    expect(text.filter((l) => l === '-'.repeat(40))).toHaveLength(1);
    expect(text[0]).not.toBe('-'.repeat(40));
    expect(text.at(-1)).not.toBe('-'.repeat(40));
  });

  it('cleans up a saved layout: unknown or duplicate blocks dropped, labels limited, items and totals always kept', () => {
    const layout = resolveReceiptLayout({
      layout: [
        { id: 'x', type: 'script' },
        { id: 'phone', type: 'phone', text: '  555-0100  ', labels: { evil: 'x' } },
        { id: 'phone2', type: 'phone', text: 'second' },
        { id: 'totals', type: 'totals', hidden: true, labels: { total: 'Due', bogus: 'no' } },
        { id: 't', type: 'text', text: 'a'.repeat(400) },
        { id: 't', type: 'text', text: 'again' },
      ],
    });
    expect(layout.map((b) => b.type)).toEqual(['phone', 'totals', 'text', 'text', 'items']);
    expect(layout[0]).toEqual({ id: 'phone', type: 'phone', text: '555-0100' });
    expect(layout[1]).toEqual({ id: 'totals', type: 'totals', labels: { total: 'Due' } });
    expect(layout[2]!.text).toHaveLength(300);
    expect(new Set(layout.map((b) => b.id)).size).toBe(layout.length);
  });

  it('prints the thermal logo where the layout puts it, and not when hidden', () => {
    const logo = { png: '', raster: { width: 8, height: 1, data: Buffer.from([0xff]).toString('base64') } };
    const at = (bytes: Uint8Array) => [...bytes].findIndex((b, i, a) => b === 0x1d && a[i + 1] === 0x76);
    const nameFirst: ReceiptBlock[] = [{ id: 'businessName', type: 'businessName' }, { id: 'logo', type: 'logo' }, { id: 'items', type: 'items' }, { id: 'totals', type: 'totals' }];
    const out = receiptEscPos({ ...receipt, logo, layout: nameFirst });
    const name = String.fromCharCode(...out).indexOf('Corner Cafe');
    expect(name).toBeGreaterThan(0);
    expect(at(out)).toBeGreaterThan(name);
    const hidden = nameFirst.map((b) => (b.type === 'logo' ? { ...b, hidden: true } : b));
    expect(at(receiptEscPos({ ...receipt, logo, layout: hidden }))).toBe(-1);
  });
});
