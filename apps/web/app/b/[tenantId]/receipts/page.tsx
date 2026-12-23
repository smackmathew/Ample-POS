import { resolveReceiptLayout, type Receipt } from '@pos/receipts';
import { api } from '@/lib/api';
import { can, type CurrentTenant, type Location } from '@/lib/types';
import { ReceiptEditor } from '@/components/receipt-editor';
import { saveReceiptSettings } from '../sales-actions';

/** The receipt editor: what every receipt shows, in what order and with what words. */
export default async function ReceiptsPage({ params }: { params: Promise<{ tenantId: string }> }) {
  const { tenantId } = await params;
  const [current, locations] = await Promise.all([api<CurrentTenant>('/tenant', { tenantId }), api<Location[]>('/locations', { tenantId })]);
  const store = locations.find((l) => !l.archivedAt && l.kind === 'store') ?? locations.find((l) => !l.archivedAt);
  const layout = resolveReceiptLayout(current.tenant.receiptSettings);
  // A made-up sale for the preview, with this business's name, logo and store.
  const sample: Receipt = {
    saleId: 'preview',
    business: { name: current.tenant.name, phone: null, website: null, footer: null },
    logo: current.logoUpdatedAt ? { png: '', raster: { width: 0, height: 0, data: '' } } : null,
    location: {
      name: store?.name ?? 'Main Street',
      address: store?.address ?? { line1: '100 Main St', city: 'Springfield', state: 'IL', postalCode: '62701', country: 'US' },
      timezone: store?.timezone ?? 'America/Chicago',
    },
    receiptNumber: 1024,
    status: 'completed',
    issuedAt: new Date().toISOString(),
    cashier: 'Alex',
    currency: current.tenant.currency,
    lines: [
      { description: 'Coffee mug', quantity: 2, unitPriceMinor: 1200, discountMinor: 0, totalMinor: 2400 },
      { description: 'Gift wrap', quantity: 1, unitPriceMinor: 300, discountMinor: 0, totalMinor: 300 },
    ],
    subtotalMinor: 2700,
    discountMinor: 0,
    taxMinor: 216,
    totalMinor: 2916,
    payments: [{ method: 'card', amountMinor: 2916, tenderedMinor: null, changeMinor: null }],
    refunds: [],
    loyalty: { earned: 29, balance: 140 },
  };
  const editable = can(current.membership.permissions, 'pos.receipts.manage') && !current.support;
  return (
    <div className="max-w-6xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Receipts</h1>
        <p className="mt-1 max-w-2xl text-sm text-stone-600">
          Choose what your receipts show, change the words, and drag the blocks into the order you want. The preview updates as you go; printed, emailed and
          thermal-printer receipts all follow it once you save.
        </p>
      </div>
      <ReceiptEditor
        initial={layout}
        sample={sample}
        logoSrc={current.logoUpdatedAt ? `/b/${tenantId}/business/logo?v=${encodeURIComponent(current.logoUpdatedAt)}` : null}
        save={saveReceiptSettings.bind(null, tenantId)}
        readOnly={!editable}
      />
      <p className="text-sm text-stone-600">
        Print receipts from any sale’s page, or from the register app after a sale. The layout fits 80 mm and 58 mm receipt paper. Your logo is set on Business
        details.
      </p>
    </div>
  );
}
