// Soroban mode wiring: the web page and API next to the classic flow.
// The contract and the low level helper live in lib/sorobanSettle.js.
// This file turns a SnapSplit deal shape (merchant, asset, buyers with
// shares) into a prepared settle call, and later takes the buyers'
// signed authorization entries back and submits the one call.
//
// The coordinator is a fresh friendbot funded throwaway that only pays
// the network fee. Its secret never reaches the browser in plain text:
// it travels inside an AES-GCM sealed ticket, same idea as the hosted
// deal link. Anyone holding the ticket plus every signed entry can
// submit the settle until it expires, which is exactly what the
// signatures already allow. Testnet only.
const crypto = require('crypto');
const { Keypair, Asset } = require('@stellar/stellar-sdk');
const {
  PASSPHRASE, isSorobanAddress, toStroops, fromStroops, parseAsset,
  fundTestnetAccount, TESTNET_USDC_ISSUER,
} = require('./stellar');
const settle = require('./sorobanSettle');

const CONTRACT_ID = 'CCABEA65BCMIM45OVZM2QYSBLQQPE6FMLKNVCGFHSE4Y2B6WHE44JIUC';
// About 30 minutes of ledgers. A signed entry can be submitted by
// anyone holding it until this ledger, so keep it short.
const EXPIRY_LEDGERS = 360;

class SorobanModeError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'SorobanModeError';
    this.status = status;
  }
}

function ticketKey(secret) {
  return crypto.createHash('sha256')
    .update(String(secret) + ':snapsplit-soroban-ticket-v1').digest();
}
function sealTicket(secret, obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ticketKey(secret), iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(obj), 'utf8'), cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}
function openTicket(secret, ticket) {
  try {
    const raw = Buffer.from(String(ticket || ''), 'base64url');
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm', ticketKey(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([
      decipher.update(raw.subarray(28)), decipher.final(),
    ]).toString('utf8'));
  } catch {
    throw new SorobanModeError(400, 'soroban ticket is malformed or expired, prepare again');
  }
}

// input: { merchant, asset: {code, issuer}, buyers: [{address, share}] }
// share is a decimal string like the classic deal shares.
function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SorobanModeError(400, 'body must be a JSON object');
  }
  if (!isSorobanAddress(input.merchant)) {
    throw new SorobanModeError(400,
      'merchant must be a Stellar G or contract (C) address (muxed M is not supported)');
  }
  let parsed;
  try { parsed = parseAsset(input.asset); }
  catch (e) { throw new SorobanModeError(400, e.message); }
  if (!Array.isArray(input.buyers) || input.buyers.length < 1 ||
      input.buyers.length > settle.MAX_BUYERS) {
    throw new SorobanModeError(400, 'a soroban deal needs 1 to ' + settle.MAX_BUYERS + ' buyers');
  }
  const seen = new Set();
  const buyers = input.buyers.map((b, i) => {
    if (!b || !isSorobanAddress(b.address)) {
      throw new SorobanModeError(400,
        'buyer ' + i + ' must be a Stellar G or contract (C) smart wallet address (muxed M is not supported)');
    }
    if (seen.has(b.address)) throw new SorobanModeError(400, 'duplicate buyer ' + b.address);
    seen.add(b.address);
    if (b.address === input.merchant) {
      throw new SorobanModeError(400, 'the merchant cannot also be a buyer');
    }
    const stroops = toStroops(typeof b.share === 'string' ? b.share : '');
    if (!stroops || stroops <= 0n) {
      throw new SorobanModeError(400, 'buyer ' + i + ' share must be a positive amount');
    }
    return { address: b.address, stroops };
  });
  return { merchant: input.merchant, parsed, buyers };
}

async function prepareSorobanDeal(input, secret) {
  const { merchant, parsed, buyers } = validateInput(input);
  const token = parsed.asset.contractId(PASSPHRASE);
  const coordinator = Keypair.random();
  await fundTestnetAccount(coordinator.publicKey());
  const dealId = crypto.randomBytes(32).toString('hex');
  const expiresLedger = (await settle.latestLedger()) + EXPIRY_LEDGERS;
  const params = {
    contractId: CONTRACT_ID,
    dealId,
    merchant,
    token,
    buyers: buyers.map(b => b.address),
    amounts: buyers.map(b => b.stroops.toString()),
    expiresLedger,
    source: coordinator.publicKey(),
  };
  let sim;
  try {
    const tx = await settle.buildSettleTx(params);
    sim = await settle.simulateSettle(tx);
  } catch (e) {
    throw new SorobanModeError(409,
      'this deal cannot settle as prepared: ' + e.message +
      '. Check every buyer balance and trustline, then prepare again.');
  }
  const entries = {};
  const preimages = {};
  for (const b of buyers) {
    const entry = sim.byBuyer[b.address];
    if (!entry) {
      throw new SorobanModeError(500, 'simulation returned no entry for a buyer');
    }
    // G buyers get the V1 downgrade Varial can parse. A smart wallet
    // (C) buyer must keep the simulation's V2 credentials: the host
    // signature payload is address-bound for V2, and a passkey
    // signature made over a downgraded V1 entry fails __check_auth
    // on chain (proven by the passkey relay wiring proof).
    entries[b.address] = b.address.startsWith('C')
      ? settle.authEntryToXdr(entry)
      : settle.authEntryToWalletXdr(entry, expiresLedger);
    // Wallets sign the preimage, not the entry (see sorobanSettle).
    // Smart wallet (C) buyers sign their own way, no preimage for them.
    if (!b.address.startsWith('C')) {
      preimages[b.address] = settle.walletPreimageXdr(entry, expiresLedger);
    }
  }
  // The recording simulation only collects the auth entries. At submit
  // time the signed entries are re-simulated in enforce mode, which
  // runs every buyer's real authorization (including a smart wallet's
  // __check_auth) and returns the footprint that covers the signed
  // nonces and the wallet's signer storage. The ticket still carries
  // the recording footprint as a fallback record, but enforce wins.
  const ticket = sealTicket(secret, {
    ...params, coordinatorSecret: coordinator.secret(),
    assetCode: parsed.code,
    entries,
    sorobanDataXdr: sim.sim.transactionData.build().toXDR('base64'),
    minResourceFee: sim.sim.minResourceFee,
  });
  return {
    mode: 'soroban',
    contractId: CONTRACT_ID,
    dealId,
    merchant,
    asset: { code: parsed.code, issuer: parsed.issuer },
    token,
    total: fromStroops(buyers.reduce((a, b) => a + b.stroops, 0n)),
    buyers: buyers.map(b => ({ address: b.address, share: fromStroops(b.stroops) })),
    expiresLedger,
    entries,
    preimages,
    ticket,
    // Who pays the network fee, said plainly: the coordinator
    // (relayer) is the transaction source and pays the network +
    // resource fee. A buyer only ever pays their own share.
    networkFeePayer: coordinator.publicKey(),
    buyerNetworkFee: '0',
    note: 'Each buyer signs only their own entry with signAuthEntry. ' +
      'Signing is not paying: the merchant is paid in one call only ' +
      'when every entry is in. The coordinator pays the network fee, ' +
      'buyers pay only their share. If the submitted call reverts, ' +
      'no buyer or merchant balance moves, but the coordinator fee ' +
      'is still charged.',
  };
}

// A signed entry is only accepted if it approves exactly this deal:
// this contract, this deal_id, merchant, token, that buyer's amount
// and the expiry. Anything else is refused before submit.
function checkSignedEntry(entry, params, buyer, amount) {
  const who = settle.entryAddress(entry);
  if (who !== buyer) return 'entry signer is not ' + buyer;
  const root = entry.rootInvocation;
  const fn = root && root.function;
  if (!fn || fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') {
    return 'entry is not a contract call';
  }
  const contract = fn.contractFn.contractAddress;
  const { Address } = require('@stellar/stellar-sdk');
  if (Address.fromScAddress(contract).toString() !== CONTRACT_ID) {
    return 'entry approves a different contract';
  }
  if (fn.contractFn.functionName.toString() !== 'settle') {
    return 'entry approves a different function';
  }
  const args = settle.entryAuthArgs(entry);
  if (!args || args.length !== 5) return 'entry arguments are not the settle shape';
  const [dealId, merchant, token, amt, expires] = args;
  if (Buffer.from(dealId).toString('hex') !== params.dealId) return 'entry is for a different deal';
  if (merchant !== params.merchant) return 'entry pays a different merchant';
  if (token !== params.token) return 'entry pays a different token';
  if (BigInt(amt) !== BigInt(amount)) return 'entry amount does not match the share';
  if (Number(expires) !== params.expiresLedger) return 'entry expiry does not match';
  const creds = entry.credentials;
  const addrCreds = creds.type === 'sorobanCredentialsAddress' ? creds.address
    : creds.type === 'sorobanCredentialsAddressV2' ? creds.addressV2
    : creds.type === 'sorobanCredentialsAddressWithDelegates'
      ? creds.addressWithDelegates.addressCredentials : null;
  if (addrCreds && addrCreds.signature.type === 'scvVoid') return 'entry is not signed';
  return null;
}

async function submitSorobanDeal(input, secret) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SorobanModeError(400, 'body must be a JSON object');
  }
  const params = openTicket(secret, input.ticket);
  if (!Array.isArray(input.signedEntries)) {
    throw new SorobanModeError(400, 'signedEntries must be a list');
  }
  const byBuyer = new Map();
  for (const item of input.signedEntries) {
    let entry;
    if (item && typeof item === 'object' && item.signature) {
      // Wallet path: signAuthEntry returned a signature over the
      // preimage. Rebuild that buyer's signed entry from the ticket.
      const unsigned = params.entries && params.entries[item.address];
      if (!unsigned) {
        throw new SorobanModeError(400, 'a wallet signature is from someone outside this deal');
      }
      try {
        entry = settle.applyWalletSignature(
          settle.authEntryFromXdr(unsigned), item.address,
          item.signature, params.expiresLedger);
      } catch (e) { throw new SorobanModeError(400, e.message); }
    } else {
      try { entry = settle.authEntryFromXdr(item); }
      catch { throw new SorobanModeError(400, 'a signed entry is not valid XDR'); }
    }
    const who = settle.entryAddress(entry);
    const idx = params.buyers.indexOf(who);
    if (idx === -1) throw new SorobanModeError(400, 'a signed entry is from someone outside this deal');
    const problem = checkSignedEntry(entry, params, who, params.amounts[idx]);
    if (problem) throw new SorobanModeError(400, problem);
    byBuyer.set(who, entry);
  }
  const missing = params.buyers.filter(b => !byBuyer.has(b));
  if (missing.length) {
    throw new SorobanModeError(409,
      'not everyone has signed yet, missing ' + missing.length + ' of ' + params.buyers.length);
  }
  if ((await settle.latestLedger()) > params.expiresLedger) {
    throw new SorobanModeError(409, 'this soroban deal expired, prepare a fresh one');
  }
  const coordinator = Keypair.fromSecret(params.coordinatorSecret);
  const tx = await settle.buildSettleTx(params);
  const signedEntries = params.buyers.map(b => byBuyer.get(b));
  // Enforce mode first: it proves every signature, smart wallet
  // __check_auth included, and its footprint covers signer storage
  // that recording mode never touched. A wrong signature is refused
  // here, before any fee is spent, and nobody pays.
  let sim;
  try {
    sim = await settle.simulateEnforced(tx, signedEntries);
  } catch (e) {
    throw new SorobanModeError(409,
      'this deal cannot settle with the signatures given: ' + e.message +
      '. Nobody was charged. Check every buyer signed their own entry, ' +
      'then prepare a fresh deal if entries expired.');
  }
  const signed = settle.assembleSignedSettle(tx, sim, signedEntries, coordinator);
  const result = await settle.submitSettle(signed);
  return {
    mode: 'soroban',
    contractId: CONTRACT_ID,
    dealId: params.dealId,
    status: result.status,
    hash: result.hash,
    explorerUrl: result.hash
      ? 'https://stellar.expert/explorer/testnet/tx/' + result.hash : null,
    networkFeePayer: coordinator.publicKey(),
    buyerNetworkFee: '0',
    note: result.status === 'SUCCESS'
      ? 'Settled in one contract call. Every buyer paid only their ' +
        'share straight to the merchant, the contract held nothing, ' +
        'and the coordinator paid the network fee.'
      : 'The call did not settle, so no buyer or merchant balance ' +
        'moved. The coordinator network fee was still charged.',
  };
}

module.exports = {
  CONTRACT_ID, EXPIRY_LEDGERS, SorobanModeError,
  prepareSorobanDeal, submitSorobanDeal, validateInput,
  TESTNET_USDC_ISSUER, Asset,
};
