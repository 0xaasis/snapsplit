// Stellar helpers for SnapSplit. Testnet only, on purpose.
// The Horizon URL and the USDC issuer are fixed in code. There is no env
// override for either, so a stray env var cannot point this at mainnet
// or swap in a lookalike asset.
const {
  Horizon, Keypair, TransactionBuilder, Operation, Asset, Networks, StrKey,
} = require('@stellar/stellar-sdk');

const HORIZON_URL = 'https://horizon-testnet.stellar.org';
const PASSPHRASE = Networks.TESTNET;
const server = new Horizon.Server(HORIZON_URL);

// Circle's testnet USDC issuer. An asset is code + issuer, never code alone,
// so a "USDC" from any other issuer is a different (fake) asset.
const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

// Stellar amounts are int64 stroops. Anything above this cannot exist.
const MAX_STROOPS = 9223372036854775807n;

function isAddress(addr) {
  return typeof addr === 'string' && StrKey.isValidEd25519PublicKey(addr);
}

// Contract (C) addresses are smart wallets. They cannot source a
// classic payment op, but they can authorize a Soroban settle call.
function isContractAddress(addr) {
  return typeof addr === 'string' && StrKey.isValidContract(addr);
}
function isSorobanAddress(addr) {
  return isAddress(addr) || isContractAddress(addr);
}

// "10.5" -> 105000000n stroops. Rejects numbers, >7 decimals, junk, and
// amounts above the int64 stroop ceiling.
function toStroops(value) {
  if (typeof value !== 'string' || !/^\d+(\.\d{1,7})?$/.test(value.trim())) return null;
  const [whole, frac = ''] = value.trim().split('.');
  const stroops = BigInt(whole) * 10000000n + BigInt((frac + '0000000').slice(0, 7));
  return stroops > MAX_STROOPS ? null : stroops;
}

function fromStroops(stroops) {
  const s = BigInt(stroops);
  const whole = s / 10000000n;
  const frac = (s % 10000000n).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

// Allowlist, not a denylist: XLM, or Circle testnet USDC. Everything else
// is refused, including lowercase lookalikes and other issuers' "USDC".
function parseAsset(input) {
  if (input === undefined || input === null) {
    return { asset: Asset.native(), code: 'XLM', issuer: null };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('asset must be XLM or Circle testnet USDC');
  }
  const code = input.code;
  if (code === 'XLM') {
    if (input.issuer) throw new Error('XLM has no issuer, remove it');
    return { asset: Asset.native(), code: 'XLM', issuer: null };
  }
  if (code === 'USDC') {
    if (input.issuer !== TESTNET_USDC_ISSUER) {
      throw new Error('that USDC issuer is not Circle testnet USDC, refusing a lookalike asset');
    }
    return { asset: new Asset('USDC', TESTNET_USDC_ISSUER), code: 'USDC', issuer: TESTNET_USDC_ISSUER };
  }
  throw new Error('only XLM and Circle testnet USDC are supported in this version');
}

async function fundTestnetAccount(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  if (!res.ok) throw new Error(`friendbot failed (${res.status})`);
  for (let i = 0; i < 30; i++) {
    try { return await server.loadAccount(publicKey); }
    catch { await new Promise(r => setTimeout(r, 2000)); }
  }
  throw new Error('account did not appear after friendbot funding');
}

async function loadAccountOrNull(publicKey) {
  try { return await server.loadAccount(publicKey); }
  catch (e) { if (e.response && e.response.status === 404) return null; throw e; }
}

function balanceEntry(account, code, issuer) {
  if (!account) return null;
  return account.balances.find(b =>
    code === 'XLM' ? b.asset_type === 'native'
      : b.asset_code === code && b.asset_issuer === issuer) || null;
}

// Quote for a path payment: how much XLM to receive exactly destAmount
// USDC right now. Returns { sourceStroops, path } or null if no route.
async function quoteXlmForUsdc(destStroops) {
  const usdc = new Asset('USDC', TESTNET_USDC_ISSUER);
  const res = await server.strictReceivePaths([Asset.native()], usdc, fromStroops(destStroops))
    .call().catch(() => null);
  const best = res && res.records && res.records[0];
  if (!best) return null;
  const path = (best.path || []).map(p =>
    p.asset_type === 'native' ? Asset.native() : new Asset(p.asset_code, p.asset_issuer));
  return { sourceStroops: toStroops(best.source_amount), path };
}

// Build the one canonical transaction for a deal. Coordinator is tx source
// (pays the fee, owns the sequence), each buyer is source of their own op.
// In a path deal each op is a strict-receive path payment: the buyer pays
// XLM (capped at sendMax), the merchant receives the exact USDC share.
function buildDealTx({ coordinatorAccount, merchant, buyers, asset, expirySeconds, memo }) {
  const builder = new TransactionBuilder(coordinatorAccount, {
    fee: '1000', networkPassphrase: PASSPHRASE,
  });
  for (const buyer of buyers) {
    if (buyer.sendMaxStroops) {
      builder.addOperation(Operation.pathPaymentStrictReceive({
        source: buyer.address,
        sendAsset: Asset.native(),
        sendMax: fromStroops(buyer.sendMaxStroops),
        destination: merchant,
        destAsset: asset,
        destAmount: fromStroops(buyer.shareStroops),
        path: buyer.path || [],
      }));
    } else {
      builder.addOperation(Operation.payment({
        source: buyer.address,
        destination: merchant,
        asset,
        amount: fromStroops(buyer.shareStroops),
      }));
    }
  }
  if (memo) builder.addMemo(require('@stellar/stellar-sdk').Memo.text(memo.slice(0, 28)));
  builder.setTimeout(expirySeconds);
  return builder.build();
}

module.exports = {
  server, PASSPHRASE, HORIZON_URL, TESTNET_USDC_ISSUER, MAX_STROOPS,
  isAddress, isContractAddress, isSorobanAddress, toStroops, fromStroops, parseAsset, quoteXlmForUsdc,
  fundTestnetAccount, loadAccountOrNull, balanceEntry, buildDealTx,
  Keypair, TransactionBuilder, Networks, Asset,
};
