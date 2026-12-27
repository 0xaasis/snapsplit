// Soroban settlement mode for SnapSplit (added next to the classic flow).
//
// One contract call, settle(deal_id, merchant, token, buyers, amounts,
// expires_ledger), moves every buyer's share straight from that buyer to
// the merchant. Each buyer signs ONE Soroban authorization entry that
// covers their own share of one deal and the whole group they agreed
// to settle with, as a hash of every (buyer, amount) pair plus the
// buyer count and total, computed by the contract from the call:
//   require_auth_for_args(deal_id, merchant, token, amount,
//                         group_hash, buyer_count, total, expires_ledger)
// A subset, swapped or re-priced call produces a different hash,
// count or total, so a relayer cannot settle part of the group with
// full-group signatures. groupHash() below builds the same hash in
// JS so a signed entry can be checked before submit.
// plus the token transfer of that amount from them to the merchant.
// If any buyer has not signed, is short, or the deal expired, the whole
// call reverts and nobody pays. The contract never holds funds.
//
// Flow:
//   1. buildSettleTx        coordinator builds the invocation
//   2. simulateSettle       simulation returns one auth entry per buyer
//   3. each buyer reviews and signs their entry (wallet signAuthEntry)
//   4. simulateEnforced     re-simulate with signed entries in enforce
//                           mode (smart wallet buyers need this: their
//                           __check_auth reads signer storage that the
//                           recording simulation never touched, so a
//                           footprint from recording alone fails on chain)
//   5. assembleSignedSettle puts the signed entries in, coordinator signs
//   6. submitSettle         send and wait for the result
//
// Testnet only, same as lib/stellar.js. The RPC URL is fixed in code.
const crypto = require('crypto');
const {
  rpc, Contract, TransactionBuilder, Operation, Networks, Address,
  authorizeEntry, nativeToScVal, scValToNative, xdr, Keypair,
} = require('@stellar/stellar-sdk');

const SOROBAN_RPC_URL = 'https://soroban-testnet.stellar.org';
const PASSPHRASE = Networks.TESTNET;
const MAX_BUYERS = 19; // same cap as the classic flow
const BASE_FEE = '1000';

const rpcServer = new rpc.Server(SOROBAN_RPC_URL);

class SettleError extends Error {
  constructor(message) { super(message); this.name = 'SettleError'; }
}

// deal_id: 32 bytes as a 64-char hex string, a Buffer, or a Uint8Array.
function dealIdBytes(dealId) {
  let buf;
  if (typeof dealId === 'string') {
    if (!/^[0-9a-fA-F]{64}$/.test(dealId)) throw new SettleError('deal_id must be 64 hex chars');
    buf = Buffer.from(dealId, 'hex');
  } else if (dealId instanceof Uint8Array) {
    buf = Buffer.from(dealId);
  } else {
    throw new SettleError('deal_id must be hex or bytes');
  }
  if (buf.length !== 32) throw new SettleError('deal_id must be 32 bytes');
  return buf;
}

function checkAddress(a, what) {
  if (typeof a !== 'string' || !(a.startsWith('G') || a.startsWith('C'))) {
    throw new SettleError(what + ' must be a G or C address');
  }
  try { Address.fromString(a); } catch { throw new SettleError(what + ' is not a valid address'); }
}

// amounts are stroops (i128), as bigint, integer string, or integer number.
function stroops(v, i) {
  let n;
  try { n = BigInt(v); } catch { throw new SettleError('amount ' + i + ' is not an integer'); }
  if (n <= 0n) throw new SettleError('amount ' + i + ' must be positive');
  if (n > (1n << 127n) - 1n) throw new SettleError('amount ' + i + ' is too large');
  return n;
}

function validateDeal(p) {
  dealIdBytes(p.dealId);
  checkAddress(p.merchant, 'merchant');
  checkAddress(p.token, 'token');
  if (!Array.isArray(p.buyers) || !Array.isArray(p.amounts)) throw new SettleError('buyers and amounts must be arrays');
  if (p.buyers.length !== p.amounts.length) throw new SettleError('buyers and amounts differ in length');
  if (p.buyers.length < 2 || p.buyers.length > MAX_BUYERS) throw new SettleError('a deal needs 2 to ' + MAX_BUYERS + ' buyers');
  const seen = new Set();
  p.buyers.forEach((b, i) => {
    checkAddress(b, 'buyer ' + i);
    if (seen.has(b)) throw new SettleError('duplicate buyer ' + b);
    seen.add(b);
  });
  p.amounts.forEach(stroops);
  if (!Number.isInteger(p.expiresLedger) || p.expiresLedger <= 0 || p.expiresLedger > 0xffffffff) {
    throw new SettleError('expires_ledger must be a positive u32');
  }
  // Relayer rule: the transaction source pays the whole network +
  // resource fee, so the source must be a separate coordinator. If a
  // buyer (or the merchant) were the source, that buyer would pay the
  // fee and the buyer-fee-is-0 claim would be false. Refuse it here.
  if (p.source !== undefined) {
    checkAddress(p.source, 'coordinator');
    if (p.source === p.merchant || p.buyers.includes(p.source)) {
      throw new SettleError(
        'coordinator must be separate from merchant and buyers: ' +
        'the coordinator pays the network fee, buyers pay only their share');
    }
  }
}

// The group hash the contract binds into every buyer's auth args:
// sha256("snapsplit-group-v1" || count u32 BE || per buyer in order:
// address ScVal XDR || amount i128 BE). Identical preimage to
// compute_group_hash in contracts/snapsplit-settle/src/lib.rs.
function groupHash(buyers, amounts) {
  const count = Buffer.alloc(4);
  count.writeUInt32BE(buyers.length);
  const parts = [Buffer.from('snapsplit-group-v1', 'utf8'), count];
  buyers.forEach((b, i) => {
    parts.push(Address.fromString(b).toScVal().toXDR());
    let v = stroops(amounts[i], i);
    const amt = Buffer.alloc(16);
    for (let k = 15; k >= 0; k--) { amt[k] = Number(v & 0xffn); v >>= 8n; }
    parts.push(amt);
  });
  return crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex');
}

// What one buyer's auth entry must approve, in order. Used to check a
// signed entry before submit and to show the buyer what they sign.
function expectedAuthArgs(p, amount) {
  return {
    dealId: dealIdBytes(p.dealId).toString('hex'),
    merchant: p.merchant,
    token: p.token,
    amount: stroops(amount, 0).toString(),
    groupHash: groupHash(p.buyers, p.amounts),
    buyerCount: p.buyers.length,
    total: p.amounts.reduce((a, v, i) => a + stroops(v, i), 0n).toString(),
    expiresLedger: p.expiresLedger,
  };
}

// RPC simulation errors are long diagnostic dumps. Never hand them to
// API callers raw: map the known contract errors and auth/balance
// failures to plain words, everything else to one generic line.
const CONTRACT_ERRORS = {
  1: 'buyer and amount lists differ in length',
  2: 'a deal needs 2 to 19 buyers',
  3: 'every share must be positive',
  4: 'duplicate buyer in the group',
  5: 'this deal expired',
  6: 'this deal already settled',
  7: 'the total is too large',
};
function safeSimError(raw) {
  const text = String(raw || '');
  const m = text.match(/Error\(Contract, #(\d+)\)/);
  if (m && CONTRACT_ERRORS[m[1]]) return CONTRACT_ERRORS[m[1]];
  if (/insufficient balance|balance is not sufficient|underfunded/i.test(text)) {
    return 'a buyer balance or trustline cannot cover their share';
  }
  if (/auth|signature|require_auth/i.test(text)) {
    return 'a buyer signature does not approve this exact group deal';
  }
  return 'the network simulation refused this call';
}

function settleArgs(p) {
  return [
    xdr.ScVal.scvBytes(dealIdBytes(p.dealId)),
    Address.fromString(p.merchant).toScVal(),
    Address.fromString(p.token).toScVal(),
    xdr.ScVal.scvVec(p.buyers.map((b) => Address.fromString(b).toScVal())),
    xdr.ScVal.scvVec(p.amounts.map((a, i) => nativeToScVal(stroops(a, i), { type: 'i128' }))),
    nativeToScVal(p.expiresLedger, { type: 'u32' }),
  ];
}

// Step 1. Build the unsigned invocation. source is the coordinator account
// (it only pays the network fee; it does not need to be a buyer).
async function buildSettleTx(params, server = rpcServer) {
  validateDeal(params);
  const source = await server.getAccount(params.source);
  const contract = new Contract(params.contractId);
  return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(contract.call('settle', ...settleArgs(params)))
    .setTimeout(180)
    .build();
}

// Which address must sign this entry (null for source-account credentials,
// which the transaction signature already covers).
function entryAddress(entry) {
  const creds = entry.credentials;
  const t = creds.type;
  if (t === 'sorobanCredentialsSourceAccount') return null;
  if (t === 'sorobanCredentialsAddress') return Address.fromScAddress(creds.address.address).toString();
  if (t === 'sorobanCredentialsAddressV2') return Address.fromScAddress(creds.addressV2.address).toString();
  if (t === 'sorobanCredentialsAddressWithDelegates') {
    return Address.fromScAddress(creds.addressWithDelegates.addressCredentials.address).toString();
  }
  return null;
}

// The arguments the buyer is approving: [deal_id, merchant, token,
// amount, group_hash, buyer_count, total, expires_ledger].
function entryAuthArgs(entry) {
  const root = entry.rootInvocation;
  const fn = root.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') return null;
  return fn.contractFn.args.map((a) => scValToNative(a));
}

// Step 2. Simulate in recording mode. Returns the auth entries, one per
// buyer, plus the simulation (needed later for fees and footprint).
// Throws if the call would fail (expired, replay, short balance, bad input),
// so a deal that cannot settle is caught before anyone signs.
async function simulateSettle(tx, server = rpcServer) {
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) {
    throw new SettleError('simulation failed: ' + safeSimError(sim.error));
  }
  if (rpc.Api.isSimulationRestore && rpc.Api.isSimulationRestore(sim)) {
    throw new SettleError('ledger entries need restoring before this deal can settle');
  }
  const entries = sim.result ? sim.result.auth : [];
  const byBuyer = {};
  for (const e of entries) {
    const who = entryAddress(e);
    if (who) byBuyer[who] = e;
  }
  return { sim, entries, byBuyer, latestLedger: sim.latestLedger };
}

// Step 4. Re-simulate in enforce mode with the signed entries attached.
// Recording mode (simulateSettle) never runs a smart wallet's
// __check_auth, so its footprint misses the wallet's signer storage.
// Enforce mode runs the real authorization checks, which both proves
// every signature (a wrong passkey signature fails here, before any
// fee is spent) and returns the footprint the submit actually needs.
// Returns the raw simulation for assembleSignedSettle.
async function simulateEnforced(tx, signedEntries, server = rpcServer) {
  const invoke = tx.operations[0];
  if (!invoke || invoke.type !== 'invokeHostFunction') {
    throw new SettleError('not a settle transaction');
  }
  const withAuth = TransactionBuilder.cloneFrom(tx)
    .clearOperations()
    .addOperation(Operation.invokeHostFunction({
      source: invoke.source, func: invoke.func, auth: signedEntries,
    }))
    .build();
  const sim = await server.simulateTransaction(withAuth, undefined, 'enforce');
  if (!rpc.Api.isSimulationSuccess(sim)) {
    throw new SettleError('enforce simulation failed: ' + safeSimError(sim.error));
  }
  if (rpc.Api.isSimulationRestore && rpc.Api.isSimulationRestore(sim)) {
    throw new SettleError('ledger entries need restoring before this deal can settle');
  }
  return sim;
}

// What a buyer's wallet must sign, as base64 XDR. Pass this to the wallet's
// signAuthEntry. The buyer should be shown deal_id, merchant, token, their
// amount, group hash, buyer count, total and expires_ledger
// (entryAuthArgs) before they approve.
function authEntryToXdr(entry) {
  return entry.toXDR('base64');
}

// The entry as a wallet should receive it. Simulation now returns V2
// address credentials, and the Varial extension (5.54.0) cannot parse
// those: its signAuthEntry popup says "Invalid Authorization Entry".
// The same entry with plain V1 address credentials parses in the
// wallet and still settles on chain, same address, nonce and expiry.
// Only downgrade the unsigned entry handed to a wallet, never a
// signed one: the signature covers the credential shape.
function authEntryToWalletXdr(entry, expiresLedger) {
  const creds = entry.credentials;
  if (!creds || creds.type !== 'sorobanCredentialsAddressV2') {
    return authEntryToXdr(entry);
  }
  const a = creds.addressV2;
  return authEntryToXdr(new xdr.SorobanAuthorizationEntry({
    credentials: new xdr.SorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: a.address,
        nonce: a.nonce,
        signatureExpirationLedger: expiresLedger || a.signatureExpirationLedger,
        signature: a.signature,
      })),
    rootInvocation: entry.rootInvocation,
  }));
}

// What a wallet's signAuthEntry actually takes: the HashIdPreimage
// XDR, not the entry. Varial (and Freighter, SEP-43) parse the
// preimage, show the invocation, and return a base64 signature over
// its hash. Handing them the entry XDR fails in the popup with
// "Invalid Authorization Entry", proven with the real Varial
// extension on 27 Dec 2026. Plain sorobanAuthorization variant, to
// match the V1 credentials the signed entry carries.
function walletPreimageXdr(entry, expiresLedger) {
  const creds = entry.credentials;
  const addrCreds = creds.type === 'sorobanCredentialsAddress' ? creds.address
    : creds.type === 'sorobanCredentialsAddressV2' ? creds.addressV2 : null;
  if (!addrCreds) throw new SettleError('entry has no address credentials to sign');
  const { hash } = require('@stellar/stellar-sdk');
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(PASSPHRASE)),
      nonce: addrCreds.nonce,
      signatureExpirationLedger: expiresLedger,
      invocation: entry.rootInvocation,
    }));
  return preimage.toXDR('base64');
}

// Put a wallet signature (base64, from signAuthEntry on the preimage)
// into the buyer's entry. G account shape: a vec with one map of
// public_key + signature, same as authorizeEntry builds.
function applyWalletSignature(entry, address, signatureB64, expiresLedger) {
  const sig = Buffer.from(String(signatureB64 || ''), 'base64');
  if (sig.length !== 64) throw new SettleError('wallet signature is not 64 bytes');
  const creds = entry.credentials;
  const addrCreds = creds.type === 'sorobanCredentialsAddress' ? creds.address
    : creds.type === 'sorobanCredentialsAddressV2' ? creds.addressV2 : null;
  if (!addrCreds) throw new SettleError('entry has no address credentials');
  const signature = xdr.ScVal.scvVec([xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('public_key'),
      val: xdr.ScVal.scvBytes(Keypair.fromPublicKey(address).rawPublicKey()),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('signature'),
      val: xdr.ScVal.scvBytes(sig),
    }),
  ])]);
  return new xdr.SorobanAuthorizationEntry({
    credentials: new xdr.SorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: addrCreds.address,
        nonce: addrCreds.nonce,
        signatureExpirationLedger: expiresLedger,
        signature,
      })),
    rootInvocation: entry.rootInvocation,
  });
}

function authEntryFromXdr(b64) {
  return xdr.SorobanAuthorizationEntry.fromXDR(b64, 'base64');
}

// Step 3a. Sign one entry with a local Keypair. For scripts and tests only.
// Never ask a real buyer for their secret key.
async function signAuthEntryWithKeypair(entry, keypair, expiresLedger) {
  return authorizeEntry(entry, keypair, expiresLedger, PASSPHRASE);
}

// Step 3b. Sign one entry with a wallet callback.
// signAuthEntry(entryXdrBase64) must return the signed entry as base64 XDR,
// which is what Stellar Wallets Kit's signAuthEntry returns
// ({ signedAuthEntry }). WalletConnect-backed wallets (Varial mobile,
// LOBSTR) and the Varial extension expose signAuthEntry in kit v2.3.0+.
// UNTESTED with real wallets.
async function signAuthEntryWithWallet(entry, signAuthEntry) {
  const signed = await signAuthEntry(authEntryToXdr(entry));
  const b64 = typeof signed === 'string' ? signed : signed && signed.signedAuthEntry;
  if (!b64) throw new SettleError('wallet returned no signed auth entry');
  return authEntryFromXdr(b64);
}

// Check every buyer entry is present and signed before submitting.
function missingSignatures(entries, buyers) {
  const signed = new Set();
  for (const e of entries) {
    const who = entryAddress(e);
    if (!who) continue;
    const c = e.credentials;
    const addrCreds = c.type === 'sorobanCredentialsAddress' ? c.address
      : c.type === 'sorobanCredentialsAddressV2' ? c.addressV2 : null;
    if (addrCreds && addrCreds.signature.type !== 'scvVoid') signed.add(who);
    // Delegate credentials (smart wallets) are left for the network to check.
    if (c.type === 'sorobanCredentialsAddressWithDelegates') signed.add(who);
  }
  return buyers.filter((b) => !signed.has(b));
}

// Step 4. Put the signed entries into the transaction, apply simulation
// resources and fees, and have the coordinator sign the envelope.
// signedEntries: the signed auth entries, in any order.
function assembleSignedSettle(tx, sim, signedEntries, coordinatorKeypair) {
  // The fee comes out of the transaction source account. Only sign
  // when that source is the coordinator itself, never a buyer.
  if (!coordinatorKeypair || tx.source !== coordinatorKeypair.publicKey()) {
    throw new SettleError(
      'coordinator must be the transaction source, it is the one paying the fee');
  }
  const invoke = tx.operations[0];
  if (!invoke || invoke.type !== 'invokeHostFunction') throw new SettleError('not a settle transaction');
  const built = rpc.assembleTransaction(tx, sim)
    .clearOperations()
    .addOperation(Operation.invokeHostFunction({
      source: invoke.source,
      func: invoke.func,
      auth: signedEntries,
    }))
    .build();
  built.sign(coordinatorKeypair);
  return built;
}

// Step 5. Submit and wait. Returns { hash, status, returnValue }.
// A failed status means the whole settle reverted and nobody paid.
async function submitSettle(signedTx, server = rpcServer) {
  const sent = await server.sendTransaction(signedTx);
  if (sent.status === 'ERROR') {
    return { hash: sent.hash, status: 'ERROR', error: sent.errorResult ? sent.errorResult.toXDR('base64') : null };
  }
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  let returnValue = null;
  if (done.status === 'SUCCESS' && done.returnValue) {
    try { returnValue = scValToNative(done.returnValue); } catch { returnValue = null; }
  }
  return { hash: sent.hash, status: done.status, returnValue, ledger: done.ledger };
}

// Read-only: has this deal_id settled? Uses simulation, costs nothing.
async function isSettled(contractId, dealId, source, server = rpcServer) {
  const account = await server.getAccount(source);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contractId).call('is_settled', xdr.ScVal.scvBytes(dealIdBytes(dealId))))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new SettleError('is_settled simulation failed');
  return Boolean(scValToNative(sim.result.retval));
}

async function latestLedger(server = rpcServer) {
  return (await server.getLatestLedger()).sequence;
}

module.exports = {
  SOROBAN_RPC_URL, PASSPHRASE, MAX_BUYERS, rpcServer, SettleError,
  buildSettleTx, simulateSettle, simulateEnforced, entryAddress, entryAuthArgs,
  authEntryToXdr, authEntryToWalletXdr, walletPreimageXdr,
  applyWalletSignature, authEntryFromXdr, signAuthEntryWithKeypair, signAuthEntryWithWallet,
  missingSignatures, assembleSignedSettle, submitSettle, isSettled, latestLedger,
  groupHash, expectedAuthArgs, safeSimError,
};
