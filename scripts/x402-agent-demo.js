// x402-style agent deal proof, Stellar testnet, fresh accounts.
//
//   node scripts/x402-agent-demo.js            local server, in memory
//   BASE_URL=https://snapsplit.pages.dev \
//     node scripts/x402-agent-demo.js          the hosted demo
//
// An agent creates a deal and gets HTTP 402 with a PAYMENT-REQUIRED
// header. Each buyer agent decodes it, checks their exact share,
// signs the one deal envelope, and approves with a PAYMENT-SIGNATURE
// header. The first approval answers 402 again with only the
// remaining buyer. The last one settles the atomic transaction and
// answers 200 with a PAYMENT-RESPONSE header. Balances are read back
// from Horizon, and the run is recorded in docs/x402-agent-result.json.
// Throwaway keys only, nothing here is a real wallet.
const fs = require('fs');
const path = require('path');
const { createServer } = require('../server');
const {
  PASSPHRASE, Keypair, TransactionBuilder, fundTestnetAccount,
  loadAccountOrNull, balanceEntry,
} = require('../lib/stellar');
const x402 = require('../lib/x402');

function assert(cond, msg) {
  if (!cond) throw new Error('proof failed: ' + msg);
}
async function xlm(pub) {
  const a = await loadAccountOrNull(pub);
  return a ? balanceEntry(a, 'XLM').balance : '0';
}
function signXdr(xdr, kp) {
  const tx = TransactionBuilder.fromXDR(xdr, PASSPHRASE);
  tx.sign(kp);
  return tx.toXDR();
}
function approvalHeader(signedXdr, buyer) {
  return x402.encodeHeader({
    x402Version: 2,
    scheme: 'exact',
    network: 'stellar:testnet',
    accepted: { extra: { buyer } },
    payload: { signedXdr },
  });
}

async function main() {
  let app = null;
  let base = process.env.BASE_URL;
  if (!base) {
    app = createServer({ dataFile: null, createPerHour: 100 });
    await new Promise(r => app.listen(0, r));
    base = `http://127.0.0.1:${app.address().port}`;
  }
  base = base.replace(/\/$/, '');
  console.log('agent deal proof against', base);

  const merchant = Keypair.random();
  const buyers = [Keypair.random(), Keypair.random()];
  await Promise.all([merchant, ...buyers]
    .map(k => fundTestnetAccount(k.publicKey())));
  const merchantBefore = await xlm(merchant.publicKey());
  const shares = ['2', '3'];

  // 1. The agent creates the deal. Answer: 402, machine-readable.
  const createRes = await fetch(base + '/api/agent/deals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'x402 agent deal proof',
      merchant: merchant.publicKey(),
      buyers: buyers.map((b, i) => ({
        address: b.publicKey(), share: shares[i],
      })),
      asset: { code: 'XLM' },
      expirySeconds: 900,
    }),
  });
  const created = await createRes.json();
  assert(createRes.status === 402,
    'create answers 402, got ' + createRes.status);
  const required = x402.decodeHeader(
    createRes.headers.get('payment-required'), 'PAYMENT-REQUIRED');
  assert(required.x402Version === 2, 'x402Version 2');
  assert(required.accepts.length === 2, 'one accepts entry per buyer');
  for (const [i, accept] of required.accepts.entries()) {
    assert(accept.scheme === 'exact', 'scheme exact');
    assert(accept.network === 'stellar:testnet', 'network testnet');
    assert(accept.amount === String(BigInt(shares[i]) * 10000000n),
      'amount is the exact share in stroops');
    assert(accept.payTo === merchant.publicKey(), 'payTo is merchant');
    assert(accept.extra.buyer === buyers[i].publicKey(),
      'accepts entry names its buyer');
    assert(accept.extra.allBuyersMustApprove === true,
      'group rule is stated in the header');
  }
  const unsignedXdr = required.extensions.snapsplitGroup.unsignedXdr;
  assert(unsignedXdr, 'unsigned envelope rides in the extension');
  console.log('402 PAYMENT-REQUIRED ok: 2 buyers, 2 + 3 XLM, deal',
    created.id);

  // 2. Buyer 1 approves. Still 402, only buyer 2 remains.
  let agentPath = created.agentPath;
  const approve = async (kp) => {
    const res = await fetch(base + agentPath + '/approve', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'PAYMENT-SIGNATURE': approvalHeader(
          signXdr(unsignedXdr, kp), kp.publicKey()),
      },
      body: '{}',
    });
    const data = await res.json();
    if (data.agentPath) agentPath = data.agentPath;
    return { res, data };
  };
  const first = await approve(buyers[0]);
  assert(first.res.status === 402,
    'first approval still 402, got ' + first.res.status);
  const remaining = x402.decodeHeader(
    first.res.headers.get('payment-required'), 'PAYMENT-REQUIRED');
  assert(remaining.accepts.length === 1 &&
    remaining.accepts[0].extra.buyer === buyers[1].publicKey(),
    'only the unsigned buyer remains in accepts');
  assert(first.data.signedBy === buyers[0].publicKey(),
    'server names the approver it verified');
  console.log('buyer 1 approved, 402 again with 1 buyer left');

  // 3. Buyer 2 approves. The one transaction settles, 200 + receipt.
  const last = await approve(buyers[1]);
  assert(last.res.status === 200,
    'last approval settles with 200, got ' + last.res.status +
    ' ' + JSON.stringify(last.data).slice(0, 200));
  const receipt = x402.decodeHeader(
    last.res.headers.get('payment-response'), 'PAYMENT-RESPONSE');
  assert(receipt.success === true, 'receipt success');
  assert(receipt.network === 'stellar:testnet', 'receipt network');
  assert(receipt.transaction === last.data.resultHash,
    'receipt transaction is the settled hash');
  assert(last.data.status === 'settled', 'deal settled');

  // 4. Polling the resource after settlement answers 200 + receipt.
  const poll = await fetch(base + agentPath);
  assert(poll.status === 200, 'settled poll is 200');
  const pollReceipt = x402.decodeHeader(
    poll.headers.get('payment-response'), 'PAYMENT-RESPONSE');
  assert(pollReceipt.transaction === receipt.transaction,
    'poll receipt matches');

  const merchantAfter = await xlm(merchant.publicKey());
  const gained = Number(merchantAfter) - Number(merchantBefore);
  assert(Math.abs(gained - 5) < 0.0000001,
    'merchant gained exactly 5 XLM, gained ' + gained);
  console.log('settled', receipt.transaction);
  console.log('merchant', merchantBefore, '->', merchantAfter, 'XLM');

  const result = {
    runAt: new Date().toISOString(),
    base,
    network: 'stellar:testnet',
    dealId: created.id,
    merchant: merchant.publicKey(),
    buyers: buyers.map((b, i) => ({
      address: b.publicKey(), share: shares[i],
    })),
    createStatus: 402,
    accepts: required.accepts.map(a => ({
      scheme: a.scheme, network: a.network, amount: a.amount,
      asset: a.asset, payTo: a.payTo, buyer: a.extra.buyer,
    })),
    firstApprovalStatus: 402,
    remainingAfterFirst: remaining.accepts.map(a => a.extra.buyer),
    settleStatus: 200,
    transaction: receipt.transaction,
    explorerUrl: last.data.explorerUrl,
    merchantBefore, merchantAfter,
  };
  const out = path.join(__dirname, '..', 'docs', 'x402-agent-result.json');
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  console.log('recorded in docs/x402-agent-result.json');
  if (app) app.close();
}

main().catch(e => { console.error(e.message); process.exit(1); });
