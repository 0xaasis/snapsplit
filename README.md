# SnapSplit

Group checkout where nobody pays unless everybody pays.

A merchant makes a deal, say 30 USDC from 3 buyers. Each buyer signs
their own payment inside one Stellar transaction. If every payment
works, the merchant gets the full amount in one shot. If one buyer
cannot pay, the whole transaction fails and no buyer balance moves.
No escrow, no pool, no custody. We did not need a contract, Stellar's
atomic transactions are the contract.

## Proof first

Testnet, 24 Dec 2026, one run of `npm run demo` through the real API
and group link flow. Same run is recorded in `demo-result.json`.
Demo buyers sign programmatically through the real API. Paste-XDR
signing is proven the same way. The Varial extension popup flow is
wired in the page but not yet manually tested end to end.

- Settled XLM deal, 10 + 10 + 10, merchant 10000 to 10030:
  [cd315c72...](https://stellar.expert/explorer/testnet/tx/cd315c7263fceaa54562d881a8c65c6fe22eb7333f15d5ad84184c8aa3a2deef)
- Same group, buyer 3 asked for 9995 XLM while holding about 9990.
  Pre-flight stopped the submit. Submitted raw anyway, the network
  rejected the whole transaction (`op_underfunded`), merchant and
  buyer balances exactly unchanged, only the coordinator paid the
  0.00003 XLM fee:
  [238273cd...](https://stellar.expert/explorer/testnet/tx/238273cdd7c2c5d3a57ea52c324a9bb7ddadee4ee35103eab74626c96f1932e1)
- Settled USDC deal, 10 + 10 + 10 USDC, merchant 0 to 30 USDC:
  [fc23c601...](https://stellar.expert/explorer/testnet/tx/fc23c6013b6ea014fbe15f37db94fc8973103ac3dcddf4478516b5e4c34019f2)
- Path payment deal: buyers paid XLM (about 2.55 each, capped at
  2.81), merchant received exactly 5 + 5 + 5 USDC, merchant 30 to
  45 USDC, still one transaction:
  [ec5ffdee...](https://stellar.expert/explorer/testnet/tx/ec5ffdee6db9dc96fdbc8e5c9ee304f34efa046c2a4eb34b51fc7e77d979a37d)
- First proof, 21 Dec, before the app existed:
  `0fc17e9558a8dd81cd480d9e6c50180fccf6eeacc2ab431897800342e1ddeac9`
  (record in `result.json`, script in `proof.py`)

Run all four scenes yourself, fresh testnet accounts every time.
Needs Node 22.12 or newer.

```
npm install
npm run demo
```

## Run the app

```
npm start        # http://localhost:3000, Stellar testnet only
```

Create a deal with a title, send the group link to the buyers. Each
buyer opens it, sees the title, the merchant, the total, their own
share and the exact time signing closes, before connecting anything.
They tap their row, connect the Varial extension on a computer, and
sign. Signing is not paying. On a phone the page is status only and
says so. When the last signature lands, the server re-checks every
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

## How it works

- The server builds one canonical classic transaction per deal. The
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
- Submit retries resend the same envelope, never a rebuilt one, so a
  timeout cannot double-pay.
- The merchant admin token can cancel: bumping the coordinator
  sequence kills every collected signature at once. The buyer link
  cannot.
- Deal links are 32 byte random tokens, stored hashed, with rate
  limits on create, sign, preflight, submit and cancel, plus
  `Referrer-Policy: no-referrer`, a content security policy, and
  frame denial. The Varial SDK is pinned to an exact version.

## Who pays, and what it would charge

The coordinator pays the network fee, about 0.00003 XLM per settled
or failed submit on testnet. Buyers never pay a fee, and on a failed
submit that small coordinator fee is the only money that moves. In
this version the coordinator is subsidised by whoever runs the
server, and no product fee is taken. The honest design for charging:
a small per-settled-deal fee billed to the merchant, either offchain
by subscription, or later as an optional fee op the merchant
co-signs at deal creation. It is not implemented, and this README
does not pretend otherwise.

## Market and prior art

Group payment at checkout is a real merchant problem, not a crypto
invention. [Hands In](https://www.handsin.com/products/group-payments)
sells group payments to travel, ticketing and hospitality merchants:
up to ten people split a checkout in custom amounts, each authorises
their share, funds capture when the group completes. It works on
cards through existing payment processors, which means authorisation
holds, processor fees, and a company in the middle of the money.
Creator commerce shows the same shape from the other side: group
orders on platforms like Fourthwall are really separate individual
purchases, so the organiser still carries the risk that the group
never completes.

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
persistent deals across restarts, and 35 attack tests against the
real API.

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

This is group checkout for merchants and communities already taking
USDC: group tickets, limited drops, a table or a trip paid by the
group at the point of sale. It is not a bill splitting app for
friends after dinner.

## Tests

```
npm test
```

35 gate attack tests against the real API on testnet, fresh accounts
each run, results in `test-results.json`. Last run 24 Dec 2026:
35 pass, 0 fail. Covered: tampered amount/destination/extra op,
foreign signature, duplicate signature idempotence, wrong wallet,
crafted hint with garbage signature, mainnet signature, replay into
another deal, 1 MB junk, buyer cap and amount validation, fake USDC
issuer and asset allowlist, sign-then-spend, missing trustline,
expiry, cancel, double submit and fee-bump copy, coordinator drain
isolation, token guessing, creation flood, secret scan, Horizon
timeout retry, final-state overwrite attempts, type junk that must
be a clean 400, rate limits on every action, restart persistence,
multisig pre-flight, and a settling path payment deal.

## Honest limits

- Testnet only. No mainnet, no real money, and the code refuses to be
  pointed anywhere else without changes.
- Signing needs the Varial extension on a computer. On a phone the
  deal page shows live status, signed count and closing time, and
  says signing happens on a computer. There is no mobile wallet
  signing yet. The paste-a-signed-transaction fallback works anywhere
  a wallet can sign the XDR.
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
- Open-slot join links are not built. Buyers are named by address at
  creation, which is right for a merchant who knows the group, and
  wrong for a public drop. Design for it is in the roadmap.
- Buyers need a Stellar wallet and a balance. This is for merchants
  and communities already taking USDC, not for every shopper on
  day one.

## Roadmap

- Open-slot join link: the merchant creates a deal with open spots
  and a fixed share. Each joiner claims a spot with their wallet
  address, which locks that spot to them, and the canonical
  transaction is built once the last spot is claimed. Until then
  nobody signs anything, so no signature can go stale while spots
  fill. The hard parts are spot squatting (claim expiry, merchant
  can release a spot) and a joiner who claims then never signs
  (the signing window only starts when the deal is full).
- Mobile signing through a wallet that supports it, merchant
  webhooks, trustline setup help inside the deal page.
- The merchant fee described above.
- Soroban only if a receipt record earns its place. The payment
  itself does not need a contract.

Demo video script: [docs/demo-script.md](docs/demo-script.md).

Built for Stellar Hacks: Full Orbit. MIT licensed, see LICENSE.
