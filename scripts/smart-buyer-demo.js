// Smart wallet (C address) buyer demo, testnet only.
//
// What this proves, and what it does not:
// - It verifies the on-chain proof where 2 normal buyers and 1 smart
//   wallet buyer paid one merchant 50 XLM in a single settle call.
//   That smart wallet was signed with a simulated passkey: a
//   passkey-format key made on a computer, not a real phone or
//   browser passkey. Do not call it a real passkey.
// - It then prepares a fresh deal through the real API with that same
//   smart wallet as a buyer, signs the normal buyers' entries, and
//   shows submit is refused while the smart wallet entry is missing.
//   We do not hold the smart wallet's key, so this script cannot
//   settle that fresh deal, and it does not pretend to.
//
// Run: node scripts/smart-buyer-demo.js
const { Keypair } = require('@stellar/stellar-sdk');
const { createServer } = require('../server');
const { fundTestnetAccount } = require('../lib/stellar');
const settle = require('../lib/sorobanSettle');

const PROOF_TX = 'e0c89ac97b2a047793bfdee58c090f288684dfcfa3acfb3481f17bb7e90c5bee';
const SMART_WALLET = 'CAB634LCQX7YUD4N366YBQWXZX4YSIE42OPZOIMRL5UHC3HTDFJGPXVM';

async function verifyProof() {
  const res = await fetch(
    `https://horizon-testnet.stellar.org/transactions/${PROOF_TX}/operations?limit=10`);
  if (!res.ok) throw new Error('horizon lookup failed: ' + res.status);
  const ops = (await res.json())._embedded.records;
  const op = ops.find(o => o.type === 'invoke_host_function');
  if (!op || !op.transaction_successful) throw new Error('proof tx is not a successful invoke');
  const moves = op.asset_balance_changes.filter(c => c.type === 'transfer');
  const total = moves.reduce((a, c) => a + Number(c.amount), 0);
  const smart = moves.find(c => c.from === SMART_WALLET);
  console.log('proof tx', PROOF_TX);
  for (const c of moves) console.log(' ', c.from, '->', c.to, c.amount, 'XLM');
  if (!smart) throw new Error('smart wallet did not pay in the proof tx');
  if (moves.length !== 3 || total !== 50) {
    throw new Error(`expected 3 buyers paying 50 XLM total, got ${moves.length} moves, ${total}`);
  }
  console.log('proof verified: 3 buyers, smart wallet paid', smart.amount,
    'XLM, merchant got 50 XLM in one call (simulated passkey, not a real device)');
}

async function freshDeal() {
  const merchant = Keypair.random();
  const buyers = [Keypair.random(), Keypair.random()];
  for (const k of [merchant, ...buyers]) await fundTestnetAccount(k.publicKey());
  const app = createServer({ dataFile: null });
  await new Promise(r => app.listen(0, r));
  const base = 'http://127.0.0.1:' + app.address().port;
  const post = async (path, body) => {
    const res = await fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    const prep = await post('/api/soroban/prepare', {
      merchant: merchant.publicKey(), asset: { code: 'XLM' },
      buyers: [
        { address: buyers[0].publicKey(), share: '1' },
        { address: SMART_WALLET, share: '1' },
        { address: buyers[1].publicKey(), share: '1' },
      ],
    });
    if (prep.status !== 200) throw new Error('prepare failed: ' + JSON.stringify(prep.data));
    console.log('fresh deal prepared with smart wallet buyer, deal', prep.data.dealId);
    const signed = [];
    for (const b of buyers) {
      const entry = settle.authEntryFromXdr(prep.data.entries[b.publicKey()]);
      signed.push(settle.authEntryToXdr(
        await settle.signAuthEntryWithKeypair(entry, b, prep.data.expiresLedger)));
    }
    const missing = await post('/api/soroban/submit',
      { ticket: prep.data.ticket, signedEntries: signed });
    console.log('submit without smart wallet signature:', missing.status, missing.data.error);
    if (missing.status !== 409) throw new Error('missing smart signature was not refused');
    console.log('SMART BUYER DEMO OK: C buyer accepted in prepare, ' +
      'settle refused until the smart wallet signs its own entry');
  } finally {
    app.close();
  }
}

verifyProof().then(freshDeal).catch(e => {
  console.error('SMART BUYER DEMO FAILED:', e.message);
  process.exit(1);
});
