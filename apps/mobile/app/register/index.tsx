import { formatMoney, parseMoney, priceCart, Receiving, type CatalogVariant, type CustomerPricing } from '@pos/sync';
import { randomUUID } from 'expo-crypto';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { router, Stack } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, Pressable, ScrollView, Text, TextInput, Vibration, View } from 'react-native';
import { useRegister } from '@/register';
import { useSession } from '@/session';
import { useTerminal } from '@/terminal';
import { Button, colors, ErrorText, Field, styles } from '@/ui';

const BARCODES = ['ean13', 'ean8', 'upc_a', 'upc_e', 'code128', 'code39', 'code93', 'itf14', 'qr', 'datamatrix'] as const;

/** The register: open it with a float, ring up items, then charge. */
export default function RegisterScreen() {
  const { register, error } = useRegister();
  if (register === undefined) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator />
      </View>
    );
  }
  return register ? <Sell /> : <OpenRegister loadError={error} />;
}

function OpenRegister({ loadError }: { loadError: string | null }) {
  const { session, leaveBusiness, signOut } = useSession();
  const { checkout, reloadRegister } = useRegister();
  const [float, setFloat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const open = async () => {
    const minor = parseMoney(float || '0');
    if (minor === null) return setError('Enter the cash in the drawer, e.g. 150 or 150.00');
    setBusy(true);
    setError('');
    try {
      await checkout.openRegister(session.device!.locationId, minor);
      await reloadRegister();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.screen}>
      <Stack.Screen options={{ title: session.device?.name ?? 'Register' }} />
      <View style={styles.card}>
        <Text style={{ fontWeight: '600' }}>
          {session.device?.name} · {session.device?.locationName}
        </Text>
        <Text style={styles.muted}>{session.tenantName}</Text>
      </View>
      <Text style={styles.title}>Open the register</Text>
      <Text style={styles.muted}>Count the cash in the drawer before the first sale.</Text>
      <Field label="Starting cash" value={float} onChangeText={setFloat} keyboardType="decimal-pad" placeholder="0.00" />
      <ErrorText>{error || loadError}</ErrorText>
      <Button title="Open register" onPress={open} busy={busy} />
      <View style={{ height: 24 }} />
      <Button
        title="Leave this business"
        variant="secondary"
        onPress={() =>
          confirmLeave(async () => {
            await leaveBusiness();
            router.replace('/');
          })
        }
      />
      <Button
        title={`Sign out (${session.email ?? ''})`}
        variant="danger"
        onPress={async () => {
          await signOut();
          router.replace('/');
        }}
      />
    </ScrollView>
  );
}

function confirmLeave(onConfirm: () => void) {
  Alert.alert('Leave this business?', 'This register will need to be paired again.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Leave', style: 'destructive', onPress: onConfirm },
  ]);
}

function Sell() {
  const { catalog, cart, setCart, checkout, register, saleId, terminal, refreshCatalog, customersOn, customer } = useRegister();
  const { api } = useSession();
  const [canReceive, setCanReceive] = useState(false);
  useEffect(() => {
    void new Receiving(api, randomUUID).available().then(setCanReceive, () => setCanReceive(false));
  }, [api]);
  const reader = useTerminal();
  const [permission, requestPermission] = useCameraPermissions();
  const [camera, setCamera] = useState(false);
  const [query, setQuery] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [charging, setCharging] = useState(false);
  const lastScan = useRef({ code: '', at: 0 });
  // What the customer owes on account, so a payment can be taken; it belongs to that customer alone.
  const [owed, setOwed] = useState<number | null>(null);
  const [accountInput, setAccountInput] = useState('');
  const accountCustomer = useRef<string | null>(customer?.id ?? null);
  useEffect(() => {
    const id = customer?.id ?? null;
    if (accountCustomer.current !== id && cart.accountPaymentMinor !== null) setCart(cart.withAccountPayment(null));
    accountCustomer.current = id;
    setOwed(null);
    setAccountInput('');
    if (!id) return;
    let live = true;
    checkout.customerAccounts(id).then(
      (a) => live && setOwed(a.chargeMinor),
      () => live && setOwed(null),
    );
    return () => {
      live = false;
    };
    // Only when the customer changes.
  }, [customer?.id, checkout]);

  // The customer's price level and discount, for what's in the cart; the server prices the sale the same way.
  const [pricing, setPricing] = useState<CustomerPricing | null>(null);
  const cartKey = cart.lines
    .map((l) => l.variantId)
    .sort()
    .join(',');
  useEffect(() => {
    if (!customer) return setPricing(null);
    let live = true;
    checkout.customerPricing(customer.id, cartKey ? cartKey.split(',') : []).then(
      (p) => live && setPricing(p),
      () => live && setPricing(null),
    );
    return () => {
      live = false;
    };
  }, [customer, cartKey, checkout]);
  const priced = priceCart(cart, pricing);
  const pricingNote =
    pricing && (pricing.levelName || pricing.discountBps)
      ? [pricing.levelName && `${pricing.levelName} prices`, pricing.discountBps && `${pricing.discountBps / 100}% off`].filter(Boolean).join(' · ')
      : null;

  const addAccountPayment = () => {
    const amount = accountInput.trim() ? parseMoney(accountInput) : owed;
    if (!amount || owed === null || amount > owed) {
      Alert.alert('Payment on account', `Enter an amount up to the ${formatMoney(owed ?? 0)} they owe.`);
      return;
    }
    setCart(cart.withAccountPayment(amount));
    setAccountInput('');
  };

  const add = (v: CatalogVariant) => {
    setCart(cart.add(v));
    setFeedback({ ok: true, text: `Added ${v.productName}${v.name === 'Default' ? '' : ` — ${v.name}`}` });
  };

  const handleCode = (code: string) => {
    const trimmed = code.trim();
    if (!trimmed) return;
    const v = catalog.find(trimmed);
    if (v) {
      add(v);
      setQuery('');
    } else {
      Vibration.vibrate(200);
      // Not a code: treat it as a name search.
      if (!catalog.search(trimmed).length) setFeedback({ ok: false, text: `No product matches “${trimmed}”` });
    }
  };

  const charge = async () => {
    setCharging(true);
    try {
      // The same sale id is sent again on retry; the server returns the sale it already made.
      const sale = await checkout.createSale(saleId, register!.id, cart, customer?.id ?? null);
      // Back from payment with a different customer chosen: the sale already exists, so update it.
      if ((sale.customer?.id ?? null) !== (customer?.id ?? null)) await checkout.setSaleCustomer(sale.id, customer?.id ?? null);
      router.push('/register/pay');
    } catch (err) {
      Alert.alert('Could not start the sale', (err as Error).message);
    } finally {
      setCharging(false);
    }
  };

  const results = query.trim() ? catalog.search(query) : [];
  const readerNote =
    terminal?.readers === 'sdk' && !reader.connected ? (reader.available ? 'No card reader connected' : 'Card readers need the Ample POS app build') : null;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <Stack.Screen
        options={{
          headerRight: () => (
            <Pressable onPress={() => menu(refreshCatalog, canReceive)} hitSlop={12}>
              <Text style={{ color: colors.brand, fontSize: 16 }}>More</Text>
            </Pressable>
          ),
        }}
      />
      {camera && permission?.granted && (
        <CameraView
          style={{ height: 200 }}
          barcodeScannerSettings={{ barcodeTypes: [...BARCODES] }}
          onBarcodeScanned={({ data }) => {
            // The camera reports the same code many times a second.
            if (data === lastScan.current.code && Date.now() - lastScan.current.at < 1500) return;
            lastScan.current = { code: data, at: Date.now() };
            handleCode(data);
          }}
        />
      )}
      <View style={{ padding: 16, gap: 8 }}>
        <View style={styles.row}>
          <TextInput
            style={[styles.input, { flex: 1 }]}
            placeholder="Scan, or search by name"
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            // Hardware scanners type the code and press enter.
            onSubmitEditing={() => handleCode(query)}
            blurOnSubmit={false}
          />
          <Button
            title={camera ? 'Hide' : 'Camera'}
            variant="secondary"
            onPress={async () => {
              if (!camera && !(permission?.granted || (await requestPermission()).granted)) return;
              setCamera(!camera);
            }}
          />
        </View>
        {feedback && <Text style={{ color: feedback.ok ? colors.brand : colors.danger }}>{feedback.text}</Text>}
        {readerNote && (
          <Pressable onPress={() => router.push('/register/reader')}>
            <Text style={{ color: colors.warn }}>{readerNote} — set up</Text>
          </Pressable>
        )}
      </View>

      {results.length > 0 ? (
        <FlatList
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, gap: 6 }}
          data={results}
          keyExtractor={(v) => v.id}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => (
            <Pressable
              onPress={() => {
                add(item);
                setQuery('');
              }}
              style={[styles.card, styles.row, { justifyContent: 'space-between' }]}
            >
              <Text style={{ flex: 1 }}>
                {item.productName}
                {item.name === 'Default' ? '' : ` — ${item.name}`}
              </Text>
              <Text style={{ fontWeight: '600' }}>{formatMoney(item.priceMinor)}</Text>
            </Pressable>
          )}
        />
      ) : (
        <FlatList
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, gap: 6 }}
          data={priced.lines}
          keyExtractor={(l) => l.variantId}
          ListEmptyComponent={
            cart.accountPaymentMinor === null ? <Text style={[styles.muted, { textAlign: 'center', marginTop: 32 }]}>Scan or search to add items.</Text> : null
          }
          ListFooterComponent={
            cart.accountPaymentMinor !== null ? (
              <View style={[styles.card, styles.row, { justifyContent: 'space-between' }]}>
                <View style={{ flex: 1 }}>
                  <Text>Payment on account</Text>
                  <Text style={styles.muted}>Comes off what {customer?.name} owes · no tax</Text>
                </View>
                <Text style={{ fontWeight: '600' }}>{formatMoney(cart.accountPaymentMinor)}</Text>
                <Button title="Remove" variant="secondary" onPress={() => setCart(cart.withAccountPayment(null))} style={{ paddingVertical: 6 }} />
              </View>
            ) : null
          }
          renderItem={({ item }) => (
            <View style={[styles.card, { gap: 6 }]}>
              <View style={[styles.row, { justifyContent: 'space-between' }]}>
                <Text style={{ flex: 1 }}>{item.label}</Text>
                <Text style={{ fontWeight: '600' }}>{formatMoney(item.priceMinor * item.quantity - item.customerDiscountMinor)}</Text>
              </View>
              <View style={styles.row}>
                <Button
                  title="−"
                  variant="secondary"
                  onPress={() => setCart(cart.setQuantity(item.variantId, item.quantity - 1))}
                  style={{ paddingVertical: 6 }}
                />
                <Text style={{ minWidth: 32, textAlign: 'center', fontSize: 16 }}>{item.quantity}</Text>
                <Button
                  title="+"
                  variant="secondary"
                  onPress={() => setCart(cart.setQuantity(item.variantId, item.quantity + 1))}
                  style={{ paddingVertical: 6 }}
                />
                <Text style={[styles.muted, { marginLeft: 'auto' }]}>
                  {formatMoney(item.priceMinor)} each
                  {item.onLevel && (
                    <>
                      {' '}
                      <Text style={{ color: colors.brand }}>{pricing?.levelName}</Text>{' '}
                      <Text style={{ textDecorationLine: 'line-through' }}>{formatMoney(item.unitMinor)}</Text>
                    </>
                  )}
                </Text>
              </View>
            </View>
          )}
        />
      )}

      <View style={{ padding: 16, gap: 8, borderTopWidth: 1, borderColor: colors.border, backgroundColor: '#fff' }}>
        {customersOn && (
          <Pressable onPress={() => router.push('/register/customer')} hitSlop={8}>
            <Text style={{ color: colors.brand }}>{customer ? `Customer: ${customer.name} — change` : '+ Add customer'}</Text>
          </Pressable>
        )}
        {pricingNote && <Text style={{ color: colors.brand, fontWeight: '500' }}>{pricingNote}</Text>}
        {customer && owed !== null && owed > 0 && cart.accountPaymentMinor === null && (
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.muted, { flex: 1 }]}>Owes {formatMoney(owed)} on account</Text>
            <TextInput
              value={accountInput}
              onChangeText={setAccountInput}
              placeholder={(owed / 100).toFixed(2)}
              keyboardType="decimal-pad"
              accessibilityLabel="Payment on account"
              style={[styles.input, { width: 110, paddingVertical: 6 }]}
            />
            <Button title="Take payment" variant="secondary" onPress={addAccountPayment} style={{ paddingVertical: 6 }} />
          </View>
        )}
        <View style={[styles.row, { justifyContent: 'space-between' }]}>
          <Text style={styles.muted}>
            {cart.itemCount} item{cart.itemCount === 1 ? '' : 's'}
            {priced.customerDiscountMinor > 0 ? ` · ${formatMoney(priced.customerDiscountMinor)} off` : ''} · before tax
          </Text>
          <Text style={{ fontSize: 20, fontWeight: '600' }}>
            {formatMoney(priced.subtotalMinor - priced.customerDiscountMinor + (cart.accountPaymentMinor ?? 0))}
          </Text>
        </View>
        <Button title="Charge" onPress={charge} busy={charging} disabled={cart.isEmpty} />
      </View>
    </View>
  );
}

function menu(refreshCatalog: () => Promise<void>, canReceive: boolean) {
  Alert.alert('Register', undefined, [
    { text: 'Card reader', onPress: () => router.push('/register/reader') },
    {
      text: 'Update products',
      onPress: () =>
        void refreshCatalog().then(
          () => Alert.alert('Products updated'),
          (err: Error) => Alert.alert('Could not update products', err.message),
        ),
    },
    ...(canReceive ? [{ text: 'Receive a delivery', onPress: () => router.push('/receiving') }] : []),
    { text: 'Print tags', onPress: () => router.push('/tags') },
    { text: 'Close register', onPress: () => router.push('/register/close') },
    { text: 'Cancel', style: 'cancel' },
  ]);
}
