// Relayer fee proof, both modes, fresh testnet accounts, real API.
//
// Claim under test, and nothing wider: a buyer pays exactly their
// share and no network fee. The coordinator (relayer) pays the whole
// fee. Classic is the default flow; Soroban is the second mode.
//
// Classic: coordinator is the inner transaction source and the
// fee-bump fee source. The fee-bump wrap alone is NOT what makes
// buyers fee-free, it only allows fee escalation without a re-sign.
// Soroban: coordinator is the transaction source, buyers only sign
// auth entries for their own share.
//
// Every number below is read back from Horizon after settlement and
// asserted in stroops. If a buyer balance drops by share + fee, this
// script fails loudly instead of writing a nice story.
//
// Run: node scripts/relayer-fee-proof.js
// Writes docs/relayer-fee-proof.json.
const fs = require('fs');
const path = require('path');
const { createServer } = require('../server');
const {
  server, PASSPHRASE, Keypair, TransactionBuilder,
  fundTestnetAccount, loadAccountOrNull, balanceEntry, toStroops, fromStroops,
} = require('../lib/stellar');
const settle = require('../lib/sorobanSettle');

async function xlmStroops(pub) {
  const a = await loadAccountOrNull(pub);
  if (!a) throw new Error('account missing: ' + pub);
  return toStroops(balanceEntry(a, 'XLM').balance);
}
function check(label, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + ' - ' + detail);
  if (!ok) throw new Error('proof failed: ' + label + ' - ' + detail);
}
const xlm = (s) => { const v = BigInt(s); return v < 0n ? '-' + fromStroops(-v) : fromStroops(v); };

async function main() {
  const coordinator = Keypair.random();
  const classicMerchant = Keypair.random();
  const classicBuyers = [Keypair.random(), Keypair.random()];
  const sorobanMerchant = Keypair.random();
  const sorobanBuyers = [Keypair.random(), Keypair.random()];
  await Promise.all([coordinator, classicMerchant, ...classicBuyers,
    sorobanMerchant, ...sorobanBuyers]
    .map(k => fundTestnetAccount(k.publicKey())));

  const app = createServer({
    coordinatorPool: [coordinator.secret()], dataFile: null,
    createPerHour: 100, signPerMinute: 100, submitPerMinute: 100,
  });
  await new Promise(r => app.listen(0, r));
  const base = `http://127.0.0.1:${app.address().port}`;
  async function api(p, body) {
    const res = await fetch(base + p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(p + ' -> ' + res.status + ' ' + JSON.stringify(data));
    }
    return data;
  }

  try {
    // ---- Classic (default): shares 3 + 4 XLM ----
    const deal = await api('/api/deals', {
      title: 'Relayer fee proof, classic',
      merchant: classicMerchant.publicKey(),
      buyers: classicBuyers.map((b, i) => ({
        address: b.publicKey(), share: String(i + 3) })),
      asset: { code: 'XLM' }, expirySeconds: 900,
    });
    const token = deal.dealPath.split('t=')[1];
    check('classic fee fields', deal.buyerNetworkFee === '0' &&
      deal.networkFeePayer === coordinator.publicKey(),
      `buyerNetworkFee ${deal.buyerNetworkFee}, payer ${deal.networkFeePayer}`);
    const cBefore = {
      coordinator: await xlmStroops(coordinator.publicKey()),
      merchant: await xlmStroops(classicMerchant.publicKey()),
      buyers: await Promise.all(classicBuyers.map(b => xlmStroops(b.publicKey()))),
    };
    let view = deal;
    for (const b of classicBuyers) {
      const tx = TransactionBuilder.fromXDR(deal.unsignedXdr, PASSPHRASE);
      tx.sign(b);
      view = await api(`/api/deals/${token}/sign`, { signedXdr: tx.toXDR() });
    }
    check('classic settled', view.status === 'settled' && view.feeSponsored === true,
      `${view.status} ${view.resultHash}`);
    const cTx = await server.transactions().transaction(view.resultHash).call();
    const outer = TransactionBuilder.fromXDR(view.envelopeXdr, PASSPHRASE);
    const cAfter = {
      coordinator: await xlmStroops(coordinator.publicKey()),
      merchant: await xlmStroops(classicMerchant.publicKey()),
      buyers: await Promise.all(classicBuyers.map(b => xlmStroops(b.publicKey()))),
    };
    const cFee = BigInt(cTx.fee_charged);
    check('classic fee account is coordinator',
      cTx.fee_account === coordinator.publicKey() &&
      outer.feeSource === coordinator.publicKey() &&
      outer.innerTransaction.source === coordinator.publicKey(),
      `fee_account ${cTx.fee_account}, fee_charged ${cFee} stroops (${xlm(cFee)} XLM)`);
    classicBuyers.forEach((b, i) => {
      const delta = cAfter.buyers[i] - cBefore.buyers[i];
      check(`classic buyer ${i + 1} paid share only`,
        delta === -BigInt(i + 3) * 10000000n,
        `${xlm(cBefore.buyers[i])} -> ${xlm(cAfter.buyers[i])} XLM, delta ${xlm(delta)}, share ${i + 3}, fee part 0`);
    });
    check('classic merchant +7, coordinator -fee exactly',
      cAfter.merchant - cBefore.merchant === 70000000n &&
      cAfter.coordinator - cBefore.coordinator === -cFee,
      `merchant ${xlm(cBefore.merchant)} -> ${xlm(cAfter.merchant)}, ` +
      `coordinator ${xlm(cBefore.coordinator)} -> ${xlm(cAfter.coordinator)}`);

    // ---- Soroban (second mode): shares 3 + 4 XLM ----
    const prep = await api('/api/soroban/prepare', {
      merchant: sorobanMerchant.publicKey(), asset: { code: 'XLM' },
      buyers: sorobanBuyers.map((b, i) => ({
        address: b.publicKey(), share: String(i + 3) })),
    });
    check('soroban fee fields', prep.buyerNetworkFee === '0' &&
      typeof prep.networkFeePayer === 'string' &&
      prep.networkFeePayer !== sorobanMerchant.publicKey() &&
      !sorobanBuyers.some(b => b.publicKey() === prep.networkFeePayer),
      `buyerNetworkFee ${prep.buyerNetworkFee}, payer ${prep.networkFeePayer}`);
    const sBefore = {
      coordinator: await xlmStroops(prep.networkFeePayer),
      merchant: await xlmStroops(sorobanMerchant.publicKey()),
      buyers: await Promise.all(sorobanBuyers.map(b => xlmStroops(b.publicKey()))),
    };
    const signedEntries = [];
    for (const b of sorobanBuyers) {
      const entry = settle.authEntryFromXdr(prep.entries[b.publicKey()]);
      signedEntries.push(settle.authEntryToXdr(
        await settle.signAuthEntryWithKeypair(entry, b, prep.expiresLedger)));
    }
    const sub = await api('/api/soroban/submit',
      { ticket: prep.ticket, signedEntries });
    check('soroban settled', sub.status === 'SUCCESS' &&
      sub.networkFeePayer === prep.networkFeePayer && sub.buyerNetworkFee === '0',
      `${sub.status} ${sub.hash}`);
    const sTx = await server.transactions().transaction(sub.hash).call();
    const sAfter = {
      coordinator: await xlmStroops(prep.networkFeePayer),
      merchant: await xlmStroops(sorobanMerchant.publicKey()),
      buyers: await Promise.all(sorobanBuyers.map(b => xlmStroops(b.publicKey()))),
    };
    const sFee = BigInt(sTx.fee_charged);
    check('soroban tx source is coordinator',
      sTx.source_account === prep.networkFeePayer,
      `source ${sTx.source_account}, fee_charged ${sFee} stroops (${xlm(sFee)} XLM)`);
    sorobanBuyers.forEach((b, i) => {
      const delta = sAfter.buyers[i] - sBefore.buyers[i];
      check(`soroban buyer ${i + 1} paid share only`,
        delta === -BigInt(i + 3) * 10000000n,
        `${xlm(sBefore.buyers[i])} -> ${xlm(sAfter.buyers[i])} XLM, delta ${xlm(delta)}, share ${i + 3}, fee part 0`);
    });
    check('soroban merchant +7, coordinator -fee exactly',
      sAfter.merchant - sBefore.merchant === 70000000n &&
      sAfter.coordinator - sBefore.coordinator === -sFee,
      `merchant ${xlm(sBefore.merchant)} -> ${xlm(sAfter.merchant)}, ` +
      `coordinator ${xlm(sBefore.coordinator)} -> ${xlm(sAfter.coordinator)}`);

    const row = (before, after) => ({
      beforeXlm: xlm(before), afterXlm: xlm(after),
      deltaXlm: xlm(after - before),
    });
    const proof = {
      runAt: new Date().toISOString(),
      network: 'stellar-testnet',
      claim: 'Buyer pays exactly their share, network fee 0 for buyers. ' +
        'Coordinator (relayer) pays the whole fee. Classic is the default; ' +
        'the fee-bump wrap alone does not make buyers fee-free, the ' +
        'coordinator as transaction source does. On a failed submit the ' +
        'coordinator fee is still charged.',
      classic: {
        hash: view.resultHash,
        explorerUrl: 'https://stellar.expert/explorer/testnet/tx/' + view.resultHash,
        feeChargedStroops: cFee.toString(), feeChargedXlm: xlm(cFee),
        feeAccount: cTx.fee_account,
        coordinator: { address: coordinator.publicKey(), ...row(cBefore.coordinator, cAfter.coordinator) },
        merchant: { address: classicMerchant.publicKey(), ...row(cBefore.merchant, cAfter.merchant) },
        buyers: classicBuyers.map((b, i) => ({
          address: b.publicKey(), shareXlm: String(i + 3),
          ...row(cBefore.buyers[i], cAfter.buyers[i]), feePaidXlm: '0' })),
      },
      soroban: {
        hash: sub.hash,
        explorerUrl: 'https://stellar.expert/explorer/testnet/tx/' + sub.hash,
        contractId: prep.contractId,
        feeChargedStroops: sFee.toString(), feeChargedXlm: xlm(sFee),
        txSource: sTx.source_account,
        coordinator: { address: prep.networkFeePayer, ...row(sBefore.coordinator, sAfter.coordinator) },
        merchant: { address: sorobanMerchant.publicKey(), ...row(sBefore.merchant, sAfter.merchant) },
        buyers: sorobanBuyers.map((b, i) => ({
          address: b.publicKey(), shareXlm: String(i + 3),
          ...row(sBefore.buyers[i], sAfter.buyers[i]), feePaidXlm: '0' })),
      },
    };
    fs.writeFileSync(path.join(__dirname, '..', 'docs', 'relayer-fee-proof.json'),
      JSON.stringify(proof, null, 2) + '\n');
    console.log('\nwrote docs/relayer-fee-proof.json');
    console.log('classic', proof.classic.hash, 'fee', proof.classic.feeChargedXlm, 'XLM by coordinator');
    console.log('soroban', proof.soroban.hash, 'fee', proof.soroban.feeChargedXlm, 'XLM by coordinator');
  } finally {
    app.close();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
