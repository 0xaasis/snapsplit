// Group-bind proof on testnet, fresh accounts every run:
// 1. Prepare a 3-buyer Soroban deal through lib/sorobanMode and sign
//    every entry. Each entry must carry the full-group hash, count 3
//    and the total.
// 2. Attack: submit a subset call (buyers 1+2 only) carrying their
//    full-group signed entries. It must FAIL on chain, move no buyer
//    or merchant balance, and not burn the deal_id.
// 3. Submit the real full-group settle with the same signatures. It
//    must succeed, merchant gains the exact total.
// Run: node scripts/soroban-group-proof.js
const crypto = require('crypto');
const { Keypair, Horizon, Asset } = require('@stellar/stellar-sdk');
const { PASSPHRASE, fundTestnetAccount } = require('../lib/stellar');
const settle = require('../lib/sorobanSettle');
const { prepareSorobanDeal, submitSorobanDeal, CONTRACT_ID } =
  require('../lib/sorobanMode');

const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
async function xlm(addr) {
  const a = await horizon.loadAccount(addr);
  return a.balances.find(b => b.asset_type === 'native').balance;
}
const SECRET = crypto.randomBytes(32).toString('hex');

async function main() {
  const merchant = Keypair.random();
  const buyers = [Keypair.random(), Keypair.random(), Keypair.random()];
  const subsetCoordinator = Keypair.random();
  for (const k of [merchant, ...buyers, subsetCoordinator]) {
    await fundTestnetAccount(k.publicKey());
  }
  const shares = ['1', '2', '3'];
  const prep = await prepareSorobanDeal({
    merchant: merchant.publicKey(),
    asset: { code: 'XLM' },
    buyers: buyers.map((b, i) => ({ address: b.publicKey(), share: shares[i] })),
    classicDealId: crypto.randomBytes(16).toString('hex'),
  }, SECRET);
  console.log('contract', CONTRACT_ID);
  console.log('dealId', prep.dealId, 'groupHash', prep.groupHash,
    'buyerCount', prep.buyerCount, 'totalStroops', prep.totalStroops);

  const signed = [];
  for (const b of buyers) {
    const entry = settle.authEntryFromXdr(prep.entries[b.publicKey()]);
    const args = settle.entryAuthArgs(entry);
    if (args.length !== 8) throw new Error('auth args length ' + args.length);
    if (Buffer.from(args[4]).toString('hex') !== prep.groupHash) {
      throw new Error('entry group hash does not match prepare groupHash');
    }
    if (Number(args[5]) !== 3 || BigInt(args[6]) !== 60000000n) {
      throw new Error('entry count/total mismatch');
    }
    signed.push(await settle.signAuthEntryWithKeypair(
      entry, b, prep.expiresLedger));
  }
  // JS groupHash must equal the contract's own group_hash().
  const token = Asset.native().contractId(PASSPHRASE);
  const amounts = shares.map(s => String(BigInt(s) * 10000000n));
  const jsHash = settle.groupHash(buyers.map(b => b.publicKey()), amounts);
  if (jsHash !== prep.groupHash) throw new Error('JS groupHash mismatch');
  // And the contract's own group_hash() must agree byte for byte.
  const { Contract, TransactionBuilder, Address, nativeToScVal, xdr: sxdr,
    rpc: srpc, scValToNative } = require('@stellar/stellar-sdk');
  const ghAccount = await settle.rpcServer.getAccount(subsetCoordinator.publicKey());
  const ghTx = new TransactionBuilder(ghAccount, {
    fee: '1000', networkPassphrase: PASSPHRASE,
  }).addOperation(new Contract(CONTRACT_ID).call('group_hash',
    sxdr.ScVal.scvVec(buyers.map(b => Address.fromString(b.publicKey()).toScVal())),
    sxdr.ScVal.scvVec(amounts.map(a => nativeToScVal(BigInt(a), { type: 'i128' })))))
    .setTimeout(60).build();
  const ghSim = await settle.rpcServer.simulateTransaction(ghTx);
  if (!srpc.Api.isSimulationSuccess(ghSim)) throw new Error('group_hash sim failed');
  const contractHash = Buffer.from(scValToNative(ghSim.result.retval)).toString('hex');
  if (contractHash !== jsHash) throw new Error('contract group_hash != JS groupHash');
  console.log('contract group_hash matches JS', contractHash);

  const before = {
    merchant: await xlm(merchant.publicKey()),
    buyers: await Promise.all(buyers.map(b => xlm(b.publicKey()))),
  };

  // Subset attack, submitted for real so the failure is on chain.
  const subsetParams = {
    contractId: CONTRACT_ID,
    dealId: prep.dealId,
    merchant: merchant.publicKey(),
    token,
    buyers: buyers.slice(0, 2).map(b => b.publicKey()),
    amounts: amounts.slice(0, 2),
    expiresLedger: prep.expiresLedger,
    source: subsetCoordinator.publicKey(),
  };
  const subsetTx = await settle.buildSettleTx(subsetParams);
  const subsetSim = await settle.simulateSettle(subsetTx);
  const subsetSignedTx = settle.assembleSignedSettle(
    subsetTx, subsetSim.sim, signed.slice(0, 2), subsetCoordinator);
  const subset = await settle.submitSettle(subsetSignedTx);
  const mid = {
    merchant: await xlm(merchant.publicKey()),
    buyers: await Promise.all(buyers.map(b => xlm(b.publicKey()))),
  };
  const settledAfterSubset = await settle.isSettled(
    CONTRACT_ID, prep.dealId, subsetCoordinator.publicKey());
  console.log('subset attack', JSON.stringify({
    status: subset.status, hash: subset.hash,
    balancesUnchanged: JSON.stringify(before) === JSON.stringify(mid),
    isSettled: settledAfterSubset,
  }));
  if (subset.status !== 'FAILED') throw new Error('subset call did not fail');
  if (JSON.stringify(before) !== JSON.stringify(mid)) {
    throw new Error('subset call moved a balance');
  }
  if (settledAfterSubset) throw new Error('subset call burned the deal_id');

  // Full group, same signatures, same deal_id.
  const full = await submitSorobanDeal({
    ticket: prep.ticket,
    signedEntries: signed.map(e => settle.authEntryToXdr(e)),
  }, SECRET);
  const after = {
    merchant: await xlm(merchant.publicKey()),
    buyers: await Promise.all(buyers.map(b => xlm(b.publicKey()))),
  };
  console.log('full settle', JSON.stringify({
    status: full.status, hash: full.hash, before, after,
  }, null, 2));
  if (full.status !== 'SUCCESS') throw new Error('full settle failed');
  if (Number(after.merchant) - Number(before.merchant) !== 6) {
    throw new Error('merchant did not gain exactly 6 XLM');
  }
  console.log('GROUP BIND PROOF OK subset', subset.hash, 'full', full.hash);
}

main().catch(e => { console.error(e.message); process.exit(1); });
