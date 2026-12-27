// Gate tests from the security checklist, run against the real API
// on testnet with fresh accounts:  npm test
// Writes test-results.json. A test that cannot run says so, it never fakes a pass.
// Needs live testnet; use npm run check for the offline syntax pass.
const fs = require('fs');
const path = require('path');
const { createServer } = require('../server');
const {
  server, PASSPHRASE, Keypair, TransactionBuilder, fundTestnetAccount,
  loadAccountOrNull, balanceEntry, buildDealTx, toStroops,
} = require('../lib/stellar');
const sdk = require('@stellar/stellar-sdk');

const results = [];
function record(id, name, pass, evidence) {
  results.push({ id, name, result: pass === null ? 'NOT RUN' : pass ? 'PASS' : 'FAIL', evidence });
  console.log(`${id} ${results[results.length - 1].result} ${name} - ${evidence}`);
}
async function xlmStroops(pub) {
  const a = await loadAccountOrNull(pub);
  return a ? toStroops(balanceEntry(a, 'XLM').balance) : 0n;
}
async function xlm(pub) {
  const a = await loadAccountOrNull(pub);
  return a ? Number(balanceEntry(a, 'XLM').balance) : 0;
}
function signXdr(xdr, kp, passphrase = PASSPHRASE) {
  const tx = TransactionBuilder.fromXDR(xdr, passphrase);
  tx.sign(kp);
  return tx.toXDR();
}

async function main() {
  const merchant = Keypair.random();
  const buyers = [Keypair.random(), Keypair.random(), Keypair.random()];
  const outsider = Keypair.random();
  const coordinators = Array.from({ length: 14 }, () => Keypair.random());
  await Promise.all([merchant, ...buyers, outsider, ...coordinators]
    .map(k => fundTestnetAccount(k.publicKey())));
  const app = createServer({
    coordinatorPool: coordinators.map(k => k.secret()),
    signPerMinute: 500,
    createPerHour: 500,
    dataFile: null,
  });
  await new Promise(r => app.listen(0, r));
  const base = `http://127.0.0.1:${app.address().port}`;
  async function api(pathname, body, rawBody, extraHeaders) {
    const res = await fetch(base + pathname, {
      method: body !== undefined || rawBody ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) },
      body: rawBody || (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, headers: res.headers };
  }
  const mkDeal = (over = {}) => api('/api/deals', {
    merchant: merchant.publicKey(),
    buyers: buyers.map(b => ({ address: b.publicKey(), share: '10' })),
    asset: { code: 'XLM' }, expirySeconds: 900, ...over,
  });
  const tokenOf = d => d.data.dealPath.split('t=')[1];

  // Deal 1 is the tampering target. Its coordinator is pool[0].
  const deal1 = await mkDeal();
  const t1 = tokenOf(deal1);
  const coordAcct = await server.loadAccount(coordinators[0].publicKey());
  const tampered = (amounts, dest) => {
    const tx = buildDealTx({
      coordinatorAccount: coordAcct, merchant: dest || merchant.publicKey(),
      buyers: buyers.map((b, i) => ({ address: b.publicKey(), shareStroops: BigInt(amounts[i]) * 10000000n })),
      asset: sdk.Asset.native(), expirySeconds: 900,
    });
    tx.sign(buyers[0]);
    return tx.toXDR();
  };

  let r = await api(`/api/deals/${t1}/sign`, { signedXdr: tampered([1, 10, 10]) });
  record('A1', 'lowered own amount rejected', r.status === 400, `status ${r.status}: ${r.data.error}`);
  r = await api(`/api/deals/${t1}/sign`, { signedXdr: tampered([10, 10, 10], outsider.publicKey()) });
  record('A2', 'destination swap rejected', r.status === 400, `status ${r.status}`);
  const extraTx = buildDealTx({
    coordinatorAccount: coordAcct, merchant: merchant.publicKey(),
    buyers: [...buyers.map(b => ({ address: b.publicKey(), shareStroops: 100000000n })),
      { address: buyers[0].publicKey(), shareStroops: 50000000n }],
    asset: sdk.Asset.native(), expirySeconds: 900,
  });
  extraTx.sign(buyers[0]);
  r = await api(`/api/deals/${t1}/sign`, { signedXdr: extraTx.toXDR() });
  record('A3', 'extra payment op rejected', r.status === 400, `status ${r.status}`);

  const foreignTx = TransactionBuilder.fromXDR(deal1.data.unsignedXdr, PASSPHRASE);
  foreignTx.sign(buyers[0]); foreignTx.sign(outsider);
  r = await api(`/api/deals/${t1}/sign`, { signedXdr: foreignTx.toXDR() });
  const afterA4 = await api(`/api/deals/${t1}`);
  record('A4', 'extra foreign signature rejected, nothing merged',
    r.status === 400 && afterA4.data.signedCount === 0, `status ${r.status}, signed ${afterA4.data.signedCount}`);

  const sig1 = signXdr(deal1.data.unsignedXdr, buyers[0]);
  r = await api(`/api/deals/${t1}/sign`, { signedXdr: sig1 });
  const dup = await api(`/api/deals/${t1}/sign`, { signedXdr: sig1 });
  record('A5', 'duplicate signature POST is idempotent',
    r.status === 200 && dup.data.duplicate === true && dup.data.signedCount === 1,
    `signedCount ${dup.data.signedCount}`);

  r = await api(`/api/deals/${t1}/sign`, { signedXdr: signXdr(deal1.data.unsignedXdr, outsider) });
  record('A6', 'wrong wallet signature rejected', r.status === 400, `status ${r.status}: ${r.data.error}`);

  const crafted = TransactionBuilder.fromXDR(deal1.data.unsignedXdr, PASSPHRASE);
  crafted.signatures.push(new sdk.xdr.DecoratedSignature({
    hint: buyers[1].signatureHint(), signature: Buffer.alloc(64, 7),
  }));
  r = await api(`/api/deals/${t1}/sign`, { signedXdr: crafted.toXDR() });
  record('A7', 'matching hint, garbage signature bytes rejected', r.status === 400, `status ${r.status}`);

  r = await api(`/api/deals/${t1}/sign`, { signedXdr: signXdr(deal1.data.unsignedXdr, buyers[1], sdk.Networks.PUBLIC) });
  record('A8', 'mainnet-passphrase signature rejected with network message',
    r.status === 400 && /main network/.test(r.data.error), r.data.error);

  const deal2 = await mkDeal();
  const t2 = tokenOf(deal2);
  r = await api(`/api/deals/${t2}/sign`, { signedXdr: signXdr(deal1.data.unsignedXdr, buyers[1]) });
  record('A9', 'signature replayed into another deal rejected', r.status === 400, `status ${r.status}`);

  r = await api(`/api/deals/${t1}/sign`, null, JSON.stringify({ signedXdr: 'A'.repeat(1024 * 1024) }));
  const junk = await api(`/api/deals/${t1}/sign`, { signedXdr: 'not-base64!!' });
  const health = await api('/health');
  record('A11', '1MB junk and malformed XDR rejected, server alive',
    [400, 413].includes(r.status) && junk.status === 400 && health.status === 200,
    `big ${r.status}, junk ${junk.status}, health ${health.status}`);

  // B: creation validation (rejected before any coordinator is spent)
  const many = Array.from({ length: 20 }, () => ({ address: Keypair.random().publicKey(), share: '1' }));
  r = await mkDeal({ buyers: many });
  const one = await mkDeal({ buyers: [{ address: buyers[0].publicKey(), share: '10' }] });
  const zero = await mkDeal({ buyers: buyers.map(b => ({ address: b.publicKey(), share: '0' })) });
  const neg = await mkDeal({ buyers: buyers.map(b => ({ address: b.publicKey(), share: '-5' })) });
  const tiny = await mkDeal({ buyers: buyers.map(b => ({ address: b.publicKey(), share: '0.00000001' })) });
  record('B1', '20 buyers / 1 buyer / zero / negative / 8-decimal shares rejected',
    [r, one, zero, neg, tiny].every(x => x.status === 400),
    [r, one, zero, neg, tiny].map(x => x.status).join(','));
  r = await mkDeal({ total: '29.9999999' });
  const huge = await mkDeal({
    buyers: [
      { address: buyers[0].publicKey(), share: '922337203685.4775807' },
      { address: buyers[1].publicKey(), share: '0.0000001' },
    ],
    total: '922337203685.4775807',
  });
  record('B2', 'sum off by one stroop rejected, BigInt path',
    r.status === 400 && huge.status === 400, `${r.status}, ${huge.status}`);
  const dupBuyer = await mkDeal({ buyers: [
    { address: buyers[0].publicKey(), share: '5' }, { address: buyers[0].publicKey(), share: '5' }] });
  const merchBuyer = await mkDeal({ buyers: [
    { address: merchant.publicKey(), share: '5' }, { address: buyers[0].publicKey(), share: '5' }] });
  const badAddr = await mkDeal({ buyers: [
    { address: buyers[0].publicKey().slice(0, -1) + (buyers[0].publicKey().endsWith('A') ? 'B' : 'A'), share: '5' },
    { address: buyers[0].publicKey(), share: '5' }] });
  const muxed = new sdk.MuxedAccount(
    new sdk.Account(buyers[0].publicKey(), '0'), '42').accountId();
  const muxedRes = await mkDeal({ buyers: [
    { address: muxed, share: '5' }, { address: buyers[1].publicKey(), share: '5' }] });
  const contractAddr = sdk.StrKey.encodeContract(Buffer.alloc(32, 3));
  const contractRes = await mkDeal({ buyers: [
    { address: contractAddr, share: '5' }, { address: buyers[1].publicKey(), share: '5' }] });
  const fakeUsdc = await mkDeal({ asset: { code: 'USDC', issuer: outsider.publicKey() } });
  record('B3', 'duplicate / merchant-as-buyer / bad checksum / muxed / fake USDC rejected, contract buyer accepted Soroban-only',
    [dupBuyer, merchBuyer, badAddr, muxedRes, fakeUsdc].every(x => x.status === 400) &&
      contractRes.status === 201 && contractRes.data.sorobanOnly === true &&
      !contractRes.data.unsignedXdr,
    [dupBuyer, merchBuyer, badAddr, muxedRes, fakeUsdc].map(x => x.status).join(',') +
    ' contract: ' + contractRes.status + ' sorobanOnly ' + contractRes.data.sorobanOnly +
    ' fakeUSDC: ' + fakeUsdc.data.error);

  // Finish deal 1, then C5 double-submit checks.
  const merchantBefore = await xlm(merchant.publicKey());
  await api(`/api/deals/${t1}/sign`, { signedXdr: signXdr(deal1.data.unsignedXdr, buyers[1]) });
  r = await api(`/api/deals/${t1}/sign`, { signedXdr: signXdr(deal1.data.unsignedXdr, buyers[2]) });
  const settledHash = r.data.resultHash;
  let secondSubmit = 'not attempted';
  try {
    await server.submitTransaction(TransactionBuilder.fromXDR(r.data.envelopeXdr, PASSPHRASE));
    secondSubmit = 'horizon returned the already-applied result';
  } catch (e) {
    secondSubmit = e.response?.data?.extras?.result_codes?.transaction || e.message;
  }
  let feeBump = 'not attempted';
  try {
    const inner = TransactionBuilder.fromXDR(r.data.envelopeXdr, PASSPHRASE);
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      outsider, '10000', inner, PASSPHRASE);
    bump.sign(outsider);
    await server.submitTransaction(bump);
    feeBump = 'horizon returned the already-applied result';
  } catch (e) {
    feeBump = e.response?.data?.extras?.result_codes?.transaction || e.message;
  }
  const merchantAfter = await xlm(merchant.publicKey());
  record('C5', 'settled envelope resubmitted + fee-bumped copy apply zero extra times',
    r.data.status === 'settled' && merchantAfter - merchantBefore === 30,
    `hash ${settledHash}, resubmit ${secondSubmit}, fee-bump ${feeBump}, merchant +${merchantAfter - merchantBefore}`);
  r = await api(`/api/deals/${t1}/sign`, { signedXdr: sig1 });
  record('D2a', 'signature POST to settled deal rejected', r.status === 410, `status ${r.status}`);

  // C1: sign, then spend below the share. Pre-flight must stop the submit.
  const c1 = await mkDeal({ buyers: [
    { address: buyers[0].publicKey(), share: '9980' },
    { address: buyers[1].publicKey(), share: '10' },
    { address: buyers[2].publicKey(), share: '10' }] });
  const tc1 = tokenOf(c1);
  await api(`/api/deals/${tc1}/sign`, { signedXdr: signXdr(c1.data.unsignedXdr, buyers[0]) });
  await api(`/api/deals/${tc1}/sign`, { signedXdr: signXdr(c1.data.unsignedXdr, buyers[1]) });
  const drainAcct = await server.loadAccount(buyers[0].publicKey());
  const drain = new TransactionBuilder(drainAcct, { fee: '1000', networkPassphrase: PASSPHRASE })
    .addOperation(sdk.Operation.payment({
      destination: outsider.publicKey(), asset: sdk.Asset.native(), amount: '100' }))
    .setTimeout(120).build();
  drain.sign(buyers[0]);
  await server.submitTransaction(drain);
  const mBeforeC1 = await xlm(merchant.publicKey());
  r = await api(`/api/deals/${tc1}/sign`, { signedXdr: signXdr(c1.data.unsignedXdr, buyers[2]) });
  record('C1', 'sign-then-spend caught by pre-flight, no submit',
    r.data.status === 'blocked' && await xlm(merchant.publicKey()) === mBeforeC1,
    `${r.data.status}: ${r.data.statusReason}`);
  // C2: skip pre-flight, submit raw. Network refuses the whole thing.
  const c2coord = Keypair.random();
  const c2acct = await fundTestnetAccount(c2coord.publicKey());
  const mBeforeC2 = await xlm(merchant.publicKey());
  const bBeforeC2 = await Promise.all(buyers.map(b => xlm(b.publicKey())));
  const rawTx = buildDealTx({
    coordinatorAccount: c2acct, merchant: merchant.publicKey(),
    buyers: [
      { address: buyers[0].publicKey(), shareStroops: 100000000n },
      { address: buyers[1].publicKey(), shareStroops: 100000000n },
      { address: buyers[2].publicKey(), shareStroops: 9999990000000n }],
    asset: sdk.Asset.native(), expirySeconds: 180,
  });
  rawTx.sign(c2coord);
  buyers.forEach(b => rawTx.sign(b));
  let c2codes = null;
  try { await server.submitTransaction(rawTx); }
  catch (e) { c2codes = e.response?.data?.extras?.result_codes; }
  const bAfterC2 = await Promise.all(buyers.map(b => xlm(b.publicKey())));
  record('C2', 'atomic fail backstop: raw underfunded submit moves no buyer/merchant balance',
    Boolean(c2codes) && await xlm(merchant.publicKey()) === mBeforeC2 &&
      bBeforeC2.every((b, i) => b === bAfterC2[i]),
    JSON.stringify(c2codes));

  // C3: USDC deal, nobody has the trustline. Blocked with a human reason.
  const c3 = await mkDeal({ asset: { code: 'USDC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' } });
  const tc3 = tokenOf(c3);
  for (const b of buyers) await api(`/api/deals/${tc3}/sign`, { signedXdr: signXdr(c3.data.unsignedXdr, b) });
  r = await api(`/api/deals/${tc3}`);
  record('C3', 'missing merchant trustline blocks submit with reason',
    r.data.status === 'blocked' && /trustline/.test(r.data.statusReason), r.data.statusReason);

  // C4 + D2: short window, one buyer never signs.
  const c4 = await mkDeal({ expirySeconds: 20 });
  const tc4 = tokenOf(c4);
  await api(`/api/deals/${tc4}/sign`, { signedXdr: signXdr(c4.data.unsignedXdr, buyers[1]) });
  const coordBefore = (await loadAccountOrNull(coordinators[4].publicKey()))?.sequence;
  console.log('waiting for the 20s window to close...');
  await new Promise(res => setTimeout(res, 22000));
  r = await api(`/api/deals/${tc4}`);
  const late = await api(`/api/deals/${tc4}/sign`, { signedXdr: signXdr(c4.data.unsignedXdr, buyers[2]) });
  const coordAfter = (await loadAccountOrNull(coordinators[4].publicKey()))?.sequence;
  record('C4', 'never-completed deal expires, nobody charged, coordinator sequence untouched',
    r.data.status === 'expired' && coordBefore === coordAfter,
    `status ${r.data.status}, coordinator seq ${coordBefore} -> ${coordAfter}`);
  record('D2b', 'signature POST to expired deal rejected', late.status === 410, `status ${late.status}`);

  // D3 + C6: buyer token cannot cancel, admin can, signatures die.
  const c6 = await mkDeal();
  const tc6 = tokenOf(c6);
  const buyerSig = signXdr(c6.data.unsignedXdr, buyers[1]);
  await api(`/api/deals/${tc6}/sign`, { signedXdr: buyerSig });
  r = await api(`/api/deals/${tc6}/cancel`, { adminToken: tc6 });
  record('D3', 'buyer link cannot cancel, admin token required', r.status === 403, `status ${r.status}`);
  r = await api(`/api/deals/${tc6}/cancel`, { adminToken: c6.data.adminToken });
  const deadTx = TransactionBuilder.fromXDR(buyerSig, PASSPHRASE);
  deadTx.sign(coordinators[5]);
  deadTx.sign(buyers[2]);
  let deadResult = 'unexpectedly applied';
  try { await server.submitTransaction(deadTx); }
  catch (e) { deadResult = e.response?.data?.extras?.result_codes?.transaction || e.message; }
  record('C6', 'cancel kills collected signatures (sequence bump)',
    r.data.status === 'cancelled' && deadResult === 'tx_bad_seq',
    `status ${r.data.status}, late submit ${deadResult}`);

  // E2: drain one deal's coordinator, another deal still settles.
  const dealX = await mkDeal();
  const mergeAcct = await server.loadAccount(coordinators[6].publicKey());
  const merge = new TransactionBuilder(mergeAcct, { fee: '1000', networkPassphrase: PASSPHRASE })
    .addOperation(sdk.Operation.accountMerge({ destination: outsider.publicKey() }))
    .setTimeout(120).build();
  merge.sign(coordinators[6]);
  await server.submitTransaction(merge);
  for (const b of buyers) {
    r = await api(`/api/deals/${t2}/sign`, { signedXdr: signXdr(deal2.data.unsignedXdr, b) });
  }
  record('E2', 'draining one coordinator leaves other deals untouched',
    r.data.status === 'settled', `deal2 ${r.data.status} ${r.data.resultHash}`);

  // D1: token guessing.
  const statuses = [];
  for (let i = 0; i < 100; i++) {
    const res = await api(`/api/deals/guess-${i}-${Math.random()}`);
    statuses.push(res.status);
  }
  record('D1', '100 bad tokens get uniform 404 then 429',
    statuses.includes(404) && statuses.includes(429),
    `404 x${statuses.filter(s => s === 404).length}, 429 x${statuses.filter(s => s === 429).length}`);

  // D4: creation flood on a tight-limit instance.
  const floodApp = createServer({ coordinatorPool: [], createPerHour: 3, dataFile: null });
  await new Promise(res => floodApp.listen(0, res));
  const floodBase = `http://127.0.0.1:${floodApp.address().port}`;
  const floodStatuses = [];
  for (let i = 0; i < 6; i++) {
    const res = await fetch(floodBase + '/api/deals', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ merchant: 'bad', buyers: [] }),
    });
    floodStatuses.push(res.status);
  }
  floodApp.close();
  record('D4', 'deal creation flood hits 429 cap',
    floodStatuses.includes(429), floodStatuses.join(','));

  // D5: headers.
  const page = await fetch(base + '/deal?t=' + t1);
  record('D5', 'no-referrer, CSP and frame denial on deal page',
    page.headers.get('referrer-policy') === 'no-referrer' &&
      (page.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'") &&
      page.headers.get('x-frame-options') === 'DENY',
    `referrer ${page.headers.get('referrer-policy')}, x-frame ${page.headers.get('x-frame-options')}`);

  // E1: no secret keys in the repo files we ship.
  const skip = new Set(['node_modules', '.git', 'data']);
  let secretHits = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (skip.has(name)) continue;
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (/\.(js|json|md|html)$/.test(name) && name !== 'demo-result.json' && name !== 'test-results.json') {
        if (/S[A-Z2-7]{55}/.test(fs.readFileSync(p, 'utf8'))) secretHits.push(p);
      }
    }
  })(path.join(__dirname, '..'));
  record('E1', 'no secret keys in shipped files', secretHits.length === 0,
    secretHits.length ? secretHits.join(',') : 'clean scan');
  // E3: Horizon drops the first two submit attempts (no verdict), the
  // same envelope is retried and lands exactly once.
  const e3 = await mkDeal();
  const te3 = tokenOf(e3);
  await api(`/api/deals/${te3}/sign`, { signedXdr: signXdr(e3.data.unsignedXdr, buyers[0]) });
  await api(`/api/deals/${te3}/sign`, { signedXdr: signXdr(e3.data.unsignedXdr, buyers[1]) });
  const realSubmit = server.submitTransaction.bind(server);
  let attempts = 0;
  server.submitTransaction = async tx => {
    attempts++;
    if (attempts <= 2) throw new Error('simulated horizon timeout');
    return realSubmit(tx);
  };
  const mBeforeE3 = await xlm(merchant.publicKey());
  try {
    r = await api(`/api/deals/${te3}/sign`, { signedXdr: signXdr(e3.data.unsignedXdr, buyers[2]) });
  } finally { server.submitTransaction = realSubmit; }
  record('E3', 'Horizon timeouts retry the same envelope, settles once',
    r.data.status === 'settled' && attempts === 3 &&
      await xlm(merchant.publicKey()) - mBeforeE3 === 30,
    `attempts ${attempts}, status ${r.data.status}, hash ${r.data.resultHash}`);

  // F1: final states are final. Submit or cancel after the end changes
  // nothing and answers with the state that already happened.
  const submitSettled = await api(`/api/deals/${t1}/submit`, {});
  const cancelSettled = await api(`/api/deals/${t1}/cancel`, { adminToken: deal1.data.adminToken });
  const submitCancelled = await api(`/api/deals/${tc6}/submit`, {});
  const signCancelled = await api(`/api/deals/${tc6}/sign`, { signedXdr: buyerSig });
  record('F1', 'submit/cancel/sign after a final state never overwrite it',
    submitSettled.data.status === 'settled' &&
      submitSettled.data.resultHash === settledHash &&
      cancelSettled.status === 409 &&
      submitCancelled.data.status === 'cancelled' &&
      signCancelled.status === 410,
    `settled stays ${submitSettled.data.status}, cancel ${cancelSettled.status}, ` +
    `cancelled stays ${submitCancelled.data.status}, sign ${signCancelled.status}`);

  // F2: asset allowlist. Only XLM and Circle testnet USDC exist here.
  const usdt = await mkDeal({ asset: { code: 'USDT', issuer: outsider.publicKey() } });
  const lowerUsdc = await mkDeal({ asset: { code: 'usdc', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' } });
  const xlmIssuer = await mkDeal({ asset: { code: 'XLM', issuer: outsider.publicKey() } });
  const randomAsset = await mkDeal({ asset: { code: 'MOON', issuer: outsider.publicKey() } });
  record('F2', 'fake USDT / lowercase usdc / XLM with issuer / random asset rejected',
    [usdt, lowerUsdc, xlmIssuer, randomAsset].every(x => x.status === 400),
    [usdt, lowerUsdc, xlmIssuer, randomAsset].map(x => x.status).join(','));

  // F3: type junk is a clean 400 everywhere, never a 500.
  const nullBody = await api('/api/deals', null);
  const nullBuyers = await api('/api/deals', {
    merchant: merchant.publicKey(), buyers: [null, null], asset: { code: 'XLM' },
  });
  const numberToken = await api(`/api/deals/${t1}/cancel`, { adminToken: 12345 });
  const overflow = await mkDeal({ buyers: [
    { address: buyers[0].publicKey(), share: '99999999999999999999' },
    { address: buyers[1].publicKey(), share: '1' }] });
  const badEncoding = await fetch(base + '/api/deals/%E0%A4%A');
  const nullSign = await api(`/api/deals/${t2}/sign`, null);
  const longWindow = await mkDeal({ expirySeconds: 90000 });
  record('F3', 'null body / null buyers / number token / overflow / bad encoding / >24h all 400',
    [nullBody, nullBuyers, numberToken, overflow, nullSign, longWindow]
      .every(x => x.status === 400) && badEncoding.status === 400,
    [nullBody, nullBuyers, numberToken, overflow, nullSign, longWindow]
      .map(x => x.status).join(',') + `, encoding ${badEncoding.status}`);

  // F4: preflight, submit and cancel are rate limited too.
  const rlCoord = Keypair.random();
  await fundTestnetAccount(rlCoord.publicKey());
  const rlApp = createServer({
    coordinatorPool: [rlCoord.secret()], dataFile: null,
    preflightPerMinute: 2, submitPerMinute: 2, cancelPerMinute: 2,
  });
  await new Promise(res => rlApp.listen(0, res));
  const rlBase = `http://127.0.0.1:${rlApp.address().port}`;
  const rlApi = async (pathname, body) => {
    const res = await fetch(rlBase + pathname, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const rlDeal = await rlApi('/api/deals', {
    merchant: merchant.publicKey(),
    buyers: buyers.map(b => ({ address: b.publicKey(), share: '1' })),
    asset: { code: 'XLM' }, expirySeconds: 900,
  });
  const rlToken = rlDeal.data.dealPath.split('t=')[1];
  const rlStatuses = { preflight: [], submit: [], cancel: [] };
  for (let i = 0; i < 4; i++) {
    rlStatuses.preflight.push((await rlApi(`/api/deals/${rlToken}/preflight`)).status);
    rlStatuses.submit.push((await rlApi(`/api/deals/${rlToken}/submit`)).status);
    rlStatuses.cancel.push((await rlApi(`/api/deals/${rlToken}/cancel`, { adminToken: 'wrong' })).status);
  }
  rlApp.close();
  record('F4', 'preflight / submit / cancel hit 429 caps',
    Object.values(rlStatuses).every(list => list.includes(429)),
    JSON.stringify(rlStatuses));

  // F5: deals survive a restart. Create, one signature, kill the server,
  // start a new one on the same data file, finish the deal there.
  const os = require('os');
  const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'snapsplit-')), 'deals.json');
  const persistCoord = Keypair.random();
  await fundTestnetAccount(persistCoord.publicKey());
  let persistApp = createServer({
    coordinatorPool: [persistCoord.secret()], dataFile,
  });
  await new Promise(res => persistApp.listen(0, res));
  let persistBase = `http://127.0.0.1:${persistApp.address().port}`;
  const persistApi = async (pathname, body) => {
    const res = await fetch(persistBase + pathname, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const persistDeal = await persistApi('/api/deals', {
    title: 'Restart proof',
    merchant: merchant.publicKey(),
    buyers: buyers.map(b => ({ address: b.publicKey(), share: '2' })),
    asset: { code: 'XLM' }, expirySeconds: 900,
  });
  const persistToken = persistDeal.data.dealPath.split('t=')[1];
  await persistApi(`/api/deals/${persistToken}/sign`,
    { signedXdr: signXdr(persistDeal.data.unsignedXdr, buyers[0]) });
  await new Promise(res => persistApp.close(res));
  persistApp = createServer({ coordinatorPool: [], dataFile });
  await new Promise(res => persistApp.listen(0, res));
  persistBase = `http://127.0.0.1:${persistApp.address().port}`;
  const afterRestart = await persistApi(`/api/deals/${persistToken}`);
  await persistApi(`/api/deals/${persistToken}/sign`,
    { signedXdr: signXdr(persistDeal.data.unsignedXdr, buyers[1]) });
  r = await persistApi(`/api/deals/${persistToken}/sign`,
    { signedXdr: signXdr(persistDeal.data.unsignedXdr, buyers[2]) });
  const savedRows = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  record('F5', 'open deal survives restart with title and signatures, then settles',
    afterRestart.data.title === 'Restart proof' &&
      afterRestart.data.signedCount === 1 &&
      r.data.status === 'settled' &&
      savedRows.every(row => !row.coordinatorSecret),
    `after restart signed ${afterRestart.data.signedCount}, final ${r.data.status} ${r.data.resultHash}`);
  persistApp.close();

  // F6: multisig buyer is named in pre-flight before anyone signs.
  const multiAcct = await server.loadAccount(outsider.publicKey());
  const raise = new TransactionBuilder(multiAcct, { fee: '1000', networkPassphrase: PASSPHRASE })
    .addOperation(sdk.Operation.setOptions({ medThreshold: 2 }))
    .setTimeout(120).build();
  raise.sign(outsider);
  await server.submitTransaction(raise);
  const multiDeal = await mkDeal({ buyers: [
    { address: outsider.publicKey(), share: '5' },
    { address: buyers[0].publicKey(), share: '5' }] });
  const multiProblems = (multiDeal.data.checks?.problems || []).join(' ');
  const restoreAcct = await server.loadAccount(outsider.publicKey());
  const restore = new TransactionBuilder(restoreAcct, { fee: '1000', networkPassphrase: PASSPHRASE })
    .addOperation(sdk.Operation.setOptions({ medThreshold: 0 }))
    .setTimeout(120).build();
  restore.sign(outsider);
  await server.submitTransaction(restore).catch(() => null);
  record('F6', 'multisig threshold above master weight flagged in pre-flight',
    /more than one signature/.test(multiProblems), multiProblems);

  // F7: path payment deal. Buyers pay XLM, merchant receives exact USDC.
  const usdcIssuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const merchantAcct2 = await server.loadAccount(merchant.publicKey());
  const trust = new TransactionBuilder(merchantAcct2, { fee: '1000', networkPassphrase: PASSPHRASE })
    .addOperation(sdk.Operation.changeTrust({
      asset: new sdk.Asset('USDC', usdcIssuer) }))
    .setTimeout(120).build();
  trust.sign(merchant);
  await server.submitTransaction(trust);
  const merchantUsdc = async () => {
    const a = await loadAccountOrNull(merchant.publicKey());
    const line = balanceEntry(a, 'USDC', usdcIssuer);
    return line ? Number(line.balance) : 0;
  };
  const usdcBefore = await merchantUsdc();
  const pathDeal = await mkDeal({
    buyers: [
      { address: buyers[0].publicKey(), share: '2' },
      { address: buyers[1].publicKey(), share: '3' }],
    asset: { code: 'USDC', issuer: usdcIssuer },
    payAsset: { code: 'XLM' },
  });
  const pathToken = tokenOf(pathDeal);
  await api(`/api/deals/${pathToken}/sign`, { signedXdr: signXdr(pathDeal.data.unsignedXdr, buyers[0]) });
  r = await api(`/api/deals/${pathToken}/sign`, { signedXdr: signXdr(pathDeal.data.unsignedXdr, buyers[1]) });
  record('F7', 'path deal settles: buyers pay XLM, merchant gets exact 5 USDC',
    r.data.status === 'settled' && await merchantUsdc() - usdcBefore === 5,
    `${r.data.status} ${r.data.resultHash}, merchant USDC +${await merchantUsdc() - usdcBefore}`);

  // G1: open-slot deal. Merchant never collects addresses. Buyers claim
  // spots from the link, the deal locks when full, then the same
  // sign-and-settle core runs. Signing uses the paste-XDR shape: a
  // wallet-signed envelope POSTed back, exactly what the page sends.
  const g1 = await api('/api/deals', {
    title: 'Open spots proof',
    merchant: merchant.publicKey(), openSlots: 3, shareEach: '2',
    asset: { code: 'XLM' }, expirySeconds: 900, joinSeconds: 900,
  });
  const tg1 = tokenOf(g1);
  const signEarly = await api(`/api/deals/${tg1}/sign`, { signedXdr: 'AAAA' });
  const merchantJoin = await api(`/api/deals/${tg1}/join`, { address: merchant.publicKey() });
  const badJoin = await api(`/api/deals/${tg1}/join`, { address: 'not-an-address' });
  const join1 = await api(`/api/deals/${tg1}/join`, { address: buyers[0].publicKey() });
  const dupJoin = await api(`/api/deals/${tg1}/join`, { address: buyers[0].publicKey() });
  await api(`/api/deals/${tg1}/join`, { address: buyers[1].publicKey() });
  const join3 = await api(`/api/deals/${tg1}/join`, { address: buyers[2].publicKey() });
  const lateJoin = await api(`/api/deals/${tg1}/join`, { address: outsider.publicKey() });
  const mBeforeG1 = await xlm(merchant.publicKey());
  for (const b of buyers) {
    r = await api(`/api/deals/${tg1}/sign`,
      { signedXdr: signXdr(join3.data.unsignedXdr, b) });
  }
  record('G1', 'open spots: no addresses upfront, locks when full, settles via paste-XDR',
    g1.data.status === 'filling' && g1.data.unsignedXdr === null &&
      signEarly.status === 409 && merchantJoin.status === 400 && badJoin.status === 400 &&
      join1.data.claimedCount === 1 && dupJoin.status === 409 &&
      join3.data.status === 'open' && Boolean(join3.data.unsignedXdr) &&
      lateJoin.status === 409 && r.data.status === 'settled' &&
      await xlm(merchant.publicKey()) - mBeforeG1 === 6,
    `filling->${join3.data.status}->${r.data.status} ${r.data.resultHash}, ` +
    `early sign ${signEarly.status}, dup join ${dupJoin.status}, late join ${lateJoin.status}`);

  // G2: merchant releases a squatted spot, a stale claim frees itself,
  // and cancelling a filling deal closes joining.
  const g2 = await api('/api/deals', {
    merchant: merchant.publicKey(), openSlots: 2, shareEach: '1',
    asset: { code: 'XLM' }, expirySeconds: 900, joinSeconds: 900, claimSeconds: 5,
  });
  const tg2 = tokenOf(g2);
  await api(`/api/deals/${tg2}/join`, { address: outsider.publicKey() });
  const badRelease = await api(`/api/deals/${tg2}/release`,
    { adminToken: 'wrong', address: outsider.publicKey() });
  const released = await api(`/api/deals/${tg2}/release`,
    { adminToken: g2.data.adminToken, address: outsider.publicKey() });
  await api(`/api/deals/${tg2}/join`, { address: buyers[0].publicKey() });
  await new Promise(res => setTimeout(res, 6000));
  const afterClaimExpiry = await api(`/api/deals/${tg2}`);
  const cancelledFilling = await api(`/api/deals/${tg2}/cancel`,
    { adminToken: g2.data.adminToken });
  const joinCancelled = await api(`/api/deals/${tg2}/join`,
    { address: buyers[1].publicKey() });
  record('G2', 'release frees a spot, stale claim expires, cancel while filling closes joining',
    badRelease.status === 403 && released.data.claimedCount === 0 &&
      afterClaimExpiry.data.claimedCount === 0 &&
      cancelledFilling.data.status === 'cancelled' && joinCancelled.status === 410,
    `release ${released.data.claimedCount} claimed, after hold ${afterClaimExpiry.data.claimedCount}, ` +
    `cancel ${cancelledFilling.data.status}, join after ${joinCancelled.status}`);

  // G3: join window closes before the group fills. Nobody charged.
  const g3 = await api('/api/deals', {
    merchant: merchant.publicKey(), openSlots: 3, shareEach: '1',
    asset: { code: 'XLM' }, expirySeconds: 900, joinSeconds: 5,
  });
  const tg3 = tokenOf(g3);
  await api(`/api/deals/${tg3}/join`, { address: buyers[0].publicKey() });
  await new Promise(res => setTimeout(res, 6000));
  const g3View = await api(`/api/deals/${tg3}`);
  record('G3', 'unfilled open deal expires at join deadline',
    g3View.data.status === 'expired', `${g3View.data.status}: ${g3View.data.statusReason}`);

  // G4: cancel racing a submit in flight cannot overwrite the settle.
  const g4 = await mkDeal({ buyers: buyers.map(b => ({ address: b.publicKey(), share: '1' })) });
  const tg4 = tokenOf(g4);
  await api(`/api/deals/${tg4}/sign`, { signedXdr: signXdr(g4.data.unsignedXdr, buyers[0]) });
  await api(`/api/deals/${tg4}/sign`, { signedXdr: signXdr(g4.data.unsignedXdr, buyers[1]) });
  const realSubmit2 = server.submitTransaction.bind(server);
  server.submitTransaction = async tx => {
    await new Promise(res => setTimeout(res, 3000));
    return realSubmit2(tx);
  };
  let cancelDuringSubmit;
  try {
    const lastSign = api(`/api/deals/${tg4}/sign`,
      { signedXdr: signXdr(g4.data.unsignedXdr, buyers[2]) });
    for (let i = 0; i < 50; i++) {
      const view = await api(`/api/deals/${tg4}`);
      if (view.data.signedCount === 3) break;
      await new Promise(res => setTimeout(res, 200));
    }
    cancelDuringSubmit = await api(`/api/deals/${tg4}/cancel`,
      { adminToken: g4.data.adminToken });
    r = await lastSign;
  } finally { server.submitTransaction = realSubmit2; }
  record('G4', 'cancel during submit is refused, settled state stands',
    cancelDuringSubmit.status === 409 && r.data.status === 'settled',
    `cancel ${cancelDuringSubmit.status}, final ${r.data.status} ${r.data.resultHash}`);

  // G5: Varial page wiring, checked as code. The popup itself was
  // proven with the real extension on 26 Dec 2026 (README proof);
  // that run caught the SDK default-export bug, so pin that too.
  const pageHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  record('G5', 'Varial wiring: pinned SDK, explicit passphrase and address, sign-only page',
    pageHtml.includes('@stellar/varial-sdk@7.0.0') &&
      pageHtml.includes('mod.default || mod') &&
      pageHtml.includes('networkPassphrase: TESTNET, address: walletAddress') &&
      pageHtml.includes('isConnected') &&
      pageHtml.includes('signerAddress') &&
      pageHtml.includes('getNetworkDetails') &&
      !pageHtml.includes('submitTransaction'),
    'static wiring check, popup proven live 26 Dec 2026, tx 2d5d5d89');

  // G6: a filling open deal survives a restart with its claimed spot,
  // then fills, locks and settles on the new server.
  const g6File = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'snapsplit-open-')), 'deals.json');
  const g6Coord = Keypair.random();
  await fundTestnetAccount(g6Coord.publicKey());
  let g6App = createServer({ coordinatorPool: [g6Coord.secret()], dataFile: g6File });
  await new Promise(res => g6App.listen(0, res));
  let g6Base = `http://127.0.0.1:${g6App.address().port}`;
  const g6Api = async (pathname, body) => {
    const res = await fetch(g6Base + pathname, {
      method: body !== undefined ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const g6 = await g6Api('/api/deals', {
    title: 'Open restart proof', merchant: merchant.publicKey(),
    openSlots: 2, shareEach: '1', asset: { code: 'XLM' },
    expirySeconds: 900, joinSeconds: 900,
  });
  const tg6 = g6.data.dealPath.split('t=')[1];
  await g6Api(`/api/deals/${tg6}/join`, { address: buyers[0].publicKey() });
  await new Promise(res => g6App.close(res));
  g6App = createServer({ coordinatorPool: [], dataFile: g6File });
  await new Promise(res => g6App.listen(0, res));
  g6Base = `http://127.0.0.1:${g6App.address().port}`;
  const g6After = await g6Api(`/api/deals/${tg6}`);
  const g6Locked = await g6Api(`/api/deals/${tg6}/join`, { address: buyers[1].publicKey() });
  await g6Api(`/api/deals/${tg6}/sign`, { signedXdr: signXdr(g6Locked.data.unsignedXdr, buyers[0]) });
  const g7Before = {
    coord: await xlmStroops(g6Coord.publicKey()),
    merchant: await xlmStroops(merchant.publicKey()),
    buyers: [await xlmStroops(buyers[0].publicKey()),
      await xlmStroops(buyers[1].publicKey())],
  };
  r = await g6Api(`/api/deals/${tg6}/sign`, { signedXdr: signXdr(g6Locked.data.unsignedXdr, buyers[1]) });
  record('G6', 'filling open deal survives restart, then locks and settles',
    g6After.data.status === 'filling' && g6After.data.claimedCount === 1 &&
      g6Locked.data.status === 'open' && r.data.status === 'settled',
    `after restart ${g6After.data.status} ${g6After.data.claimedCount} claimed, final ${r.data.status} ${r.data.resultHash}`);
  g6App.close();

  // G7: sponsored fee. The settled envelope is a fee-bump whose fee
  // source is the coordinator, wrapping the exact inner deal buyers
  // signed. Buyers pay their share and no network fee.
  const outer = TransactionBuilder.fromXDR(r.data.envelopeXdr, PASSPHRASE);
  const isBump = outer instanceof sdk.FeeBumpTransaction;
  const g7Tx = await server.transactions().transaction(r.data.resultHash).call();
  const g7Fee = BigInt(g7Tx.fee_charged);
  const g7After = {
    coord: await xlmStroops(g6Coord.publicKey()),
    merchant: await xlmStroops(merchant.publicKey()),
    buyers: [await xlmStroops(buyers[0].publicKey()),
      await xlmStroops(buyers[1].publicKey())],
  };
  // Exact stroops: each buyer drops by their 1 XLM share and not one
  // stroop more. The coordinator drops by exactly fee_charged.
  record('G7', 'relayer fee classic: buyers pay share only, coordinator pays fee, fee-bump inner unchanged',
    r.data.status === 'settled' && r.data.feeSponsored === true && isBump &&
      r.data.buyerNetworkFee === '0' &&
      r.data.networkFeePayer === g6Coord.publicKey() &&
      outer.feeSource === g6Coord.publicKey() &&
      outer.innerTransaction.source === g6Coord.publicKey() &&
      g7Tx.fee_account === g6Coord.publicKey() &&
      g7After.buyers[0] - g7Before.buyers[0] === -10000000n &&
      g7After.buyers[1] - g7Before.buyers[1] === -10000000n &&
      g7After.merchant - g7Before.merchant === 20000000n &&
      g7After.coord - g7Before.coord === -g7Fee &&
      outer.innerTransaction.operations.length === 2 &&
      Buffer.from(outer.innerTransaction.hash()).toString('hex')
        .startsWith(r.data.txHashShort) &&
      Buffer.from(outer.innerTransaction.hash()).toString('hex') !== r.data.resultHash,
    `buyer deltas ${g7After.buyers[0] - g7Before.buyers[0]},${g7After.buyers[1] - g7Before.buyers[1]} stroops (share only), coordinator delta ${g7After.coord - g7Before.coord} = -fee_charged ${g7Fee}, hash ${r.data.resultHash}`);


  // H1: SEP-7 callback. A wallet signs the deal XDR and POSTs it back
  // as a form field, exactly like a mobile wallet would. The callback
  // merges through addSignature and the last signature settles.
  const h1 = await mkDeal({ title: 'SEP-7 callback proof',
    buyers: buyers.slice(0, 2).map(b => ({ address: b.publicKey(), share: '1' })) });
  const th1 = tokenOf(h1);
  const mBeforeH1 = await xlm(merchant.publicKey());
  const cbForm = await fetch(`${base}/api/deals/${th1}/sep7`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      xdr: signXdr(h1.data.unsignedXdr, buyers[0]) }).toString(),
  });
  const cbFormData = await cbForm.json();
  const cbJson = await api(`/api/deals/${th1}/sep7`,
    { xdr: signXdr(h1.data.unsignedXdr, buyers[1]) });
  record('H1', 'SEP-7 callback: form POST merges, last signature settles',
    cbForm.status === 200 && cbFormData.signedCount === 1 &&
      cbFormData.via === 'sep7-callback' &&
      cbJson.data.status === 'settled' &&
      Math.abs(await xlm(merchant.publicKey()) - mBeforeH1 - 2) < 0.001,
    `form ${cbForm.status} signed ${cbFormData.signedCount}, ` +
    `final ${cbJson.data.status} ${cbJson.data.resultHash}`);

  // H2: the callback trusts nothing extra. A foreign signature and
  // garbage form data are refused, nothing merges.
  const h2 = await mkDeal({
    buyers: buyers.slice(0, 2).map(b => ({ address: b.publicKey(), share: '1' })) });
  const th2 = tokenOf(h2);
  const cbForeign = await fetch(`${base}/api/deals/${th2}/sep7`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      xdr: signXdr(h2.data.unsignedXdr, outsider) }).toString(),
  });
  const cbGarbage = await fetch(`${base}/api/deals/${th2}/sep7`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'xdr=not-a-transaction',
  });
  const h2View = await api(`/api/deals/${th2}`);
  record('H2', 'SEP-7 callback: foreign signature and garbage refused, nothing merged',
    cbForeign.status === 400 && cbGarbage.status === 400 &&
      h2View.data.signedCount === 0,
    `foreign ${cbForeign.status}, garbage ${cbGarbage.status}, signed ${h2View.data.signedCount}`);

  // H3: page wiring for the upgrade bundle, checked as code. The
  // callback flow itself is proven live in H1, the real mobile wallet
  // scan is not claimed anywhere.
  record('H3', 'page: proof strip, history without admin token, a11y, SEP-7 QR, confirm card',
    pageHtml.includes('058702b861d0375423fe2a382fde90476311abfbb9a96c0f2ce84ee3dac03243') &&
      pageHtml.includes('9d87434d076b1832afcbd862a386b7a61792a34ff759515543295b5b00a7d14d') &&
      pageHtml.includes('og:image') && pageHtml.includes('/og.png') &&
      pageHtml.includes('snapsplit.deals.v1') &&
      !/historySave\(\{[^}]*adminToken/.test(pageHtml) &&
      pageHtml.includes('aria-live="polite"') &&
      pageHtml.includes('role="alert"') &&
      pageHtml.includes('skip-link') &&
      pageHtml.includes('web+stellar:tx?xdr=') &&
      pageHtml.includes('/sep7') && pageHtml.includes('SnapQR') &&
      pageHtml.includes('Check this before you sign') &&
      pageHtml.includes('Deal creator wrote') &&
      pageHtml.includes('Shares in this deal') &&
      pageHtml.includes('One spot pays') &&
      !pageHtml.includes('submitTransaction'),
    'static wiring check, callback proven in H1');


  // S1: cancelling a filling deal kills it on chain. The coordinator
  // sequence moves, so a stale copy of the link cannot lock later.
  const s1 = await api('/api/deals', {
    title: 'Filling cancel proof', merchant: merchant.publicKey(),
    openSlots: 2, shareEach: '1', asset: { code: 'XLM' },
    expirySeconds: 900, joinSeconds: 900,
  });
  const ts1 = tokenOf(s1);
  await api(`/api/deals/${ts1}/join`, { address: buyers[0].publicKey() });
  const s1Deal = [...app.dealStore.deals.values()].find(d => d.id === s1.data.id);
  const seqBefore = BigInt((await server.loadAccount(
    s1Deal.coordinatorPublic)).sequence);
  const s1Cancel = await api(`/api/deals/${ts1}/cancel`,
    { adminToken: s1.data.adminToken });
  const seqAfter = BigInt((await server.loadAccount(
    s1Deal.coordinatorPublic)).sequence);
  // Simulate a stale link copy: spots full, status filling again.
  s1Deal.status = 'filling';
  s1Deal.buyers[1].address = buyers[1].publicKey();
  // No coordinator secret needed: the sequence check runs before any
  // transaction is built, which is exactly the stale-link defence.
  const s1Stale = await app.dealStore.lockDeal(s1Deal);
  record('S1', 'filling cancel bumps coordinator sequence, stale copy cannot lock',
    s1Cancel.data.status === 'cancelled' && seqAfter > seqBefore &&
      s1Stale.status === 'cancelled' && !s1Stale.unsignedXdr,
    `sequence ${seqBefore} -> ${seqAfter}, stale lock ${s1Stale.status}`);

  // S2: the last signature is never lost because settlement hiccuped.
  // Preflight reads fail once, the sign still lands, retry settles.
  const s2 = await mkDeal({
    buyers: buyers.slice(0, 2).map(b => ({ address: b.publicKey(), share: '1' })) });
  const ts2 = tokenOf(s2);
  await api(`/api/deals/${ts2}/sign`, { signedXdr: signXdr(s2.data.unsignedXdr, buyers[0]) });
  const realLoad = server.loadAccount.bind(server);
  let loadFails = 3;
  server.loadAccount = async (...args) => {
    if (loadFails-- > 0) throw new Error('simulated horizon outage');
    return realLoad(...args);
  };
  let s2Sign;
  try {
    s2Sign = await api(`/api/deals/${ts2}/sign`,
      { signedXdr: signXdr(s2.data.unsignedXdr, buyers[1]) });
  } finally { server.loadAccount = realLoad; }
  const s2Retry = await api(`/api/deals/${ts2}/submit`, {});
  record('S2', 'last signature survives a settlement outage, retry settles',
    s2Sign.status === 200 && s2Sign.data.signedCount === 2 &&
      s2Sign.data.status === 'blocked' && s2Retry.data.status === 'settled',
    `sign ${s2Sign.status} ${s2Sign.data.status} signed ${s2Sign.data.signedCount}, ` +
    `retry ${s2Retry.data.status} ${s2Retry.data.resultHash}`);

  // S3: tx_insufficient_fee escalates the fee-bump wrapper only.
  // The inner deal buyers signed does not change.
  const s3 = await mkDeal({
    buyers: buyers.slice(0, 2).map(b => ({ address: b.publicKey(), share: '1' })) });
  const ts3 = tokenOf(s3);
  await api(`/api/deals/${ts3}/sign`, { signedXdr: signXdr(s3.data.unsignedXdr, buyers[0]) });
  const realSubmit3 = server.submitTransaction.bind(server);
  let feeAttempts = 0;
  server.submitTransaction = async tx => {
    feeAttempts++;
    if (feeAttempts === 1) {
      const e = new Error('insufficient fee');
      e.response = { data: { extras: { result_codes:
        { transaction: 'tx_insufficient_fee' } } } };
      throw e;
    }
    return realSubmit3(tx);
  };
  let s3Sign;
  try {
    s3Sign = await api(`/api/deals/${ts3}/sign`,
      { signedXdr: signXdr(s3.data.unsignedXdr, buyers[1]) });
  } finally { server.submitTransaction = realSubmit3; }
  const s3Outer = TransactionBuilder.fromXDR(s3Sign.data.envelopeXdr, PASSPHRASE);
  record('S3', 'insufficient fee escalates fee-bump, inner deal unchanged, settles',
    s3Sign.data.status === 'settled' && feeAttempts === 2 &&
      Number(s3Outer.fee) > 1000 &&
      Buffer.from(s3Outer.innerTransaction.hash()).toString('hex')
        .startsWith(s3Sign.data.txHashShort),
    `attempts ${feeAttempts}, outer fee ${s3Outer.fee}, hash ${s3Sign.data.resultHash}`);


  // S4: Soroban mode API. Prepare a real settle call for two buyers,
  // refuse a tampered ticket and a missing entry, then sign both
  // entries with throwaway keys and settle in one contract call.
  const settleLib = require('../lib/sorobanSettle');
  const s4Prep = await api('/api/soroban/prepare', {
    merchant: merchant.publicKey(), asset: { code: 'XLM' },
    buyers: buyers.slice(0, 2).map((b, i) => ({
      address: b.publicKey(), share: String(i + 1) })),
  });
  const s4Signed = [];
  for (const b of buyers.slice(0, 2)) {
    const entry = settleLib.authEntryFromXdr(s4Prep.data.entries[b.publicKey()]);
    s4Signed.push(settleLib.authEntryToXdr(
      await settleLib.signAuthEntryWithKeypair(entry, b, s4Prep.data.expiresLedger)));
  }
  const s4Tamper = await api('/api/soroban/submit', {
    ticket: s4Prep.data.ticket.slice(0, -4) + 'AAAA', signedEntries: s4Signed });
  const s4Missing = await api('/api/soroban/submit', {
    ticket: s4Prep.data.ticket, signedEntries: [s4Signed[0]] });
  const s4Wrong = await api('/api/soroban/submit', {
    ticket: s4Prep.data.ticket, signedEntries: [s4Signed[0], s4Signed[0]] });
  const s4Before = {
    coord: await xlmStroops(s4Prep.data.networkFeePayer),
    merchant: await xlmStroops(merchant.publicKey()),
    buyers: [await xlmStroops(buyers[0].publicKey()),
      await xlmStroops(buyers[1].publicKey())],
  };
  const s4 = await api('/api/soroban/submit', {
    ticket: s4Prep.data.ticket, signedEntries: s4Signed });
  const s4Tx = s4.data.hash
    ? await server.transactions().transaction(s4.data.hash).call() : null;
  const s4Fee = s4Tx ? BigInt(s4Tx.fee_charged) : 0n;
  const s4After = {
    coord: await xlmStroops(s4Prep.data.networkFeePayer),
    merchant: await xlmStroops(merchant.publicKey()),
    buyers: [await xlmStroops(buyers[0].publicKey()),
      await xlmStroops(buyers[1].publicKey())],
  };
  // Smart wallet buyer: the proven C wallet prepares fine next to a
  // G buyer, submit refuses while its entry is missing, and a muxed
  // buyer is refused outright. Simulated passkey proof is in
  // docs/smart-account-buyer.md, not claimed as a real device.
  const smartWallet = 'CAB634LCQX7YUD4N366YBQWXZX4YSIE42OPZOIMRL5UHC3HTDFJGPXVM';
  const s4Smart = await api('/api/soroban/prepare', {
    merchant: merchant.publicKey(), asset: { code: 'XLM' },
    buyers: [{ address: buyers[0].publicKey(), share: '1' },
      { address: smartWallet, share: '1' }],
  });
  const s4SmartSigned = settleLib.authEntryToXdr(
    await settleLib.signAuthEntryWithKeypair(
      settleLib.authEntryFromXdr(s4Smart.data.entries[buyers[0].publicKey()]),
      buyers[0], s4Smart.data.expiresLedger));
  const s4SmartMissing = await api('/api/soroban/submit', {
    ticket: s4Smart.data.ticket, signedEntries: [s4SmartSigned] });
  const s4Muxed = await api('/api/soroban/prepare', {
    merchant: merchant.publicKey(), asset: { code: 'XLM' },
    buyers: [{ address: muxed, share: '1' },
      { address: buyers[1].publicKey(), share: '1' }],
  });
  record('S4', 'soroban mode: prepare, tamper and missing refused, one call settles, buyers pay share only and coordinator pays fee, smart wallet buyer prepares, muxed refused',
    s4Prep.status === 200 && s4Tamper.status === 400 &&
      s4Missing.status === 409 && s4Wrong.status === 409 &&
      s4.status === 200 && s4.data.status === 'SUCCESS' &&
      s4Prep.data.buyerNetworkFee === '0' && s4.data.buyerNetworkFee === '0' &&
      s4.data.networkFeePayer === s4Prep.data.networkFeePayer &&
      s4Tx && s4Tx.source_account === s4Prep.data.networkFeePayer &&
      s4After.buyers[0] - s4Before.buyers[0] === -10000000n &&
      s4After.buyers[1] - s4Before.buyers[1] === -20000000n &&
      s4After.merchant - s4Before.merchant === 30000000n &&
      s4After.coord - s4Before.coord === -s4Fee &&
      s4Smart.status === 200 && Boolean(s4Smart.data.entries[smartWallet]) &&
      s4SmartMissing.status === 409 && s4Muxed.status === 400,
    `prep ${s4Prep.status}, tamper ${s4Tamper.status}, missing ${s4Missing.status}, ` +
    `dup ${s4Wrong.status}, settle ${s4.data.status} ${s4.data.hash}, ` +
    `buyer deltas ${s4After.buyers[0] - s4Before.buyers[0]},${s4After.buyers[1] - s4Before.buyers[1]} stroops (share only), coordinator delta ${s4After.coord - s4Before.coord} = -fee_charged ${s4Fee}, ` +
    `smart prep ${s4Smart.status}, smart missing ${s4SmartMissing.status}, muxed ${s4Muxed.status}`);


  // S5: group bind. Entries for a 3-buyer deal carry the full-group
  // hash, count and total. A subset call carrying full-group signed
  // entries fails on chain, moves nothing and does not burn the
  // deal_id; the full call then settles with the same signatures.
  // Also pins the small fixes: passkey relay constructor verifier,
  // secret minimum, blocked expiry, double-sign page warnings.
  const s5Prep = await api('/api/soroban/prepare', {
    merchant: merchant.publicKey(), asset: { code: 'XLM' },
    buyers: buyers.map((b, i) => ({
      address: b.publicKey(), share: String(i + 1) })),
    classicDealId: require('crypto').randomBytes(16).toString('hex'),
  });
  const s5Signed = [];
  let s5ArgsOk = s5Prep.status === 200 && s5Prep.data.buyerCount === 3 &&
    s5Prep.data.totalStroops === '60000000' && Boolean(s5Prep.data.groupHash);
  for (const b of buyers) {
    const entry = settleLib.authEntryFromXdr(s5Prep.data.entries[b.publicKey()]);
    const args = settleLib.entryAuthArgs(entry);
    s5ArgsOk = s5ArgsOk && args.length === 8 &&
      Buffer.from(args[4]).toString('hex') === s5Prep.data.groupHash &&
      Number(args[5]) === 3 && BigInt(args[6]) === 60000000n;
    s5Signed.push(await settleLib.signAuthEntryWithKeypair(
      entry, b, s5Prep.data.expiresLedger));
  }
  const s5Coord = Keypair.random();
  await fundTestnetAccount(s5Coord.publicKey());
  const s5Before = {
    merchant: await xlmStroops(merchant.publicKey()),
    buyers: await Promise.all(buyers.map(b => xlmStroops(b.publicKey()))),
  };
  const s5SubsetTx = await settleLib.buildSettleTx({
    contractId: s5Prep.data.contractId, dealId: s5Prep.data.dealId,
    merchant: merchant.publicKey(), token: s5Prep.data.token,
    buyers: buyers.slice(0, 2).map(b => b.publicKey()),
    amounts: ['10000000', '20000000'],
    expiresLedger: s5Prep.data.expiresLedger,
    source: s5Coord.publicKey(),
  });
  const s5SubsetSim = await settleLib.simulateSettle(s5SubsetTx);
  const s5Subset = await settleLib.submitSettle(settleLib.assembleSignedSettle(
    s5SubsetTx, s5SubsetSim.sim, s5Signed.slice(0, 2), s5Coord));
  const s5Mid = {
    merchant: await xlmStroops(merchant.publicKey()),
    buyers: await Promise.all(buyers.map(b => xlmStroops(b.publicKey()))),
  };
  const s5SettledAfterSubset = await settleLib.isSettled(
    s5Prep.data.contractId, s5Prep.data.dealId, s5Coord.publicKey());
  const s5Full = await api('/api/soroban/submit', {
    ticket: s5Prep.data.ticket,
    signedEntries: s5Signed.map(e => settleLib.authEntryToXdr(e)),
  });
  const s5After = {
    merchant: await xlmStroops(merchant.publicKey()),
    buyers: await Promise.all(buyers.map(b => xlmStroops(b.publicKey()))),
  };
  // Passkey relay constructor: pinned verifier passes validation, a
  // different verifier, extra signer or a policy is refused.
  const relay = require('../lib/passkeyRelay');
  const deployerKp = Keypair.fromRawEd25519Seed(
    sdk.hash(Buffer.from('openzeppelin-smart-account-kit')));
  const mkDeploy = async (verifier, signerCount, policyCount) => {
    const signer = () => sdk.xdr.ScVal.scvVec([
      sdk.xdr.ScVal.scvSymbol('External'),
      sdk.Address.fromString(verifier).toScVal(),
      sdk.xdr.ScVal.scvBytes(Buffer.concat([
        Buffer.from([4]), Buffer.alloc(64, 7), Buffer.from('cred-id')])),
    ]);
    const create = new sdk.xdr.CreateContractArgsV2({
      contractIdPreimage: sdk.xdr.ContractIdPreimage
        .contractIdPreimageFromAddress(
          new sdk.xdr.ContractIdPreimageFromAddress({
            address: sdk.Address.fromString(relay.SHARED_DEPLOYER).toScAddress(),
            salt: Buffer.alloc(32, 9),
          })),
      executable: sdk.xdr.ContractExecutable.contractExecutableWasm(
        Buffer.from(relay.ACCOUNT_WASM_HASH, 'hex')),
      constructorArgs: [
        sdk.xdr.ScVal.scvVec(Array.from({ length: signerCount }, signer)),
        sdk.xdr.ScVal.scvMap(Array.from({ length: policyCount }, () =>
          new sdk.xdr.ScMapEntry({
            key: sdk.Address.fromString(smartWallet).toScVal(),
            val: sdk.xdr.ScVal.scvVoid(),
          }))),
      ],
    });
    const entry = new sdk.xdr.SorobanAuthorizationEntry({
      credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
        new sdk.xdr.SorobanAddressCredentials({
          address: sdk.Address.fromString(relay.SHARED_DEPLOYER).toScAddress(),
          nonce: sdk.xdr.Int64.fromString('42'),
          signatureExpirationLedger: 999999999,
          signature: sdk.xdr.ScVal.scvVoid(),
        })),
      rootInvocation: new sdk.xdr.SorobanAuthorizedInvocation({
        function: sdk.xdr.SorobanAuthorizedFunction
          .sorobanAuthorizedFunctionTypeCreateContractV2HostFn(create),
        subInvocations: [],
      }),
    });
    const signedEntry = await settleLib.signAuthEntryWithKeypair(
      entry, deployerKp, 999999999);
    return {
      func: sdk.xdr.HostFunction.hostFunctionTypeCreateContractV2(create)
        .toXDR('base64'),
      auth: [settleLib.authEntryToXdr(signedEntry)],
    };
  };
  // mkDeploy is async (signing), so resolve the four payloads first.
  const deployGood = await mkDeploy(relay.WEBAUTHN_VERIFIER_ADDRESS, 1, 0);
  const deployEvil = await mkDeploy(smartWallet, 1, 0);
  const deployExtra = await mkDeploy(relay.WEBAUTHN_VERIFIER_ADDRESS, 2, 0);
  const deployPolicy = await mkDeploy(relay.WEBAUTHN_VERIFIER_ADDRESS, 1, 1);
  const relayCheck = payload => {
    try { relay.validateDeployPayload(payload); return true; }
    catch { return false; }
  };
  // Secret minimum and blocked expiry, unit level.
  const sorobanMode = require('../lib/sorobanMode');
  let secretRefused = false;
  try { sorobanMode.assertSecret('short'); } catch { secretRefused = true; }
  const { DealStore } = require('../lib/deals');
  const expiryStore = new DealStore({ dataFile: null });
  const blockedDeal = {
    status: 'blocked', resultHash: null, submitPromise: null,
    expiresAt: Date.now() - 200000,
    buyers: [{ signature: 'x' }, { signature: 'y' }],
    coordinator: null,
  };
  expiryStore.refreshExpiry(blockedDeal, false);
  record('S5', 'group bind: subset call with full-group entries fails on chain, nothing moves, deal_id survives, full settle succeeds; relay verifier, secret floor, blocked expiry, double-sign warnings pinned',
    s5ArgsOk &&
      s5Subset.status === 'FAILED' &&
      JSON.stringify(s5Before, (k, v) => typeof v === 'bigint' ? String(v) : v) ===
        JSON.stringify(s5Mid, (k, v) => typeof v === 'bigint' ? String(v) : v) &&
      s5SettledAfterSubset === false &&
      s5Full.status === 200 && s5Full.data.status === 'SUCCESS' &&
      s5After.merchant - s5Before.merchant === 60000000n &&
      relayCheck(deployGood) === true &&
      relayCheck(deployEvil) === false &&
      relayCheck(deployExtra) === false &&
      relayCheck(deployPolicy) === false &&
      secretRefused === true &&
      blockedDeal.status === 'expired' &&
      pageHtml.includes('Do not sign both ways') &&
      pageHtml.includes('Pick one mode for this deal') &&
      pageHtml.includes('classicDealId: deal.id') &&
      !pageHtml.includes('lines.slice(0, 19)'),
    `args ok ${s5ArgsOk}, subset ${s5Subset.status} ${s5Subset.hash}, ` +
    `settled after subset ${s5SettledAfterSubset}, full ${s5Full.data.status} ${s5Full.data.hash}, ` +
    `merchant delta ${s5After.merchant - s5Before.merchant} stroops, ` +
    `relay good/evil/extra/policy ${relayCheck(deployGood)}/${relayCheck(deployEvil)}/${relayCheck(deployExtra)}/${relayCheck(deployPolicy)}, ` +
    `secret refused ${secretRefused}, blocked -> ${blockedDeal.status}`);

  // P1: passkey wallet wiring. The relay refuses anything that is
  // not a smart account deploy, the one-tap test deal prepares with
  // a C buyer and refuses to settle until that buyer signs, and the
  // page carries the pinned kit and the two-tap flow. The device tap
  // itself is not faked here: a software authenticator proof of the
  // same code path is recorded in docs/passkey-wallet.md.
  const pkRelayXdr = await api('/api/passkey/relay', { xdr: 'AAAA' });
  const pkRelayJunk = await api('/api/passkey/relay', { func: 'AAAA', auth: ['AAAA'] });
  const pkTest = await api('/api/passkey/test-deal', { buyer: smartWallet });
  const pkMissing = await api('/api/soroban/submit', {
    ticket: pkTest.data.ticket, signedEntries: [pkTest.data.demoSignedEntry] });
  const pkBadBuyer = await api('/api/passkey/test-deal',
    { buyer: buyers[0].publicKey() });
  // Ready wording and the explorer link wait for the chain: a real
  // wallet checks out exists/funded with a link, an address with no
  // contract behind it gets exists:false and no link, a G address
  // is refused. (27 Dec: fresh wallet read "contract not found" on
  // the explorer while it was already funded on chain.)
  const pkCheckReal = await api('/api/passkey/check',
    { address: smartWallet });
  const pkCheckGhost = await api('/api/passkey/check',
    { address: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM' });
  const pkCheckG = await api('/api/passkey/check',
    { address: buyers[0].publicKey() });
  record('P1', 'passkey: relay refuses non-deploy payloads, test deal prepares for a C buyer and refuses without its signature, page wiring pinned',
    pkRelayXdr.status === 400 && pkRelayJunk.status === 400 &&
      pkTest.status === 200 && Boolean(pkTest.data.entries[smartWallet]) &&
      Boolean(pkTest.data.demoSignedEntry) && pkMissing.status === 409 &&
      pkBadBuyer.status === 400 &&
      pkCheckReal.status === 200 && pkCheckReal.data.exists === true &&
      pkCheckReal.data.smartAccount === true &&
      pkCheckReal.data.funded === true &&
      Boolean(pkCheckReal.data.explorerUrl) &&
      pkCheckGhost.status === 200 && pkCheckGhost.data.exists === false &&
      pkCheckGhost.data.explorerUrl === null &&
      pkCheckG.status === 400 &&
      pageHtml.includes('/api/passkey/check') &&
      pageHtml.includes('pkShowChecked') &&
      pageHtml.includes('not confirmed on chain yet') &&
      pageHtml.includes("import('/passkey-kit.js')") &&
      !pageHtml.includes('esm.sh/smart-account-kit') &&
      fs.existsSync(path.join(__dirname, '..', 'public', 'passkey-kit.js')) &&
      pageHtml.includes('id="pkCreate"') && pageHtml.includes('id="pkTest"') &&
      pageHtml.includes('sorobanPasskeySign') &&
      pageHtml.includes('contextRuleIds: [0, 0]') &&
      pageHtml.includes('/api/passkey/relay') &&
      // Connect must open the picker (fresh), never silently restore
      // the newest wallet and hide an older one. Create warns first.
      pageHtml.includes('connectWallet({ fresh: true })') &&
      !pageHtml.includes('connectWallet({ prompt: true })') &&
      pageHtml.includes('Create another wallet anyway') &&
      pageHtml.includes('id="pkWallets"'),
    `relay xdr ${pkRelayXdr.status}, junk ${pkRelayJunk.status}, ` +
    `test deal ${pkTest.status}, missing passkey ${pkMissing.status}, ` +
    `G buyer refused ${pkBadBuyer.status}, ` +
    `check real ${pkCheckReal.data.exists}/${pkCheckReal.data.funded} ` +
    `${pkCheckReal.data.balanceStroops} stroops, ` +
    `ghost ${pkCheckGhost.data.exists}, G check ${pkCheckG.status}`);

  // X1/X2: x402-style agent deal. Create answers 402 with a
  // PAYMENT-REQUIRED header naming every buyer and exact share, a
  // wrong-wallet approval is refused with nothing merged, the first
  // real approval answers 402 with only the remaining buyer, and
  // the last approval settles with a PAYMENT-RESPONSE receipt.
  const x402lib = require('../lib/x402');
  const approval = kp => ({
    'PAYMENT-SIGNATURE': x402lib.encodeHeader({
      x402Version: 2, scheme: 'exact', network: 'stellar:testnet',
      payload: { signedXdr: signXdr(xDeal.data.unsignedXdr, kp) },
    }),
  });
  const xMerchantBefore = await xlm(merchant.publicKey());
  const xDeal = await api('/api/agent/deals', {
    title: 'gate x402 agent deal',
    merchant: merchant.publicKey(),
    buyers: buyers.slice(0, 2).map((b, i) => ({
      address: b.publicKey(), share: String(i + 1) })),
    asset: { code: 'XLM' }, expirySeconds: 900,
  });
  const xRequired = x402lib.decodeHeader(
    xDeal.headers.get('payment-required'), 'PAYMENT-REQUIRED');
  const xWrong = await api(xDeal.data.agentPath + '/approve', {},
    null, approval(outsider));
  const xFirst = await api(xDeal.data.agentPath + '/approve', {},
    null, approval(buyers[0]));
  const xRemaining = x402lib.decodeHeader(
    xFirst.headers.get('payment-required'), 'PAYMENT-REQUIRED');
  record('X1', 'x402 agent create is 402 with per-buyer accepts, wrong wallet refused, first approval leaves one buyer',
    xDeal.status === 402 && xRequired.x402Version === 2 &&
      xRequired.accepts.length === 2 &&
      xRequired.accepts[0].scheme === 'exact' &&
      xRequired.accepts[0].network === 'stellar:testnet' &&
      xRequired.accepts[0].amount === '10000000' &&
      xRequired.accepts[1].amount === '20000000' &&
      xRequired.accepts.every(a =>
        a.payTo === merchant.publicKey() &&
        a.extra.allBuyersMustApprove === true) &&
      xWrong.status === 400 &&
      xFirst.status === 402 && xFirst.data.signedCount === 1 &&
      xRemaining.accepts.length === 1 &&
      xRemaining.accepts[0].extra.buyer === buyers[1].publicKey(),
    `create ${xDeal.status}, accepts ${xRequired.accepts.length}, ` +
    `wrong ${xWrong.status}, first ${xFirst.status}, ` +
    `remaining ${xRemaining.accepts.length}`);
  const xLast = await api(xDeal.data.agentPath + '/approve', {},
    null, approval(buyers[1]));
  const xReceipt = x402lib.decodeHeader(
    xLast.headers.get('payment-response'), 'PAYMENT-RESPONSE');
  const xPoll = await api(xDeal.data.agentPath);
  const xMerchantAfter = await xlm(merchant.publicKey());
  record('X2', 'x402 last approval settles, PAYMENT-RESPONSE receipt matches, settled poll is 200',
    xLast.status === 200 && xLast.data.status === 'settled' &&
      xReceipt.success === true &&
      xReceipt.network === 'stellar:testnet' &&
      xReceipt.transaction === xLast.data.resultHash &&
      xPoll.status === 200 &&
      Math.abs((xMerchantAfter - xMerchantBefore) - 3) < 0.0000001,
    `settle ${xLast.status} ${xReceipt.transaction}, ` +
    `poll ${xPoll.status}, merchant +${xMerchantAfter - xMerchantBefore}`);

  fs.writeFileSync(path.join(__dirname, '..', 'test-results.json'),
    JSON.stringify({ runAt: new Date().toISOString(), results }, null, 2));
  const failed = results.filter(x => x.result === 'FAIL');
  console.log(`\n${results.filter(x => x.result === 'PASS').length} pass, ` +
    `${failed.length} fail, ${results.filter(x => x.result === 'NOT RUN').length} not run`);
  app.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error('gate tests crashed:', e); process.exit(1); });
