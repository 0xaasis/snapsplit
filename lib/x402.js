// x402-style agent deals, next to the classic flow.
//
// An AI agent (or any program) creates a named-buyer deal through
// POST /api/agent/deals and gets HTTP 402 with a PAYMENT-REQUIRED
// header: base64 JSON in the x402 v2 shape (x402Version, resource,
// accepts[] with scheme/network/amount/asset/payTo/maxTimeoutSeconds).
// Each buyer agent approves by signing the deal's one canonical
// classic envelope and POSTing it back in a PAYMENT-SIGNATURE header
// (base64 JSON, payload.signedXdr). While buyers are still missing
// the answer stays 402 with only the remaining buyers in accepts[].
// When the last approval lands the same atomic transaction settles
// and the answer is 200 with a PAYMENT-RESPONSE header.
//
// Honest scope: this is a group extension of the x402 shape, not the
// single-payer Stellar "exact" scheme a facilitator settles. In
// standard x402 any ONE accepts[] entry unlocks the resource. Here
// EVERY entry must approve, because the merchant only gets paid when
// the whole group pays, and the payload is a signed classic envelope
// (one payment op per buyer), not a Soroban auth-entry transaction.
// SnapSplit's own server is the facilitator: it verifies each
// signature against the canonical hash through the exact same merge
// path as the web page, then submits. An off-the-shelf x402 client
// or facilitator cannot settle this deal, and this file does not
// pretend otherwise. Testnet only, same as everything else here.
const { Asset, PASSPHRASE, fromStroops } = require('./stellar');

const X402_VERSION = 2;
const NETWORK = 'stellar:testnet'; // CAIP-2 id, testnet on purpose
// Cap header size so a junk approval cannot make the server parse
// megabytes of base64 before rejecting it.
const MAX_HEADER_CHARS = 32768;

class X402Error extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'X402Error';
    this.status = status;
  }
}

// Standard Stellar x402 names the asset by its Soroban token contract
// (the SAC). Same asset here, so the header says the same thing a
// generic x402 reader expects, with code and issuer in extra.
function assetContractId(assetCode, assetIssuer) {
  const asset = assetCode === 'XLM'
    ? Asset.native() : new Asset(assetCode, assetIssuer);
  return asset.contractId(PASSPHRASE);
}

function encodeHeader(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function decodeHeader(value, what) {
  if (typeof value !== 'string' || !value || value.length > MAX_HEADER_CHARS) {
    throw new X402Error(400, what + ' header is missing or too large');
  }
  let obj;
  try {
    obj = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    throw new X402Error(400, what + ' header must be base64 JSON');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new X402Error(400, what + ' header must decode to a JSON object');
  }
  return obj;
}

// The 402 body/header for a deal that still needs approvals.
// deal is the internal deal object, view is store.publicView(deal),
// urls are absolute so an agent in another process can act on them.
function paymentRequired(deal, view, { resourceUrl, approveUrl, error } = {}) {
  const remaining = deal.buyers.filter(b => b.address && !b.signature);
  const secondsLeft = Math.max(1,
    Math.ceil((deal.expiresAt - Date.now()) / 1000));
  return {
    x402Version: X402_VERSION,
    error: error ||
      'Payment required: every buyer in accepts must approve their ' +
      'exact share. Signing is not paying, the merchant is paid in ' +
      'one atomic transaction only when the whole group has signed.',
    resource: {
      url: resourceUrl,
      description: 'SnapSplit group checkout: ' +
        (deal.title || 'group deal') + ', ' + view.total + ' ' +
        deal.assetCode + ' from ' + deal.buyers.length +
        ' buyers to one merchant, all or nothing.',
      mimeType: 'application/json',
    },
    accepts: remaining.map(b => ({
      scheme: 'exact',
      network: NETWORK,
      // Atomic units (stroops), same convention as x402 amounts.
      amount: b.shareStroops.toString(),
      asset: assetContractId(deal.assetCode, deal.assetIssuer),
      payTo: deal.merchant,
      maxTimeoutSeconds: secondsLeft,
      extra: {
        areFeesSponsored: true,
        group: true,
        allBuyersMustApprove: true,
        dealId: deal.id,
        buyer: b.address,
        assetCode: deal.assetCode,
        assetIssuer: deal.assetIssuer,
        share: fromStroops(b.shareStroops),
      },
    })),
    extensions: {
      snapsplitGroup: {
        dealId: deal.id,
        status: deal.status,
        total: view.total,
        totalAmount: deal.totalStroops.toString(),
        assetCode: deal.assetCode,
        signedCount: view.signedCount,
        buyerCount: deal.buyers.length,
        expiresAt: view.expiresAt,
        // The one envelope every buyer signs. It is in the extension
        // once, not repeated per accepts entry, so the header stays
        // small enough for real proxies.
        unsignedXdr: deal.unsignedXdr,
        approve: {
          method: 'POST',
          url: approveUrl,
          header: 'PAYMENT-SIGNATURE',
          payload: 'base64 JSON {x402Version:2, scheme:"exact", ' +
            'network:"stellar:testnet", payload:{signedXdr}} where ' +
            'signedXdr is unsignedXdr signed by that buyer only',
        },
      },
    },
  };
}

// The settlement receipt for the PAYMENT-RESPONSE header.
function paymentResponse(deal, view) {
  const settled = deal.status === 'settled';
  return {
    success: settled,
    ...(settled ? {} : {
      errorReason: deal.statusReason || ('deal is ' + deal.status),
    }),
    transaction: deal.resultHash || '',
    network: NETWORK,
    // The coordinator submitted and paid the network fee. The buyers
    // who actually paid the merchant are listed in the extension,
    // because one payer field cannot honestly name a group.
    payer: deal.coordinatorPublic,
    extensions: {
      snapsplitGroup: {
        dealId: deal.id,
        status: deal.status,
        merchant: deal.merchant,
        total: view.total,
        totalAmount: deal.totalStroops.toString(),
        assetCode: deal.assetCode,
        buyers: deal.buyers.map(b => ({
          address: b.address,
          share: fromStroops(b.shareStroops),
          signed: Boolean(b.signature),
        })),
        explorerUrl: view.explorerUrl,
      },
    },
  };
}

// Read one buyer's approval. The PAYMENT-SIGNATURE header is the
// real door (X-PAYMENT is the legacy x402 alias). A JSON body
// {signedXdr} is accepted as a convenience for simple agents, and
// goes through the same signature checks either way.
function parseApproval(headerValue, body) {
  if (headerValue) {
    const obj = decodeHeader(headerValue, 'PAYMENT-SIGNATURE');
    if (obj.x402Version !== undefined && obj.x402Version !== X402_VERSION) {
      throw new X402Error(400, 'x402Version must be 2');
    }
    if (obj.scheme !== undefined && obj.scheme !== 'exact') {
      throw new X402Error(400, 'scheme must be "exact"');
    }
    if (obj.network !== undefined && obj.network !== NETWORK) {
      throw new X402Error(400,
        'network must be stellar:testnet, this server never touches mainnet');
    }
    const payload = (obj.payload && typeof obj.payload === 'object')
      ? obj.payload : {};
    // payload.transaction is the field standard Stellar x402 uses for
    // its signed transaction XDR. Ours is the signed classic deal
    // envelope, accepted under either name.
    const signedXdr = payload.signedXdr || payload.transaction ||
      obj.signedXdr;
    if (typeof signedXdr !== 'string' || !signedXdr) {
      throw new X402Error(400,
        'PAYMENT-SIGNATURE payload must carry signedXdr, the deal ' +
        'envelope signed by one buyer');
    }
    return signedXdr;
  }
  if (body && typeof body.signedXdr === 'string' && body.signedXdr) {
    return body.signedXdr;
  }
  throw new X402Error(400,
    'send a PAYMENT-SIGNATURE header (base64 JSON with ' +
    'payload.signedXdr) or a JSON body {signedXdr}');
}

// Agent deals are named G buyers only. Open spots need humans
// claiming from a link, path deals change what a buyer actually
// pays, and a contract (C) buyer cannot sign the classic envelope.
// Those keep working in their own lanes, they are just not this one.
function checkAgentDealInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new X402Error(400, 'body must be a JSON object');
  }
  if (body.openSlots !== undefined && body.openSlots !== null) {
    throw new X402Error(400,
      'agent deals name their buyers upfront, open spots are the ' +
      'group link flow (POST /api/deals)');
  }
  if (body.payAsset !== undefined && body.payAsset !== null) {
    throw new X402Error(400,
      'agent deals are exact-amount in one asset, paying XLM for ' +
      'exact USDC is the classic path deal flow');
  }
  if (Array.isArray(body.buyers)) {
    for (const b of body.buyers) {
      if (b && typeof b.address === 'string' &&
          b.address.trim().startsWith('C')) {
        throw new X402Error(400,
          'a smart wallet (C) buyer cannot sign the classic envelope ' +
          'an agent deal approves with, use Soroban mode for that group');
      }
    }
  }
}

// A classic deal token must not wander onto the agent route: path
// deals charge XLM up to a cap (not the exact accepts amount), open
// deals have no named buyers yet, and a C buyer cannot sign the
// classic envelope an approval carries.
function checkAgentDeal(deal) {
  if (deal.payWithXlm || deal.mode === 'open' ||
      deal.buyers.some(b => !b.address || b.address.startsWith('C'))) {
    throw new X402Error(400,
      'this deal is not an agent deal. Agent deals name G buyers ' +
      'upfront and settle exact amounts in one asset.');
  }
}

module.exports = {
  X402_VERSION, NETWORK, X402Error,
  encodeHeader, decodeHeader,
  paymentRequired, paymentResponse, parseApproval, checkAgentDealInput, checkAgentDeal,
};
