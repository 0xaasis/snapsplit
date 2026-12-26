// Soroban settlement mode for SnapSplit (added next to the classic flow).
//
// One contract call, settle(deal_id, merchant, token, buyers, amounts,
// expires_ledger), moves every buyer's share straight from that buyer to
// the merchant. Each buyer signs ONE Soroban authorization entry that
// covers exactly their own share of one deal:
//   require_auth_for_args(deal_id, merchant, token, amount, expires_ledger)
// plus the token transfer of that amount from them to the merchant.
// If any buyer has not signed, is short, or the deal expired, the whole
// call reverts and nobody pays. The contract never holds funds.
//
// Flow:
//   1. buildSettleTx        coordinator builds the invocation
//   2. simulateSettle       simulation returns one auth entry per buyer
//   3. each buyer reviews and signs their entry (wallet signAuthEntry)
//   4. assembleSignedSettle puts the signed entries in, coordinator signs
//   5. submitSettle         send and wait for the result
//
// Testnet only, same as lib/stellar.js. The RPC URL is fixed in code.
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
  if (p.buyers.length < 1 || p.buyers.length > MAX_BUYERS) throw new SettleError('a deal needs 1 to ' + MAX_BUYERS + ' buyers');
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

// The arguments the buyer is approving: [deal_id, merchant, token, amount, expires_ledger].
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
    throw new SettleError('simulation failed: ' + (sim.error || 'unknown'));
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

// What a buyer's wallet must sign, as base64 XDR. Pass this to the wallet's
// signAuthEntry. The buyer should be shown deal_id, merchant, token, their
// amount and expires_ledger (entryAuthArgs) before they approve.
function authEntryToXdr(entry) {
  return entry.toXDR('base64');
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
  buildSettleTx, simulateSettle, entryAddress, entryAuthArgs,
  authEntryToXdr, authEntryFromXdr, signAuthEntryWithKeypair, signAuthEntryWithWallet,
  missingSignatures, assembleSignedSettle, submitSettle, isSettled, latestLedger,
};
