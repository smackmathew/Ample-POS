import type { Receipt } from '@pos/receipts';
import {
  chargeRoom,
  formatMoney,
  parseMoney,
  quickCashAmounts,
  rewardsUsable,
  storeCreditUsable,
  type CardOutcome,
  type ReaderChoice,
  type Sale,
  type ServerReaderOutcome,
} from '@pos/sync';
import { router, Stack } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, Text, View } from 'react-native';
import { isDirect, loadDeviceSetup, printReceipt, type DevicePrinter } from '@/printing';
import { useRegister } from '@/register';
import { useSession } from '@/session';
import { useTerminal } from '@/terminal';
import { Button, colors, ErrorText, Field, styles } from '@/ui';

/**
 * The Helcim reader picked when the store has several and none is paired with
 * this register; kept while the app runs so the cashier picks once.
 */
let pickedReaderId: string | undefined;

/** Takes payment for the sale made from the cart: cash, card, or both. */
export default function Pay() {
  const { checkout, saleId, newSale, reopenCart, terminal, newId, giftCardsOn } = useRegister();
  const reader = useTerminal();
  const [sale, setSale] = useState<Sale | null>(null);
  const [tendered, setTendered] = useState('');
  const [giftCode, setGiftCode] = useState('');
  const [change, setChange] = useState<number | null>(null);
  // Reused after a decline so "Try again" resumes the same card payment.
  const [cardPaymentId, setCardPaymentId] = useState(newId);
  const [busy, setBusy] = useState<'cash' | 'card' | 'void' | 'reward' | 'gift' | 'account' | null>(null);
  const [error, setError] = useState('');
  // Helcim: the readers to choose from, and the Cancel button's signal to stop waiting.
  const [readerChoice, setReaderChoice] = useState<ReaderChoice[] | null>(null);
  const stopWaiting = useRef(false);
  useEffect(
    () => () => {
      stopWaiting.current = true;
    },
    [],
  );

  const load = useCallback(async () => {
    try {
      setSale(await checkout.getSale(saleId));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [checkout, saleId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!sale) {
    return (
      <View style={[styles.screen, { alignItems: 'center', justifyContent: 'center' }]}>{error ? <ErrorText>{error}</ErrorText> : <ActivityIndicator />}</View>
    );
  }

  const money = (minor: number) => formatMoney(minor, sale.currency);
  const finish = () => {
    newSale();
    router.dismissTo('/register');
  };

  if (sale.status === 'completed') return <Paid sale={sale} change={change} onNewSale={finish} />;

  const run = async (kind: 'cash' | 'card' | 'reward' | 'gift' | 'account', fn: () => Promise<void>) => {
    setBusy(kind);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
      await load();
    } finally {
      setBusy(null);
    }
  };

  const takeCash = (amount: number) =>
    run('cash', async () => {
      const res = await checkout.payCash(sale.id, amount);
      setSale(res.sale);
      setChange((c) => (c ?? 0) + res.changeMinor);
      setTendered('');
    });

  const onCard = (outcome: CardOutcome) => {
    setSale(outcome.sale);
    if (outcome.status === 'retry') {
      setError(outcome.message);
    } else {
      // Paid or released: the next card attempt is a new payment.
      setCardPaymentId(newId());
      if (outcome.status === 'canceled') setError(outcome.message ? `${outcome.message}. Nothing was charged.` : 'Card payment canceled. Nothing was charged.');
    }
  };

  const chargeOnServerReader = (readerId = pickedReaderId) =>
    run('card', async () => {
      stopWaiting.current = false;
      setReaderChoice(null);
      let outcome: ServerReaderOutcome;
      try {
        outcome = await checkout.payOnServerReader(sale.id, cardPaymentId, { readerId, shouldStop: () => stopWaiting.current });
      } catch (err) {
        // A reader picked earlier may have been removed: ask again next time.
        if (readerId) pickedReaderId = undefined;
        throw err;
      }
      if (outcome.status === 'choose_reader') {
        setSale(outcome.sale);
        setReaderChoice(outcome.readers);
        return;
      }
      if (readerId) pickedReaderId = readerId;
      onCard(outcome);
    });

  const chargeCard = () =>
    run('card', async () => {
      onCard(await checkout.payCard(sale.id, reader.cardReader!, cardPaymentId));
    });

  const simulateCard = (outcome: 'approve' | 'decline') =>
    run('card', async () => {
      onCard(await checkout.simulateCard(sale.id, outcome, cardPaymentId));
    });

  const voidAnd = (then: () => void) => async () => {
    setBusy('void');
    try {
      await checkout.voidSale(sale.id);
      then();
    } catch (err) {
      Alert.alert('Could not cancel the sale', (err as Error).message);
      await load();
    } finally {
      setBusy(null);
    }
  };
  const nothingTaken = sale.paidMinor === 0;
  // Gift card and store credit go back, and charges come off the account, when a sale is canceled; cash and card don't.
  const canCancel = sale.payments.every((p) => p.status !== 'succeeded' || p.method === 'gift_card' || p.method === 'store_credit' || p.method === 'charge');
  const credit = storeCreditUsable(sale);
  const room = chargeRoom(sale);
  const accountPayments = sale.payments.filter((p) => (p.method === 'store_credit' || p.method === 'charge') && p.status === 'succeeded');
  const firstName = sale.customer?.name.split(/\s+/)[0] ?? '';
  const cashMinor = parseMoney(tendered);

  return (
    <ScrollView contentContainerStyle={styles.screen} keyboardShouldPersistTaps="handled">
      <Stack.Screen options={{ headerBackVisible: false, gestureEnabled: false }} />
      <View style={[styles.card, { gap: 4 }]}>
        {sale.lines.map((l) => (
          <View key={l.id} style={[styles.row, { justifyContent: 'space-between' }]}>
            <Text style={{ flex: 1 }}>
              {l.quantity} × {l.description}
            </Text>
            <Text>{money(l.totalMinor)}</Text>
          </View>
        ))}
        <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 6 }} />
        <Line label="Subtotal" value={money(sale.subtotalMinor)} />
        {sale.discountMinor - sale.rewardMinor > 0 && <Line label="Discounts" value={`−${money(sale.discountMinor - sale.rewardMinor)}`} />}
        {sale.rewardMinor > 0 && <Line label="Loyalty reward" value={`−${money(sale.rewardMinor)}`} />}
        <Line label="Tax" value={money(sale.taxMinor)} />
        <Line label="Total" value={money(sale.totalMinor)} bold />
        {sale.paidMinor > 0 && <Line label="Paid" value={money(sale.paidMinor)} />}
      </View>

      {sale.loyalty && sale.customer && nothingTaken && sale.pendingMinor === 0 && (
        <View style={[styles.card, { gap: 8 }]}>
          {sale.rewardPoints > 0 ? (
            <>
              <Text>
                Reward used: −{money(sale.rewardMinor)} ({sale.rewardPoints} points). {sale.loyalty.balance} points left.
              </Text>
              <Button
                title="Take reward off"
                variant="secondary"
                busy={busy === 'reward'}
                disabled={!!busy}
                onPress={() => run('reward', async () => setSale(await checkout.removeReward(sale.id)))}
              />
            </>
          ) : (
            <>
              <Text>
                {sale.customer.name} has {sale.loyalty.balance} points.{' '}
                {sale.loyalty.rewardsAvailable === 0
                  ? `${sale.loyalty.rewardPoints - Math.max(0, sale.loyalty.balance)} more for ${money(sale.loyalty.rewardValueMinor)} off.`
                  : `${sale.loyalty.rewardPoints} points = ${money(sale.loyalty.rewardValueMinor)} off.`}
              </Text>
              {rewardsUsable(sale) > 0 && (
                <View style={[styles.row, { flexWrap: 'wrap' }]}>
                  {Array.from({ length: Math.min(rewardsUsable(sale), 3) }, (_, i) => i + 1).map((n) => (
                    <Button
                      key={n}
                      title={`Use ${money(n * sale.loyalty!.rewardValueMinor)}`}
                      variant="secondary"
                      busy={busy === 'reward'}
                      disabled={!!busy}
                      onPress={() => run('reward', async () => setSale(await checkout.redeemReward(sale.id, n)))}
                    />
                  ))}
                </View>
              )}
            </>
          )}
        </View>
      )}

      <View style={[styles.row, { justifyContent: 'space-between' }]}>
        <Text style={styles.title}>Due</Text>
        <Text style={{ fontSize: 28, fontWeight: '700' }}>{money(sale.dueMinor + sale.pendingMinor)}</Text>
      </View>
      <ErrorText>{error}</ErrorText>

      <Text style={styles.label}>CARD</Text>
      {terminal?.readers === 'simulated' ? (
        <View style={{ gap: 8 }}>
          <Text style={styles.muted}>Test mode: no reader. Choose what the customer’s card does.</Text>
          <View style={styles.row}>
            <Button title="Approve card" onPress={() => simulateCard('approve')} busy={busy === 'card'} disabled={!!busy} style={{ flex: 1 }} />
            <Button title="Decline" variant="secondary" onPress={() => simulateCard('decline')} disabled={!!busy} style={{ flex: 1 }} />
          </View>
        </View>
      ) : terminal?.readers === 'server' ? (
        <View style={{ gap: 8 }}>
          <Button
            title={busy === 'card' ? 'Waiting for card on the reader…' : `Charge card ${money(sale.dueMinor + sale.pendingMinor)}`}
            onPress={() => chargeOnServerReader()}
            disabled={!!busy}
          />
          {busy === 'card' && (
            <>
              <Text style={{ textAlign: 'center', fontSize: 16 }}>Ask the customer to tap, insert or swipe on the card reader.</Text>
              <Button title="Cancel card" variant="secondary" onPress={() => (stopWaiting.current = true)} />
            </>
          )}
          {readerChoice && !busy && (
            <View style={[styles.card, { gap: 8 }]}>
              <Text style={{ fontWeight: '600' }}>Which card reader?</Text>
              {readerChoice.map((r) => (
                <Button key={r.id} title={`${r.name} (${r.code})`} variant="secondary" onPress={() => chargeOnServerReader(r.id)} />
              ))}
              <Text style={styles.muted}>Pair a reader with this register on the Card payments page so it’s used without asking.</Text>
            </View>
          )}
        </View>
      ) : !terminal?.location.ready ? (
        <Text style={{ color: colors.warn }}>{terminal?.location.problem}</Text>
      ) : reader.cardReader ? (
        <View style={{ gap: 8 }}>
          <Button
            title={busy === 'card' ? 'Waiting for card…' : `Charge card ${money(sale.dueMinor + sale.pendingMinor)}`}
            onPress={chargeCard}
            disabled={!!busy}
          />
          {busy === 'card' && (
            <>
              {reader.message && <Text style={{ textAlign: 'center', fontSize: 16 }}>{reader.message}</Text>}
              <Button title="Cancel card" variant="secondary" onPress={() => void reader.cardReader?.cancelCollect()} />
            </>
          )}
        </View>
      ) : (
        <Button
          title={reader.available ? 'Connect a card reader' : 'Card readers need the Ample POS app build'}
          variant="secondary"
          disabled={!reader.available}
          onPress={() => router.push('/register/reader')}
        />
      )}

      {(credit > 0 || room !== null || accountPayments.length > 0) && (
        <>
          <Text style={[styles.label, { marginTop: 8 }]}>{firstName.toUpperCase()}’S ACCOUNT</Text>
          {accountPayments.map((p) => (
            <View key={p.id} style={[styles.card, styles.row, { justifyContent: 'space-between' }]}>
              <Text style={{ flex: 1 }}>
                {p.method === 'store_credit' ? 'Store credit' : 'Charged to account'}: {money(p.amountMinor)}
              </Text>
              <Button
                title="Undo"
                variant="secondary"
                disabled={!!busy}
                onPress={() => run('account', async () => setSale(await checkout.undoGiftCard(sale.id, p.id)))}
              />
            </View>
          ))}
          {credit > 0 && (
            <Button
              title={`Use ${money(credit)} store credit`}
              variant="secondary"
              busy={busy === 'account'}
              disabled={!!busy}
              onPress={() => run('account', async () => setSale(await checkout.payFromAccount(sale.id, 'store_credit', credit)))}
            />
          )}
          {room !== null && sale.dueMinor > 0 && (
            <Button
              title={room > 0 ? `Charge ${money(Math.min(room, sale.dueMinor))} to ${firstName}’s account` : `${firstName} is at their account limit`}
              variant="secondary"
              busy={busy === 'account'}
              disabled={!!busy || room <= 0}
              onPress={() => run('account', async () => setSale(await checkout.payFromAccount(sale.id, 'charge', Math.min(room, sale.dueMinor))))}
            />
          )}
        </>
      )}

      {giftCardsOn && (
        <>
          <Text style={[styles.label, { marginTop: 8 }]}>GIFT CARD</Text>
          {sale.payments
            .filter((p) => p.method === 'gift_card' && p.status === 'succeeded')
            .map((p) => (
              <View key={p.id} style={[styles.card, styles.row, { justifyContent: 'space-between' }]}>
                <Text style={{ flex: 1 }}>
                  ••••{p.giftCard?.last4}: {money(p.amountMinor)} · {money(p.giftCard?.balanceMinor ?? 0)} left
                </Text>
                <Button
                  title="Undo"
                  variant="secondary"
                  disabled={!!busy}
                  onPress={() => run('gift', async () => setSale(await checkout.undoGiftCard(sale.id, p.id)))}
                />
              </View>
            ))}
          <View style={[styles.row, { alignItems: 'flex-end' }]}>
            <View style={{ flex: 1 }}>
              <Field label="Gift card code" value={giftCode} onChangeText={setGiftCode} autoCapitalize="characters" placeholder="ABCD-EFGH-…" />
            </View>
            <Button
              title="Use"
              variant="secondary"
              busy={busy === 'gift'}
              disabled={!!busy || !giftCode.trim() || sale.dueMinor === 0}
              onPress={() =>
                run('gift', async () => {
                  setSale(await checkout.payGiftCard(sale.id, giftCode));
                  setGiftCode('');
                })
              }
            />
          </View>
        </>
      )}

      <Text style={[styles.label, { marginTop: 8 }]}>CASH</Text>
      <View style={[styles.row, { flexWrap: 'wrap' }]}>
        {quickCashAmounts(sale.dueMinor).map((amount) => (
          <Button key={amount} title={money(amount)} variant="secondary" onPress={() => takeCash(amount)} disabled={!!busy || sale.dueMinor === 0} />
        ))}
      </View>
      <View style={[styles.row, { alignItems: 'flex-end' }]}>
        <View style={{ flex: 1 }}>
          <Field label="Cash received" value={tendered} onChangeText={setTendered} keyboardType="decimal-pad" placeholder="0.00" />
        </View>
        <Button
          title="Take cash"
          onPress={() => cashMinor && takeCash(cashMinor)}
          busy={busy === 'cash'}
          disabled={!!busy || !cashMinor || sale.dueMinor === 0}
        />
      </View>
      {sale.dueMinor === 0 && sale.pendingMinor > 0 && <Text style={styles.muted}>A card payment is in progress. Finish or cancel it first.</Text>}

      <View style={{ height: 16 }} />
      {canCancel && (
        <Button
          title="Edit cart"
          variant="secondary"
          disabled={!!busy}
          onPress={voidAnd(() => {
            reopenCart();
            router.back();
          })}
        />
      )}
      {canCancel && (
        <Button
          title="Cancel sale"
          variant="danger"
          busy={busy === 'void'}
          onPress={() =>
            Alert.alert('Cancel this sale?', 'The cart will be cleared.', [
              { text: 'Keep', style: 'cancel' },
              { text: 'Cancel sale', style: 'destructive', onPress: voidAnd(finish) },
            ])
          }
        />
      )}
    </ScrollView>
  );
}

function Line({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={[styles.row, { justifyContent: 'space-between' }]}>
      <Text style={bold ? { fontWeight: '700', fontSize: 16 } : styles.muted}>{label}</Text>
      <Text style={bold ? { fontWeight: '700', fontSize: 16 } : undefined}>{value}</Text>
    </View>
  );
}

/** After payment: change due, then the receipt, printed or emailed. */
function Paid({ sale, change, onNewSale }: { sale: Sale; change: number | null; onNewSale: () => void }) {
  const { api } = useSession();
  const [email, setEmail] = useState(sale.customer?.email ?? '');
  const [busy, setBusy] = useState<'print' | 'email' | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const money = (minor: number) => formatMoney(minor, sale.currency);
  const [printer, setPrinter] = useState<DevicePrinter | undefined>();

  const print = useCallback(
    async (target: DevicePrinter | undefined) => {
      setBusy('print');
      setNote(null);
      try {
        const receipt = await api.get<Receipt>(`/sales/${sale.id}/receipt`);
        // Cash sales open the drawer plugged into a network receipt printer.
        const openDrawer = receipt.payments.some((p) => p.method === 'cash');
        setNote({ ok: true, text: await printReceipt(receipt, target, { openDrawer }) });
      } catch (err) {
        setNote({ ok: false, text: `Couldn’t print: ${(err as Error).message}` });
      } finally {
        setBusy(null);
      }
    },
    [api, sale.id],
  );

  // A receipt printer on the network prints straight away; others wait for the button.
  useEffect(() => {
    let cancelled = false;
    loadDeviceSetup(api)
      .then((setup) => {
        if (cancelled) return;
        const receiptPrinter = setup.printers.find((p) => p.kind === 'receipt');
        setPrinter(receiptPrinter);
        if (receiptPrinter && isDirect(receiptPrinter)) void print(receiptPrinter);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api, print]);

  const send = async () => {
    setBusy('email');
    setNote(null);
    try {
      await api.post(`/sales/${sale.id}/receipt/email`, { email: email.trim() });
      setNote({ ok: true, text: `Receipt sent to ${email.trim()}` });
      setEmail('');
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <ScrollView contentContainerStyle={[styles.screen, { alignItems: 'stretch' }]} keyboardShouldPersistTaps="handled">
      <Stack.Screen options={{ title: 'Paid', headerBackVisible: false, gestureEnabled: false }} />
      <View style={[styles.card, { alignItems: 'center', gap: 6, paddingVertical: 28 }]}>
        <Text style={{ fontSize: 16, color: colors.muted }}>Receipt #{sale.receiptNumber}</Text>
        <Text style={{ fontSize: 32, fontWeight: '700', color: colors.brand }}>{money(sale.totalMinor)}</Text>
        <Text style={styles.muted}>Paid in full</Text>
        {sale.loyalty && sale.customer && (
          <Text>
            {sale.customer.name} earned {sale.loyalty.earnedPoints} points · balance {sale.loyalty.balance}
          </Text>
        )}
      </View>
      {change !== null && change > 0 && (
        <View style={[styles.card, { alignItems: 'center', gap: 4 }]}>
          <Text style={styles.muted}>Change due</Text>
          <Text style={{ fontSize: 40, fontWeight: '700' }}>{money(change)}</Text>
        </View>
      )}
      <Button
        title={printer ? `Print receipt on ${printer.name}` : 'Print receipt'}
        variant="secondary"
        onPress={() => void print(printer)}
        busy={busy === 'print'}
        disabled={busy !== null}
      />
      <View style={[styles.row, { alignItems: 'flex-end' }]}>
        <View style={{ flex: 1 }}>
          <Field
            label="Email receipt"
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoComplete="email"
            placeholder="customer@example.com"
          />
        </View>
        <Button title="Send" variant="secondary" onPress={send} busy={busy === 'email'} disabled={busy !== null || !email.includes('@')} />
      </View>
      {note && <Text style={{ color: note.ok ? colors.brand : colors.danger }}>{note.text}</Text>}
      <Button title="New sale" onPress={onNewSale} />
    </ScrollView>
  );
}
