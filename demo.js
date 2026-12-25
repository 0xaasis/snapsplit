// One-command judge demo, testnet only:  npm run demo
// Fresh accounts every run, everything through the real API.
// Scene 1 settles a 3-buyer XLM deal. Scene 2 shows a group that cannot
// pay: pre-flight stops it, then the same shape submitted raw fails
// atomically. Scene 3 settles in USDC. Scene 4 is a path payment deal:
// buyers pay XLM, the merchant receives exact USDC, same one transaction.
// Scene 5 is an open-slot deal: the merchant never collects addresses,
// buyers claim spots from the link, the deal locks when full.
const fs = require('fs');
const { createServer } = require('./server');
const {
  server, PASSPHRASE, TESTNET_USDC_ISSUER, Keypair, TransactionBuilder,
  fundTestnetAccount, loadAccountOrNull, balanceEntry, buildDealTx,
} = require('./lib/stellar');
const { Asset, Operation } = require('@stellar/stellar-sdk');

const USDC = new Asset('USDC', TESTNET_USDC_ISSUER);
const short = kp => kp.publicKey().slice(0, 6) + '...' + kp.publicKey().slice(-4);
const explorer = hash => `https://stellar.expert/explorer/testnet/tx/${hash}`;

async function balance(pub, code) {
  const acct = await loadAccountOrNull(pub);
  if (!acct) return '0';
  const line = balanceEntry(acct, code, code === 'USDC' ? TESTNET_USDC_ISSUER : null);
  return line ? line.balance : '0';
}

async function main() {
  const started = Date.now();
  const log = msg => console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${msg}`);
  log('SnapSplit demo on Stellar testnet. Making fresh accounts (friendbot)...');
  const merchant = Keypair.random();
  const buyers = [Keypair.random(), Keypair.random(), Keypair.random()];
  const coordinators = Array.from({ length: 5 }, () => Keypair.random());
  await Promise.all([merchant, ...buyers, ...coordinators]
    .map(kp => fundTestnetAccount(kp.publicKey())));
  log(`merchant ${short(merchant)}, buyers ${buyers.map(short).join(', ')}`);

  const app = createServer({
    coordinatorPool: coordinators.map(k => k.secret()),
    dataFile: null,
  });
  await new Promise(r => app.listen(0, r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const api = async (path, body) => {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`${path}: ${data.error}`);
    return data;
  };
  // Sign like a wallet would, one buyer at a time, through the API.
  async function signAll(deal) {
    const token = deal.dealPath.split('t=')[1];
    let view = deal;
    for (const buyer of buyers) {
      const tx = TransactionBuilder.fromXDR(deal.unsignedXdr, PASSPHRASE);
      tx.sign(buyer); // in the real flow this happens inside Varial
      view = await api(`/api/deals/${token}/sign`, { signedXdr: tx.toXDR() });
      log(`  signed ${view.signedCount} of ${view.buyerCount}, status ${view.status}`);
    }
    return view;
  }
  const result = { run_at: new Date().toISOString() };

  // Scene 1: everybody signs, merchant gets 30 XLM in one transaction.
  log('Scene 1: 3 buyers, 10 + 10 + 10 XLM, one transaction');
  const merchantXlmBefore = await balance(merchant.publicKey(), 'XLM');
  const deal = await api('/api/deals', {
    title: 'Demo group order',
    merchant: merchant.publicKey(),
    buyers: buyers.map(b => ({ address: b.publicKey(), share: '10' })),
    asset: { code: 'XLM' },
    expirySeconds: 600,
  });
  log(`  group link path: ${deal.dealPath.slice(0, 18)}...`);
  const view = await signAll(deal);
  if (view.status !== 'settled') throw new Error('scene 1 did not settle: ' + view.statusReason);
  result.success_tx = view.resultHash;
  result.success_explorer = explorer(view.resultHash);
  result.merchant_xlm_before = merchantXlmBefore;
  result.merchant_xlm_after = await balance(merchant.publicKey(), 'XLM');
  log(`  SETTLED ${view.resultHash}`);
  log(`  ${result.success_explorer}`);
  log(`  merchant XLM ${result.merchant_xlm_before} -> ${result.merchant_xlm_after}`);

  // Scene 2a: buyer 3 has about 9990 XLM and is asked for 9995. A small,
  // realistic gap. Pre-flight stops the submit, no fee is even spent.
  log('Scene 2: same group, buyer 3 asked for 9995 XLM (has about 9990)');
  const bad = await api('/api/deals', {
    title: 'Demo group order, one buyer short',
    merchant: merchant.publicKey(),
    buyers: [
      { address: buyers[0].publicKey(), share: '10' },
      { address: buyers[1].publicKey(), share: '10' },
      { address: buyers[2].publicKey(), share: '9995' },
    ],
    asset: { code: 'XLM' },
    expirySeconds: 600,
  });
  const badView = await signAll(bad);
  result.blocked_status = badView.status;
  result.blocked_reason = badView.statusReason;
  log(`  pre-flight: ${badView.status} - ${badView.statusReason}`);

  // Scene 2b: skip the check, submit the same shape raw. The network
  // itself refuses the whole transaction. This is the backstop.
  log('  now submitting the same shape raw, no pre-flight...');
  const coord = Keypair.random();
  const coordAcct = await fundTestnetAccount(coord.publicKey());
  const before = {
    merchant: await balance(merchant.publicKey(), 'XLM'),
    buyers: await Promise.all(buyers.map(b => balance(b.publicKey(), 'XLM'))),
    coordinator: await balance(coord.publicKey(), 'XLM'),
  };
  const rawTx = buildDealTx({
    coordinatorAccount: coordAcct,
    merchant: merchant.publicKey(),
    buyers: [
      { address: buyers[0].publicKey(), shareStroops: 100000000n },
      { address: buyers[1].publicKey(), shareStroops: 100000000n },
      { address: buyers[2].publicKey(), shareStroops: 99950000000n },
    ],
    asset: Asset.native(),
    expirySeconds: 180,
    memo: 'snapsplit:demo-fail',
  });
  rawTx.sign(coord);
  buyers.forEach(b => rawTx.sign(b));
  result.fail_tx = Buffer.from(rawTx.hash()).toString('hex');
  result.fail_explorer = explorer(result.fail_tx);
  try {
    await server.submitTransaction(rawTx);
    throw new Error('raw underfunded transaction unexpectedly succeeded');
  } catch (e) {
    const codes = e.response?.data?.extras?.result_codes;
    if (!codes) throw e;
    result.fail_codes = codes;
    log(`  network rejected it: ${JSON.stringify(codes)}`);
    log(`  fail tx ${result.fail_tx}`);
    log(`  ${result.fail_explorer}`);
  }
  const after = {
    merchant: await balance(merchant.publicKey(), 'XLM'),
    buyers: await Promise.all(buyers.map(b => balance(b.publicKey(), 'XLM'))),
    coordinator: await balance(coord.publicKey(), 'XLM'),
  };
  result.balances_before_fail = before;
  result.balances_after_fail = after;
  log(`  merchant ${before.merchant} -> ${after.merchant}`);
  log(`  buyers   ${before.buyers.join(', ')} -> ${after.buyers.join(', ')}`);
  log(`  coordinator ${before.coordinator} -> ${after.coordinator} (only the small network fee moved)`);
  if (before.merchant !== after.merchant ||
      before.buyers.some((b, i) => b !== after.buyers[i])) {
    throw new Error('balances moved in the fail scene, that breaks the promise');
  }

  // Scene 3: USDC. Trustlines first, buyers pick up 10 USDC each on the
  // testnet DEX, then the same group deal settles in USDC.
  log('Scene 3: USDC deal, 10 + 10 + 10 USDC');
  log('  adding USDC trustlines and buying testnet USDC...');
  async function submitAs(kp, op) {
    const acct = await server.loadAccount(kp.publicKey());
    const tx = new TransactionBuilder(acct, { fee: '1000', networkPassphrase: PASSPHRASE })
      .addOperation(op).setTimeout(120).build();
    tx.sign(kp);
    await server.submitTransaction(tx);
  }
  await Promise.all([
    submitAs(merchant, Operation.changeTrust({ asset: USDC })),
    ...buyers.map(async buyer => {
      await submitAs(buyer, Operation.changeTrust({ asset: USDC }));
      await submitAs(buyer, Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(), sendMax: '200',
        destination: buyer.publicKey(), destAsset: USDC, destAmount: '10', path: [],
      }));
    }),
  ]);
  const merchantUsdcBefore = await balance(merchant.publicKey(), 'USDC');
  const usdcDeal = await api('/api/deals', {
    title: 'Demo group order in USDC',
    merchant: merchant.publicKey(),
    buyers: buyers.map(b => ({ address: b.publicKey(), share: '10' })),
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER },
    expirySeconds: 600,
  });
  const usdcView = await signAll(usdcDeal);
  if (usdcView.status !== 'settled') {
    throw new Error('scene 3 did not settle: ' + usdcView.statusReason);
  }
  result.usdc_tx = usdcView.resultHash;
  result.usdc_explorer = explorer(usdcView.resultHash);
  result.merchant_usdc_before = merchantUsdcBefore;
  result.merchant_usdc_after = await balance(merchant.publicKey(), 'USDC');
  log(`  SETTLED ${usdcView.resultHash}`);
  log(`  ${result.usdc_explorer}`);
  log(`  merchant USDC ${result.merchant_usdc_before} -> ${result.merchant_usdc_after}`);

  // Scene 4: path payment deal. Buyers pay XLM, merchant receives exact
  // USDC, still one atomic transaction, still all or nothing.
  log('Scene 4: buyers pay XLM, merchant receives exactly 5 + 5 + 5 USDC');
  const pathDeal = await api('/api/deals', {
    title: 'Demo group order, pay XLM get USDC',
    merchant: merchant.publicKey(),
    buyers: buyers.map(b => ({ address: b.publicKey(), share: '5' })),
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER },
    payAsset: { code: 'XLM' },
    expirySeconds: 600,
  });
  log('  each buyer pays about ' + pathDeal.buyers[0].payExpected +
    ' XLM, capped at ' + pathDeal.buyers[0].payUpTo + ' XLM');
  const pathView = await signAll(pathDeal);
  if (pathView.status !== 'settled') {
    throw new Error('scene 4 did not settle: ' + pathView.statusReason);
  }
  result.path_tx = pathView.resultHash;
  result.path_explorer = explorer(pathView.resultHash);
  result.merchant_usdc_after_path = await balance(merchant.publicKey(), 'USDC');
  log(`  SETTLED ${pathView.resultHash}`);
  log(`  ${result.path_explorer}`);
  log(`  merchant USDC ${result.merchant_usdc_after} -> ${result.merchant_usdc_after_path}`);

  // Scene 5: open spots. The merchant creates 3 spots at 10 XLM and
  // sends one link. No buyer address is known at creation. Each buyer
  // claims a spot, the third claim locks the deal, then everyone signs.
  log('Scene 5: open spots, merchant knows no buyer address upfront');
  const merchantXlmBeforeOpen = await balance(merchant.publicKey(), 'XLM');
  const openDeal = await api('/api/deals', {
    title: 'Demo open spots',
    merchant: merchant.publicKey(),
    openSlots: 3,
    shareEach: '10',
    asset: { code: 'XLM' },
    expirySeconds: 600,
    joinSeconds: 600,
  });
  const openToken = openDeal.dealPath.split('t=')[1];
  log(`  created ${openDeal.slots} open spots, status ${openDeal.status}, no transaction yet`);
  let openView = openDeal;
  for (const buyer of buyers) {
    openView = await api(`/api/deals/${openToken}/join`, { address: buyer.publicKey() });
    log(`  ${short(buyer)} claimed a spot, ${openView.claimedCount} of ${openView.slots}, status ${openView.status}`);
  }
  if (openView.status !== 'open' || !openView.unsignedXdr) {
    throw new Error('open deal did not lock when full: ' + openView.status);
  }
  log('  group full, deal locked, signing window started');
  openView = await signAll({ ...openView, dealPath: openDeal.dealPath });
  if (openView.status !== 'settled') throw new Error('scene 5 did not settle: ' + openView.statusReason);
  result.open_tx = openView.resultHash;
  result.open_explorer = explorer(openView.resultHash);
  result.merchant_xlm_before_open = merchantXlmBeforeOpen;
  result.merchant_xlm_after_open = await balance(merchant.publicKey(), 'XLM');
  log(`  SETTLED ${openView.resultHash}`);
  log(`  ${result.open_explorer}`);
  log(`  merchant XLM ${result.merchant_xlm_before_open} -> ${result.merchant_xlm_after_open}`);

  log('Demo done.');
  fs.writeFileSync('demo-result.json', JSON.stringify(result, null, 2));
  app.close();
}

main().catch(e => { console.error('demo failed:', e.message); process.exit(1); });
