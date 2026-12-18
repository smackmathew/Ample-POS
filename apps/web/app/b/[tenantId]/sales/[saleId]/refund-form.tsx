'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition, type FormEvent } from 'react';
import { formatMoney } from '@/lib/money';
import { readerRefundStep, startReaderRefund, submitRefund, type CardReaderChoice, type ReaderRefund, type RefundRequest } from '../../sales-actions';

const POLL_MS = 2000;

interface Props {
  tenantId: string;
  saleId: string;
  currency: string;
  lines: { id: string; description: string; remaining: number }[];
}

/**
 * Refunds items. Card money goes back to the card; Interac debit on a Helcim
 * reader goes back on the reader first (the customer taps the card they paid
 * with), then the refund is recorded.
 */
export function RefundForm({ tenantId, saleId, currency, lines }: Props) {
  const router = useRouter();
  const money = (n: number) => formatMoney(n, currency);
  const [refundId, setRefundId] = useState(() => crypto.randomUUID());
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [reason, setReason] = useState('');
  const [restock, setRestock] = useState(true);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  const [pending, startTransition] = useTransition();
  // Interac debit: what must go back on the reader, the readers to pick from, and the attempt in progress.
  const [onReader, setOnReader] = useState<{ paymentId: string; amountMinor: number } | null>(null);
  const [readers, setReaders] = useState<CardReaderChoice[] | null>(null);
  const [attempt, setAttempt] = useState<ReaderRefund | null>(null);
  const request = useRef<RefundRequest | null>(null);

  const submit = (refund: RefundRequest) =>
    startTransition(async () => {
      setError('');
      setOk('');
      request.current = refund;
      const result = await submitRefund(tenantId, saleId, refund);
      if (result.ok) {
        setOk('Refund recorded');
        setOnReader(null);
        setAttempt(null);
        setQuantities({});
        setReason('');
        setRefundId(crypto.randomUUID());
        router.refresh();
      } else if (result.onReader) {
        setOnReader(result.onReader);
        setAttempt(null);
      } else {
        setError(result.error);
      }
    });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const chosen = Object.entries(quantities)
      .filter(([, q]) => q > 0)
      .map(([saleLineId, quantity]) => ({ saleLineId, quantity }));
    submit({ id: refundId, lines: chosen, restock, reason: reason.trim() || undefined });
  };

  const startOnReader = (readerId?: string) =>
    startTransition(async () => {
      if (!onReader) return;
      setError('');
      const result = await startReaderRefund(tenantId, saleId, { id: crypto.randomUUID(), ...onReader, readerId });
      if (result.ok) {
        setReaders(null);
        setAttempt(result.data);
      } else if (result.readers) {
        setReaders(result.readers);
      } else {
        setError(result.error);
      }
    });

  // While the reader waits for the customer's card, keep asking Helcim; once it went through, record the refund.
  useEffect(() => {
    if (!attempt || attempt.status !== 'pending') return;
    const timer = setInterval(async () => {
      const result = await readerRefundStep(tenantId, saleId, attempt.id, 'sync');
      if (!result.ok) return;
      setAttempt(result.data);
      if (result.data.status === 'succeeded' && request.current) submit(request.current);
    }, POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, tenantId, saleId]);

  const cancelOnReader = () =>
    startTransition(async () => {
      if (!attempt) return;
      const result = await readerRefundStep(tenantId, saleId, attempt.id, 'cancel');
      if (result.ok) setAttempt(result.data);
      if (result.ok && result.data.status === 'succeeded' && request.current) submit(request.current);
    });

  return (
    <form onSubmit={onSubmit} className="card space-y-3">
      <h2 className="font-medium">Refund items</h2>
      {lines.map((l) => (
        <label key={l.id} className="flex items-center justify-between gap-3 text-sm">
          <span>{l.description}</span>
          <span className="flex items-center gap-2 text-stone-500">
            <input
              type="number"
              min={0}
              max={l.remaining}
              value={quantities[l.id] ?? 0}
              onChange={(e) => setQuantities((q) => ({ ...q, [l.id]: Math.max(0, Math.min(l.remaining, Number(e.target.value) || 0)) }))}
              disabled={!!onReader}
              className="input w-20"
            />
            of {l.remaining}
          </span>
        </label>
      ))}
      <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)" className="input" disabled={!!onReader} />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} disabled={!!onReader} /> Put items back in stock
      </label>
      <p className="text-xs text-stone-500">
        Card payments are refunded to the card. Cash is paid from your open register. Interac debit is refunded on the card reader.
      </p>

      {onReader ? (
        <div className="space-y-2 rounded-md border border-sky-200 bg-sky-50 p-3 text-sm">
          <p className="font-medium">Refund {money(onReader.amountMinor)} to the customer’s Interac debit card on the card reader</p>
          {attempt?.status === 'pending' ? (
            <>
              <p>Ask the customer to tap or insert the card they paid with on reader {attempt.readerCode}.</p>
              <button type="button" className="btn-secondary" onClick={cancelOnReader} disabled={pending}>
                Stop waiting
              </button>
            </>
          ) : attempt?.status === 'succeeded' ? (
            <p>Refunded on the reader. Recording the refund…</p>
          ) : (
            <>
              {attempt?.status === 'failed' && <p className="text-red-700">{attempt.error ?? 'The refund didn’t go through'}. Nothing was refunded.</p>}
              {readers ? (
                <div className="flex flex-wrap gap-2">
                  {readers.map((r) => (
                    <button key={r.id} type="button" className="btn-secondary" onClick={() => startOnReader(r.id)} disabled={pending}>
                      {r.name} <span className="font-mono text-xs text-stone-500">{r.code}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <button type="button" className="btn" onClick={() => startOnReader()} disabled={pending}>
                  {attempt ? 'Try again on the reader' : 'Refund on the reader'}
                </button>
              )}
              <button
                type="button"
                className="btn-secondary ml-2"
                onClick={() => {
                  setOnReader(null);
                  setAttempt(null);
                  setReaders(null);
                }}
                disabled={pending}
              >
                Back
              </button>
            </>
          )}
        </div>
      ) : (
        <button className="btn" disabled={pending}>
          Refund
        </button>
      )}
      {error && <p className="text-sm text-red-700">{error}</p>}
      {ok && <p className="text-sm text-teal-700">{ok}</p>}
    </form>
  );
}
