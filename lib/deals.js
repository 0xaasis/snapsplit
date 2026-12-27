// Deal state and the signature collection rules.
// The server builds one canonical transaction per deal. Buyers sign that
// exact envelope in their own wallet. We only merge a signature after
// checking the returned envelope hashes to the canonical hash and the
// signature verifies against an expected buyer. Nothing else is trusted.
//
// Deals persist to a JSON file so a restart does not kill open deals.
// That file holds each open deal's coordinator secret (a throwaway
// channel account that only pays the network fee). The secret is
// dropped the moment a deal reaches a final state, and the file is
// written owner-only. Treat it like a key file anyway.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  server, PASSPHRASE, MAX_STROOPS, isAddress, isContractAddress,
  isSorobanAddress, toStroops, fromStroops,
  parseAsset, quoteXlmForUsdc, fundTestnetAccount, loadAccountOrNull,
  balanceEntry, buildDealTx, Keypair, TransactionBuilder, Networks, Asset,
} = require('./stellar');

const MAX_BUYERS = 19; // 20 signature cap minus the coordinator
const TERMINAL = ['settled', 'failed', 'expired', 'cancelled'];
const TERMINAL_KEEP_MS = 24 * 3600 * 1000; // result page lives a day, then evict

function token() { return crypto.randomBytes(32).toString('base64url'); }
function tokenHash(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
function short(addr) { return addr.slice(0, 6) + '...' + addr.slice(-4); }

function sigBytes(decorated) {
  const raw = decorated.signature.value || decorated.signature;
  return Buffer.from(raw);
}

class DealError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasContractBuyer(buyers) {
  return buyers.some(b => b.address && isContractAddress(b.address));
}
const SMART_BUYER_NOTE = 'A smart wallet (C address) buyer is in this group. ' +
  'Classic payment ops cannot be sourced by a contract address, so this ' +
  'deal settles through Soroban mode on the deal page: every buyer signs ' +
  'their own auth entry and one contract call pays the merchant, or ' +
  'nobody pays. Classic signing is off for this deal.';

// Every check here runs before a coordinator account is funded, so junk
// input never burns a channel account. Bad types are 400, never 500.
function validateDealInput(input) {
  if (!isPlainObject(input)) throw new DealError(400, 'deal details must be a JSON object');
  let title = '';
  if (input.title !== undefined && input.title !== null) {
    if (typeof input.title !== 'string') throw new DealError(400, 'title must be text');
    title = input.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  }
  if (typeof input.merchant !== 'string' || !isAddress(input.merchant.trim())) {
    throw new DealError(400, 'merchant must be a valid G address');
  }
  const merchant = input.merchant.trim();
  // Open-slot deal: the merchant sets how many spots and the share each,
  // buyers claim spots from the link, and the transaction is only built
  // once every spot is claimed. Named buyers and open spots never mix.
  if (input.openSlots !== undefined && input.openSlots !== null) {
    if (Array.isArray(input.buyers) && input.buyers.length) {
      throw new DealError(400, 'choose one: named buyers, or open spots');
    }
    if (typeof input.openSlots !== 'number' || !Number.isInteger(input.openSlots) ||
        input.openSlots < 2 || input.openSlots > MAX_BUYERS) {
      throw new DealError(400, `open spots must be between 2 and ${MAX_BUYERS}`);
    }
    if (typeof input.shareEach !== 'string') {
      throw new DealError(400, 'share each must be text like "10" or "10.5"');
    }
    const shareEachStroops = toStroops(input.shareEach);
    if (shareEachStroops === null || shareEachStroops <= 0n) {
      throw new DealError(400, 'share each must be a positive amount with at most 7 decimals');
    }
    const buyers = Array.from({ length: input.openSlots }, () => ({
      address: null, shareStroops: shareEachStroops, claimedAt: null, claimExpiresAt: null,
    }));
    const totalStroops = shareEachStroops * BigInt(input.openSlots);
    if (totalStroops > MAX_STROOPS) throw new DealError(400, 'total is larger than any Stellar amount');
    if (input.total !== undefined && input.total !== null && input.total !== '') {
      if (typeof input.total !== 'string') throw new DealError(400, 'total must be text like "30"');
      const declared = toStroops(input.total);
      if (declared === null || declared !== totalStroops) {
        throw new DealError(400, 'spots times share each does not add up to the declared total');
      }
    }
    let assetInfo;
    try { assetInfo = parseAsset(input.asset); }
    catch (e) { throw new DealError(400, e.message); }
    let payWithXlm = false;
    if (input.payAsset !== undefined && input.payAsset !== null) {
      let pay;
      try { pay = parseAsset(input.payAsset); }
      catch (e) { throw new DealError(400, e.message); }
      if (pay.code !== 'XLM' || assetInfo.code !== 'USDC') {
        throw new DealError(400, 'paying in a different asset only works as: buyers pay XLM, merchant receives USDC');
      }
      payWithXlm = true;
    }
    const expirySeconds = input.expirySeconds === undefined ? 900 : input.expirySeconds;
    if (typeof expirySeconds !== 'number' || !Number.isInteger(expirySeconds) ||
        expirySeconds < 20 || expirySeconds > 86400) {
      throw new DealError(400, 'signing window must be between 20 seconds and 24 hours');
    }
    const joinSeconds = input.joinSeconds === undefined ? 86400 : input.joinSeconds;
    if (typeof joinSeconds !== 'number' || !Number.isInteger(joinSeconds) ||
        joinSeconds < 5 || joinSeconds > 86400) {
      throw new DealError(400, 'join window must be between 5 seconds and 24 hours');
    }
    // A claimed spot is held this long while the group fills, then it
    // frees itself. That is the anti-squatting clock.
    const claimSeconds = input.claimSeconds === undefined ? 7200 : input.claimSeconds;
    if (typeof claimSeconds !== 'number' || !Number.isInteger(claimSeconds) ||
        claimSeconds < 5 || claimSeconds > 86400) {
      throw new DealError(400, 'spot hold must be between 5 seconds and 24 hours');
    }
    return {
      title, merchant, buyers, totalStroops, assetInfo, payWithXlm, expirySeconds,
      mode: 'open', slots: input.openSlots, shareEachStroops, joinSeconds, claimSeconds,
    };
  }
  if (!Array.isArray(input.buyers)) throw new DealError(400, 'buyers must be a list');
  const buyersIn = input.buyers;
  if (buyersIn.length < 2) throw new DealError(400, 'a group deal needs at least 2 buyers');
  if (buyersIn.length > MAX_BUYERS) {
    throw new DealError(400, `max ${MAX_BUYERS} buyers per deal (Stellar allows 20 signatures, one is the coordinator)`);
  }
  const seen = new Set();
  const buyers = buyersIn.map((b, i) => {
    if (!isPlainObject(b)) throw new DealError(400, `buyer ${i + 1}: details missing`);
    if (typeof b.address !== 'string' || !isSorobanAddress(b.address.trim())) {
      throw new DealError(400, `buyer ${i + 1}: not a valid G or contract (C) address (muxed M addresses are not supported)`);
    }
    const address = b.address.trim();
    if (seen.has(address)) throw new DealError(400, `buyer ${i + 1}: duplicate buyer address`);
    seen.add(address);
    if (address === merchant) throw new DealError(400, 'merchant cannot also be a buyer in v1');
    if (typeof b.share !== 'string') {
      throw new DealError(400, `buyer ${i + 1}: share must be text like "10" or "10.5"`);
    }
    const shareStroops = toStroops(b.share);
    if (shareStroops === null || shareStroops <= 0n) {
      throw new DealError(400, `buyer ${i + 1}: share must be a positive amount with at most 7 decimals`);
    }
    return { address, shareStroops };
  });
  const totalStroops = buyers.reduce((sum, b) => sum + b.shareStroops, 0n);
  if (totalStroops > MAX_STROOPS) throw new DealError(400, 'total is larger than any Stellar amount');
  if (input.total !== undefined && input.total !== null && input.total !== '') {
    if (typeof input.total !== 'string') throw new DealError(400, 'total must be text like "30"');
    const declared = toStroops(input.total);
    if (declared === null || declared !== totalStroops) {
      throw new DealError(400, 'shares do not add up to the declared total');
    }
  }
  let assetInfo;
  try { assetInfo = parseAsset(input.asset); }
  catch (e) { throw new DealError(400, e.message); }
  // Path deals: buyers pay XLM, merchant receives exact USDC. Only that
  // one direction in v1, anything else is refused instead of guessed at.
  let payWithXlm = false;
  if (input.payAsset !== undefined && input.payAsset !== null) {
    let pay;
    try { pay = parseAsset(input.payAsset); }
    catch (e) { throw new DealError(400, e.message); }
    if (pay.code !== 'XLM' || assetInfo.code !== 'USDC') {
      throw new DealError(400, 'paying in a different asset only works as: buyers pay XLM, merchant receives USDC');
    }
    payWithXlm = true;
  }
  if (payWithXlm && hasContractBuyer(buyers)) {
    throw new DealError(400, 'paying XLM for exact USDC is a classic path payment, ' +
      'which a smart wallet buyer cannot source. Use a plain XLM or USDC deal ' +
      'and settle it through Soroban mode.');
  }
  const expirySeconds = input.expirySeconds === undefined ? 900 : input.expirySeconds;
  if (typeof expirySeconds !== 'number' || !Number.isInteger(expirySeconds) ||
      expirySeconds < 20 || expirySeconds > 86400) {
    throw new DealError(400, 'signing window must be between 20 seconds and 24 hours');
  }
  return {
    title, merchant, buyers, totalStroops, assetInfo, payWithXlm, expirySeconds,
    mode: 'named', slots: buyers.length, shareEachStroops: null,
    joinSeconds: null, claimSeconds: null,
  };
}

class DealStore {
  // coordinatorPool: optional pre-funded secret keys. Each deal takes one
  // channel account out of the pool and never gives it back. With no pool
  // (the normal run) a fresh account is made and friendbot-funded per deal.
  // dataFile: where deals persist. Null means memory only (tests, demo).
  constructor({ coordinatorPool = [], dataFile = null } = {}) {
    this.deals = new Map(); // tokenHash -> deal
    this.pool = [...coordinatorPool];
    this.dataFile = dataFile;
    if (this.dataFile) this.load();
  }

  load() {
    let raw;
    try { raw = fs.readFileSync(this.dataFile, 'utf8'); }
    catch { return; } // first run, no file yet
    let rows;
    try { rows = JSON.parse(raw); } catch { return; }
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      try {
        const deal = {
          ...row,
          buyers: row.buyers.map(b => ({
            address: b.address || null,
            claimedAt: b.claimedAt || null,
            claimExpiresAt: b.claimExpiresAt || null,
            shareStroops: BigInt(b.shareStroops),
            sendMaxStroops: b.sendMaxStroops ? BigInt(b.sendMaxStroops) : null,
            quoteStroops: b.quoteStroops ? BigInt(b.quoteStroops) : null,
            path: (b.path || []).map(p => p === 'native'
              ? Asset.native() : new Asset(p.code, p.issuer)),
            signature: b.signature ? Buffer.from(b.signature, 'base64') : null,
          })),
          totalStroops: BigInt(row.totalStroops),
          shareEachStroops: row.shareEachStroops ? BigInt(row.shareEachStroops) : null,
          canonicalHash: row.canonicalHash ? Buffer.from(row.canonicalHash, 'hex') : null,
          coordinator: row.coordinatorSecret
            ? Keypair.fromSecret(row.coordinatorSecret) : null,
          submitPromise: null, lockPromise: null, cancelling: false,
        };
        delete deal.coordinatorSecret;
        // Rows written before open spots existed have none of these.
        deal.coordinatorSequence = deal.coordinatorSequence || null;
        deal.mode = deal.mode || 'named';
        deal.slots = deal.slots || deal.buyers.length;
        deal.joinExpiresAt = deal.joinExpiresAt || null;
        deal.claimSeconds = deal.claimSeconds || null;
        deal.signingSeconds = deal.signingSeconds || 900;
        deal.lockError = deal.lockError || null;
        // A restart mid-lock leaves no lock promise behind. Back to
        // filling so the group can lock again instead of bricking.
        if (deal.status === 'locking') deal.status = 'filling';
        this.refreshExpiry(deal, false);
        this.deals.set(row.tokenHash, deal);
      } catch { /* one bad row should not block the rest */ }
    }
    this.sweep();
  }

  save() {
    if (!this.dataFile) return;
    const rows = [...this.deals.entries()].map(([tokenHashKey, d]) => ({
      tokenHash: tokenHashKey,
      id: d.id, title: d.title, merchant: d.merchant,
      buyers: d.buyers.map(b => ({
        address: b.address,
        claimedAt: b.claimedAt || null,
        claimExpiresAt: b.claimExpiresAt || null,
        shareStroops: b.shareStroops.toString(),
        sendMaxStroops: b.sendMaxStroops ? b.sendMaxStroops.toString() : null,
        quoteStroops: b.quoteStroops ? b.quoteStroops.toString() : null,
        path: (b.path || []).map(a => a.isNative() ? 'native'
          : { code: a.getCode(), issuer: a.getIssuer() }),
        signature: b.signature ? b.signature.toString('base64') : null,
      })),
      totalStroops: d.totalStroops.toString(),
      mode: d.mode, slots: d.slots,
      shareEachStroops: d.shareEachStroops ? d.shareEachStroops.toString() : null,
      joinExpiresAt: d.joinExpiresAt, claimSeconds: d.claimSeconds,
      signingSeconds: d.signingSeconds, lockError: d.lockError || null,
      assetCode: d.assetCode, assetIssuer: d.assetIssuer,
      payWithXlm: d.payWithXlm,
      coordinatorPublic: d.coordinatorPublic,
      coordinatorSequence: d.coordinatorSequence || null,
      // Secret only while the deal can still settle. Terminal deals
      // never write it back out.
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
    }));
    fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
    const tmp = this.dataFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 });
    fs.renameSync(tmp, this.dataFile);
  }

  // Drop old final deals so the store cannot grow forever.
  sweep() {
    const now = Date.now();
    let changed = false;
    for (const [key, deal] of this.deals) {
      this.refreshExpiry(deal, false);
      if (TERMINAL.includes(deal.status) &&
          now - (deal.terminalAt || deal.expiresAt) > TERMINAL_KEEP_MS) {
        this.deals.delete(key);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  async nextCoordinator() {
    if (this.pool.length) {
      const kp = Keypair.fromSecret(this.pool.shift());
      const account = await loadAccountOrNull(kp.publicKey());
      if (account) return { kp, account };
    }
    const kp = Keypair.random();
    const account = await fundTestnetAccount(kp.publicKey());
    return { kp, account };
  }

  async create(input) {
    const v = validateDealInput(input);
    // Path quotes before funding a coordinator: no route, no deal.
    // Open deals quote later, at lock time, when the buyers are known.
    if (v.payWithXlm && v.mode === 'named') {
      for (const buyer of v.buyers) {
        const quote = await quoteXlmForUsdc(buyer.shareStroops);
        if (!quote || !quote.sourceStroops) {
          throw new DealError(400, 'no XLM to USDC route on testnet right now, try a plain USDC deal');
        }
        buyer.quoteStroops = quote.sourceStroops;
        // 10 percent headroom over the quote. The buyer sees this cap
        // before signing and never pays above it.
        buyer.sendMaxStroops = quote.sourceStroops * 110n / 100n + 1n;
        buyer.path = quote.path;
      }
    }
    const { kp: coordinator, account } = await this.nextCoordinator();
    if (v.merchant === coordinator.publicKey() ||
        v.buyers.some(b => b.address && b.address === coordinator.publicKey())) {
      throw new DealError(400, 'coordinator cannot be merchant or buyer');
    }
    const id = crypto.randomBytes(16).toString('hex');
    // Named deals lock their transaction right away. Open deals wait:
    // no transaction exists until the last spot is claimed, so nobody
    // signs terms that could still change, and no signature goes stale
    // while spots fill. The coordinator is funded now either way, so
    // locking later is one build, not a funding race.
    const smartBuyer = hasContractBuyer(v.buyers);
    const tx = (v.mode === 'named' && !smartBuyer) ? buildDealTx({
      coordinatorAccount: account,
      merchant: v.merchant,
      buyers: v.buyers,
      asset: v.assetInfo.asset,
      expirySeconds: v.expirySeconds,
      memo: `snapsplit:${id.slice(0, 18)}`,
    }) : null;
    const buyerToken = token();
    const adminToken = token();
    const deal = {
      id,
      title: v.title,
      merchant: v.merchant,
      buyers: v.buyers.map(b => ({ ...b, signature: null })),
      totalStroops: v.totalStroops,
      assetCode: v.assetInfo.code,
      assetIssuer: v.assetInfo.issuer,
      payWithXlm: v.payWithXlm,
      mode: v.mode, slots: v.slots,
      shareEachStroops: v.shareEachStroops,
      joinExpiresAt: v.mode === 'open' ? Date.now() + v.joinSeconds * 1000 : null,
      claimSeconds: v.claimSeconds,
      signingSeconds: v.expirySeconds,
      lockError: null,
      coordinator,
      coordinatorPublic: coordinator.publicKey(),
      coordinatorSequence: account.sequence,
      txSequence: tx ? tx.sequence : null,
      canonicalHash: tx ? Buffer.from(tx.hash()) : null,
      unsignedXdr: tx ? tx.toXDR() : null,
      createdAt: Date.now(),
      expiresAt: v.mode === 'open'
        ? Date.now() + v.joinSeconds * 1000
        : Date.now() + v.expirySeconds * 1000,
      // filling | locking | open | blocked | settled | failed | expired | cancelled
      status: v.mode === 'open' ? 'filling' : 'open',
      statusReason: null,
      resultHash: null,
      envelopeXdr: null,
      adminHash: tokenHash(adminToken),
      checks: null,
      submitPromise: null, lockPromise: null, cancelling: false,
      terminalAt: null,
    };
    this.sweep();
    this.deals.set(tokenHash(buyerToken), deal);
    if (deal.mode === 'named') {
      deal.checks = smartBuyer
        ? { ok: false, problems: [SMART_BUYER_NOTE], checkedAt: new Date().toISOString() }
        : await this.preflight(deal).catch(() => null);
    }
    this.save();
    return { deal, buyerToken, adminToken };
  }

  byToken(t) {
    if (!t || typeof t !== 'string' || t.length > 100) return null;
    const deal = this.deals.get(tokenHash(t));
    if (deal) this.refreshExpiry(deal);
    return deal || null;
  }

  // Stale spot claims free themselves while a deal is filling. Once the
  // deal locks, claims are buyers and this never touches them.
  refreshClaims(deal) {
    if (deal.status !== 'filling') return false;
    let changed = false;
    for (const buyer of deal.buyers) {
      if (buyer.address && buyer.claimExpiresAt && Date.now() > buyer.claimExpiresAt) {
        buyer.address = null;
        buyer.claimedAt = null;
        buyer.claimExpiresAt = null;
        changed = true;
      }
    }
    return changed;
  }

  refreshExpiry(deal, persist = true) {
    let changed = this.refreshClaims(deal);
    if ((deal.status === 'filling' || deal.status === 'locking') &&
        deal.joinExpiresAt && Date.now() > deal.joinExpiresAt) {
      this.finish(deal, 'expired',
        'The join window closed before every spot was claimed. Nobody was charged.');
      changed = true;
    }
    if ((deal.status === 'open' || deal.status === 'blocked') &&
        Date.now() > deal.expiresAt &&
        this.signedCount(deal) !== deal.buyers.length) {
      this.finish(deal, 'expired',
        'The signing window closed before everyone signed. No buyer was charged.');
      changed = true;
    }
    // Blocked with every signature in: the signed transaction carries
    // expiresAt as its time bound, so after that plus a short grace
    // for a submit already in flight it can never apply. Expire it
    // instead of leaving it blocked forever. A deal with a resultHash
    // got a network verdict whose outcome is still being confirmed,
    // so that one is never expired here.
    if (deal.status === 'blocked' && !deal.resultHash && !deal.submitPromise &&
        Date.now() > deal.expiresAt + 120000 &&
        this.signedCount(deal) === deal.buyers.length) {
      this.finish(deal, 'expired',
        'The signing window closed while settlement was blocked, so the ' +
        'signed payment can no longer apply. No buyer was charged. ' +
        'Make a fresh deal to try again.');
      changed = true;
    }
    if (changed && persist) this.save();
  }

  claimedCount(deal) { return deal.buyers.filter(b => b.address).length; }

  verifyAdmin(deal, adminToken) {
    if (typeof adminToken !== 'string' || !adminToken) {
      throw new DealError(400, 'admin token must be the text token from deal creation');
    }
    const given = Buffer.from(tokenHash(adminToken), 'hex');
    const expected = Buffer.from(deal.adminHash, 'hex');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      throw new DealError(403, 'that is not the merchant admin token for this deal');
    }
  }

  // Claim one open spot. The claim itself is synchronous, before any
  // await, so two joins racing for the last spot cannot both win: the
  // second one sees no free spot. Locking happens after the claim.
  async join(deal, address) {
    this.refreshExpiry(deal);
    if (TERMINAL.includes(deal.status)) {
      throw new DealError(410, deal.statusReason || 'This deal is closed. Nobody can join it now.');
    }
    if (deal.status !== 'filling') {
      throw new DealError(409, 'every spot is claimed and the deal is locked. Joining is closed.');
    }
    if (typeof address !== 'string' || !isSorobanAddress(address.trim())) {
      throw new DealError(400, 'join with a valid G or contract (C) address (muxed M addresses are not supported)');
    }
    const addr = address.trim();
    if (deal.payWithXlm && isContractAddress(addr)) {
      throw new DealError(400,
        'a smart wallet buyer cannot join a pay-in-XLM deal. Join with a normal G wallet, or ask for a plain deal.');
    }
    if (addr === deal.merchant) throw new DealError(400, 'merchant cannot also be a buyer in v1');
    if (addr === deal.coordinatorPublic) throw new DealError(400, 'that address cannot join this deal');
    if (deal.buyers.some(b => b.address === addr)) {
      throw new DealError(409, 'that address already has a spot in this deal');
    }
    const spot = deal.buyers.find(b => !b.address);
    if (!spot) throw new DealError(409, 'every spot is claimed. Joining is closed.');
    spot.address = addr;
    spot.claimedAt = Date.now();
    spot.claimExpiresAt = Math.min(
      Date.now() + deal.claimSeconds * 1000, deal.joinExpiresAt);
    this.save();
    if (this.claimedCount(deal) === deal.slots) await this.lockDeal(deal);
    return deal;
  }

  // Merchant frees a claimed spot while the deal is still filling.
  // This is the answer to a squatter or a wrong address: no money has
  // moved, nobody has signed, the spot just opens again.
  async release(deal, adminToken, address) {
    this.verifyAdmin(deal, adminToken);
    this.refreshExpiry(deal);
    if (deal.status !== 'filling') {
      throw new DealError(409, 'spots can only be released while the deal is still filling');
    }
    if (typeof address !== 'string' || !address.trim()) {
      throw new DealError(400, 'say which address to release');
    }
    const spot = deal.buyers.find(b => b.address === address.trim());
    if (!spot) throw new DealError(404, 'that address does not hold a spot in this deal');
    spot.address = null;
    spot.claimedAt = null;
    spot.claimExpiresAt = null;
    deal.lockError = null;
    this.save();
    return deal;
  }

  // Every spot claimed: build the one canonical transaction now, start
  // the signing window now. Path quotes are taken here so they are
  // fresh. If locking fails the deal goes back to filling with the
  // claims kept and a plain reason, and anyone can retry the lock.
  async lockDeal(deal) {
    this.refreshExpiry(deal);
    if (deal.status === 'open' || deal.status === 'blocked') return deal;
    if (deal.lockPromise) return deal.lockPromise;
    if (deal.status !== 'filling' || this.claimedCount(deal) !== deal.slots) {
      throw new DealError(409, 'the deal locks when every spot is claimed');
    }
    deal.status = 'locking';
    deal.lockPromise = (async () => {
      try {
        if (deal.payWithXlm) {
          for (const buyer of deal.buyers) {
            const quote = await quoteXlmForUsdc(buyer.shareStroops);
            if (!quote || !quote.sourceStroops) {
              throw new Error('no XLM to USDC route on testnet right now');
            }
            buyer.quoteStroops = quote.sourceStroops;
            buyer.sendMaxStroops = quote.sourceStroops * 110n / 100n + 1n;
            buyer.path = quote.path;
          }
        }
        const account = await server.loadAccount(deal.coordinatorPublic);
        if (TERMINAL.includes(deal.status) || deal.cancelling) return deal;
        // A filling cancel bumps the coordinator sequence on chain.
        // A stale copy of the link that still thinks spots are open
        // sees the moved sequence here and cannot lock or settle.
        if (deal.coordinatorSequence != null &&
            BigInt(account.sequence) !== BigInt(deal.coordinatorSequence)) {
          this.finish(deal, 'cancelled',
            'Cancelled by the merchant. Collected signatures can no longer be used and nobody was charged.');
          this.save();
          return deal;
        }
        if (Date.now() > deal.joinExpiresAt) {
          this.finish(deal, 'expired',
            'The join window closed before every spot was claimed. Nobody was charged.');
          this.save();
          return deal;
        }
        if (hasContractBuyer(deal.buyers)) {
          if (deal.payWithXlm) {
            throw new Error('a smart wallet buyer claimed a spot in a classic ' +
              'path payment deal, which they cannot source. Release that spot ' +
              'or make a plain deal and use Soroban mode');
          }
          deal.txSequence = null;
          deal.canonicalHash = null;
          deal.unsignedXdr = null;
          deal.expiresAt = Date.now() + deal.signingSeconds * 1000;
          deal.status = 'open';
          deal.lockError = null;
          deal.checks = { ok: false, problems: [SMART_BUYER_NOTE],
            checkedAt: new Date().toISOString() };
          this.save();
          return deal;
        }
        const asset = deal.assetCode === 'XLM' ? Asset.native()
          : new Asset(deal.assetCode, deal.assetIssuer);
        const tx = buildDealTx({
          coordinatorAccount: account,
          merchant: deal.merchant,
          buyers: deal.buyers,
          asset,
          expirySeconds: deal.signingSeconds,
          memo: `snapsplit:${deal.id.slice(0, 18)}`,
        });
        deal.txSequence = tx.sequence;
        deal.canonicalHash = Buffer.from(tx.hash());
        deal.unsignedXdr = tx.toXDR();
        deal.expiresAt = Date.now() + deal.signingSeconds * 1000;
        deal.status = 'open';
        deal.lockError = null;
        deal.checks = await this.preflight(deal).catch(() => null);
        this.save();
        return deal;
      } catch (e) {
        if (!TERMINAL.includes(deal.status)) {
          deal.status = 'filling';
          // Only our own plain lock messages reach the page. Raw
          // network/SDK errors stay server-side.
          const known = /^(a smart wallet buyer|no XLM to USDC route)/.test(e.message || '')
            ? e.message
            : 'the network could not be reached to lock it';
          deal.lockError = 'The group is full but the deal could not lock yet: ' +
            known + '. Nobody has signed and no buyer was charged. Try locking again.';
          this.save();
        }
        return deal;
      }
    })();
    try { return await deal.lockPromise; }
    finally { deal.lockPromise = null; }
  }

  // One door into a final state: stamp it, drop the coordinator secret.
  finish(deal, status, reason) {
    deal.status = status;
    deal.statusReason = reason;
    deal.terminalAt = Date.now();
    deal.coordinator = null;
  }

  signedCount(deal) { return deal.buyers.filter(b => b.signature).length; }

  // Reads only. Classic payments cannot be simulated, so we check every
  // balance and trustline ourselves before asking the network to apply.
  // Messages say who has to do what, in plain words.
  async preflight(deal) {
    if (deal.status === 'filling' || deal.status === 'locking') {
      return {
        ok: false,
        problems: ['Spots are still open. Balance checks run when the group is full and the deal locks.'],
        checkedAt: new Date().toISOString(),
      };
    }
    if (hasContractBuyer(deal.buyers)) {
      return { ok: false, problems: [SMART_BUYER_NOTE],
        checkedAt: new Date().toISOString() };
    }
    const problems = [];
    const [merchantAcct, coordinatorAcct, ...buyerAccts] = await Promise.all([
      loadAccountOrNull(deal.merchant),
      loadAccountOrNull(deal.coordinatorPublic),
      ...deal.buyers.map(b => loadAccountOrNull(b.address)),
    ]);
    if (!merchantAcct) {
      problems.push('The merchant account does not exist on testnet yet. ' +
        'The merchant needs to fund it first, then check again.');
    } else if (deal.assetCode !== 'XLM') {
      const line = balanceEntry(merchantAcct, deal.assetCode, deal.assetIssuer);
      if (!line) {
        problems.push(`The merchant has no ${deal.assetCode} trustline for this issuer yet. ` +
          'The merchant needs to add that trustline in their wallet, then check again.');
      } else {
        const headroom = toStroops(line.limit) - toStroops(line.balance) -
          toStroops(line.buying_liabilities || '0');
        if (headroom < deal.totalStroops) {
          problems.push('The merchant trustline limit has no room for the full total. ' +
            'The merchant needs to raise the limit, then check again.');
        }
        if (line.is_authorized === false) {
          problems.push('The merchant trustline is not authorized by the issuer yet.');
        }
      }
    }
    for (let i = 0; i < deal.buyers.length; i++) {
      const buyer = deal.buyers[i];
      const acct = buyerAccts[i];
      const label = `Buyer ${i + 1} (${short(buyer.address)})`;
      if (!acct) {
        problems.push(`${label} account does not exist on testnet yet. ` +
          'That buyer needs to fund their wallet first.');
        continue;
      }
      // Multisig: a payment needs the medium threshold. If one signature
      // from the master key cannot reach it, this deal can never settle
      // as built, so say so before anyone signs.
      const master = (acct.signers || []).find(s => s.key === buyer.address);
      const masterWeight = master ? master.weight : 0;
      const medThreshold = acct.thresholds ? acct.thresholds.med_threshold : 0;
      if (masterWeight < medThreshold) {
        problems.push(`${label} wallet needs more than one signature to pay ` +
          `(multisig threshold ${medThreshold}, this key has weight ${masterWeight}). ` +
          'SnapSplit v1 works with single-signer wallets, so this buyer cannot join as set up.');
        continue;
      }
      if (deal.payWithXlm) {
        const line = balanceEntry(acct, 'XLM');
        const reserve = BigInt(2 + (acct.subentry_count || 0)) * 5000000n;
        const spendable = toStroops(line.balance) -
          toStroops(line.selling_liabilities || '0') - reserve;
        if (spendable < buyer.sendMaxStroops) {
          problems.push(`${label} needs up to ${fromStroops(buyer.sendMaxStroops)} XLM ` +
            `available to cover their ${fromStroops(buyer.shareStroops)} USDC share. ` +
            'Top up that wallet, then check again.');
        } else {
          const quote = await quoteXlmForUsdc(buyer.shareStroops);
          if (!quote || quote.sourceStroops > buyer.sendMaxStroops) {
            problems.push('The XLM to USDC price moved past the cap the group agreed to. ' +
              'This deal cannot settle at the signed terms. Make a fresh deal for a new quote.');
          }
        }
        continue;
      }
      const line = balanceEntry(acct, deal.assetCode, deal.assetIssuer);
      if (!line) {
        problems.push(`${label} has no ${deal.assetCode} trustline for this issuer yet. ` +
          'That buyer needs to add the trustline in their wallet, then check again.');
        continue;
      }
      let spendable = toStroops(line.balance) - toStroops(line.selling_liabilities || '0');
      if (deal.assetCode === 'XLM') {
        const reserve = BigInt(2 + (acct.subentry_count || 0)) * 5000000n;
        spendable -= reserve;
      } else if (line.is_authorized === false) {
        problems.push(`${label} trustline is not authorized by the issuer yet.`);
      }
      if (spendable < buyer.shareStroops) {
        problems.push(`${label} does not have enough ${deal.assetCode} yet. ` +
          `They need ${fromStroops(buyer.shareStroops)} ${deal.assetCode} available` +
          (deal.assetCode === 'XLM' ? ' on top of the small account reserve' : '') +
          '. Top up that wallet, then check again.');
      }
    }
    if (coordinatorAcct && BigInt(coordinatorAcct.sequence) >= BigInt(deal.txSequence)) {
      problems.push('This deal can no longer settle. Its one transaction slot was already used. ' +
        'Make a fresh deal.');
    }
    return { ok: problems.length === 0, problems, checkedAt: new Date().toISOString() };
  }

  // Accept one buyer's signed envelope. Returns the buyer who signed.
  async addSignature(deal, signedXdr) {
    this.refreshExpiry(deal);
    if (TERMINAL.includes(deal.status)) {
      throw new DealError(410, deal.statusReason || 'This deal is closed. Nobody can sign it now.');
    }
    if (deal.status === 'filling' || deal.status === 'locking') {
      throw new DealError(409, 'spots are still open. Signing starts when the group is full and the deal locks.');
    }
    if (!deal.unsignedXdr) {
      throw new DealError(409, SMART_BUYER_NOTE);
    }
    if (typeof signedXdr !== 'string' || !signedXdr || signedXdr.length > 16000) {
      throw new DealError(400, 'signed transaction missing or too large');
    }
    let tx;
    try { tx = TransactionBuilder.fromXDR(signedXdr, PASSPHRASE); }
    catch { throw new DealError(400, 'could not parse that signed transaction'); }
    if (tx instanceof require('@stellar/stellar-sdk').FeeBumpTransaction) {
      throw new DealError(400, 'fee-bump envelopes are not accepted as a signature');
    }
    if (!Buffer.from(tx.hash()).equals(deal.canonicalHash)) {
      throw new DealError(400, 'that transaction does not match this deal (amount, destination or terms changed). Nothing was merged.');
    }
    // Find which expected buyer actually signed, cryptographically.
    // The hint on a decorated signature proves nothing on its own.
    let signer = null;
    let foreign = false;
    let mainnetSigned = false;
    const mainnetTx = TransactionBuilder.fromXDR(signedXdr, Networks.PUBLIC);
    for (const decorated of tx.signatures) {
      const match = deal.buyers.find(b => b.address &&
        Keypair.fromPublicKey(b.address).verify(deal.canonicalHash, sigBytes(decorated)));
      if (match) {
        if (signer && signer !== match) throw new DealError(400, 'send one buyer signature at a time');
        signer = match;
      } else if (deal.buyers.some(b => b.address &&
        Keypair.fromPublicKey(b.address).verify(Buffer.from(mainnetTx.hash()), sigBytes(decorated)))) {
        mainnetSigned = true;
      } else {
        foreign = true;
      }
    }
    if (!signer && mainnetSigned) {
      throw new DealError(400, 'that signature was made for the main network. Switch the wallet to Test Network and sign again.');
    }
    if (!signer) throw new DealError(400, 'no valid signature from a buyer in this deal');
    if (foreign) throw new DealError(400, 'envelope carries an unexpected extra signature, refusing it');
    if (signer.signature) {
      // Double-click safe, and a retry after a blocked settle still
      // tries to settle instead of doing nothing.
      if (this.signedCount(deal) === deal.buyers.length &&
          (deal.status === 'open' || deal.status === 'blocked')) {
        try { await this.submit(deal); } catch { /* stays blocked, retry button remains */ }
      }
      return { buyer: signer, duplicate: true };
    }
    signer.signature = sigBytes(tx.signatures.find(d =>
      Keypair.fromPublicKey(signer.address).verify(deal.canonicalHash, sigBytes(d))));
    this.save();
    if (this.signedCount(deal) === deal.buyers.length) {
      // The signature is saved first. If settlement cannot even be
      // tried right now, the deal waits as blocked and anyone can
      // press try again. The signer never has to sign twice because
      // our submit path had a bad moment.
      try { await this.submit(deal); }
      catch {
        if (!TERMINAL.includes(deal.status)) {
          deal.status = 'blocked';
          deal.statusReason = 'Every signature is in. Settlement could not ' +
            'be tried just now, press try settling again. Nobody was charged.';
          this.save();
        }
      }
    }
    return { buyer: signer, duplicate: false };
  }

  mergedEnvelope(deal) {
    const tx = TransactionBuilder.fromXDR(deal.unsignedXdr, PASSPHRASE);
    if (deal.coordinator) tx.sign(deal.coordinator);
    for (const buyer of deal.buyers) {
      if (!buyer.signature) continue;
      const kp = Keypair.fromPublicKey(buyer.address);
      tx.addDecoratedSignature(new (require('@stellar/stellar-sdk').xdr.DecoratedSignature)({
        hint: kp.signatureHint(),
        signature: buyer.signature,
      }));
    }
    return tx;
  }

  // Only an open or waiting-on-a-fix deal may submit. A final deal keeps
  // its final state forever, whatever gets POSTed at it afterwards.
  async submit(deal) {
    this.refreshExpiry(deal);
    if (deal.status !== 'open' && deal.status !== 'blocked') return deal;
    if (deal.cancelling) return deal;
    if (!deal.unsignedXdr) return deal; // Soroban mode settles this deal
    if (this.signedCount(deal) !== deal.buyers.length) return deal;
    if (deal.submitPromise) return deal.submitPromise;
    deal.submitPromise = (async () => {
      try {
        deal.checks = await this.preflight(deal);
      } catch {
        if (deal.status === 'open' || deal.status === 'blocked') {
          deal.status = 'blocked';
          deal.statusReason = 'We could not reach the network to check ' +
            'balances. Press try again. Nobody was charged.';
          this.save();
        }
        return deal;
      }
      if (!deal.checks.ok) {
        if (deal.status === 'open' || deal.status === 'blocked') {
          deal.status = 'blocked';
          deal.statusReason = deal.checks.problems.join(' ');
          this.save();
        }
        return deal;
      }
      const inner = this.mergedEnvelope(deal);
      // Fee-bump wrap. Buyers never paid the network fee in the first
      // place: the coordinator is the inner transaction source. The
      // wrapper earns its place on fee escalation only. If the network
      // fee spikes, the fee rises on the wrapper alone, the inner deal
      // buyers signed does not change by one byte, and nobody re-signs.
      // Fee escalation only ever rebuilds the fee-bump wrapper. The
      // inner deal buyers signed, and its one sequence slot, never
      // change, so a higher fee can never double-pay.
      const FEE_LEVELS = ['1000', '10000', '100000', '1000000'];
      let feeLevel = 0;
      let tx = TransactionBuilder.buildFeeBumpTransaction(
        deal.coordinator, FEE_LEVELS[feeLevel], inner, PASSPHRASE);
      tx.sign(deal.coordinator);
      deal.envelopeXdr = tx.toXDR();
      // feeSponsored flips only on a network verdict below. Building
      // the wrap charges nobody yet, and the wrap is not what makes
      // buyers fee-free anyway: the coordinator as inner source is.
      let hash = Buffer.from(tx.hash()).toString('hex');
      // Same inner envelope on every retry. Rebuilding with a new
      // sequence after a timeout is how double-pays happen, so we
      // never do that.
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const res = await server.submitTransaction(tx);
          deal.feeSponsored = true;
          deal.resultHash = res.hash;
          this.finish(deal, 'settled', null);
          this.save();
          return deal;
        } catch (e) {
          const codes = e.response?.data?.extras?.result_codes;
          if (codes && codes.transaction === 'tx_insufficient_fee' &&
              feeLevel < FEE_LEVELS.length - 1) {
            feeLevel++;
            tx = TransactionBuilder.buildFeeBumpTransaction(
              deal.coordinator, FEE_LEVELS[feeLevel], inner, PASSPHRASE);
            tx.sign(deal.coordinator);
            deal.envelopeXdr = tx.toXDR();
            hash = Buffer.from(tx.hash()).toString('hex');
            continue;
          }
          if (codes && codes.transaction === 'tx_try_again_later') {
            await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
            continue;
          }
          if (codes) {
            // The network gave a verdict. Check if it actually applied
            // (a retry after a lost response lands here as tx_bad_seq).
            let applied = await server.transactions().transaction(hash).call().catch(() => null);
            for (let i = 0; !applied && codes.transaction === 'tx_bad_seq' && i < 3; i++) {
              await new Promise(r => setTimeout(r, 2000));
              applied = await server.transactions().transaction(hash).call().catch(() => null);
            }
            deal.feeSponsored = true; // verdict reached, coordinator fee charged
            deal.resultHash = hash;
            if (applied && applied.successful) {
              this.finish(deal, 'settled', null);
            } else if (!applied && codes.transaction === 'tx_bad_seq') {
              // Slot used but Horizon cannot show the transaction yet.
              // It may have applied, so never call it failed here.
              deal.status = 'blocked';
              deal.statusReason = 'The network slot for this deal was used, ' +
                'but the result is not visible yet. Press try again in a ' +
                'moment. The same signed payment is resent, so nobody can ' +
                'be charged twice.';
            } else {
              this.finish(deal, 'failed',
                'The network refused the whole payment, so no buyer paid and the merchant ' +
                'received nothing. Only the small network fee was charged, to the coordinator. ' +
                `Network said: ${codes.transaction || 'failed'}` +
                (codes.operations ? ` (${codes.operations.join(', ')})` : '') + '.');
            }
            this.save();
            return deal;
          }
          await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        }
      }
      if (deal.status === 'open' || deal.status === 'blocked') {
        deal.status = 'blocked';
        deal.statusReason = 'We could not reach the network to confirm. ' +
          'Press try again. The same signed payment is resent, so it cannot pay twice.';
        this.save();
      }
      return deal;
    })();
    try { return await deal.submitPromise; }
    finally { deal.submitPromise = null; }
  }

  async cancel(deal, adminToken) {
    this.verifyAdmin(deal, adminToken);
    this.refreshExpiry(deal);
    if (deal.status === 'settled' || deal.status === 'failed') {
      throw new DealError(409, 'this deal already finished, it cannot be cancelled');
    }
    if (deal.status === 'cancelled' || deal.status === 'expired') return deal;
    if (deal.submitPromise) {
      throw new DealError(409, 'settlement is being submitted right now, wait for its result');
    }
    if (deal.lockPromise) {
      throw new DealError(409, 'the group just filled and the deal is locking, wait a moment');
    }
    if (deal.cancelling) {
      throw new DealError(409, 'this deal is already being cancelled');
    }
    // Claim the cancel synchronously, before any network wait. Without
    // this, a submit starting during the wait below could settle the
    // deal and the cancel would then overwrite a settled state.
    deal.cancelling = true;
    try {
    // Bump the coordinator sequence on chain, filling deals included.
    // Every collected signature dies at once, and a stale copy of the
    // link can neither lock nor settle afterwards: lockDeal refuses a
    // moved sequence, and a transaction built elsewhere in the
    // meantime carries the old sequence the bump just consumed.
    const account = await server.loadAccount(deal.coordinatorPublic)
      .catch(() => null);
    if (deal.status === 'settled' || deal.status === 'failed') {
      throw new DealError(409, 'this deal already finished, it cannot be cancelled');
    }
    // A stale copy of the link can still say open after the deal
    // settled from a newer copy. The coordinator sequence tells the
    // truth: once it reaches the deal transaction sequence, that one
    // slot was used and this copy must not flip the deal to cancelled.
    if (account && deal.txSequence &&
        BigInt(account.sequence) >= BigInt(deal.txSequence)) {
      const hash = deal.canonicalHash
        ? deal.canonicalHash.toString('hex') : null;
      const applied = hash
        ? await server.transactions().transaction(hash).call().catch(() => null)
        : null;
      if (applied && applied.successful) {
        this.finish(deal, 'settled', null);
        this.save();
        throw new DealError(409,
          'this deal already settled, it cannot be cancelled. Reload the newest group link.');
      }
      throw new DealError(409,
        'this deal already finished or was cancelled from a newer copy of the link. Reload the newest group link.');
    }
    if (account && deal.coordinator) {
      const seq = BigInt(account.sequence);
      const alreadyKilled = deal.coordinatorSequence != null &&
        seq > BigInt(deal.coordinatorSequence) &&
        (!deal.txSequence || seq >= BigInt(deal.txSequence));
      if (!alreadyKilled) {
        const bumpTo = deal.txSequence && seq < BigInt(deal.txSequence)
          ? BigInt(deal.txSequence)
          : seq + 2n;
        const { Operation } = require('@stellar/stellar-sdk');
        const tx = new TransactionBuilder(account, { fee: '1000', networkPassphrase: PASSPHRASE })
          .addOperation(Operation.bumpSequence({ bumpTo: bumpTo.toString() }))
          .setTimeout(120)
          .build();
        tx.sign(deal.coordinator);
        await server.submitTransaction(tx);
      }
    }
    this.finish(deal, 'cancelled',
      'Cancelled by the merchant. Collected signatures can no longer be used and nobody was charged.');
    this.save();
    return deal;
    } finally { deal.cancelling = false; }
  }

  publicView(deal) {
    this.refreshExpiry(deal);
    return {
      id: deal.id,
      title: deal.title || '',
      network: 'testnet',
      status: deal.status,
      statusReason: deal.statusReason,
      merchant: deal.merchant,
      asset: { code: deal.assetCode, issuer: deal.assetIssuer },
      payAsset: deal.payWithXlm ? { code: 'XLM' } : null,
      total: fromStroops(deal.totalStroops),
      mode: deal.mode || 'named',
      slots: deal.slots || deal.buyers.length,
      claimedCount: this.claimedCount(deal),
      spotsOpen: deal.buyers.filter(b => !b.address).length,
      shareEach: deal.shareEachStroops ? fromStroops(deal.shareEachStroops) : null,
      joinExpiresAt: deal.joinExpiresAt ? new Date(deal.joinExpiresAt).toISOString() : null,
      claimSeconds: deal.claimSeconds || null,
      lockError: deal.lockError || null,
      buyers: deal.buyers.map(b => ({
        address: b.address,
        claimed: Boolean(b.address),
        claimExpiresAt: b.claimExpiresAt ? new Date(b.claimExpiresAt).toISOString() : null,
        share: fromStroops(b.shareStroops),
        payUpTo: b.sendMaxStroops ? fromStroops(b.sendMaxStroops) : null,
        payExpected: b.quoteStroops ? fromStroops(b.quoteStroops) : null,
        signed: Boolean(b.signature),
      })),
      sorobanOnly: hasContractBuyer(deal.buyers),
      signedCount: this.signedCount(deal),
      buyerCount: deal.buyers.length,
      expiresAt: new Date(deal.expiresAt).toISOString(),
      txHashShort: deal.canonicalHash ? deal.canonicalHash.toString('hex').slice(0, 12) : null,
      unsignedXdr: deal.unsignedXdr,
      checks: deal.checks,
      resultHash: deal.resultHash,
      // Buyer network fee is 0 by construction: coordinator is the
      // inner transaction source and the fee-bump fee source.
      networkFeePayer: deal.coordinatorPublic || null,
      buyerNetworkFee: '0',
      feeSponsored: Boolean(deal.feeSponsored),
      explorerUrl: deal.resultHash
        ? `https://stellar.expert/explorer/testnet/tx/${deal.resultHash}` : null,
      envelopeXdr: (deal.status === 'settled' || deal.status === 'failed')
        ? deal.envelopeXdr : null,
    };
  }
}

module.exports = { DealStore, DealError, validateDealInput, MAX_BUYERS, TERMINAL };
