/**
 * One receipt layout for every place a receipt appears: printed from the web
 * hub or the register app (80mm receipt paper, or any printer), and emailed.
 * The API builds the `Receipt`; these functions only lay it out.
 */

import { blockLabel, RECEIPT_BLOCK_INFO, resolveReceiptLayout, type ReceiptBlock, type ReceiptBlockType } from './layout';

export * from './layout';

export interface ReceiptAddress {
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  country: string;
}

/** The business logo, prepared by the API for receipts. */
export interface ReceiptLogo {
  /** A small PNG (base64), for printed pages and emails. */
  png: string;
  /** The same logo as black-and-white dots for thermal printers, at most 384 dots wide. */
  raster: {
    width: number;
    height: number;
    /** Rows top to bottom, each `ceil(width / 8)` bytes, high bit first, 1 = black (base64). */
    data: string;
  };
}

export interface Receipt {
  saleId: string;
  business: { name: string; phone: string | null; website: string | null; footer: string | null };
  /** The business logo, when it has one. */
  logo?: ReceiptLogo | null;
  /** The business's receipt layout (Receipts page). Without one, the default. */
  layout?: ReceiptBlock[];
  location: { name: string; address: ReceiptAddress | null; timezone: string };
  receiptNumber: number | null;
  status: 'open' | 'completed' | 'voided';
  /** When the sale was completed (or created, if it never was). */
  issuedAt: string;
  cashier: string | null;
  currency: string;
  /** `detail` is an extra line under the item, such as a gift card's code. */
  lines: { description: string; quantity: number; unitPriceMinor: number; discountMinor: number; totalMinor: number; detail?: string | null }[];
  /** Before discounts (as stored on the sale); the receipt shows it net of them. */
  subtotalMinor: number;
  /** All discounts, including any loyalty reward. */
  discountMinor: number;
  /** Money off from a loyalty reward, shown as its own row. Line discounts don't include it. */
  rewardMinor?: number;
  /** The customer's points, when the sale has a customer in a rewards program. */
  loyalty?: { earned: number; balance: number } | null;
  taxMinor: number;
  totalMinor: number;
  payments: {
    method: 'cash' | 'card' | 'gift_card' | 'store_credit' | 'charge';
    amountMinor: number;
    tenderedMinor: number | null;
    changeMinor: number | null;
    /** Gift card payments: the card's last 4 and what's left on it. */
    giftCard?: { last4: string; balanceMinor: number } | null;
  }[];
  refunds: { createdAt: string; amountMinor: number; reason: string | null }[];
  /** The customer's pricing this sale used: a price level's name, and their discount %. */
  pricing?: { levelName: string | null; discountBps: number | null } | null;
  /** The customer's balances after this sale, when it used their store credit or charge account (or paid on it). */
  account?: { storeCreditMinor: number | null; chargeMinor: number | null } | null;
}

export function formatReceiptMoney(minor: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(minor / 100);
}

export function formatReceiptTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(
    new Date(iso),
  );
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function addressLines(a: ReceiptAddress | null): string[] {
  if (!a) return [];
  return [a.line1, a.line2, [a.city, a.state, a.postalCode].filter(Boolean).join(' ')].filter((l): l is string => Boolean(l));
}

/** The pieces of the receipt, worded by the layout's labels. */
function receiptPieces(r: Receipt, layout: ReceiptBlock[]) {
  const money = (m: number) => formatReceiptMoney(m, r.currency);
  const label = (type: ReceiptBlockType, key: string) => {
    const block = layout.find((b) => b.type === type);
    return block ? blockLabel(block, key) : (RECEIPT_BLOCK_INFO[type].labels?.[key] ?? key);
  };
  const meta = [
    r.receiptNumber !== null ? `${label('receiptInfo', 'receipt')} #${r.receiptNumber}` : `${label('receiptInfo', 'receipt')} (not completed)`,
    formatReceiptTime(r.issuedAt, r.location.timezone),
    r.cashier ? `${label('receiptInfo', 'servedBy')} ${r.cashier}` : null,
  ].filter((l): l is string => Boolean(l));
  const items = r.lines.map((l) => ({
    left: `${l.quantity} × ${l.description}`,
    right: money(l.totalMinor),
    note:
      [l.quantity > 1 ? `${money(l.unitPriceMinor)} each` : null, l.discountMinor > 0 ? `${money(l.discountMinor)} off` : null, l.detail ?? null]
        .filter(Boolean)
        .join(' · ') || null,
  }));
  // Lines are shown after their discounts, so the subtotal is too: everything adds up.
  const reward = r.rewardMinor ?? 0;
  const totals = [
    { left: label('totals', 'subtotal'), right: money(r.subtotalMinor - r.discountMinor + reward), strong: false },
    ...(reward > 0 ? [{ left: 'Loyalty reward', right: `−${money(reward)}`, strong: false }] : []),
    { left: label('totals', 'tax'), right: money(r.taxMinor), strong: false },
    { left: label('totals', 'total'), right: money(r.totalMinor), strong: true },
  ];
  const payments = r.payments.flatMap((p) =>
    p.method === 'cash'
      ? [{ left: 'Cash', right: money(p.tenderedMinor ?? p.amountMinor) }, ...(p.changeMinor ? [{ left: 'Change', right: money(p.changeMinor) }] : [])]
      : p.method === 'gift_card'
        ? [
            { left: `Gift card ••••${p.giftCard?.last4 ?? ''}`, right: money(p.amountMinor) },
            ...(p.giftCard ? [{ left: `Left on gift card ••••${p.giftCard.last4}`, right: money(p.giftCard.balanceMinor) }] : []),
          ]
        : p.method === 'store_credit'
          ? [{ left: 'Store credit', right: money(p.amountMinor) }]
          : p.method === 'charge'
            ? [{ left: 'Charged to account', right: money(p.amountMinor) }]
            : [{ left: 'Card', right: money(p.amountMinor) }],
  );
  if (r.account?.storeCreditMinor != null) payments.push({ left: 'Store credit left', right: money(r.account.storeCreditMinor) });
  if (r.account?.chargeMinor != null) payments.push({ left: 'Account balance owed', right: money(r.account.chargeMinor) });
  const refunds = r.refunds.map((f) => ({
    left: `Refund ${formatReceiptTime(f.createdAt, r.location.timezone)}${f.reason ? ` (${f.reason})` : ''}`,
    right: `−${money(f.amountMinor)}`,
  }));
  const points = (n: number) => `${n.toLocaleString('en-US')} point${n === 1 || n === -1 ? '' : 's'}`;
  const customerNotes = [
    r.pricing ? customerPricingNote(r.pricing) : null,
    r.discountMinor > 0 ? `You saved ${money(r.discountMinor)}` : null,
    r.loyalty ? `${r.loyalty.earned > 0 ? `You earned ${points(r.loyalty.earned)}. ` : ''}Balance: ${points(r.loyalty.balance)}` : null,
  ].filter((l): l is string => Boolean(l));
  return { meta, items, totals, payments, refunds, customerNotes };
}

/** The receipt's layout: the one it carries, or the default worded from the business's details. */
export function layoutOf(r: Receipt): ReceiptBlock[] {
  return r.layout ?? resolveReceiptLayout({ phone: r.business.phone ?? undefined, website: r.business.website ?? undefined, footer: r.business.footer ?? undefined });
}

type Part = 'divider' | { html: string; text: (width: number) => string[] };

/** Each shown block's content in order, with dividers only between content: none at the ends, none doubled. */
function receiptParts(r: Receipt, options: { logoSrc?: string; logoMarker?: string }): Part[] {
  const layout = layoutOf(r);
  const p = receiptPieces(r, layout);
  const center = (width: number) => (s: string) => ' '.repeat(Math.max(0, Math.floor((width - s.length) / 2))) + s;
  const pair = (width: number) => (left: string, right: string) => {
    const space = width - right.length - 1;
    return left.length <= space ? `${left.padEnd(space)} ${right}` : `${left}\n${' '.repeat(width - right.length)}${right}`;
  };
  const row = (left: string, right: string, cls = '') => `<tr class="${cls}"><td>${escape(left)}</td><td class="r">${escape(right)}</td></tr>`;
  const lines = (list: string[], cls = '') => ({
    html: `<div class="c">${list.map((l) => `<p${cls ? ` class="${cls}"` : ''}>${escape(l)}</p>`).join('')}</div>`,
    text: (w: number) => list.map(center(w)),
  });
  const textLines = (t: string) => t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const voided = r.status === 'voided' ? { html: '<p class="void">VOIDED — not a valid receipt</p>', text: (w: number) => [center(w)('*** VOIDED ***')] } : null;
  const shown = layout.filter((b) => !b.hidden);
  const parts: Part[] = [];
  if (voided && !shown.some((b) => b.type === 'receiptInfo')) parts.push(voided);
  for (const b of shown) {
    const info = RECEIPT_BLOCK_INFO[b.type];
    const text = b.text ?? info.text?.fallback ?? null;
    switch (b.type) {
      case 'divider':
        parts.push('divider');
        break;
      case 'logo': {
        const src = r.logo ? (options.logoSrc ?? `data:image/png;base64,${r.logo.png}`) : null;
        // Plain text has no image; thermal printers ask for a marker where the logo's picture goes.
        if (src) parts.push({ html: `<img class="logo" src="${escape(src)}" alt="${escape(r.business.name)}">`, text: () => (options.logoMarker ? [options.logoMarker] : []) });
        break;
      }
      case 'businessName': {
        const name = b.text ?? r.business.name;
        parts.push({ html: `<h1>${escape(name)}</h1>`, text: (w) => [center(w)(name)] });
        break;
      }
      case 'location':
        parts.push(lines([r.location.name], 'muted'));
        break;
      case 'address':
        if (r.location.address) parts.push(lines(addressLines(r.location.address), 'muted'));
        break;
      case 'phone':
        if (text) parts.push(lines([text], 'muted'));
        break;
      case 'receiptInfo':
        parts.push(lines(p.meta));
        if (voided) parts.push(voided);
        break;
      case 'items':
        parts.push({
          html: `<table>${p.items.map((i) => row(i.left, i.right) + (i.note ? `<tr class="note"><td colspan="2">${escape(i.note)}</td></tr>` : '')).join('')}</table>`,
          text: (w) => p.items.flatMap((i) => [pair(w)(i.left, i.right), ...(i.note ? [`  ${i.note}`] : [])]),
        });
        break;
      case 'totals':
        parts.push({
          html: `<table>${p.totals.map((t) => row(t.left, t.right, t.strong ? 'strong' : '')).join('')}</table>`,
          text: (w) => p.totals.map((t) => pair(w)(t.strong ? t.left.toUpperCase() : t.left, t.right)),
        });
        break;
      case 'payments':
      case 'refunds': {
        const list = b.type === 'payments' ? p.payments : p.refunds;
        if (list.length) parts.push({ html: `<table>${list.map((x) => row(x.left, x.right)).join('')}</table>`, text: (w) => list.map((x) => pair(w)(x.left, x.right)) });
        break;
      }
      case 'customerNotes':
        if (p.customerNotes.length) parts.push(lines(p.customerNotes));
        break;
      case 'message':
      case 'website':
      case 'text':
        if (text && textLines(text).length) parts.push(lines(textLines(text)));
        break;
      case 'signature': {
        const caption = text ?? '';
        parts.push({
          html: `<div class="sig"><div class="sig-line"></div>${caption ? `<p class="c muted">${escape(caption)}</p>` : ''}</div>`,
          text: (w) => ['', '', `X${'_'.repeat(Math.max(0, w - 1))}`, ...(caption ? [center(w)(caption)] : [])],
        });
        break;
      }
    }
  }
  // Tidy dividers.
  const tidy: Part[] = [];
  for (const part of parts) {
    if (part === 'divider' && (tidy.length === 0 || tidy.at(-1) === 'divider')) continue;
    tidy.push(part);
  }
  while (tidy.at(-1) === 'divider') tidy.pop();
  return tidy;
}

/**
 * A self-contained HTML receipt. Sized for 80mm receipt paper when printed
 * (and readable on a normal page or in an email).
 */
export function receiptHtml(r: Receipt, options: { title?: string; /** Where the logo image comes from; emails pass a cid: reference. */ logoSrc?: string } = {}): string {
  const body = receiptParts(r, options)
    .map((part) => (part === 'divider' ? '<hr>' : part.html))
    .join('\n');
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(options.title ?? `${r.business.name} receipt`)}</title>
<style>
  @page { size: 80mm auto; margin: 4mm; }
  body { margin: 0; background: #fff; color: #111; font: 13px/1.4 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  .receipt { max-width: 72mm; margin: 0 auto; padding: 8px 0; }
  .c, h1 { text-align: center; }
  h1 { font-size: 16px; margin: 0 0 2px; }
  .logo { display: block; max-width: 60%; max-height: 80px; margin: 0 auto 6px; }
  p { margin: 0; }
  .muted { color: #555; }
  hr { border: 0; border-top: 1px dashed #999; margin: 8px 0; }
  table { width: 100%; border-collapse: collapse; }
  td { padding: 1px 0; vertical-align: top; }
  td.r { text-align: right; white-space: nowrap; padding-left: 8px; }
  .note td { color: #555; font-size: 12px; padding-left: 12px; }
  .strong td { font-weight: 700; font-size: 15px; padding-top: 3px; }
  .void { text-align: center; font-weight: 700; border: 2px solid #111; padding: 4px; margin: 6px 0; }
  .sig { margin-top: 32px; }
  .sig-line { border-bottom: 1px solid #111; height: 1px; margin-bottom: 4px; }
</style></head>
<body><div class="receipt">
${body}
</div></body></html>`;
}

/** The same receipt as plain text (email fallback and thermal printers), 40 columns wide by default. */
export function receiptText(r: Receipt, width = 40, options: { /** A line put where the logo goes, for printers that print it as a picture. */ logoMarker?: string } = {}): string {
  const rule = '-'.repeat(width);
  return receiptParts(r, options)
    .flatMap((part) => (part === 'divider' ? [rule] : part.text(width)))
    .join('\n');
}

export * from './printing';

/** "Wholesale prices · 10% customer discount" */
export function customerPricingNote(p: { levelName: string | null; discountBps: number | null }): string {
  const pct = p.discountBps ? `${(p.discountBps / 100).toFixed(p.discountBps % 100 === 0 ? 0 : 2)}% customer discount` : null;
  return [p.levelName ? `${p.levelName} prices` : null, pct].filter(Boolean).join(' · ');
}
