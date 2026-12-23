'use client';

import {
  defaultReceiptLayout,
  receiptHtml,
  RECEIPT_BLOCK_INFO,
  type Receipt,
  type ReceiptBlock,
  type ReceiptBlockType,
} from '@pos/receipts';
import { useActionState, useEffect, useMemo, useState, type DragEvent } from 'react';
import type { ActionState } from '@/lib/api';

const ADDABLE: ReceiptBlockType[] = ['text', 'divider', 'signature', 'logo', 'businessName', 'location', 'address', 'phone', 'receiptInfo', 'payments', 'refunds', 'customerNotes', 'message', 'website'];

/**
 * The Receipts page's editor: every block of the receipt in order, each one
 * shown or hidden, reworded, and dragged (or moved with the arrows) into
 * place, beside a live preview built by the same code that prints receipts.
 */
export function ReceiptEditor({
  initial,
  sample,
  logoSrc,
  save,
  readOnly,
}: {
  initial: ReceiptBlock[];
  sample: Receipt;
  /** Where the preview loads the logo from, when the business has one. */
  logoSrc: string | null;
  save: (state: ActionState, form: FormData) => Promise<ActionState>;
  readOnly?: boolean;
}) {
  const [blocks, setBlocks] = useState<ReceiptBlock[]>(initial);
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [state, formAction, pending] = useActionState(save, undefined);
  const [savedJson, setSavedJson] = useState(JSON.stringify(initial));
  const [submitted, setSubmitted] = useState<string | null>(null);
  const dirty = JSON.stringify(blocks) !== savedJson;
  // Only a save that worked makes the current layout the saved one.
  useEffect(() => {
    if (state?.ok && submitted) setSavedJson(submitted);
  }, [state, submitted]);

  const preview = useMemo(
    () => receiptHtml({ ...sample, layout: blocks }, logoSrc ? { logoSrc } : {}).replace('<body>', '<body style="padding:12px 0">'),
    [blocks, sample, logoSrc],
  );

  const update = (i: number, change: Partial<ReceiptBlock>) => setBlocks((bs) => bs.map((b, j) => (j === i ? clean({ ...b, ...change }) : b)));
  const move = (from: number, to: number) =>
    setBlocks((bs) => {
      if (to < 0 || to >= bs.length || from === to) return bs;
      const next = [...bs];
      const [b] = next.splice(from, 1);
      next.splice(to, 0, b!);
      return next;
    });
  const remove = (i: number) => setBlocks((bs) => bs.filter((_, j) => j !== i));
  const add = (type: ReceiptBlockType) =>
    setBlocks((bs) => {
      const info = RECEIPT_BLOCK_INFO[type];
      const existing = bs.findIndex((b) => b.type === type);
      // A single block that's already there just comes back into view.
      if (!info.repeatable && existing >= 0) return bs.map((b, j) => (j === existing ? clean({ ...b, hidden: false }) : b));
      let n = 1;
      while (bs.some((b) => b.id === `${type}-${n}`)) n++;
      return [...bs, { id: info.repeatable ? `${type}-${n}` : type, type }];
    });

  const onDragStart = (i: number) => (e: DragEvent) => {
    setDragging(i);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(i));
  };
  const onDragOver = (i: number) => (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('text/plain')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setOver(i);
  };
  const onDrop = (i: number) => (e: DragEvent) => {
    e.preventDefault();
    const from = dragging ?? Number.parseInt(e.dataTransfer.getData('text/plain'), 10);
    if (Number.isInteger(from)) move(from, i);
    setDragging(null);
    setOver(null);
  };
  const onDragEnd = () => {
    setDragging(null);
    setOver(null);
  };

  // Blocks you can add: repeatable ones, and single ones that are hidden or missing.
  const addable = ADDABLE.filter((t) => RECEIPT_BLOCK_INFO[t].repeatable || !blocks.some((b) => b.type === t && !b.hidden));

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="space-y-3">
        <ol className="space-y-2" aria-label="Receipt blocks, top to bottom">
          {blocks.map((b, i) => {
            const info = RECEIPT_BLOCK_INFO[b.type];
            return (
              <li
                key={b.id}
                draggable={!readOnly}
                onDragStart={onDragStart(i)}
                onDragOver={onDragOver(i)}
                onDrop={onDrop(i)}
                onDragEnd={onDragEnd}
                data-block={b.type}
                className={`rounded-lg border bg-white p-3 ${b.hidden ? 'opacity-60' : ''} ${
                  over === i && dragging !== null && dragging !== i ? 'border-brand ring-2 ring-brand/30' : 'border-stone-200'
                } ${dragging === i ? 'opacity-40' : ''}`}
              >
                <div className="flex items-start gap-3">
                  {!readOnly && (
                    <span className="mt-0.5 cursor-grab select-none text-stone-400" title="Drag to move" aria-hidden>
                      ⠿
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">
                      {info.name}
                      {b.hidden && <span className="ml-2 text-xs font-normal text-stone-500">Hidden</span>}
                    </p>
                    <p className="text-xs text-stone-500">{info.help}</p>
                  </div>
                  {!readOnly && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button type="button" className="rounded px-1.5 text-stone-500 hover:bg-stone-100 disabled:opacity-30" onClick={() => move(i, i - 1)} disabled={i === 0} aria-label={`Move ${info.name} up`}>
                        ↑
                      </button>
                      <button
                        type="button"
                        className="rounded px-1.5 text-stone-500 hover:bg-stone-100 disabled:opacity-30"
                        onClick={() => move(i, i + 1)}
                        disabled={i === blocks.length - 1}
                        aria-label={`Move ${info.name} down`}
                      >
                        ↓
                      </button>
                      {info.repeatable || b.type === 'signature' ? (
                        <button type="button" className="rounded px-1.5 text-sm text-red-700 hover:bg-red-50" onClick={() => remove(i)}>
                          Remove
                        </button>
                      ) : !info.required ? (
                        <button type="button" className="rounded px-1.5 text-sm text-stone-600 hover:bg-stone-100" onClick={() => update(i, { hidden: !b.hidden })}>
                          {b.hidden ? 'Show' : 'Hide'}
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
                {(info.text || info.labels) && !b.hidden && (
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    {info.text && (
                      <label className={`block text-xs text-stone-600 ${info.text.multiline ? 'sm:col-span-2' : ''}`}>
                        {info.text.label}
                        {info.text.multiline ? (
                          <textarea
                            value={b.text ?? ''}
                            onChange={(e) => update(i, { text: e.target.value })}
                            placeholder={info.text.placeholder}
                            maxLength={info.text.max}
                            rows={2}
                            disabled={readOnly}
                            className="input mt-1 text-sm"
                          />
                        ) : (
                          <input
                            value={b.text ?? ''}
                            onChange={(e) => update(i, { text: e.target.value })}
                            placeholder={b.type === 'businessName' ? sample.business.name : info.text.placeholder}
                            maxLength={info.text.max}
                            disabled={readOnly}
                            className="input mt-1 text-sm"
                          />
                        )}
                      </label>
                    )}
                    {info.labels &&
                      Object.entries(info.labels).map(([key, fallback]) => (
                        <label key={key} className="block text-xs text-stone-600">
                          “{fallback}” label
                          <input
                            value={b.labels?.[key] ?? ''}
                            onChange={(e) => update(i, { labels: { ...b.labels, [key]: e.target.value } })}
                            placeholder={fallback}
                            maxLength={40}
                            disabled={readOnly}
                            className="input mt-1 text-sm"
                          />
                        </label>
                      ))}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        {!readOnly && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-stone-600">Add:</span>
              {addable.map((t) => (
                <button key={t} type="button" onClick={() => add(t)} className="rounded-full border border-stone-300 px-3 py-1 hover:bg-stone-50">
                  + {RECEIPT_BLOCK_INFO[t].name}
                </button>
              ))}
            </div>
            <form
              action={(form) => {
                setSubmitted(String(form.get('layout')));
                formAction(form);
              }}
              className="flex flex-wrap items-center gap-3"
            >
              <input type="hidden" name="layout" value={JSON.stringify(blocks)} />
              <button className="btn" disabled={pending || !dirty}>
                {pending ? 'Saving…' : 'Save receipt'}
              </button>
              <button
                type="button"
                className="text-sm text-stone-600 hover:underline"
                onClick={() => {
                  // Start over, keeping the words already written.
                  const words = Object.fromEntries(blocks.filter((b) => b.text).map((b) => [b.type, b.text]));
                  setBlocks(defaultReceiptLayout({ phone: words.phone, website: words.website, footer: words.message }));
                }}
              >
                Reset to the standard layout
              </button>
              {dirty && !pending && <span className="text-sm text-amber-700">Unsaved changes</span>}
              {state?.error && <span className="text-sm text-red-700">{state.error}</span>}
              {state?.ok && !dirty && <span className="text-sm text-green-700">{state.ok}</span>}
            </form>
          </>
        )}
      </div>
      <div className="lg:sticky lg:top-4 lg:self-start">
        <p className="mb-2 text-sm font-medium">Preview</p>
        <iframe title="Receipt preview" srcDoc={preview} className="h-[640px] w-full rounded-lg border border-stone-200 bg-white shadow-sm" />
        <p className="mt-2 text-xs text-stone-500">A sample sale. Thermal printers print the same blocks in the same order.</p>
      </div>
    </div>
  );
}

/** Drops empty text and labels, so a blank field falls back to the default. */
function clean(b: ReceiptBlock): ReceiptBlock {
  const out: ReceiptBlock = { id: b.id, type: b.type };
  if (b.hidden) out.hidden = true;
  if (b.text?.trim()) out.text = b.text;
  const labels = Object.fromEntries(Object.entries(b.labels ?? {}).filter(([, v]) => v.trim()));
  if (Object.keys(labels).length) out.labels = labels;
  return out;
}
