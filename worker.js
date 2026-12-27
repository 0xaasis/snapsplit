// SnapSplit hosted demo, Cloudflare Pages advanced mode (_worker.js).
// Same deal logic as server.js, different place to keep state.
//
// The free Pages plan has no disk and this account's token cannot make
// a KV namespace, so the deal state travels inside the group link
// itself, encrypted with a server secret (SNAP_TOKEN_SECRET, set in
// Cloudflare, never in this repo). The coordinator secret only ever
// exists inside that encrypted blob and in memory while a request
// runs. Anyone holding the link can view and sign, same as the Node
// server's token link, but nobody can read or change the terms.
//
// Signatures also merge through a per-region cache, so a group in one
// place can all use the first link like normal. If buyers are spread
// across regions and one of them does not see a signature yet, the
// updated link in their address bar carries the latest state and
// settles it. Worst case a signature has to be sent again. Signing is
// not paying, the transaction expires on its own, and a settled or
// cancelled deal cannot pay twice because its one sequence slot is
// already used on chain. Testnet only, same as everything else here.
import { Buffer } from 'node:buffer';
import { DealStore, DealError, TERMINAL } from './lib/deals.js';
import { Keypair, Asset, TransactionBuilder, PASSPHRASE, server as horizon } from './lib/stellar.js';
import indexHtml from './public/index.html';
import { prepareSorobanDeal, submitSorobanDeal, SorobanModeError } from './lib/sorobanMode.js';
import { relayPasskeyDeploy, checkPasskeyWallet, preparePasskeyTestDeal, PasskeyRelayError } from './lib/passkeyRelay.js';
import x402 from './lib/x402.js';

const MAX_TOKEN_CHARS = 20000;

// Same limits as server.js. Per isolate, so a flood spread over many
// regions gets more room than on one Node process. The deal rules
// themselves do not depend on these numbers.
const LIMITS = {
  createPerHour: 30, badTokenPerMinute: 20, signPerMinute: 60,
  preflightPerMinute: 30, submitPerMinute: 20, cancelPerMinute: 20,
  joinPerMinute: 60, releasePerMinute: 20, lockPerMinute: 20,
};
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter(t => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return list.length > max;
}

// ---- deal state <-> plain row, same shape lib/deals.js saves to disk

function dealToRow(d) {
  const row = {
    id: d.id, title: d.title, merchant: d.merchant,
    mode: d.mode || 'named',
    slots: d.slots || d.buyers.length,
    shareEachStroops: d.shareEachStroops ? d.shareEachStroops.toString() : null,
    signingSeconds: d.signingSeconds || 900,
    lockError: d.lockError || null,
    joinExpiresAt: d.joinExpiresAt || null,
    claimSeconds: d.claimSeconds || null,
    buyers: d.buyers.map(b => ({
      address: b.address,
      shareStroops: b.shareStroops.toString(),
      sendMaxStroops: b.sendMaxStroops ? b.sendMaxStroops.toString() : null,
      quoteStroops: b.quoteStroops ? b.quoteStroops.toString() : null,
      path: (b.path || []).map(a => a.isNative() ? 'native'
        : { code: a.getCode(), issuer: a.getIssuer() }),
      signature: b.signature ? b.signature.toString('base64') : null,
      claimedAt: b.claimedAt || null,
      claimExpiresAt: b.claimExpiresAt || null,
    })),
    totalStroops: d.totalStroops.toString(),
    assetCode: d.assetCode, assetIssuer: d.assetIssuer,
    payWithXlm: d.payWithXlm,
    coordinatorPublic: d.coordinatorPublic,
    coordinatorSequence: d.coordinatorSequence || null,
    // Secret only while the deal can still settle, and only inside
    // the encrypted link. Terminal deals never carry it again.
    coordinatorSecret: (!TERMINAL.includes(d.status) && d.coordinator)
      ? d.coordinator.secret() : null,
    txSequence: d.txSequence,
    canonicalHash: d.canonicalHash ? d.canonicalHash.toString('hex') : null,
    unsignedXdr: d.unsignedXdr,
    createdAt: d.createdAt, expiresAt: d.expiresAt,
    status: d.status, statusReason: d.statusReason,
    resultHash: d.resultHash, envelopeXdr: d.envelopeXdr, feeSponsored: Boolean(d.feeSponsored),
    adminHash: d.adminHash, checks: d.checks,
    terminalAt: d.terminalAt || null,
  };
  // Null and false fields carry no information and the link is long
  // enough already. rowToDeal and publicView treat missing as empty.
  for (const k of Object.keys(row)) {
    if (row[k] === null || row[k] === false) delete row[k];
  }
  row.buyers = row.buyers.map(b => {
    const out = { ...b };
    for (const k of Object.keys(out)) {
      if (out[k] === null || (Array.isArray(out[k]) && !out[k].length)) {
        delete out[k];
      }
    }
    return out;
  });
  return row;
}

function rowToDeal(row) {
  const deal = {
    ...row,
    slots: row.slots || row.buyers.length,
    shareEachStroops: row.shareEachStroops ? BigInt(row.shareEachStroops) : null,
    signingSeconds: row.signingSeconds || 900,
    buyers: row.buyers.map(b => ({
      address: b.address,
      shareStroops: BigInt(b.shareStroops),
      sendMaxStroops: b.sendMaxStroops ? BigInt(b.sendMaxStroops) : null,
      quoteStroops: b.quoteStroops ? BigInt(b.quoteStroops) : null,
      path: (b.path || []).map(p => p === 'native'
        ? Asset.native() : new Asset(p.code, p.issuer)),
      signature: b.signature ? Buffer.from(b.signature, 'base64') : null,
      claimedAt: b.claimedAt || null,
      claimExpiresAt: b.claimExpiresAt || null,
    })),
    totalStroops: BigInt(row.totalStroops),
    canonicalHash: row.canonicalHash ? Buffer.from(row.canonicalHash, 'hex') : null,
    coordinator: row.coordinatorSecret
      ? Keypair.fromSecret(row.coordinatorSecret) : null,
    submitPromise: null,
  };
  delete deal.coordinatorSecret;
  return deal;
}

// ---- encrypted link token

let keyPromise = null;
function tokenKey(secret) {
  if (!keyPromise) {
    keyPromise = (async () => {
      const digest = await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(secret));
      return crypto.subtle.importKey('raw', digest, 'AES-GCM', false,
        ['encrypt', 'decrypt']);
    })();
  }
  return keyPromise;
}

async function sealRow(secret, row) {
  const key = await tokenKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  // v2 compresses before encrypting. Deal links were about 2500
  // characters, too long for a SEP-7 QR code a phone can scan.
  // Compression brings a small deal's link under half that. The
  // encryption and tamper check are unchanged.
  const json = new TextEncoder().encode(JSON.stringify(row));
  const stream = new Blob([json]).stream()
    .pipeThrough(new CompressionStream('deflate'));
  const plain = new Uint8Array(await new Response(stream).arrayBuffer());
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('snapsplit-deal-v2') },
    key, plain);
  const bytes = Buffer.concat([Buffer.from(iv), Buffer.from(sealed)]);
  return 'v2.' + bytes.toString('base64url');
}

async function openToken(secret, token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS ||
      !(token.startsWith('v1.') || token.startsWith('v2.'))) return null;
  const version = token.slice(0, 2);
  try {
    const bytes = Buffer.from(token.slice(3), 'base64url');
    const key = await tokenKey(secret);
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, 12),
        additionalData: new TextEncoder().encode('snapsplit-deal-' + version) },
      key, bytes.subarray(12));
    let plain = opened;
    if (version === 'v2') {
      const stream = new Blob([opened]).stream()
        .pipeThrough(new DecompressionStream('deflate'));
      plain = await new Response(stream).arrayBuffer();
    }
    const row = JSON.parse(new TextDecoder().decode(plain));
    if (!row || typeof row.id !== 'string' || !Array.isArray(row.buyers)) return null;
    return row;
  } catch { return null; }
}

// ---- signature merge cache, per region, best effort

const memoryState = new Map();

function snapshot(deal) {
  const sigs = {};
  for (const b of deal.buyers) {
    if (b.address && b.signature) sigs[b.address] = b.signature.toString('base64');
  }
  // The cached copy never holds the coordinator secret. The link does.
  const row = dealToRow(deal);
  delete row.coordinatorSecret;
  return {
    sigs, status: deal.status, statusReason: deal.statusReason,
    resultHash: deal.resultHash, envelopeXdr: deal.envelopeXdr, feeSponsored: Boolean(deal.feeSponsored),
    checks: deal.checks, terminalAt: deal.terminalAt || null, row,
  };
}

const STATUS_RANK = { filling: 0, locking: 1, open: 2, blocked: 3 };

function amountToStroops(text) {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(String(text || ''));
  if (!m) return null;
  return BigInt(m[1]) * 10000000n + BigInt((m[2] || '').padEnd(7, '0'));
}
function assetMatches(asset, deal) {
  if (!asset) return false;
  if (deal.assetCode === 'XLM') return asset.isNative();
  return !asset.isNative() && asset.getCode() === deal.assetCode &&
    asset.getIssuer() === deal.assetIssuer;
}
// A locked transaction adopted from the merge cache must be exactly
// this deal: same coordinator, sequence, memo, buyers, shares,
// merchant and asset. Anything else is ignored, never adopted.
function adoptedTxMatches(deal, row) {
  try {
    if (!row.unsignedXdr || !row.canonicalHash || !row.txSequence) return false;
    if (row.coordinatorPublic !== deal.coordinatorPublic) return false;
    const tx = TransactionBuilder.fromXDR(row.unsignedXdr, PASSPHRASE);
    if (tx.source !== deal.coordinatorPublic) return false;
    if (String(tx.sequence) !== String(row.txSequence)) return false;
    if (deal.coordinatorSequence != null &&
        BigInt(tx.sequence) !== BigInt(deal.coordinatorSequence) + 1n) return false;
    if (Buffer.from(tx.hash()).toString('hex') !== row.canonicalHash) return false;
    if (!tx.memo || tx.memo.type !== 'text' ||
        tx.memo.value !== 'snapsplit:' + deal.id.slice(0, 18)) return false;
    if (tx.operations.length !== deal.buyers.length) return false;
    // Every claimed buyer in the cached row must be a buyer here, in
    // the same seat, or the terms are not this deal's terms.
    for (let i = 0; i < deal.buyers.length; i++) {
      const cached = row.buyers[i];
      const mine = deal.buyers[i];
      const addr = mine.address || (cached && cached.address);
      if (!addr) return false;
      if (cached && cached.address && mine.address &&
          cached.address !== mine.address) return false;
      if (!cached || String(cached.shareStroops) !== mine.shareStroops.toString()) {
        return false;
      }
      const op = tx.operations[i];
      if (op.source !== addr || op.destination !== deal.merchant) return false;
      if (deal.payWithXlm) {
        if (op.type !== 'pathPaymentStrictReceive') return false;
        if (!assetMatches(op.destAsset, deal)) return false;
        if (amountToStroops(op.destAmount) !== mine.shareStroops) return false;
        if (!op.sendAsset || !op.sendAsset.isNative()) return false;
        if (cached.sendMaxStroops &&
            amountToStroops(op.sendMax) !== BigInt(cached.sendMaxStroops)) return false;
      } else {
        if (op.type !== 'payment') return false;
        if (!assetMatches(op.asset, deal)) return false;
        if (amountToStroops(op.amount) !== mine.shareStroops) return false;
      }
    }
    return true;
  } catch { return false; }
}

function mergeState(deal, state) {
  if (!state) return;
  // Open spots claimed in this region show up on older copies of the
  // link. A claimed spot is never unclaimed by a merge, only the
  // merchant release or claim expiry in the deal logic frees one,
  // and that newer state then wins through the link it returns.
  if (state.row && Array.isArray(state.row.buyers)) {
    state.row.buyers.forEach((sb, i) => {
      const b = deal.buyers[i];
      if (!b) return;
      if (!b.address && sb.address) {
        b.address = sb.address;
        b.claimedAt = sb.claimedAt || null;
        b.claimExpiresAt = sb.claimExpiresAt || null;
      }
    });
    // Once the group filled and locked somewhere, the transaction
    // fields from that lock are the deal. Older filling links adopt
    // them instead of building a second transaction.
    if (state.row.unsignedXdr && !deal.unsignedXdr &&
        adoptedTxMatches(deal, state.row)) {
      deal.unsignedXdr = state.row.unsignedXdr;
      deal.canonicalHash = state.row.canonicalHash
        ? Buffer.from(state.row.canonicalHash, 'hex') : null;
      deal.coordinatorPublic = state.row.coordinatorPublic;
      deal.txSequence = state.row.txSequence;
      deal.expiresAt = state.row.expiresAt;
      state.row.buyers.forEach((sb, i) => {
        if (!deal.buyers[i].address && sb.address) {
          deal.buyers[i].address = sb.address;
          deal.buyers[i].sendMaxStroops = sb.sendMaxStroops
            ? BigInt(sb.sendMaxStroops) : deal.buyers[i].sendMaxStroops;
          deal.buyers[i].quoteStroops = sb.quoteStroops
            ? BigInt(sb.quoteStroops) : deal.buyers[i].quoteStroops;
        }
      });
    }
  }
  for (const b of deal.buyers) {
    if (!b.signature && b.address && state.sigs && state.sigs[b.address] &&
        deal.canonicalHash) {
      // A cached signature is only merged after it verifies against
      // this buyer and this deal's canonical hash. Cache contents
      // are never trusted on their own say-so.
      try {
        const sig = Buffer.from(state.sigs[b.address], 'base64');
        if (sig.length === 64 &&
            Keypair.fromPublicKey(b.address).verify(deal.canonicalHash, sig)) {
          b.signature = sig;
        }
      } catch { /* unverifiable cached signature: ignore it */ }
    }
  }
  if (!TERMINAL.includes(deal.status) && !TERMINAL.includes(state.status) &&
      (STATUS_RANK[state.status] ?? -1) > (STATUS_RANK[deal.status] ?? -1)) {
    deal.status = state.status;
    deal.statusReason = state.statusReason;
  }
  // A final state seen anywhere wins over an open copy of the link.
  if (TERMINAL.includes(state.status) && !TERMINAL.includes(deal.status)) {
    deal.status = state.status;
    deal.statusReason = state.statusReason;
    deal.resultHash = state.resultHash;
    deal.envelopeXdr = state.envelopeXdr;
    deal.feeSponsored = Boolean(state.feeSponsored);
    deal.terminalAt = state.terminalAt;
    deal.coordinator = null;
  }
  const mine = deal.checks && deal.checks.checkedAt;
  const theirs = state.checks && state.checks.checkedAt;
  if (theirs && (!mine || theirs > mine)) deal.checks = state.checks;
}

function stateKey(origin, id) {
  return new Request(origin + '/__state/' + id);
}

let macKeyPromise = null;
function macKey(secret) {
  if (!macKeyPromise) {
    macKeyPromise = (async () => {
      const digest = await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(secret + ':snapsplit-state-v1'));
      return crypto.subtle.importKey('raw', digest,
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    })();
  }
  return macKeyPromise;
}
async function signState(secret, state) {
  const { mac, ...unsigned } = state;
  const sig = await crypto.subtle.sign('HMAC', await macKey(secret),
    new TextEncoder().encode(JSON.stringify(unsigned)));
  return { ...unsigned, mac: Buffer.from(sig).toString('base64url') };
}
async function stateMacOk(secret, state) {
  if (!state || typeof state.mac !== 'string') return false;
  const { mac, ...unsigned } = state;
  try {
    return await crypto.subtle.verify('HMAC', await macKey(secret),
      Buffer.from(mac, 'base64url'),
      new TextEncoder().encode(JSON.stringify(unsigned)));
  } catch { return false; }
}

async function readState(origin, id, secret) {
  if (memoryState.has(id)) return memoryState.get(id);
  try {
    const hit = await caches.default.match(stateKey(origin, id));
    if (hit) {
      const state = await hit.json();
      // Unsigned or tampered cache state is dropped. The encrypted
      // link remains the source of truth.
      if (!(await stateMacOk(secret, state))) return null;
      memoryState.set(id, state);
      return state;
    }
  } catch { /* cache is a bonus, the link still works without it */ }
  return null;
}

async function writeState(ctx, origin, deal, secret) {
  const state = await signState(secret, snapshot(deal));
  if (memoryState.size > 500) memoryState.clear();
  memoryState.set(deal.id, state);
  try {
    const res = new Response(JSON.stringify(state), {
      headers: { 'Content-Type': 'application/json',
        'Cache-Control': 'private, max-age=86400' },
    });
    ctx.waitUntil(caches.default.put(stateKey(origin, deal.id), res)
      .catch(() => {}));
  } catch { /* same as above */ }
}

// A deal that settled in another region can come back here as an old
// open link. The chain is the truth: if the canonical transaction
// applied, say settled instead of showing a confusing blocked state.
async function reconcileSettled(store, deal) {
  if (deal.status !== 'blocked' || !deal.canonicalHash) return;
  if (store.signedCount(deal) !== deal.buyers.length) return;
  const hash = deal.canonicalHash.toString('hex');
  const applied = await horizon.transactions().transaction(hash).call()
    .catch(() => null);
  if (applied && applied.successful) {
    deal.resultHash = hash;
    store.finish(deal, 'settled', null);
  }
}

// ---- http layer, mirrors server.js

function send(status, body, type = 'application/json', extraHeaders = {}) {
  return new Response(type === 'application/json' ? JSON.stringify(body) : body, {
    status,
    headers: {
      ...extraHeaders,
      'Content-Type': type,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self' 'unsafe-inline' https://esm.sh; " +
        "style-src 'unsafe-inline'; connect-src 'self' https://esm.sh " +
        "https://soroban-testnet.stellar.org https://testnet.mercurydata.app " +
        "https://friendbot.stellar.org https://horizon-testnet.stellar.org; " +
        "img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; " +
        "frame-ancestors 'none'",
      'Cache-Control': 'no-store',
    },
  });
}

async function readBody(request) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > 16384) throw new DealError(413, 'request too large');
  const text = await request.text();
  if (new TextEncoder().encode(text).length > 16384) {
    throw new DealError(413, 'request too large');
  }
  if (!text) return {};
  // SEP-7 wallets POST the signed XDR back as a form field.
  if ((request.headers.get('content-type') || '')
      .includes('application/x-www-form-urlencoded')) {
    const form = new URLSearchParams(text);
    return { xdr: form.get('xdr') || form.get('signedXdr') || '' };
  }
  try { return JSON.parse(text); }
  catch { throw new DealError(400, 'body must be JSON'); }
}

function bodyObject(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new DealError(400, 'body must be a JSON object');
  }
  return body;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const secret = env.SNAP_TOKEN_SECRET;
    try {
      if ((request.method === 'GET' || request.method === 'HEAD') &&
          (url.pathname === '/' || url.pathname === '/deal')) {
        return send(200, indexHtml, 'text/html; charset=utf-8');
      }
      if (request.method === 'GET' && env.ASSETS &&
          ['/snapsplit-demo-90s.mp4', '/og.png', '/qr.js',
            '/passkey-kit.js'].includes(url.pathname)) {
        return env.ASSETS.fetch(request);
      }
      if (request.method === 'GET' && url.pathname === '/health') {
        return send(200, { ok: true, network: 'testnet', hosted: true });
      }
      if (!secret || secret.length < 32) {
        return send(500, { error: 'hosted demo is not configured yet' });
      }
      const store = new DealStore({ dataFile: null });

      if (request.method === 'POST' && url.pathname === '/api/deals') {
        if (rateLimited(`create:${ip}`, LIMITS.createPerHour, 3600000)) {
          return send(429, { error: 'too many deals from this address, try later' });
        }
        const { deal, adminToken } = await store.create(await readBody(request));
        await writeState(ctx, url.origin, deal, secret);
        const token = await sealRow(secret, dealToRow(deal));
        return send(201, {
          ...store.publicView(deal),
          dealPath: `/deal?t=${token}`,
          adminToken,
        });
      }

      if (request.method === 'POST' &&
          (url.pathname === '/api/soroban/prepare' || url.pathname === '/api/soroban/submit')) {
        if (rateLimited(`soroban:${ip}`, LIMITS.submitPerMinute, 60000)) {
          return send(429, { error: 'too many soroban attempts, slow down' });
        }
        const body = bodyObject(await readBody(request));
        const out = url.pathname.endsWith('prepare')
          ? await prepareSorobanDeal(body, secret)
          : await submitSorobanDeal(body, secret);
        return send(200, out);
      }
      // Passkey smart wallet, hosted mirror of server.js: narrow
      // deploy relay plus the one-tap test deal.
      if (request.method === 'POST' && url.pathname === '/api/passkey/relay') {
        if (rateLimited(`passkey-relay:${ip}`, 10, 3600000)) {
          return send(429, { success: false, error: 'too many wallet creations from this address, try later' });
        }
        const body = bodyObject(await readBody(request));
        return send(200, await relayPasskeyDeploy(body));
      }
      if (request.method === 'POST' && url.pathname === '/api/passkey/check') {
        if (rateLimited(`soroban:${ip}`, LIMITS.submitPerMinute, 60000)) {
          return send(429, { error: 'too many checks, slow down' });
        }
        const body = bodyObject(await readBody(request));
        return send(200, await checkPasskeyWallet(body));
      }
      if (request.method === 'POST' && url.pathname === '/api/passkey/test-deal') {
        if (rateLimited(`soroban:${ip}`, LIMITS.submitPerMinute, 60000)) {
          return send(429, { error: 'too many soroban attempts, slow down' });
        }
        const body = bodyObject(await readBody(request));
        return send(200, await preparePasskeyTestDeal(body, secret));
      }
      // x402-style agent deals, hosted mirror of server.js. The deal
      // token is the encrypted link itself, so every answer carries
      // the newest agentPath and dealPath, same rule as the group
      // link: use the latest one you were handed.
      const agentReply = async (deal, extra = {}) => {
        const view = store.publicView(deal);
        const token = await sealRow(secret, dealToRow(deal));
        const agentPath = `/api/agent/deals/${token}`;
        const body = {
          ...view, ...extra, agentPath, dealPath: `/deal?t=${token}`,
        };
        if (TERMINAL.includes(deal.status)) {
          const receipt = x402.paymentResponse(deal, view);
          return send(deal.status === 'settled' ? 200 : 410,
            { ...body, x402: receipt }, 'application/json',
            { 'PAYMENT-RESPONSE': x402.encodeHeader(receipt) });
        }
        const required = x402.paymentRequired(deal, view, {
          resourceUrl: url.origin + agentPath,
          approveUrl: url.origin + agentPath + '/approve',
          error: store.signedCount(deal) === deal.buyers.length
            ? (deal.statusReason ||
              'Every buyer approved, settlement needs a retry: POST ' +
              'the settle action on the newest agentPath')
            : undefined,
        });
        const status = store.signedCount(deal) === deal.buyers.length
          ? 409 : 402;
        return send(status, { ...body, x402: required },
          'application/json',
          { 'PAYMENT-REQUIRED': x402.encodeHeader(required) });
      };
      if (request.method === 'POST' && url.pathname === '/api/agent/deals') {
        if (rateLimited(`create:${ip}`, LIMITS.createPerHour, 3600000)) {
          return send(429, { error: 'too many deals from this address, try later' });
        }
        const body = bodyObject(await readBody(request));
        x402.checkAgentDealInput(body);
        const { deal, adminToken } = await store.create(body);
        await writeState(ctx, url.origin, deal, secret);
        return agentReply(deal, { adminToken });
      }
      const agentMatch = url.pathname.match(
        /^\/api\/agent\/deals\/([^/]+)(\/(approve|settle))?$/);
      if (agentMatch) {
        let tokenText;
        try { tokenText = decodeURIComponent(agentMatch[1]); }
        catch { return send(400, { error: 'deal link is malformed' }); }
        const row = await openToken(secret, tokenText);
        if (!row) {
          if (rateLimited(`bad:${ip}`, LIMITS.badTokenPerMinute, 60000)) {
            return send(429, { error: 'too many attempts, slow down' });
          }
          return send(404, { error: 'deal not found' });
        }
        const deal = rowToDeal(row);
        store.deals.set(deal.id, deal);
        mergeState(deal, await readState(url.origin, deal.id, secret));
        store.refreshExpiry(deal, false);
        x402.checkAgentDeal(deal);
        const action = agentMatch[3];
        let extra = {};
        if (request.method === 'GET' && !action) {
          // Just the 402 or the receipt, nothing to merge.
        } else if (request.method === 'POST' && action === 'approve') {
          if (rateLimited(`sign:${ip}`, LIMITS.signPerMinute, 60000)) {
            return send(429, { error: 'too many signature attempts, slow down' });
          }
          const body = bodyObject(await readBody(request));
          const signedXdr = x402.parseApproval(
            request.headers.get('payment-signature') ||
            request.headers.get('x-payment'), body);
          const { buyer, duplicate } =
            await store.addSignature(deal, signedXdr);
          if (!TERMINAL.includes(deal.status) &&
              store.signedCount(deal) === deal.buyers.length) {
            await store.submit(deal);
          }
          await reconcileSettled(store, deal);
          extra = { signedBy: buyer.address, duplicate };
        } else if (request.method === 'POST' && action === 'settle') {
          if (rateLimited(`submit:${ip}`, LIMITS.submitPerMinute, 60000)) {
            return send(429, { error: 'too many submit attempts, slow down' });
          }
          await readBody(request).catch(() => ({}));
          if (!TERMINAL.includes(deal.status) &&
              store.signedCount(deal) === deal.buyers.length) {
            await store.submit(deal);
          }
          await reconcileSettled(store, deal);
        } else {
          return send(404, { error: 'not found' });
        }
        if (action) await writeState(ctx, url.origin, deal, secret);
        return agentReply(deal, extra);
      }
      const match = url.pathname.match(/^\/api\/deals\/([^/]+)(\/(sign|submit|cancel|preflight|join|release|lock|sep7))?$/);
      if (match) {
        let tokenText;
        try { tokenText = decodeURIComponent(match[1]); }
        catch { return send(400, { error: 'deal link is malformed' }); }
        const row = await openToken(secret, tokenText);
        if (!row) {
          if (rateLimited(`bad:${ip}`, LIMITS.badTokenPerMinute, 60000)) {
            return send(429, { error: 'too many attempts, slow down' });
          }
          return send(404, { error: 'deal not found' });
        }
        const deal = rowToDeal(row);
        store.deals.set(deal.id, deal);
        mergeState(deal, await readState(url.origin, deal.id, secret));
        store.refreshExpiry(deal, false);
        const action = match[3];
        const before = snapshot(deal);
        let extra = {};

        if (request.method === 'GET' && !action) {
          // Nothing below, just the view. A fresh link goes back only
          // when the merged state is newer than the link they opened.
        } else if (request.method === 'POST' && action === 'sign') {
          if (rateLimited(`sign:${ip}`, LIMITS.signPerMinute, 60000)) {
            return send(429, { error: 'too many signature attempts, slow down' });
          }
          const body = bodyObject(await readBody(request));
          const { buyer, duplicate } = await store.addSignature(deal, body.signedXdr);
          // addSignature submits on the last signature. This covers
          // the merge case where the set was already complete.
          if (!TERMINAL.includes(deal.status) &&
              store.signedCount(deal) === deal.buyers.length) {
            await store.submit(deal);
          }
          await reconcileSettled(store, deal);
          extra = { signedBy: buyer.address, duplicate };
        } else if (request.method === 'POST' && action === 'sep7') {
          // SEP-7 callback from a mobile wallet. Same merge path as
          // the paste box: addSignature checks hash and signer, and
          // submits when the last signature lands.
          if (rateLimited(`sign:${ip}`, LIMITS.signPerMinute, 60000)) {
            return send(429, { error: 'too many signature attempts, slow down' });
          }
          const body = bodyObject(await readBody(request));
          const { buyer, duplicate } = await store.addSignature(deal, body.xdr || body.signedXdr);
          if (!TERMINAL.includes(deal.status) &&
              store.signedCount(deal) === deal.buyers.length) {
            await store.submit(deal);
          }
          await reconcileSettled(store, deal);
          extra = { signedBy: buyer.address, duplicate, via: 'sep7-callback' };
        } else if (request.method === 'POST' && action === 'preflight') {
          if (rateLimited(`preflight:${ip}`, LIMITS.preflightPerMinute, 60000)) {
            return send(429, { error: 'too many checks, slow down' });
          }
          if (!TERMINAL.includes(deal.status) &&
              deal.status !== 'filling' && deal.status !== 'locking') {
            deal.checks = await store.preflight(deal);
          }
          await reconcileSettled(store, deal);
        } else if (request.method === 'POST' && action === 'submit') {
          if (rateLimited(`submit:${ip}`, LIMITS.submitPerMinute, 60000)) {
            return send(429, { error: 'too many submit attempts, slow down' });
          }
          if (deal.status === 'filling' || deal.status === 'locking') {
            throw new DealError(409, 'spots are still open. Signing starts when the group is full.');
          }
          if (!TERMINAL.includes(deal.status) &&
              store.signedCount(deal) !== deal.buyers.length) {
            throw new DealError(409, 'not everyone has signed yet');
          }
          await store.submit(deal);
          await reconcileSettled(store, deal);
        } else if (request.method === 'POST' && action === 'join' && store.join) {
          if (rateLimited(`join:${ip}`, LIMITS.joinPerMinute, 60000)) {
            return send(429, { error: 'too many join attempts, slow down' });
          }
          const body = bodyObject(await readBody(request));
          await store.join(deal, body.address);
        } else if (request.method === 'POST' && action === 'release' && store.release) {
          if (rateLimited(`release:${ip}`, LIMITS.releasePerMinute, 60000)) {
            return send(429, { error: 'too many release attempts, slow down' });
          }
          const body = bodyObject(await readBody(request));
          await store.release(deal, body.adminToken, body.address);
        } else if (request.method === 'POST' && action === 'lock' && store.lockDeal) {
          if (rateLimited(`lock:${ip}`, LIMITS.lockPerMinute, 60000)) {
            return send(429, { error: 'too many lock attempts, slow down' });
          }
          await store.lockDeal(deal);
        } else if (request.method === 'POST' && action === 'cancel') {
          if (rateLimited(`cancel:${ip}`, LIMITS.cancelPerMinute, 60000)) {
            return send(429, { error: 'too many cancel attempts, slow down' });
          }
          const body = bodyObject(await readBody(request));
          await store.cancel(deal, body.adminToken);
        } else {
          return send(404, { error: 'not found' });
        }

        const after = snapshot(deal);
        const changed = JSON.stringify(before) !== JSON.stringify(after);
        if (changed || action) await writeState(ctx, url.origin, deal, secret);
        const view = { ...store.publicView(deal), ...extra };
        // Hand back the newest link after every action, and on a view
        // that merged newer state, so the address bar always carries
        // the latest signatures.
        if (action || changed ||
            Object.keys(after.sigs).length !==
              row.buyers.filter(b => b.signature).length ||
            after.status !== row.status) {
          view.dealPath = '/deal?t=' + await sealRow(secret, dealToRow(deal));
        }
        return send(200, view);
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      if (e instanceof DealError || e instanceof SorobanModeError ||
          e instanceof PasskeyRelayError || e instanceof x402.X402Error) {
        return send(e.status, { error: e.message });
      }
      console.error('worker error:', e.message);
      return send(500, { error: 'something broke on our side, the deal state is unchanged' });
    }
  },
};
