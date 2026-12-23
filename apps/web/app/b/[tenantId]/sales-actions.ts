'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api, ApiError, attempt, type ActionState } from '@/lib/api';
import { parseMoney } from '@/lib/money';
import type { Sale, SalePayment } from '@/lib/types';

/** Result for calls made from the register screen: data or a message to show. */
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function call<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    if (err instanceof ApiError) return { ok: false, error: err.message };
    throw err;
  }
}

export interface CatalogHit {
  variantId: string;
  label: string;
  sku: string | null;
  priceMinor: number;
}

/** Exact barcode/SKU match first, otherwise a name search. */
export async function findProducts(tenantId: string, query: string): Promise<Result<CatalogHit[]>> {
  return call(async () => {
    const q = query.trim();
    if (!q) return [];
    try {
      const v = await api<{ id: string; name: string; sku: string | null; priceMinor: number; product: { name: string } }>(
        `/catalog/lookup?code=${encodeURIComponent(q)}`,
        { tenantId },
      );
      return [{ variantId: v.id, label: v.name === 'Default' ? v.product.name : `${v.product.name} — ${v.name}`, sku: v.sku, priceMinor: v.priceMinor }];
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
    const { products } = await api<{
      products: { name: string; variants: { id: string; name: string; sku: string | null; priceMinor: number; status: string }[] }[];
    }>(`/catalog/products?search=${encodeURIComponent(q)}&limit=20`, { tenantId });
    return products.flatMap((p) =>
      p.variants
        .filter((v) => v.status === 'active')
        .map((v) => ({ variantId: v.id, label: v.name === 'Default' ? p.name : `${p.name} — ${v.name}`, sku: v.sku, priceMinor: v.priceMinor })),
    );
  });
}

export async function createSale(
  tenantId: string,
  input: {
    id: string;
    registerSessionId: string;
    lines: (
      | { variantId: string; quantity: number; discountMinor: number }
      | { giftCard: { code?: string; amountMinor: number } }
      | { accountPayment: { amountMinor: number } }
    )[];
    customerId?: string | null;
  },
): Promise<Result<Sale>> {
  return call(() => api<Sale>('/sales', { tenantId, method: 'POST', body: input }));
}

type PaymentResult = { payment: SalePayment; clientSecret: string | null; sale: Sale };

export async function payCash(tenantId: string, saleId: string, paymentId: string, tenderedMinor: number): Promise<Result<PaymentResult>> {
  return call(() => api<PaymentResult>(`/sales/${saleId}/payments`, { tenantId, method: 'POST', body: { id: paymentId, method: 'cash', tenderedMinor } }));
}

export interface CardReaderChoice {
  id: string;
  name: string;
  code: string;
}

/**
 * Puts a card payment on the reader. With Helcim, a store with several readers
 * and none paired with this register answers with the readers to choose from.
 */
export async function startCard(
  tenantId: string,
  saleId: string,
  paymentId: string,
  amountMinor: number,
  readerId?: string,
): Promise<Result<PaymentResult> & { readers?: CardReaderChoice[] }> {
  try {
    return {
      ok: true,
      data: await api<PaymentResult>(`/sales/${saleId}/payments`, { tenantId, method: 'POST', body: { id: paymentId, method: 'card', amountMinor, readerId } }),
    };
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    const body = err.body as { code?: string; readers?: CardReaderChoice[] } | undefined;
    return { ok: false, error: err.message, readers: body?.code === 'choose_card_reader' ? body.readers : undefined };
  }
}

export async function payGiftCard(tenantId: string, saleId: string, paymentId: string, code: string): Promise<Result<PaymentResult>> {
  return call(() => api<PaymentResult>(`/sales/${saleId}/payments`, { tenantId, method: 'POST', body: { id: paymentId, method: 'gift_card', code } }));
}

/** Store credit, or a charge to the sale's customer's account. */
export async function payFromAccount(
  tenantId: string,
  saleId: string,
  paymentId: string,
  method: 'store_credit' | 'charge',
  amountMinor?: number,
): Promise<Result<PaymentResult>> {
  return call(() => api<PaymentResult>(`/sales/${saleId}/payments`, { tenantId, method: 'POST', body: { id: paymentId, method, amountMinor } }));
}

export interface CustomerPricing {
  priceLevel: number | null;
  levelName: string | null;
  discountBps: number | null;
  /** Variant id to its price at the customer's level; others are at the regular price. */
  prices: Record<string, number>;
}

/** What the cart's items cost this customer: their price level and discount %. */
export async function customerPricing(tenantId: string, customerId: string, variantIds: string[]): Promise<Result<CustomerPricing>> {
  return call(() => api<CustomerPricing>(`/customers/${customerId}/pricing?variantIds=${variantIds.join(',')}`, { tenantId }));
}

/** A customer's store credit and charge account, for the register. */
export async function customerAccounts(
  tenantId: string,
  customerId: string,
): Promise<Result<{ storeCreditMinor: number; chargeMinor: number; chargeLimitMinor: number | null }>> {
  return call(async () => {
    const c = await api<{ accounts: { storeCreditMinor: number; chargeMinor: number }; chargeLimitMinor: number | null }>(`/customers/${customerId}`, {
      tenantId,
    });
    return { ...c.accounts, chargeLimitMinor: c.chargeLimitMinor };
  });
}

export async function cancelPayment(tenantId: string, saleId: string, paymentId: string): Promise<Result<Sale>> {
  return call(() => api<Sale>(`/sales/${saleId}/payments/${paymentId}/cancel`, { tenantId, method: 'POST' }));
}

export async function cardStep(tenantId: string, saleId: string, paymentId: string, step: 'sync' | 'cancel' | 'approve' | 'decline'): Promise<Result<Sale>> {
  return call(() =>
    step === 'approve' || step === 'decline'
      ? api<Sale>(`/sales/${saleId}/payments/${paymentId}/simulate`, { tenantId, method: 'POST', body: { outcome: step } })
      : api<Sale>(`/sales/${saleId}/payments/${paymentId}/${step}`, { tenantId, method: 'POST' }),
  );
}

export async function voidSale(tenantId: string, saleId: string): Promise<Result<Sale>> {
  return call(() => api<Sale>(`/sales/${saleId}/void`, { tenantId, method: 'POST' }));
}

// Forms -----------------------------------------------------------------------

export async function openRegister(tenantId: string, _: ActionState, form: FormData): Promise<ActionState> {
  const float = parseMoney(String(form.get('float') ?? '0') || '0');
  if (float === null) return { error: 'Enter the starting cash as an amount like 100.00' };
  const result = await attempt(async () => {
    await api('/registers/sessions', { tenantId, method: 'POST', body: { locationId: form.get('locationId'), openingFloatMinor: float } });
  });
  if (result?.error) return result;
  redirect(`/b/${tenantId}/sales/register`);
}

export async function closeRegister(tenantId: string, sessionId: string, _: ActionState, form: FormData): Promise<ActionState> {
  const counted = parseMoney(String(form.get('counted') ?? ''));
  if (counted === null) return { error: 'Enter the cash counted in the drawer, like 245.50' };
  const result = await attempt(async () => {
    await api(`/registers/sessions/${sessionId}/close`, { tenantId, method: 'POST', body: { countedCashMinor: counted } });
  });
  if (result?.error) return result;
  // Show the closing summary (expected vs counted) on the sales page.
  redirect(`/b/${tenantId}/sales?closed=${sessionId}`);
}

export interface RefundRequest {
  id: string;
  lines: { saleLineId: string; quantity: number }[];
  restock: boolean;
  reason?: string;
}

/**
 * Records a refund. Interac debit on a Helcim reader answers with what has to
 * go back on the reader first (`onReader`); once it has, the same request
 * goes through.
 */
export async function submitRefund(
  tenantId: string,
  saleId: string,
  refund: RefundRequest,
): Promise<{ ok: true } | { ok: false; error: string; onReader?: { paymentId: string; amountMinor: number } }> {
  if (!refund.lines.length) return { ok: false, error: 'Choose at least one item to refund' };
  try {
    const current = await api<{ session: { id: string } | null }>('/registers/sessions/current', { tenantId });
    await api(`/sales/${saleId}/refunds`, { tenantId, method: 'POST', body: { ...refund, registerSessionId: current.session?.id } });
    revalidatePath(`/b/${tenantId}/sales/${saleId}`);
    return { ok: true };
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    const body = err.body as { code?: string; paymentId?: string; amountMinor?: number } | undefined;
    const onReader =
      body?.code === 'refund_on_reader' && body.paymentId && body.amountMinor ? { paymentId: body.paymentId, amountMinor: body.amountMinor } : undefined;
    return { ok: false, error: err.message, onReader };
  }
}

export interface ReaderRefund {
  id: string;
  paymentId: string;
  amountMinor: number;
  readerCode: string;
  status: 'pending' | 'succeeded' | 'failed';
  error: string | null;
  recorded: boolean;
}

/** Puts an Interac debit refund on the card reader. A store with several readers answers with the readers to choose from. */
export async function startReaderRefund(
  tenantId: string,
  saleId: string,
  input: { id: string; paymentId: string; amountMinor: number; readerId?: string },
): Promise<Result<ReaderRefund> & { readers?: CardReaderChoice[] }> {
  try {
    return { ok: true, data: await api<ReaderRefund>(`/sales/${saleId}/reader-refunds`, { tenantId, method: 'POST', body: input }) };
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    const body = err.body as { code?: string; readers?: CardReaderChoice[] } | undefined;
    return { ok: false, error: err.message, readers: body?.code === 'choose_card_reader' ? body.readers : undefined };
  }
}

export async function readerRefundStep(tenantId: string, saleId: string, id: string, step: 'sync' | 'cancel'): Promise<Result<ReaderRefund>> {
  return call(() => api<ReaderRefund>(`/sales/${saleId}/reader-refunds/${id}/${step}`, { tenantId, method: 'POST' }));
}

export async function emailReceipt(tenantId: string, saleId: string, _: ActionState, form: FormData): Promise<ActionState> {
  return attempt(async () => {
    const email = String(form.get('email') ?? '').trim();
    await api(`/sales/${saleId}/receipt/email`, { tenantId, method: 'POST', body: { email: email || undefined } });
    return { ok: `Receipt sent to ${email}.` };
  });
}

export async function saveReceiptSettings(tenantId: string, _: ActionState, form: FormData): Promise<ActionState> {
  let layout: unknown;
  try {
    layout = JSON.parse(String(form.get('layout') ?? ''));
  } catch {
    return { error: 'The layout didn’t come through. Reload the page and try again.' };
  }
  if (!Array.isArray(layout)) return { error: 'The layout didn’t come through. Reload the page and try again.' };
  return attempt(async () => {
    await api('/tenant/receipt-settings', { tenantId, method: 'PATCH', body: { layout } });
    revalidatePath(`/b/${tenantId}/receipts`);
    return { ok: 'Saved. New receipts will look like this.' };
  });
}
