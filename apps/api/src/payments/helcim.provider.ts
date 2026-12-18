import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ProviderUnavailableError, type CardPaymentProvider, type ProviderPayment, type ProviderRefund } from './provider';

export const HELCIM_API = 'https://api.helcim.com/v2';

/** The fetch used for Helcim (tests swap in a fake Helcim). */
export const HELCIM_FETCH = Symbol('HELCIM_FETCH');

/** A Helcim card transaction (GET /card-transactions). */
export interface HelcimTransaction {
  transactionId: number;
  status: 'APPROVED' | 'DECLINED' | string;
  /** purchase | preauth | verify | refund … */
  type: string;
  amount: number;
  currency?: string;
  /** VI, MC, AX, DB (Interac debit) … */
  cardType?: string;
  cardNumber?: string;
  invoiceNumber?: string;
  dateCreated?: string;
}

/** Helcim answered, but not with what we asked for (bad token, unknown reader, a decline…). */
export class HelcimApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The reader can't take the payment right now; the cashier can fix it (wake it, check the code). */
export class CardReaderError extends Error {}

export interface HelcimOptions {
  /** Ample POS's Helcim partner token, sent on every request so payments count toward revenue share. */
  partnerToken?: string | null;
  apiUrl?: string;
  fetch?: typeof fetch;
}

/** Helcim's errors come as a list of strings, a list of objects, or an object of lists. */
function errorText(body: unknown, status: number): string {
  const errors = (body as { errors?: unknown } | null)?.errors;
  const parts: string[] = [];
  const add = (e: unknown) => {
    if (typeof e === 'string') parts.push(e);
    else if (e && typeof e === 'object' && 'message' in e) parts.push(String((e as { message: unknown }).message));
  };
  if (Array.isArray(errors)) errors.forEach(add);
  else if (errors && typeof errors === 'object') Object.values(errors).forEach((v) => (Array.isArray(v) ? v.forEach(add) : add(v)));
  else if (typeof errors === 'string') parts.push(errors);
  return parts.join('; ') || `Helcim returned ${status}`;
}

/** Helcim takes dollars with two decimals. */
const dollars = (minor: number) => Math.round(minor) / 100;

/**
 * Helcim wants a UUID-shaped idempotency key (25–36 characters). Ours can be
 * longer (refund id + payment id), so it is hashed into one, the same every time.
 */
export function helcimIdempotencyKey(key: string): string {
  if (/^[0-9a-f-]{25,36}$/i.test(key)) return key;
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * Card payments on Helcim card readers (Payment Hardware API).
 *
 * Unlike Stripe Terminal, the server drives the reader: Ample POS asks Helcim
 * to put the amount on the reader and Helcim answers at once (202), before the
 * customer pays. The payment's id is sent as Helcim's invoice number and kept
 * as the payment's provider ref, so its state is always read back from Helcim
 * by that number: when Helcim's webhook says a transaction happened, when the
 * register checks, and before a refund.
 */
export class HelcimCardProvider implements CardPaymentProvider {
  readonly name = 'helcim';
  readonly account = null;

  constructor(
    private readonly apiToken: string,
    private readonly options: HelcimOptions = {},
  ) {}

  async createCardPayment(input: {
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
    metadata: Record<string, string>;
    readerCode?: string | null;
  }): Promise<ProviderPayment> {
    const invoiceNumber = input.idempotencyKey;
    // Already paid (a retry after the first answer was lost): never put it on the reader twice.
    const before = await this.state(invoiceNumber);
    if (before.status === 'succeeded') return before;
    if (!input.readerCode) throw new CardReaderError('No card reader is paired with this register. Pair one in Settings → Card payments.');
    await this.toReader(input.readerCode, 'purchase', { currency: input.currency.toUpperCase(), transactionAmount: dollars(input.amountMinor), invoiceNumber });
    return { ref: invoiceNumber, status: 'pending', clientSecret: null, error: null };
  }

  retrieve(ref: string): Promise<ProviderPayment> {
    return this.state(ref);
  }

  /**
   * Helcim can't take a payment back off the reader, so this releases it on
   * our side unless it has already gone through. If the customer pays on the
   * reader afterwards, Helcim's webhook still reports it (see SalesService.helcimTransaction).
   */
  async cancel(ref: string): Promise<ProviderPayment> {
    const now = await this.state(ref);
    if (now.status === 'succeeded') return now;
    return { ref, status: 'canceled', clientSecret: null, error: null };
  }

  async refund(input: { ref: string; amountMinor: number; idempotencyKey: string }): Promise<ProviderRefund> {
    const paid = (await this.transactions(input.ref)).find((t) => t.status === 'APPROVED' && t.type === 'purchase');
    if (!paid) return { ref: '', status: 'failed', error: 'Helcim has no approved payment for this sale' };
    if (paid.cardType === 'DB') {
      return {
        ref: '',
        status: 'failed',
        error: 'Interac debit is refunded on the card reader with the customer’s card',
      };
    }
    try {
      const r = await this.request<HelcimTransaction>('POST', '/payment/refund', {
        body: { originalTransactionId: paid.transactionId, amount: dollars(input.amountMinor), ipAddress: '127.0.0.1', ecommerce: false },
        idempotencyKey: helcimIdempotencyKey(input.idempotencyKey),
      });
      return r.status === 'APPROVED'
        ? { ref: String(r.transactionId), status: 'succeeded', error: null }
        : { ref: String(r.transactionId ?? ''), status: 'failed', error: 'Helcim declined the refund' };
    } catch (err) {
      if (err instanceof HelcimApiError) return { ref: '', status: 'failed', error: err.message };
      throw err;
    }
  }

  /** The Helcim transactions for one of our payments, newest first. */
  async transactions(invoiceNumber: string): Promise<HelcimTransaction[]> {
    const list = await this.request<HelcimTransaction[]>('GET', `/card-transactions?invoiceNumber=${encodeURIComponent(invoiceNumber)}`);
    return (Array.isArray(list) ? list : []).filter((t) => t.invoiceNumber === invoiceNumber).sort((a, b) => b.transactionId - a.transactionId);
  }

  transaction(id: string | number): Promise<HelcimTransaction> {
    return this.request<HelcimTransaction>('GET', `/card-transactions/${encodeURIComponent(String(id))}`);
  }

  /** Checks the token works (setup). */
  async check(): Promise<void> {
    await this.request('GET', '/connection-test');
  }

  /** Whether a reader code belongs to this Helcim account. */
  async hasReader(code: string): Promise<boolean> {
    const list = await this.request<{ code: string }[]>('GET', `/devices?code=${encodeURIComponent(code)}`);
    return Array.isArray(list) && list.some((d) => d.code?.toUpperCase() === code.toUpperCase());
  }

  /** What the reader did: paid, declined (a new payment is needed: the reader has finished), or still waiting. */
  private async state(invoiceNumber: string): Promise<ProviderPayment> {
    const list = (await this.transactions(invoiceNumber)).filter((t) => t.type === 'purchase');
    if (list.some((t) => t.status === 'APPROVED')) return { ref: invoiceNumber, status: 'succeeded', clientSecret: null, error: null };
    if (list.length) return { ref: invoiceNumber, status: 'canceled', clientSecret: null, error: 'The card was declined' };
    return { ref: invoiceNumber, status: 'pending', clientSecret: null, error: null };
  }

  /** The approved purchase behind a payment if it was Interac debit, which Helcim refunds only on a reader. */
  async debitPurchase(invoiceNumber: string): Promise<HelcimTransaction | null> {
    const paid = (await this.transactions(invoiceNumber)).find((t) => t.status === 'APPROVED' && t.type === 'purchase');
    return paid?.cardType === 'DB' ? paid : null;
  }

  /** Puts an Interac debit refund on the reader; the customer taps or inserts the card they paid with. */
  async startReaderRefund(readerCode: string, original: HelcimTransaction, amountMinor: number): Promise<void> {
    await this.toReader(readerCode, 'refund', { transactionAmount: dollars(amountMinor), originalTransactionId: original.transactionId });
  }

  /**
   * What happened to a refund put on a reader. Helcim's refund request takes
   * no reference of ours, so the refund transaction is found by what it must
   * share with the purchase: the invoice number or the card, the amount, a
   * later transaction id, and not already claimed by another refund.
   */
  async readerRefundState(a: {
    invoiceNumber: string;
    originalTransactionId: number;
    cardNumber: string | null;
    amountMinor: number;
    startedAt: Date;
    claimed: Set<string>;
  }): Promise<{ status: 'pending' | 'succeeded' | 'failed'; ref: string | null; error: string | null }> {
    const fits = (t: HelcimTransaction) =>
      t.type === 'refund' &&
      t.transactionId > a.originalTransactionId &&
      !a.claimed.has(String(t.transactionId)) &&
      Math.round(Number(t.amount) * 100) === a.amountMinor &&
      (t.invoiceNumber === a.invoiceNumber || (!!a.cardNumber && t.cardNumber === a.cardNumber));
    let found = (await this.transactions(a.invoiceNumber)).filter(fits);
    if (!found.length) {
      // Helcim's dates are in Mountain Time: start a day early.
      const from = new Date(a.startedAt.getTime() - 86_400_000).toISOString().slice(0, 10);
      const recent = await this.request<HelcimTransaction[]>('GET', `/card-transactions?dateFrom=${from}&limit=100`);
      found = (Array.isArray(recent) ? recent : []).filter(fits);
    }
    const t = found.sort((x, y) => x.transactionId - y.transactionId)[0];
    if (!t) return { status: 'pending', ref: null, error: null };
    return t.status === 'APPROVED'
      ? { status: 'succeeded', ref: String(t.transactionId), error: null }
      : { status: 'failed', ref: String(t.transactionId), error: 'The refund was declined on the card reader' };
  }

  private async toReader(code: string, action: 'purchase' | 'refund', body: Record<string, unknown>) {
    try {
      await this.request('POST', `/devices/${encodeURIComponent(code)}/payment/${action}`, { body });
    } catch (err) {
      if (err instanceof HelcimApiError) {
        if (err.status === 404) throw new CardReaderError(`Helcim doesn’t know the card reader ${code}. Check the code it shows in Pairing mode.`);
        if (err.status === 409)
          throw new CardReaderError(`The card reader ${code} isn’t listening. Wake it, sign in and switch it to Pairing mode, then try again.`);
        if (err.status === 401 || err.status === 403)
          throw new CardReaderError('Helcim refused this business’s API token. The owner can reconnect Helcim in Settings → Card payments.');
      }
      throw err;
    }
  }

  private async request<T>(method: 'GET' | 'POST', path: string, options: { body?: Record<string, unknown>; idempotencyKey?: string } = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json', 'api-token': this.apiToken };
    if (this.options.partnerToken) headers['partner-token'] = this.options.partnerToken;
    if (options.body) headers['content-type'] = 'application/json';
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(`${this.options.apiUrl ?? HELCIM_API}${path}`, {
        method,
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
    } catch (err) {
      throw new ProviderUnavailableError(`Could not reach Helcim: ${(err as Error).message}`);
    }
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      if (res.status >= 500 || res.status === 429) throw new ProviderUnavailableError(errorText(body, res.status));
      throw new HelcimApiError(res.status, errorText(body, res.status));
    }
    return body as T;
  }
}

/** Helcim's partner endpoints, with Ample POS's partner API token. */
export async function helcimPrefill(
  partnerApiToken: string,
  application: Record<string, unknown>,
  options: { apiUrl?: string; fetch?: typeof fetch } = {},
): Promise<void> {
  let res: Response;
  try {
    res = await (options.fetch ?? fetch)(`${options.apiUrl ?? HELCIM_API}/applications/prefill`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', Authorization: `Bearer ${partnerApiToken}` },
      body: JSON.stringify(application),
    });
  } catch (err) {
    throw new ProviderUnavailableError(`Could not reach Helcim: ${(err as Error).message}`);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    if (res.status >= 500) throw new ProviderUnavailableError(errorText(body, res.status));
    throw new HelcimApiError(res.status, errorText(body, res.status));
  }
}

/**
 * Verifies a Helcim webhook (Svix-style): HMAC-SHA256 over
 * `${webhook-id}.${webhook-timestamp}.${body}` keyed with the base64-decoded
 * verifier token, compared with any `v1,<base64>` in webhook-signature.
 * Returns the parsed body, or null if unsigned, wrongly signed or stale.
 */
export function verifyHelcimWebhook(
  rawBody: string,
  headers: { id?: string; timestamp?: string; signature?: string },
  verifierToken: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): Record<string, unknown> | null {
  const { id, timestamp, signature } = headers;
  const t = Number(timestamp);
  if (!id || !signature || !Number.isFinite(t) || Math.abs(nowSeconds - t) > toleranceSeconds) return null;
  const key = Buffer.from(verifierToken.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest();
  const ok = signature
    .split(' ')
    .map((s) => s.replace(/^v\d+,/, ''))
    .some((s) => {
      const given = Buffer.from(s, 'base64');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
  if (!ok) return null;
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
