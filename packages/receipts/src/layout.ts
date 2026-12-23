/**
 * The receipt's layout: an ordered list of blocks the business can show,
 * hide, reword and drag into any order on the Receipts page. Every receipt
 * layout (printed page, email, thermal printer) follows it.
 */

export const RECEIPT_BLOCK_TYPES = [
  'logo',
  'businessName',
  'location',
  'address',
  'phone',
  'receiptInfo',
  'items',
  'totals',
  'payments',
  'refunds',
  'customerNotes',
  'message',
  'website',
  'signature',
  'text',
  'divider',
] as const;
export type ReceiptBlockType = (typeof RECEIPT_BLOCK_TYPES)[number];

export interface ReceiptBlock {
  /** Stable within a layout, so the editor can tell blocks apart. */
  id: string;
  type: ReceiptBlockType;
  hidden?: boolean;
  /** The block's own words: the phone number, the message, a signature line's caption... */
  text?: string;
  /** Reworded labels, for blocks that print labels (see RECEIPT_BLOCK_INFO). */
  labels?: Record<string, string>;
}

export interface ReceiptBlockInfo {
  name: string;
  /** What the block shows, for the editor. */
  help: string;
  /** The block has its own text; `placeholder` is what it shows when left blank (if anything). */
  text?: { label: string; placeholder: string; max: number; multiline?: boolean; /** Used when the text is blank. */ fallback?: string };
  /** Labels it prints, with their defaults. */
  labels?: Record<string, string>;
  /** Can appear more than once (added from the editor). */
  repeatable?: boolean;
  /** Can't be hidden or removed: a receipt needs it. */
  required?: boolean;
}

export const RECEIPT_BLOCK_INFO: Record<ReceiptBlockType, ReceiptBlockInfo> = {
  logo: { name: 'Logo', help: 'Your logo from Business details.' },
  businessName: {
    name: 'Business name',
    help: 'Your business name, in bold.',
    text: { label: 'Name on receipts', placeholder: 'Your business name', max: 100 },
  },
  location: { name: 'Store name', help: 'The store the sale was made in.' },
  address: { name: 'Store address', help: 'The store’s address, from Locations & taxes.' },
  phone: { name: 'Phone', help: 'A phone number customers can call.', text: { label: 'Phone', placeholder: '(312) 555-0100', max: 40 } },
  receiptInfo: {
    name: 'Receipt number, date and cashier',
    help: 'Which receipt this is, when, and who served the customer.',
    labels: { receipt: 'Receipt', servedBy: 'Served by' },
  },
  items: { name: 'Items', help: 'What was bought, with quantities, prices and discounts.', required: true },
  totals: {
    name: 'Totals',
    help: 'Subtotal, tax and total.',
    labels: { subtotal: 'Subtotal', tax: 'Tax', total: 'Total' },
    required: true,
  },
  payments: { name: 'Payments', help: 'How the customer paid, change given, and balances left.' },
  refunds: { name: 'Refunds', help: 'Any refunds on the sale.' },
  customerNotes: { name: 'Savings and points', help: 'What the customer saved, their price level, and loyalty points.' },
  message: {
    name: 'Message',
    help: 'A note for customers, such as your return policy.',
    text: { label: 'Message', placeholder: 'Thanks for visiting! Returns within 30 days with receipt.', max: 300, multiline: true },
  },
  website: { name: 'Website', help: 'Your website address.', text: { label: 'Website', placeholder: 'cornercafe.com', max: 200 } },
  signature: {
    name: 'Signature',
    help: 'A line for the customer to sign.',
    text: { label: 'Caption under the line', placeholder: 'Customer signature', max: 100, fallback: 'Customer signature' },
  },
  text: {
    name: 'Text',
    help: 'Any words you like.',
    text: { label: 'Text', placeholder: 'Follow us @cornercafe', max: 300, multiline: true },
    repeatable: true,
  },
  divider: { name: 'Divider', help: 'A dashed line between sections.', repeatable: true },
};

/** The layout before a business changes anything: the receipt as it always looked, with a signature line at the bottom. */
export function defaultReceiptLayout(old: { phone?: string; website?: string; footer?: string } = {}): ReceiptBlock[] {
  const blocks: [ReceiptBlockType, string?][] = [
    ['logo'],
    ['businessName'],
    ['location'],
    ['address'],
    ['phone', old.phone],
    ['divider'],
    ['receiptInfo'],
    ['divider'],
    ['items'],
    ['divider'],
    ['totals'],
    ['divider'],
    ['payments'],
    ['divider'],
    ['refunds'],
    ['divider'],
    ['customerNotes'],
    ['message', old.footer],
    ['website', old.website],
    ['signature'],
  ];
  let dividers = 0;
  return blocks.map(([type, text]) => ({ id: type === 'divider' ? `divider-${++dividers}` : type, type, ...(text ? { text } : {}) }));
}

const MAX_BLOCKS = 40;

/**
 * A layout that's safe to print: known blocks only, each single block once,
 * labels limited to the block's own, texts trimmed to size, and the blocks a
 * receipt can't do without put back if missing. Without a saved layout, the
 * default (carrying over any phone, website and message set before).
 */
export function resolveReceiptLayout(settings: { layout?: unknown; phone?: string; website?: string; footer?: string } | null | undefined): ReceiptBlock[] {
  const saved = Array.isArray(settings?.layout) ? (settings!.layout as unknown[]) : null;
  if (!saved) return defaultReceiptLayout(settings ?? {});
  const seen = new Set<string>();
  const ids = new Set<string>();
  const out: ReceiptBlock[] = [];
  for (const raw of saved.slice(0, MAX_BLOCKS)) {
    if (!raw || typeof raw !== 'object') continue;
    const b = raw as Partial<ReceiptBlock>;
    if (!b.type || !(RECEIPT_BLOCK_TYPES as readonly string[]).includes(b.type)) continue;
    const info = RECEIPT_BLOCK_INFO[b.type];
    if (!info.repeatable && seen.has(b.type)) continue;
    seen.add(b.type);
    let id = typeof b.id === 'string' && b.id ? b.id.slice(0, 40) : b.type;
    while (ids.has(id)) id = `${id}-${out.length}`;
    ids.add(id);
    const block: ReceiptBlock = { id, type: b.type };
    if (b.hidden && !info.required) block.hidden = true;
    if (info.text && typeof b.text === 'string' && b.text.trim()) block.text = b.text.trim().slice(0, info.text.max);
    if (info.labels && b.labels && typeof b.labels === 'object') {
      const labels: Record<string, string> = {};
      for (const key of Object.keys(info.labels)) {
        const v = (b.labels as Record<string, unknown>)[key];
        if (typeof v === 'string' && v.trim()) labels[key] = v.trim().slice(0, 40);
      }
      if (Object.keys(labels).length) block.labels = labels;
    }
    out.push(block);
  }
  // Items and totals can't go missing; put them back where they usually sit.
  for (const type of ['items', 'totals'] as const) {
    if (!seen.has(type)) out.push({ id: type, type });
  }
  return out;
}

export function blockLabel(block: ReceiptBlock, key: string): string {
  return block.labels?.[key] ?? RECEIPT_BLOCK_INFO[block.type].labels?.[key] ?? key;
}

/** The text a layout gives a single block (phone, website, message), or null when hidden or blank. */
export function layoutText(layout: ReceiptBlock[], type: ReceiptBlockType): string | null {
  const block = layout.find((b) => b.type === type);
  return block && !block.hidden && block.text ? block.text : null;
}
