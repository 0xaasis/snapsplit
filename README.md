# SnapSplit

[![ci](https://github.com/0xaasis/snapsplit/actions/workflows/ci.yml/badge.svg)](https://github.com/0xaasis/snapsplit/actions/workflows/ci.yml)

Group checkout where nobody pays unless everybody pays.

A merchant makes a deal, say 30 USDC from 3 buyers. The merchant can
name the buyers, or open spots and let buyers claim them from the
group link, no addresses collected upfront. Each buyer signs
their own payment inside one Stellar transaction. If every payment
works, the merchant gets the full amount in one shot. If one buyer
cannot pay, the whole transaction fails and no buyer balance moves.
No escrow, no pool, no custody. The classic flow needs no SnapSplit
contract, Stellar's atomic transactions do the all-or-nothing part.
An optional Soroban mode sits next to it. Nobody pays means no buyer
share and no merchant amount moves on a failed deal; the coordinator
can still pay the small network fee for a submitted failed transaction.

## Judges start here, 2 minutes

1. Watch the two minute demo:
   [snapsplit-demo-90s.mp4](https://snapsplit.pages.dev/snapsplit-demo-90s.mp4).
   Then open the live demo, [snapsplit.pages.dev](https://snapsplit.pages.dev).
2. Check a settled classic deal and a refused one on the explorer:
   settled [058702b8...](https://stellar.expert/explorer/testnet/tx/058702b861d0375423fe2a382fde90476311abfbb9a96c0f2ce84ee3dac03243)
   (merchant 10000 to 10030 in one transaction), refused
   [9d87434d...](https://stellar.expert/explorer/testnet/tx/9d87434d076b1832afcbd862a386b7a61792a34ff759515543295b5b00a7d14d)
   (`op_underfunded`, no buyer balance moved, coordinator paid the fee).
3. On the live page, create a passkey wallet, then run the group test.
   Expected: you pay 1 testnet XLM, the demo buyer pays 1, the merchant
   gets 2 in one Soroban contract call on the current contract
   `CA2VF2XASFPHLOZXEIJTLN3PD4I2BR453AHB2H26QRFYKWESGYFI7NPI`, and the
   page links the settle transaction. Recorded real phone run on
   the current contract, 27 Dec 2026:
   [aa9812cc...](https://stellar.expert/explorer/testnet/tx/aa9812ccaafab5fe3d9cfad47fd876c85cdefe5b3aad389c2156315ed40dfe76) (passkey wallet `CDIB2F...PQQ2` paid 1 XLM,
   demo buyer paid 1 XLM, merchant got 2 XLM in one call). The
   earlier real phone run,
   [49e8c043...](https://stellar.expert/explorer/testnet/tx/49e8c043ea27424a02b2a5bd1f1cd39748db6ef1450e82960323b719183fbbfe),
   settled on the previous contract `CCABEA65...`.
4. Run the tests: `npm ci && npm run check && npm test` (53 gate tests).
   Contract tests: `cd contracts/snapsplit-settle && cargo test` (17 tests).

Prior art, plainly: OneTab did group checkout first on Solana, and
[BeforeStock](https://dorahacks.io/build/55814) in this same hackathon
does the same classic all-or-nothing transaction. SnapSplit is not
claiming that core is new. What it adds on Stellar: a passkey
smart-account buyer with no seed phrase, an optional Soroban mode
whose auth binds the full group (subset settle fails on chain,
[e1895072...](https://stellar.expert/explorer/testnet/tx/e18950724d867ca748e27a28f31a09f45823d97e7aa6e9e05811d32700467b0c),
full group settles [1d98ba8f...](https://stellar.expert/explorer/testnet/tx/1d98ba8ff65dd82fc4c2a577e5508888551ba6c3b5ab80e26f12d93088c49f01)),
an x402-style agent checkout flow, and a relayer fee-bump so buyers
pay only their share.

## Try it live

Hosted demo, Stellar testnet only:
[snapsplit.pages.dev](https://snapsplit.pages.dev)

Two minute demo video, real screen recording of the current UI,
success and refused scenes, explorer proof on screen, spoken
voiceover with word by word captions burned in:
[snapsplit.pages.dev/snapsplit-demo-90s.mp4](https://snapsplit.pages.dev/snapsplit-demo-90s.mp4)
The video is hosted with the demo only. It is not in the public
repo (binary files are not pushed there), so a fresh clone has no
`docs/snapsplit-demo-90s.mp4`. The 90s in the filename is old, the
video runs about two minutes, 126.2 seconds. Its
script is in `docs/demo-script.md`, the caption file is
`docs/snapsplit-demo-captions.ass`, and the record of the proof run
behind it is in `docs/demo-video-result.json`.

The hosted demo is a direct upload to Cloudflare Pages
(`./build-worker.sh` then `python3 deploy-pages.py`). The Pages
project has no git source connected and no build command, so a git
push never deploys anything and cannot replace the live worker
with a static-only bundle. Do not connect the repo to Pages: the
bundle needs the build step and the hosted video and og.png, which
are not in the public repo.

The hosted version keeps no database. The whole deal state travels
inside the group link itself, encrypted with a server secret, so the
link is long. That is the trade for a free stateless host. Anyone
holding the link can view and sign, same as the local server, but
nobody can read or change the terms inside it. Every action hands
back a fresh link carrying the latest state, and the page swaps it
into the address bar.

One honest limit of that design: signatures also merge through a
per-region cache, so a group in one place can all use the first link
like normal. There is no Durable Object or database behind the
hosted demo, so cross-region state is best effort, said plainly. If
buyers are spread across regions, someone may not see a signature
yet, and two people could claim the same open spot from different
regions before either copy of the link catches up. The chain settles
the argument: the deal has one coordinator sequence slot, only one
locked transaction can ever apply, and the losing copy fails with no
buyer balance moved. The updated link in a buyer's address bar
carries the latest state and settles it. Worst case a signature is
sent again. Signing is not paying, the transaction expires on its
own, and a settled deal cannot pay twice. Cancelling is stronger
than the cache: it bumps the coordinator sequence on chain, filling
deals included, so a stale copy of a cancelled link can neither
lock nor settle. Cached merge state is HMAC signed with the server
secret and kept private, and a cached signature or locked
transaction is only adopted after it verifies against this deal's
buyers, shares, merchant and canonical hash.

## Proof

All dates in this README are Nepal time (NPT, UTC+5:45).

### 25 Dec 2026, the demo run

One run of `npm run demo` through the real API and group link flow.
Same run is recorded in `demo-result.json`. Demo buyers sign
programmatically through the real API. Paste-XDR signing is proven
the same way.

### 26 Dec 2026, real wallet, fee-bump, SEP-7 callback

The Varial extension popup flow was tested end to end with the real
Varial Wallet extension (5.54.0) on the hosted demo: connect popup,
sign popup, signature merged, deal settled. That test caught a real
bug first, the SDK methods live on its default export and the page
was calling them on the module. Fixed, redeployed, then proven
below. The fee-bump submit and the SEP-7 callback proof
are also 26 Dec, listed with the hashes.

- Settled XLM deal, 10 + 10 + 10, merchant 10000 to 10030:
  [058702b8...](https://stellar.expert/explorer/testnet/tx/058702b861d0375423fe2a382fde90476311abfbb9a96c0f2ce84ee3dac03243)
- Same group, buyer 3 asked for 9995 XLM while holding about 9990.
  Pre-flight stopped the submit. Submitted raw anyway, the network
  rejected the whole transaction (`op_underfunded`), merchant and
  buyer balances exactly unchanged, only the coordinator paid the
  0.00003 XLM fee:
  [9d87434d...](https://stellar.expert/explorer/testnet/tx/9d87434d076b1832afcbd862a386b7a61792a34ff759515543295b5b00a7d14d)
- Settled USDC deal, 10 + 10 + 10 USDC, merchant 0 to 30 USDC:
  [04439d21...](https://stellar.expert/explorer/testnet/tx/04439d218b159d30868d0bb4d2f614e166fd2cb4356f27fe9c25bf853889b10b)
- Path payment deal: buyers paid XLM (about 2.69 each, capped at
  2.95), merchant received exactly 5 + 5 + 5 USDC, merchant 30 to
  45 USDC, still one transaction:
  [095aec68...](https://stellar.expert/explorer/testnet/tx/095aec68419eb384b2ec583732fcb3e4392c34a43be6627505ff5f0395ef1e13)
- Open-slot deal: merchant created 3 spots at 10 XLM with no buyer
  address known, buyers claimed spots from the link, the deal locked
  when full, then settled. Merchant 10029.9999900 to
  10059.9999900 XLM:
  [2839f46a...](https://stellar.expert/explorer/testnet/tx/2839f46afa2cb70b55671c67ef9b06c7d9322e292a1752c79d9ddf6ca6ecb777)
- Same open-slot flow on the hosted demo at snapsplit.pages.dev,
  2 spots at 5 XLM, claimed from the link, signed, settled:
  [cfaca452...](https://stellar.expert/explorer/testnet/tx/cfaca4527d20315e4dae1c14d3d3ac7ac6846e431f9c30240d3c77f2c8761b5c)
- Varial popup deal on the hosted demo, 26 Dec 2026. Buyer 1
  connected and signed through the real Varial extension popups,
  buyer 2 signed through the API, merchant 10000 to 10010 XLM,
  both buyers 10000 to 9995:
  [2d5d5d89...](https://stellar.expert/explorer/testnet/tx/2d5d5d89ee7be7e90dca3a5d764de72bbbdf69d7110c17620a8ca10a4618e4f5)
- Fee-bump deal, 26 Dec 2026. Buyers never paid the network fee
  in SnapSplit, the coordinator is the transaction source. The signed
  deal was wrapped in a fee-bump envelope with the coordinator as fee
  source, which adds the useful part: the fee can be raised on the
  wrapper alone if the network fee spikes, with no buyer re-sign and
  the inner deal unchanged. Merchant 10000 to 10030 XLM, each buyer
  10000 to 9990:
  [1ca3c37e...](https://stellar.expert/explorer/testnet/tx/1ca3c37e0f02e8aab1568733cb5eb51036cd1863380b8530f3dece7fec9a09dc)
- SEP-7 callback deal on the hosted demo, 26 Dec 2026. A programmatic
  wallet signed the exact deal XDR and POSTed it to the SEP-7 callback
  as a form field, the way a mobile wallet would. Both signatures
  merged through the callback and the deal settled, merchant 10000 to
  10010 XLM. The link and callback are proven with a real signed XDR.
  A real mobile wallet scan is not tested yet, and is not claimed:
  [5d131ecf...](https://stellar.expert/explorer/testnet/tx/5d131ecf96e5ccdf5d914da06c55a5bdd10cd77830215d4a7aa575627dd0a635)
- Earliest proof, 21 Dec, before the app existed:
  `0fc17e9558a8dd81cd480d9e6c50180fccf6eeacc2ab431897800342e1ddeac9`
  (record in `docs/first-proof/result.json`, script in
  `docs/first-proof/proof.py`)

| Proof | Date | Result | Transaction |
| --- | --- | --- | --- |
| Atomic group payment | 21 Dec 2026 | 10 + 10 + 10 settled | [0fc17e95...](https://stellar.expert/explorer/testnet/tx/0fc17e9558a8dd81cd480d9e6c50180fccf6eeacc2ab431897800342e1ddeac9) |
| Settled XLM deal | 25 Dec 2026 | Merchant 10000 to 10030 | [058702b8...](https://stellar.expert/explorer/testnet/tx/058702b861d0375423fe2a382fde90476311abfbb9a96c0f2ce84ee3dac03243) |
| Refused deal | 25 Dec 2026 | op_underfunded, balances unchanged | [9d87434d...](https://stellar.expert/explorer/testnet/tx/9d87434d076b1832afcbd862a386b7a61792a34ff759515543295b5b00a7d14d) |
| USDC deal | 25 Dec 2026 | Merchant 0 to 30 USDC | [04439d21...](https://stellar.expert/explorer/testnet/tx/04439d218b159d30868d0bb4d2f614e166fd2cb4356f27fe9c25bf853889b10b) |
| Path payment deal | 25 Dec 2026 | Buyers pay XLM, merchant exact USDC | [095aec68...](https://stellar.expert/explorer/testnet/tx/095aec68419eb384b2ec583732fcb3e4392c34a43be6627505ff5f0395ef1e13) |
| Open-slot deal | 25 Dec 2026 | Claimed from link, locked, settled | [2839f46a...](https://stellar.expert/explorer/testnet/tx/2839f46afa2cb70b55671c67ef9b06c7d9322e292a1752c79d9ddf6ca6ecb777) |
| Varial popup deal | 26 Dec 2026 | Real extension connect and sign | [2d5d5d89...](https://stellar.expert/explorer/testnet/tx/2d5d5d89ee7be7e90dca3a5d764de72bbbdf69d7110c17620a8ca10a4618e4f5) |
| Fee-bump deal | 26 Dec 2026 | Fee escalation shape, inner unchanged | [1ca3c37e...](https://stellar.expert/explorer/testnet/tx/1ca3c37e0f02e8aab1568733cb5eb51036cd1863380b8530f3dece7fec9a09dc) |
| SEP-7 callback deal | 26 Dec 2026 | Signed XDR posted to callback, settled | [5d131ecf...](https://stellar.expert/explorer/testnet/tx/5d131ecf96e5ccdf5d914da06c55a5bdd10cd77830215d4a7aa575627dd0a635) |
| Soroban mode, wired API | 27 Dec 2026 | Prepare, sign entries, one call settles, merchant 10000 to 10015 | [8906a3c1...](https://stellar.expert/explorer/testnet/tx/8906a3c182ed8c607951296873b999c165d305c6ee022705165f82e6add76fef) |
| Soroban smart wallet buyer | 27 Dec 2026 | 2 normal buyers + 1 smart wallet (C) buyer, merchant got 50 XLM in one call, simulated passkey not a real device | [e0c89ac9...](https://stellar.expert/explorer/testnet/tx/e0c89ac97b2a047793bfdee58c090f288684dfcfa3acfb3481f17bb7e90c5bee) |
| Soroban Varial popup | 27 Dec 2026 | Real extension auth-entry confirm, merchant 10000 to 10010 | [21daea25...](https://stellar.expert/explorer/testnet/tx/21daea257843a34f65d1ecf6c71bc64ec8c3135114c4ef9c321150284ef9ee9b) |
| Passkey wallet wiring | 27 Dec 2026 | Kit create, relay deploy, fund, sign entry, settle 1+1 XLM. Software authenticator proof of the same code path | [8db37240...](https://stellar.expert/explorer/testnet/tx/8db3724052dc5f220c7b88134c6872746b8a6849d99ef351c82603bb00aa8cf0) |
| Real phone passkey group settle (current contract `CA2VF2XA...`) | 27 Dec 2026 | Passkey wallet `CDIB2F...PQQ2` on a real phone paid 1 XLM, demo buyer paid 1 XLM, merchant got 2 XLM in one contract call on the current contract | [aa9812cc...](https://stellar.expert/explorer/testnet/tx/aa9812ccaafab5fe3d9cfad47fd876c85cdefe5b3aad389c2156315ed40dfe76) |
| Real phone passkey group settle (previous contract `CCABEA65...`) | 27 Dec 2026 | Passkey wallet `CDMVC4...77VY` created on a real phone paid 1 XLM, demo buyer paid 1 XLM, merchant got 2 XLM in one contract call on the previous contract | [49e8c043...](https://stellar.expert/explorer/testnet/tx/49e8c043ea27424a02b2a5bd1f1cd39748db6ef1450e82960323b719183fbbfe) |
| Relayer fee, classic | 27 Dec 2026 | Buyers -3/-4 exact share, fee 0; coordinator -0.00003 | [bad27568...](https://stellar.expert/explorer/testnet/tx/bad275684786ea046c35905db8ab37ca77989729a2c9cacf255c3b70264e91e3) |
| Relayer fee, Soroban | 27 Dec 2026 | Buyers -3/-4 exact share, fee 0; coordinator -0.0077062 | [f716379d...](https://stellar.expert/explorer/testnet/tx/f716379d6e64f043cace2aad4a65007d73fcaf42656828e0fadaba87b0c6e6ae) |
| x402-style agent deal, hosted | 27 Dec 2026 | Agent create 402, buyers approve by PAYMENT-SIGNATURE header, merchant 10000 to 10005, PAYMENT-RESPONSE receipt | [0e029fb1...](https://stellar.expert/explorer/testnet/tx/0e029fb1e07e9f7204b4b33d08fd87ea130f086140056e6acb59d9c3de417b30) |

Run all five scenes yourself, fresh testnet accounts every time.
Needs Node 22.12 or newer.

```
npm install
npm run demo
```

## Run the app

```
npm start        # http://localhost:3000, Stellar testnet only
```

Create a deal with a title. Either name the buyers and their shares,
or open spots at a fixed share each and send one group link. In an
open deal each buyer opens the link, sees the title, merchant, total
and share each, and claims a spot with their wallet. A claimed spot
is held for 2 hours while the group fills, then it frees itself, and
the merchant can release a spot with the admin token. When the last
spot is claimed the deal locks, the one transaction is built, and the
signing window starts. Nobody signs before that, so no signature
goes stale while spots fill. Claiming works from a phone by address. Signing works three ways:
the Varial extension on a computer, a SEP-7 link or QR code for a
phone wallet, or pasting a signed transaction. Signing is not
paying. When the last signature lands, the server re-checks every
balance and trustline, then submits the one transaction. If something
needs fixing, the page says who has to do what, and anyone can press
try again after the fix. The merchant can cancel with the admin
token. "Paid" only appears after the ledger confirms.

Deals persist to `data/deals.json`, so restarting the server does not
kill open deals. That file holds each open deal's coordinator secret
(a throwaway channel account that only pays the network fee) and is
written owner-only. The secret is dropped the moment a deal finishes.
Treat the file like a key file.

Env vars, all optional, no secrets needed for the demo: `PORT`,
`COORDINATOR_POOL` (comma separated secret keys of pre-funded channel
accounts; without it each deal gets a fresh friendbot-funded account),
`SNAP_DATA_FILE` (where deals persist). The Horizon URL and the USDC
issuer are fixed in code on purpose. No env var can point this at
mainnet or swap in a lookalike asset.

## Architecture

```mermaid
flowchart LR
  M[Merchant] -->|creates deal, shares one group link| Page[Deal page]
  Page -->|claim spot / connect wallet| API[SnapSplit API]
  B1[Buyer 1 wallet] -->|signs own payment op| API
  B2[Buyer 2 wallet] -->|signs own payment op| API
  B3[Buyer 3 wallet] -->|SEP-7 callback or paste XDR| API
  API -->|checks hash and signer, merges signatures| Tx[One atomic Stellar transaction]
  Tx -->|all payments apply| Merchant[Merchant paid in full]
  Tx -->|one payment cannot apply| Fail[Whole transaction fails, no buyer balance moves]
  API -->|fee-bump wrap, coordinator is fee source| Tx
```

## How it works

- The server builds one canonical classic transaction per deal. For
  an open deal that build happens at lock time, when every spot is
  claimed, never before. The
  coordinator is the transaction source (pays the fee, owns the
  sequence, one dedicated account per deal), each buyer is the source
  of their own payment op, the merchant signs nothing.
- Buyers sign that exact envelope in their own wallet. The server only
  merges a signature after checking the returned envelope hashes to the
  canonical hash and the signature verifies against an expected buyer.
  A changed amount, a swapped destination, an extra op, a foreign
  signature, a mainnet signature: all rejected, nothing merged. A
  duplicate signature from the same buyer is idempotent, it returns
  the same state instead of erroring, so double clicks are safe.
- A finished deal is finished. Submitting, cancelling or signing
  after it settled, failed, expired or was cancelled never changes
  its state. It answers with the state that already happened.
- Max 19 buyers per deal. Stellar allows 20 signatures and one is the
  coordinator. Signing windows run from 20 seconds to 24 hours.
- Asset allowlist: XLM, or Circle's testnet USDC, nothing else. An
  asset is code plus issuer, never code alone, so a "USDC" from any
  other issuer, a lowercase lookalike, or a random token is refused
  at deal creation, before any coordinator is funded.
- Path deals: buyers pay XLM, the merchant receives the exact USDC
  share, as strict-receive path payment ops inside the same atomic
  transaction. Each buyer sees the expected XLM cost and a hard cap
  (quote plus 10 percent) before signing, and never pays above it.
- Pre-flight reads check buyer balances (minus reserve and
  liabilities), multisig thresholds a single signature cannot meet,
  merchant trustline and limit headroom for the full total,
  coordinator sequence and expiry, at creation and again right before
  submit. Problems are written as who has to do what.
- Submit retries resend the same fee-bump envelope, never a rebuilt
  one, so a timeout cannot double-pay.
- The merchant admin token can cancel: bumping the coordinator
  sequence on chain kills every collected signature at once, and
  cancelling a still-filling deal bumps it too, so a stale copy of
  the link cannot lock or settle later. The buyer link cannot.
- Deal links are 32 byte random tokens, stored hashed, with rate
  limits on create, join, release, lock, sign, preflight, submit and
  cancel, plus
  `Referrer-Policy: no-referrer`, a content security policy, and
  frame denial. The Varial SDK is pinned to an exact version.

## Who pays, and what it would charge

The coordinator subsidises the network fee (whoever runs the server
pays it, buyers are gasless here), and buyers never paid it
in the first place: the coordinator is the transaction source, each
buyer is only the source of their own payment operation. At submit
time the signed deal is wrapped in a fee-bump envelope with the
coordinator as fee source, the fee-bump shape from the
hackathon ideas page, wired into the real submit path. The real
benefit of the wrap is fee escalation without re-signing: if the
network answers tx_insufficient_fee, the coordinator raises the fee
on the wrapper alone and resubmits, every collected signature stays
valid, and the inner deal does not change by one byte. That path is
covered by a gate test. Soroban mode is the same shape: a separate
coordinator is the transaction source and pays the network plus
resource fee, buyers only sign auth entries for their own share, and
the code refuses a buyer or merchant as the fee-paying source. The
API says it plainly in both modes: `buyerNetworkFee: "0"` and
`networkFeePayer` naming the coordinator account.

Measured on testnet, 27 Dec 2026, fresh accounts, shares 3 + 4 XLM
in both modes (`node scripts/relayer-fee-proof.js`, full numbers in
`docs/relayer-fee-proof.json`):

- Classic (the default): buyers 10000 to 9997 and 10000 to 9996,
  exactly their shares, fee part 0. Merchant 10000 to 10007.
  Coordinator 10000 to 9999.99997, the whole 0.00003 XLM
  `fee_charged`:
  [bad27568...](https://stellar.expert/explorer/testnet/tx/bad275684786ea046c35905db8ab37ca77989729a2c9cacf255c3b70264e91e3)
- Soroban: buyers 10000 to 9997 and 10000 to 9996, exactly their
  shares, fee part 0. Merchant 10000 to 10007. Coordinator 10000 to
  9999.9922938, the whole 0.0077062 XLM `fee_charged`:
  [f716379d...](https://stellar.expert/explorer/testnet/tx/f716379d6e64f043cace2aad4a65007d73fcaf42656828e0fadaba87b0c6e6ae)

On a failed submit that small coordinator fee is the only money that
moves. In
this version the coordinator is subsidised by whoever runs the
server, and no product fee is taken. The honest design for charging
is settled-only: a small fee on deals that actually settle, billed
to the merchant offchain by subscription, or later as an optional
fee op the merchant co-signs at deal creation. A failed or expired
deal would charge the merchant nothing, same as the buyers. It is
not implemented, and this README does not pretend otherwise.

## Market and prior art

Group payment at checkout is a real merchant problem, not a crypto
invention. [Hands In](https://www.handsin.com/products/group-payments)
sells group payments to travel, ticketing and hospitality merchants:
a group splits a checkout in custom amounts, each authorises
their share, funds capture when the group completes. It works on
cards through existing payment processors, which means authorisation
holds, processor fees, and a company in the middle of the money.
Creator commerce shows the same shape from the other side: where a
group order is really separate individual purchases, the organiser
still carries the risk that the group never completes.

Closest prior art, said plainly:
[OneTab](https://devpost.com/software/onetab) built almost this exact
idea on Solana Devnet at the MLH Solana Hackathon, 6 to 8 November
2026. Each payer authorises only their share, signatures are
collected, one transaction pays the seller, all or nothing, nothing
pooled. We are not claiming the idea is new. The differences here:
Stellar classic transactions instead of Solana, up to 19 buyers with
custom shares instead of 2 or 3 equal shares, path payments so
buyers can pay XLM while the merchant receives exact USDC, balance
and trustline pre-flight with fix-it instructions before submit,
deals that persist across restarts on the local server (the hosted
demo is stateless, state travels in the link), fee escalation without
re-signing, and 53 gate tests against the real API.

On Stellar itself, the existing split projects mostly take the
escrow road. [StellarSplit's contracts](https://github.com/jerrymusaga/split-contracts)
have payers send USDC into a Soroban contract invoice, which routes
funds when fully paid and refunds after a deadline. That works, but
money sits in a contract in between, and refunds are a second
transaction somebody has to trigger. SnapSplit never holds the
money: either the one transaction applies, or nothing moved.

| Approach | Where money waits | If one person cannot pay |
| --- | --- | --- |
| Split apps (track and settle later) | With whoever fronted it | The fronter chases people |
| Card group checkout (Hands In) | Authorisation holds at the processor | Holds release, merchant waits |
| Escrow contract (StellarSplit) | Inside the contract | Refund transactions after deadline |
| OneTab (Solana) | Nowhere, one atomic transaction | Whole transaction reverts |
| SnapSplit (Stellar) | Nowhere, one atomic transaction | Whole transaction fails, only coordinator fee moves |

The card versions of group payment put a hold somewhere while the
group decides. Hands In authorises each share at the processor.
[Maytes](https://maytes.co/news-and-blog/the-48-hours-after-the-organiser-commits/)
places a hold on the organiser's card for the unpaid balance, and
charges the organiser for shares still unpaid after 48 hours.
SnapSplit is crypto-native instead: no holds, no collection, no
refund queue. Either the one atomic transaction settles instantly
for the whole group, or no share moved at all.

[OrbitPay](https://github.com/GPOLNFT/orbitpay) is the closest
Stellar neighbour in the other direction:
one client pays, and the money splits out to many recipients as a
revenue share. SnapSplit runs the opposite way. Many buyers pay in,
one merchant receives the full amount, and only if every buyer
signs. Same atomic idea, opposite direction, different customer:
OrbitPay serves the payee splitting income, SnapSplit serves the
merchant who needs the whole group paid before handing over the
tickets, the table or the drop.

This is group checkout for merchants and communities already taking
USDC: group tickets, limited drops, a table or a trip paid by the
group at the point of sale. It is not a bill splitting app for
friends after dinner.

Built inside the hackathon window (14 to 29 Dec 2026): proof
transaction 21 Dec 2026, app and hosted demo landed by 26 Dec 2026,
and the Soroban mode proofs above landed 26 to 27 Dec 2026, all NPT.
Public commits start 25 Dec 2026, inside that window.

## Tests

```
npm run check   # syntax check the shipped JS scripts, no network
npm test        # gate tests against live testnet
```

CI runs `npm run check`, the gate tests, and the contract tests on
every push. The gate tests talk to live testnet, so a network hiccup
there can still turn a run red; `npm run check` alone is the offline
syntax pass.

53 gate tests against the real API on testnet, fresh accounts
each run, results in `test-results.json`. Last run 27 Dec 2026:
53 pass, 0 fail. Covered: tampered amount/destination/extra op,
foreign signature, duplicate signature idempotence, wrong wallet,
crafted hint with garbage signature, mainnet signature, replay into
another deal, 1 MB junk, buyer cap and amount validation, fake USDC
issuer and asset allowlist, sign-then-spend, missing trustline,
expiry, cancel, double submit and fee-bump copy, Soroban subset
attack with full-group entries, coordinator drain
isolation, token guessing, creation flood, secret scan, Horizon
timeout retry, final-state overwrite attempts, type junk that must
be a clean 400, rate limits on every action, restart persistence,
multisig pre-flight, a settling path payment deal, open spots
locking and settling with no addresses upfront, spot release, stale
claim expiry, join-window expiry, cancel racing a submit, Varial
page wiring, a filling deal surviving a restart, the fee-bump submit wrapping the exact signed deal, the SEP-7 callback
merging a form-posted signed XDR and refusing foreign signatures,
page wiring for the proof strip and merchant history, a filling
cancel bumping the coordinator sequence so a stale link cannot
lock, the last signature surviving a settlement outage, and fee
escalation on tx_insufficient_fee with the inner deal unchanged, and
the x402-style agent deal: 402 with per-buyer accepts, wrong-wallet
approval refused, accepts shrinking after the first approval, last
approval settling with a PAYMENT-RESPONSE receipt, and the Soroban
group bind: a subset call carrying full-group signed entries fails
on chain, nothing moves, the deal_id survives, and the full group
then settles with the same signatures.

## Known limits

- Testnet only. No mainnet, no real money, and the code refuses to be
  pointed anywhere else without changes.
- Mobile signing goes through SEP-7: the deal page offers a
  web+stellar link on a phone and a QR code on desktop for smaller
  deals, and the wallet POSTs the signed XDR back to a callback that
  merges it through the same checks as every other path. That
  callback flow is proven with a real signed XDR on testnet (hash in
  the proof section). A real mobile wallet scan has not been tested
  yet, and this README does not claim it has. The Varial extension
  popup flow on a computer is proven, and the paste fallback works
  anywhere a wallet can sign the XDR.
- A signature cannot be taken back. Once everyone signs, the deal can
  settle any time before expiry, up to 24 hours later. The page says
  this before signing, and the create form warns against long windows.
- Funds are never locked, that is the point of no escrow. A buyer who
  signs and then spends below their share makes the whole deal fail.
  Pre-flight checks shrink that window, atomicity is the backstop,
  and on a failed submit only the coordinator's small fee is charged.
- USDC deals need trustlines on both sides first, except path deals
  where buyers only need XLM. SnapSplit checks and explains, it does
  not create trustlines for people yet.
- If the server and its data file both die after everyone signs, the
  deal cannot settle from the buyer side in this version. The merged
  envelope is only shown after a deal finishes. Signatures expire,
  nobody is charged, the merchant makes a fresh deal. Restarting with
  the data file intact recovers open deals.
- Open spots are a fixed share each. Custom shares per spot still
  need the named-buyer flow. Anyone holding the group link can claim
  a spot with an address they may not own. No money is at risk from
  that, nobody has signed, but it can squat a spot until the 2 hour
  hold runs out or the merchant releases it. Treat the link like an
  invite, not a public post. A claim that proves wallet ownership
  before locking is the next step there.
- Buyers need a Stellar wallet and a balance. This is for merchants
  and communities already taking USDC, not for every shopper on
  day one.
- In the classic flow the merchant and buyers are plain G accounts
  only. In Soroban mode buyers may be G or C; deal creation keeps the
  merchant G (Soroban prepare accepts a C merchant, not proven end to end). Muxed M addresses are refused in both.
  Muxed (M) addresses, which some exchanges and payment services hand
  out, and contract (C) smart wallet addresses are refused with a
  plain message in classic instead of being half-supported. A C address cannot
  be the source of a classic payment op or sign the classic envelope,
  so smart wallet buyers cannot use the classic flow. A deal with a
  C buyer is flagged Soroban-only and settles through Soroban mode
  instead, where C buyers are accepted and proven on testnet, first
  with a simulated passkey and then with a real phone passkey group
  settle on 27 Dec 2026 (see `docs/passkey-wallet.md`). Supporting muxed
  properly means resolving the base account for balance and trustline
  checks while paying the muxed destination. Roadmap, not a claim.

## Roadmap

- Ownership-proven spot claims, so a link holder cannot squat a spot
  with someone else's address, and custom shares on open spots.
- Mixed assets per buyer in one deal: one buyer pays XLM, another
  pays USDC, merchant receives one exact total. Path payments already
  cover the XLM-in, USDC-out shape for the whole group.
- A real mobile wallet scan test for the SEP-7 flow, merchant
  webhooks, trustline setup help inside the deal page.
- The merchant fee described above.
- Phone signing through WalletConnect once we have our own WalletConnect
  project ID. The kit WalletConnect module cannot sign auth entries,
  so phone signing stays on the classic SEP-7 route for now. The
  core stays classic atomic transactions.
- Muxed merchant addresses, resolved properly for pre-flight checks.

## x402-style agent deals (optional, next to the classic flow)

An AI agent can run a group checkout over plain HTTP. It creates a
named-buyer deal at `POST /api/agent/deals` and gets `402 Payment
Required` with a `PAYMENT-REQUIRED` header: base64 JSON in the x402
v2 shape, one `accepts[]` entry per buyer with scheme `exact`,
network `stellar:testnet`, the exact share in stroops, the asset's
token contract, `payTo` the merchant, and the signing window. The
one envelope every buyer signs rides in the `snapsplitGroup`
extension. Each buyer agent checks the entry naming them, signs
that envelope with only their own key, and approves at
`POST /api/agent/deals/<token>/approve` with a `PAYMENT-SIGNATURE`
header carrying the signed XDR. While buyers are missing the
answer stays 402 and `accepts` shrinks to the buyers still owed.
The last approval settles the same atomic classic transaction and
answers 200 with a `PAYMENT-RESPONSE` header: success, the settled
transaction hash, network, the fee-paying coordinator as `payer`,
and every buyer and share in the extension. Polling the deal after
settlement answers the same 200 plus receipt. Approvals run the
exact same hash and signer checks as the web page, so a changed
amount or a foreign signature is refused and nothing merges.

Honest scope: this is a group extension of the x402 shape, not the
single-payer Stellar `exact` scheme a facilitator settles. In
standard x402 paying any one `accepts[]` entry unlocks the
resource. Here every entry must approve, because the merchant is
only paid when the whole group pays, and the header says so
(`allBuyersMustApprove`). The payload is a signed classic
envelope, not a Soroban auth-entry transaction, and SnapSplit's
server is the facilitator, so an off-the-shelf x402 client or
facilitator cannot settle this deal. An agent that reads the
header and follows the extension can. Agent deals name G-account
buyers in one exact asset; open spots, path deals and smart
wallet buyers keep their own lanes and are refused here. The
classic flow is untouched, and an agent deal's `dealPath` opens
on the same human deal page. Full flow and limits:
`docs/x402-agent-deal.md`. Run it yourself with fresh testnet
accounts: `npm run demo:x402`, or against the hosted demo with
`BASE_URL=https://snapsplit.pages.dev npm run demo:x402`. The
latest recorded run is in `docs/x402-agent-result.json`.

## Soroban settlement mode (optional, next to the classic flow)

The classic flow is unchanged. This adds a second way to settle the same
kind of deal, using a Soroban contract.

### How it works

1. The merchant creates a deal: `deal_id` (32 random bytes), merchant,
   token, buyers, each buyer's amount, and `expires_ledger`.
2. The coordinator builds one `settle` call and simulates it. Simulation
   returns one authorization entry per buyer.
3. Each buyer checks their entry (deal, merchant, token, their own amount,
   the group hash, buyer count, total, expiry) and signs only that entry
   with their wallet's `signAuthEntry`.
4. The coordinator puts the signed entries in the transaction and submits it.
5. The contract checks the deal, then for each buyer calls
   `require_auth_for_args(deal_id, merchant, token, amount, group_hash,
   buyer_count, total, expires_ledger)` and
   `token.transfer(buyer, merchant, amount)`. The group hash is computed
   by the contract from every (buyer, amount) pair in the call, so a
   relayer cannot settle a subset of the group, swap a buyer, or change
   another buyer's share with full-group signatures. Money goes straight
   from each buyer to the merchant. The contract never holds funds.
6. If any buyer did not sign, is short on balance, the deal expired, or the
   `deal_id` was already settled, the whole call reverts and no buyer
   share moves. The coordinator still pays the network fee for a
   submitted failed call.

The contract rejects: mismatched list lengths, fewer than 2 or more than 19 buyers,
zero or negative amounts, duplicate buyers, expired deals, and replayed
`deal_id`s. A settled `deal_id` is stored for about 30 days, far longer
than any deal's expiry window.

Contract: `contracts/snapsplit-settle` (Rust, soroban-sdk 30.1.0).
Client helper: `lib/sorobanSettle.js` (@stellar/stellar-sdk 17.5.0, CommonJS).

### Build and test

```
cd contracts/snapsplit-settle
cargo test                 # 17 tests
stellar contract build     # writes target/wasm32v1-none/release/snapsplit_settle.wasm
```

Needs Rust 1.91 or newer and the `wasm32v1-none` target. Built with
stellar CLI 30.1.0. Wasm sha256:
`0193aec53e76e3b19872042f6bbd00ff9cbc3ed9750f03795b6ee74b4e6a8690`.

### Testnet proof

| What | ID / hash |
| --- | --- |
| Contract ID | [`CA2VF2XASFPHLOZXEIJTLN3PD4I2BR453AHB2H26QRFYKWESGYFI7NPI`](https://stellar.expert/explorer/testnet/contract/CA2VF2XASFPHLOZXEIJTLN3PD4I2BR453AHB2H26QRFYKWESGYFI7NPI) |
| Settle on current contract, 2 buyers 3 + 4 XLM, merchant 10000 to 10007 | [`ad305448…999df`](https://stellar.expert/explorer/testnet/tx/ad305448b39fd0959ccf8aba99d70f6e39e129db2704ca9dfd8d07ab167999df) |
| Wasm upload, current contract | [`fae8f40b…a0017f`](https://stellar.expert/explorer/testnet/tx/fae8f40b06e1bbc7bb7088d21c4d58fe66ccadeed77ec6fca5ea19516ae0017f) |
| Deploy, current contract | [`4d0570ca…44d8b`](https://stellar.expert/explorer/testnet/tx/4d0570ca6bf25f98724de6956ce64b76c266207da1ba792b5ca2fe0818244d8b) |
| Subset attack, 2 of 3 buyers with full-group entries, failed on chain, no balance moved, deal_id not burned | [`e1895072…67b0c`](https://stellar.expert/explorer/testnet/tx/e18950724d867ca748e27a28f31a09f45823d97e7aa6e9e05811d32700467b0c) |
| Full group settle after the subset attack, same deal_id and signatures, 1 + 2 + 3 XLM, merchant 10000 to 10006 | [`1d98ba8f…c49f01`](https://stellar.expert/explorer/testnet/tx/1d98ba8ff65dd82fc4c2a577e5508888551ba6c3b5ab80e26f12d93088c49f01) |
| Wasm upload, previous contract | [`2f2d31fb…d35d07e`](https://stellar.expert/explorer/testnet/tx/2f2d31fb93dfd8a5d8b07b29f6587c2a7e175a07195f1437681e10302d35d07e) |
| Deploy, previous contract | [`ea0fde76…778353b3`](https://stellar.expert/explorer/testnet/tx/ea0fde7669b7d9d31a23b10ea4bcc33401425ab19a0d02bafc96259a778353b3) |
| Settle, 3 buyers, success, previous contract | [`52279566…c11b646f`](https://stellar.expert/explorer/testnet/tx/5227956667b52a534337fc0477142d60d8a8ef30b6789572f25e60a5c11b646f) |
| Settle, buyer 3 short, failed, nobody paid, previous contract | [`41c44da9…337a9e`](https://stellar.expert/explorer/testnet/tx/41c44da9be7eb629a6753c2e1d9eaa72d0bd53e96fcd5c5b093603339b337a9e) |

- The current contract above superseded the previous one
  (`CCABEA65BCMIM45OVZM2QYSBLQQPE6FMLKNVCGFHSE4Y2B6WHE44JIUC`) on 27 Dec 2026, after a review found the old auth
  args bound only each buyer's own amount, so a relayer could
  have settled a subset of a group. The success and failure
  proofs below ran on that previous contract. The current
  contract binds the full group hash, buyer count and total
  into every buyer's auth, rejects fewer than 2 buyers, and
  the settle row above ran on it.
- Success deal_id `16924afc5622013c301a5f9d9661e076cc29ce7ee57446ef38041c1e1e527a5e`.
  Buyers paid 10, 20 and 30 XLM through the native XLM token contract.
  Balances: buyers 10000 -> 9990, 9980, 9970. Merchant 10000 -> 10060.
  The `settled` event shows total 600000000 stroops and buyer_count 3.
  `is_settled` returns true afterwards.
- Failed deal_id `2dfa4bc9a22fc31504f61174db50a4b7dcac9eb8638798ce7b07c3fe71857397`.
  All three buyers signed. Buyer 3 had about 5 XLM but owed 30. Buyers 1
  and 2 were transferred first inside the call, then buyer 3's transfer
  failed, and the whole transaction reverted. Balances after: buyers
  9990, 9980, 4.99999. Merchant 10060. `is_settled` returns false.
- Replaying the success deal_id was refused at simulation with contract
  error #6 (`AlreadySettled`).
- The submitter was a separate account, not a buyer. It only paid the fee.

### Known limits

- Classic and Soroban are two separate ways to pay the same group
  and they are not linked on chain. Signing both can pay the
  merchant twice, so pick one mode per deal. The page warns about
  this and blocks mixing on the same page (classic signatures block
  Soroban prepare, collected Soroban entries block classic signing),
  and preparing from a classic deal derives the Soroban `deal_id`
  from the classic deal id, so Soroban mode can settle that deal at
  most once however often it is re-prepared. Copies of the link on
  other devices are not seen by that page guard, so the warning is
  the real protection there. Known limit, stated plainly.
- Wallet signing is tested with the real Varial extension (5.54.0),
  27 Dec 2026. Buyer 1 connected and confirmed the auth-entry popup
  buyer 2 signed with a local key,
  and the one contract call settled, merchant 10000 to 10010 XLM:
  [21daea25...](https://stellar.expert/explorer/testnet/tx/21daea257843a34f65d1ecf6c71bc64ec8c3135114c4ef9c321150284ef9ee9b)
  That test caught a real bug first: wallets sign the authorization
  preimage, not the entry, and handing Varial the entry XDR failed in
  the popup. The page now sends the preimage and the server rebuilds
  the signed entry from the returned signature. The earlier wired
  proof, merchant 10000 to 10015, signed with local throwaway keys:
  [8906a3c1...](https://stellar.expert/explorer/testnet/tx/8906a3c182ed8c607951296873b999c165d305c6ee022705165f82e6add76fef)
  (`docs/soroban-mode-proof.mjs` reruns it).
- Phone signing for Soroban mode works through the passkey wallet
  on the live page, proven from a real phone on 27 Dec 2026 on the
  current contract `CA2VF2XA...` ([aa9812cc...](https://stellar.expert/explorer/testnet/tx/aa9812ccaafab5fe3d9cfad47fd876c85cdefe5b3aad389c2156315ed40dfe76)); the earlier
  phone run settled on the previous contract `CCABEA65...`
  (49e8c043...). WalletConnect phone signing is not wired: the
  Stellar Wallets Kit WalletConnect module does not support
  `signAuthEntry`, and it needs our own WalletConnect project ID.
  Classic phone signing goes over SEP-7, callback proven with a
  real signed XDR, a real mobile wallet scan not tested yet.
- Testnet only. The RPC URL is fixed to testnet in the helper.
- A signed auth entry is not tied to the transaction that carries it.
  Anyone holding all signed entries can submit them until their expiry
  ledger. Keep `expires_ledger` short (for example 30 minutes).
- A buyer cannot withdraw a signature. They can only wait for expiry, or
  the deal fails if someone else does not sign.
- The settled marker lives about 30 days in persistent storage. If it
  expired and was archived, a call touching it would fail until restored,
  so it cannot be replayed, but `is_settled` would need a restore.
- Simulation catches failures before signing, but balances can change
  between simulation and submission. That is safe: the call just fails.
- Buyers pay in one token per deal. Contract (C...) smart wallet
  buyers are accepted in Soroban mode and proven on testnet:
  2 normal buyers plus 1 smart wallet buyer paid a merchant 50 XLM
  in one call,
  [e0c89ac9...](https://stellar.expert/explorer/testnet/tx/e0c89ac97b2a047793bfdee58c090f288684dfcfa3acfb3481f17bb7e90c5bee).
  That signature was a simulated passkey, a passkey-format key made
  on a computer, not a real phone or browser passkey. Submit
  re-simulates in enforce mode so the smart wallet authorization
  and its signer storage are covered. Detail and rerun script:
  `docs/smart-account-buyer.md`, `node scripts/smart-buyer-demo.js`.
  The real device flow is on the live page now: create a passkey
  wallet in one tap, run the group test in a second tap, or claim a
  spot and sign in a real deal. Wiring was proven first with a
  software authenticator, then on a real phone on 27 Dec 2026:
  on the current contract `CA2VF2XA...` the passkey wallet
  `CDIB2F...PQQ2` paid 1 XLM, the demo buyer paid 1 XLM, and the
  merchant got 2 XLM in one contract call,
  [aa9812cc...](https://stellar.expert/explorer/testnet/tx/aa9812ccaafab5fe3d9cfad47fd876c85cdefe5b3aad389c2156315ed40dfe76). The earlier phone run on the previous
  contract `CCABEA65...` used wallet `CDMVC4...77VY` the same way,
  [49e8c043...](https://stellar.expert/explorer/testnet/tx/49e8c043ea27424a02b2a5bd1f1cd39748db6ef1450e82960323b719183fbbfe).
  See `docs/passkey-wallet.md`.

Demo video script: [docs/demo-script.md](docs/demo-script.md).

Built for Stellar Hacks: Full Orbit. MIT licensed, see LICENSE.
