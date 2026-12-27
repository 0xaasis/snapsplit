// SnapSplit server. Plain Node http, no framework. Testnet only.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { DealStore, DealError, TERMINAL } = require('./lib/deals');
const { prepareSorobanDeal, submitSorobanDeal, SorobanModeError } = require('./lib/sorobanMode');
const { relayPasskeyDeploy, checkPasskeyWallet, preparePasskeyTestDeal, PasskeyRelayError } = require('./lib/passkeyRelay');
const x402 = require('./lib/x402');
const crypto = require('crypto');

function createServer(options = {}) {
  // Deals persist across restarts by default. Tests and the demo pass
  // dataFile: null to stay in memory.
  const dataFile = options.dataFile !== undefined ? options.dataFile
    : (process.env.SNAP_DATA_FILE || path.join(__dirname, 'data', 'deals.json'));
  const store = new DealStore({
    coordinatorPool: options.coordinatorPool ||
      (process.env.COORDINATOR_POOL || '').split(',').map(s => s.trim()).filter(Boolean),
    dataFile,
  });
  const sorobanSecret = options.sorobanSecret || process.env.SNAP_TOKEN_SECRET ||
    crypto.randomBytes(32).toString('hex');
  if (sorobanSecret.length < 32) {
    throw new Error('SNAP_TOKEN_SECRET must be at least 32 characters');
  }
  const limits = {
    createPerHour: options.createPerHour ?? 30,
    badTokenPerMinute: options.badTokenPerMinute ?? 20,
    signPerMinute: options.signPerMinute ?? 60,
    preflightPerMinute: options.preflightPerMinute ?? 30,
    submitPerMinute: options.submitPerMinute ?? 20,
    cancelPerMinute: options.cancelPerMinute ?? 20,
    joinPerMinute: options.joinPerMinute ?? 60,
    releasePerMinute: options.releasePerMinute ?? 20,
    lockPerMinute: options.lockPerMinute ?? 20,
  };
  const hits = new Map();
  function rateLimited(key, max, windowMs) {
    const now = Date.now();
    const list = (hits.get(key) || []).filter(t => now - t < windowMs);
    list.push(now);
    hits.set(key, list);
    return list.length > max;
  }
  // Evict stale rate-limit keys and old final deals so neither map
  // grows forever on a long-running server.
  const janitor = setInterval(() => {
    const now = Date.now();
    for (const [key, list] of hits) {
      const fresh = list.filter(t => now - t < 3600000);
      if (fresh.length) hits.set(key, fresh);
      else hits.delete(key);
    }
    store.sweep();
  }, 60000);
  janitor.unref();

  function send(res, status, body, type = 'application/json', extraHeaders = {}) {
    res.writeHead(status, {
      ...extraHeaders,
      'Content-Type': type,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      // The page is one inline script plus pinned SDKs from esm.sh
      // (Varial, smart-account-kit). The passkey kit talks to testnet
      // RPC, the smart account indexer, friendbot and Horizon from
      // the browser; those four hosts are named, nothing else loads.
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self' 'unsafe-inline' https://esm.sh; " +
        "style-src 'unsafe-inline'; connect-src 'self' https://esm.sh " +
        "https://soroban-testnet.stellar.org https://testnet.mercurydata.app " +
        "https://friendbot.stellar.org https://horizon-testnet.stellar.org; " +
        "img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; " +
        "frame-ancestors 'none'",
      'Cache-Control': 'no-store',
    });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', c => {
        size += c.length;
        if (size <= 16384) chunks.push(c); // keep draining, drop the rest
      });
      req.on('end', () => {
        if (size > 16384) return reject(new DealError(413, 'request too large'));
        const text = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
        if (!text) return resolve({});
        // SEP-7 wallets POST the signed XDR back as a form field.
        // Everything else here speaks JSON. Accept both, same rules.
        if ((req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) {
          const form = new URLSearchParams(text);
          return resolve({ xdr: form.get('xdr') || form.get('signedXdr') || '' });
        }
        try { resolve(JSON.parse(text)); }
        catch { reject(new DealError(400, 'body must be JSON')); }
      });
      req.on('error', reject);
    });
  }
  // Bodies that are null, a list, or a bare string are bad input, not a crash.
  function bodyObject(body) {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new DealError(400, 'body must be a JSON object');
    }
    return body;
  }

  const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { return send(res, 400, { error: 'bad request path' }); }
    const ip = req.socket.remoteAddress || 'unknown';
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/deal')) {
        return send(res, 200, indexHtml, 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/og.png') {
        return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'og.png')), 'image/png');
      }
      if (req.method === 'GET' && url.pathname === '/qr.js') {
        return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'qr.js'), 'utf8'),
          'text/javascript; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/passkey-kit.js') {
        return send(res, 200,
          fs.readFileSync(path.join(__dirname, 'public', 'passkey-kit.js'), 'utf8'),
          'text/javascript; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/snapsplit-demo-90s.mp4') {
        const video = path.join(__dirname, 'docs', 'snapsplit-demo-90s.mp4');
        if (fs.existsSync(video)) return send(res, 200, fs.readFileSync(video), 'video/mp4');
        return send(res, 404, { error: 'not found' });
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { ok: true, network: 'testnet' });
      }
      if (req.method === 'POST' && url.pathname === '/api/deals') {
        if (rateLimited(`create:${ip}`, limits.createPerHour, 3600000)) {
          return send(res, 429, { error: 'too many deals from this address, try later' });
        }
        const { deal, buyerToken, adminToken } = await store.create(await readBody(req));
        return send(res, 201, {
          ...store.publicView(deal),
          dealPath: `/deal?t=${buyerToken}`,
          adminToken,
        });
      }
      if (req.method === 'POST' &&
          (url.pathname === '/api/soroban/prepare' || url.pathname === '/api/soroban/submit')) {
        if (rateLimited(`soroban:${ip}`, limits.submitPerMinute, 60000)) {
          return send(res, 429, { error: 'too many soroban attempts, slow down' });
        }
        const body = bodyObject(await readBody(req));
        const out = url.pathname.endsWith('prepare')
          ? await prepareSorobanDeal(body, sorobanSecret)
          : await submitSorobanDeal(body, sorobanSecret);
        return send(res, 200, out);
      }
      // Passkey smart wallet: the browser kit deploys through this
      // narrow relay (smart account deploys only, see
      // lib/passkeyRelay.js), and the one-tap test deal pairs the
      // passkey buyer with a labelled demo buyer.
      if (req.method === 'POST' && url.pathname === '/api/passkey/relay') {
        if (rateLimited(`passkey-relay:${ip}`, 10, 3600000)) {
          return send(res, 429, { success: false, error: 'too many wallet creations from this address, try later' });
        }
        const body = bodyObject(await readBody(req));
        return send(res, 200, await relayPasskeyDeploy(body));
      }
      if (req.method === 'POST' && url.pathname === '/api/passkey/check') {
        if (rateLimited(`soroban:${ip}`, limits.submitPerMinute, 60000)) {
          return send(res, 429, { error: 'too many checks, slow down' });
        }
        const body = bodyObject(await readBody(req));
        return send(res, 200, await checkPasskeyWallet(body));
      }
      if (req.method === 'POST' && url.pathname === '/api/passkey/test-deal') {
        if (rateLimited(`soroban:${ip}`, limits.submitPerMinute, 60000)) {
          return send(res, 429, { error: 'too many soroban attempts, slow down' });
        }
        const body = bodyObject(await readBody(req));
        return send(res, 200, await preparePasskeyTestDeal(body, sorobanSecret));
      }
      // x402-style agent deals. Same classic deal underneath, same
      // signature checks, a machine-readable 402 on top. Creating a
      // deal answers 402 because the resource an agent wants, a
      // settled group checkout, is not delivered until every buyer
      // in accepts[] has approved. See lib/x402.js for the honest
      // scope of "x402-style" here.
      const agentReply = (deal, tokenText, extra = {}) => {
        const view = store.publicView(deal);
        const origin = `http://${req.headers.host || 'localhost'}`;
        const agentPath = `/api/agent/deals/${tokenText}`;
        const body = { ...view, ...extra, agentPath };
        if (deal.status === 'settled' || TERMINAL.includes(deal.status)) {
          const receipt = x402.paymentResponse(deal, view);
          return send(res, deal.status === 'settled' ? 200 : 410,
            { ...body, x402: receipt },
            'application/json',
            { 'PAYMENT-RESPONSE': x402.encodeHeader(receipt) });
        }
        const required = x402.paymentRequired(deal, view, {
          resourceUrl: origin + agentPath,
          approveUrl: origin + agentPath + '/approve',
          error: store.signedCount(deal) === deal.buyers.length
            ? (deal.statusReason ||
              'Every buyer approved, settlement needs a retry: POST ' +
              agentPath + '/settle')
            : undefined,
        });
        const status = store.signedCount(deal) === deal.buyers.length
          ? 409 : 402;
        return send(res, status, { ...body, x402: required },
          'application/json',
          { 'PAYMENT-REQUIRED': x402.encodeHeader(required) });
      };
      if (req.method === 'POST' && url.pathname === '/api/agent/deals') {
        if (rateLimited(`create:${ip}`, limits.createPerHour, 3600000)) {
          return send(res, 429, { error: 'too many deals from this address, try later' });
        }
        const body = bodyObject(await readBody(req));
        x402.checkAgentDealInput(body);
        const { deal, buyerToken, adminToken } = await store.create(body);
        return agentReply(deal, buyerToken, {
          dealPath: `/deal?t=${buyerToken}`, adminToken,
        });
      }
      const agentMatch = url.pathname.match(
        /^\/api\/agent\/deals\/([^/]+)(\/(approve|settle))?$/);
      if (agentMatch) {
        let tokenText;
        try { tokenText = decodeURIComponent(agentMatch[1]); }
        catch { return send(res, 400, { error: 'deal link is malformed' }); }
        const deal = store.byToken(tokenText);
        if (!deal) {
          if (rateLimited(`bad:${ip}`, limits.badTokenPerMinute, 60000)) {
            return send(res, 429, { error: 'too many attempts, slow down' });
          }
          return send(res, 404, { error: 'deal not found' });
        }
        x402.checkAgentDeal(deal);
        const action = agentMatch[3];
        if (req.method === 'GET' && !action) return agentReply(deal, tokenText);
        if (req.method === 'POST' && action === 'approve') {
          if (rateLimited(`sign:${ip}`, limits.signPerMinute, 60000)) {
            return send(res, 429, { error: 'too many signature attempts, slow down' });
          }
          const body = bodyObject(await readBody(req));
          const signedXdr = x402.parseApproval(
            req.headers['payment-signature'] || req.headers['x-payment'],
            body);
          const { buyer, duplicate } = await store.addSignature(deal, signedXdr);
          return agentReply(deal, tokenText,
            { signedBy: buyer.address, duplicate });
        }
        if (req.method === 'POST' && action === 'settle') {
          if (rateLimited(`submit:${ip}`, limits.submitPerMinute, 60000)) {
            return send(res, 429, { error: 'too many submit attempts, slow down' });
          }
          await readBody(req).catch(() => ({}));
          if (!TERMINAL.includes(deal.status) &&
              store.signedCount(deal) === deal.buyers.length) {
            await store.submit(deal);
          }
          return agentReply(deal, tokenText);
        }
      }
      const match = url.pathname.match(/^\/api\/deals\/([^/]+)(\/(sign|submit|cancel|preflight|join|release|lock|sep7))?$/);
      if (match) {
        let tokenText;
        try { tokenText = decodeURIComponent(match[1]); }
        catch { return send(res, 400, { error: 'deal link is malformed' }); }
        const deal = store.byToken(tokenText);
        if (!deal) {
          // Same answer for a wrong token and a deal that never existed.
          if (rateLimited(`bad:${ip}`, limits.badTokenPerMinute, 60000)) {
            return send(res, 429, { error: 'too many attempts, slow down' });
          }
          return send(res, 404, { error: 'deal not found' });
        }
        const action = match[3];
        if (req.method === 'GET' && !action) return send(res, 200, store.publicView(deal));
        if (req.method === 'POST' && action === 'sign') {
          if (rateLimited(`sign:${ip}`, limits.signPerMinute, 60000)) {
            return send(res, 429, { error: 'too many signature attempts, slow down' });
          }
          const body = bodyObject(await readBody(req));
          const { buyer, duplicate } = await store.addSignature(deal, body.signedXdr);
          return send(res, 200, {
            ...store.publicView(deal),
            signedBy: buyer.address, duplicate,
          });
        }
        if (req.method === 'POST' && action === 'sep7') {
          // SEP-7 callback: a mobile wallet signed the deal XDR and
          // POSTs it back here (form field xdr, or JSON). Same merge
          // path as the paste box, same checks, nothing new trusted.
          if (rateLimited(`sign:${ip}`, limits.signPerMinute, 60000)) {
            return send(res, 429, { error: 'too many signature attempts, slow down' });
          }
          const body = bodyObject(await readBody(req));
          const { buyer, duplicate } = await store.addSignature(deal, body.xdr || body.signedXdr);
          return send(res, 200, {
            ...store.publicView(deal),
            signedBy: buyer.address, duplicate, via: 'sep7-callback',
          });
        }
        if (req.method === 'POST' && action === 'preflight') {
          if (rateLimited(`preflight:${ip}`, limits.preflightPerMinute, 60000)) {
            return send(res, 429, { error: 'too many checks, slow down' });
          }
          if (!TERMINAL.includes(deal.status) &&
              deal.status !== 'filling' && deal.status !== 'locking') {
            deal.checks = await store.preflight(deal);
            store.save();
          }
          return send(res, 200, store.publicView(deal));
        }
        if (req.method === 'POST' && action === 'submit') {
          if (rateLimited(`submit:${ip}`, limits.submitPerMinute, 60000)) {
            return send(res, 429, { error: 'too many submit attempts, slow down' });
          }
          // Final deals answer with their final state, unchanged.
          if (deal.status === 'filling' || deal.status === 'locking') {
            throw new DealError(409, 'spots are still open. Signing starts when the group is full.');
          }
          if (!TERMINAL.includes(deal.status) &&
              store.signedCount(deal) !== deal.buyers.length) {
            throw new DealError(409, 'not everyone has signed yet');
          }
          await store.submit(deal);
          return send(res, 200, store.publicView(deal));
        }
        if (req.method === 'POST' && action === 'join') {
          if (rateLimited(`join:${ip}`, limits.joinPerMinute, 60000)) {
            return send(res, 429, { error: 'too many join attempts, slow down' });
          }
          const body = bodyObject(await readBody(req));
          await store.join(deal, body.address);
          return send(res, 200, store.publicView(deal));
        }
        if (req.method === 'POST' && action === 'release') {
          if (rateLimited(`release:${ip}`, limits.releasePerMinute, 60000)) {
            return send(res, 429, { error: 'too many release attempts, slow down' });
          }
          const body = bodyObject(await readBody(req));
          await store.release(deal, body.adminToken, body.address);
          return send(res, 200, store.publicView(deal));
        }
        if (req.method === 'POST' && action === 'lock') {
          if (rateLimited(`lock:${ip}`, limits.lockPerMinute, 60000)) {
            return send(res, 429, { error: 'too many lock attempts, slow down' });
          }
          await store.lockDeal(deal);
          return send(res, 200, store.publicView(deal));
        }
        if (req.method === 'POST' && action === 'cancel') {
          if (rateLimited(`cancel:${ip}`, limits.cancelPerMinute, 60000)) {
            return send(res, 429, { error: 'too many cancel attempts, slow down' });
          }
          const body = bodyObject(await readBody(req));
          await store.cancel(deal, body.adminToken);
          return send(res, 200, store.publicView(deal));
        }
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof DealError || e instanceof SorobanModeError ||
          e instanceof PasskeyRelayError || e instanceof x402.X402Error) {
        return send(res, e.status, { error: e.message });
      }
      console.error('server error:', e.message);
      return send(res, 500, { error: 'something broke on our side, the deal state is unchanged' });
    }
  });
  server.dealStore = store;
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, () => {
    console.log(`SnapSplit on http://localhost:${port} (Stellar testnet)`);
  });
}

module.exports = { createServer };
