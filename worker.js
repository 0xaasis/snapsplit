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
import { Keypair, Asset, server as horizon } from './lib/stellar.js';
import indexHtml from './public/index.html';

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
  return {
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
  const plain = new TextEncoder().encode(JSON.stringify(row));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('snapsplit-deal-v1') },
    key, plain);
  const bytes = Buffer.concat([Buffer.from(iv), Buffer.from(sealed)]);
  return 'v1.' + bytes.toString('base64url');
}

async function openToken(secret, token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS ||
      !token.startsWith('v1.')) return null;
  try {
    const bytes = Buffer.from(token.slice(3), 'base64url');
    const key = await tokenKey(secret);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, 12),
        additionalData: new TextEncoder().encode('snapsplit-deal-v1') },
      key, bytes.subarray(12));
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
    if (state.row.unsignedXdr && !deal.unsignedXdr) {
      deal.unsignedXdr = state.row.unsignedXdr;
      deal.canonicalHash = state.row.canonicalHash
        ? Buffer.from(state.row.canonicalHash, 'hex') : null;
      deal.coordinatorPublic = state.row.coordinatorPublic;
      deal.txSequence = state.row.txSequence;
      deal.expiresAt = state.row.expiresAt;
    }
  }
  for (const b of deal.buyers) {
    if (!b.signature && b.address && state.sigs && state.sigs[b.address]) {
      b.signature = Buffer.from(state.sigs[b.address], 'base64');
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

async function readState(origin, id) {
  if (memoryState.has(id)) return memoryState.get(id);
  try {
    const hit = await caches.default.match(stateKey(origin, id));
    if (hit) {
      const state = await hit.json();
      memoryState.set(id, state);
      return state;
    }
  } catch { /* cache is a bonus, the link still works without it */ }
  return null;
}

function writeState(ctx, origin, deal) {
  const state = snapshot(deal);
  if (memoryState.size > 500) memoryState.clear();
  memoryState.set(deal.id, state);
  try {
    const res = new Response(JSON.stringify(state), {
      headers: { 'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=86400' },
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

function send(status, body, type = 'application/json') {
  return new Response(type === 'application/json' ? JSON.stringify(body) : body, {
    status,
    headers: {
      'Content-Type': type,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'unsafe-inline' https://esm.sh; " +
        "style-src 'unsafe-inline'; connect-src 'self' https://esm.sh; " +
        "img-src 'self' data:; base-uri 'none'; form-action 'none'; " +
        "frame-ancestors 'none'",
      'Cache-Control': 'no-store',
    },
  });
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 16384) throw new DealError(413, 'request too large');
  if (!text) return {};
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
      if (request.method === 'GET' &&
          url.pathname === '/snapsplit-demo-90s.mp4' && env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      if (request.method === 'GET' && url.pathname === '/health') {
        return send(200, { ok: true, network: 'testnet', hosted: true });
      }
      if (!secret) {
        return send(500, { error: 'hosted demo is not configured yet' });
      }
      const store = new DealStore({ dataFile: null });

      if (request.method === 'POST' && url.pathname === '/api/deals') {
        if (rateLimited(`create:${ip}`, LIMITS.createPerHour, 3600000)) {
          return send(429, { error: 'too many deals from this address, try later' });
        }
        const { deal, adminToken } = await store.create(await readBody(request));
        writeState(ctx, url.origin, deal);
        const token = await sealRow(secret, dealToRow(deal));
        return send(201, {
          ...store.publicView(deal),
          dealPath: `/deal?t=${token}`,
          adminToken,
        });
      }

      const match = url.pathname.match(/^\/api\/deals\/([^/]+)(\/(sign|submit|cancel|preflight|join|release|lock))?$/);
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
        mergeState(deal, await readState(url.origin, deal.id));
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
        if (changed || action) writeState(ctx, url.origin, deal);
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
      if (e instanceof DealError) return send(e.status, { error: e.message });
      console.error('worker error:', e.message);
      return send(500, { error: 'something broke on our side, the deal state is unchanged' });
    }
  },
};
