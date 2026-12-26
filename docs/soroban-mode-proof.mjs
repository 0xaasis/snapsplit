// Proof for the wired Soroban mode: prepare through the real HTTP API,
// sign each buyer's auth entry with a throwaway key (wallet signing is
// the same entry through signAuthEntry), submit through the API, and
// check balances on Horizon. Testnet only, fresh accounts every run.
// Run: node docs/soroban-mode-proof.mjs
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { Keypair, Horizon } = require('@stellar/stellar-sdk');
const { createServer } = require('../server.js');
const { fundTestnetAccount } = require('../lib/stellar.js');
const settle = require('../lib/sorobanSettle.js');

const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
async function xlm(addr) {
  const a = await horizon.loadAccount(addr);
  return a.balances.find(b => b.asset_type === 'native').balance;
}

const server = createServer({ dataFile: null });
await new Promise(r => server.listen(0, r));
const base = 'http://127.0.0.1:' + server.address().port;
try {
  const merchant = Keypair.random();
  const buyers = [Keypair.random(), Keypair.random()];
  for (const k of [merchant, ...buyers]) await fundTestnetAccount(k.publicKey());
  const before = {
    merchant: await xlm(merchant.publicKey()),
    buyers: await Promise.all(buyers.map(b => xlm(b.publicKey()))),
  };
  const prepRes = await fetch(base + '/api/soroban/prepare', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      merchant: merchant.publicKey(),
      asset: { code: 'XLM' },
      buyers: buyers.map((b, i) => ({ address: b.publicKey(), share: String(5 + i * 5) })),
    }),
  });
  const prep = await prepRes.json();
  if (!prepRes.ok) throw new Error('prepare failed: ' + JSON.stringify(prep));
  console.log('prepared deal', prep.dealId, 'expires ledger', prep.expiresLedger);

  const signedEntries = [];
  for (const b of buyers) {
    const entry = settle.authEntryFromXdr(prep.entries[b.publicKey()]);
    const signed = await settle.signAuthEntryWithKeypair(entry, b, prep.expiresLedger);
    signedEntries.push(settle.authEntryToXdr(signed));
  }
  const subRes = await fetch(base + '/api/soroban/submit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: prep.ticket, signedEntries }),
  });
  const sub = await subRes.json();
  if (!subRes.ok) throw new Error('submit failed: ' + JSON.stringify(sub));
  const after = {
    merchant: await xlm(merchant.publicKey()),
    buyers: await Promise.all(buyers.map(b => xlm(b.publicKey()))),
  };
  console.log(JSON.stringify({ before, after, ...sub }, null, 2));
  if (sub.status !== 'SUCCESS') throw new Error('settle did not succeed');
  if (Number(after.merchant) - Number(before.merchant) !== 15) {
    throw new Error('merchant did not gain exactly 15 XLM');
  }
  console.log('SOROBAN MODE PROOF OK', sub.hash);
} finally {
  server.close();
}
