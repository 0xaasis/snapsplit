# x402-style agent deals

An AI agent can create a SnapSplit group deal over plain HTTP, hand
each buyer agent a machine-readable payment requirement, collect
their approvals, and settle the group in one atomic Stellar
transaction. No browser, no page, no human clicking. Testnet only.

## The flow

Every buyer must approve before the deal expires. One approval on
its own settles nothing and moves no money.

1. Create. The agent names the merchant and every buyer with their
   exact share.

   ```
   POST /api/agent/deals
   {
     "title": "group tickets",
     "merchant": "G...",
     "buyers": [
       { "address": "G...", "share": "2" },
       { "address": "G...", "share": "3" }
     ],
     "asset": { "code": "XLM" },
     "expirySeconds": 900
   }
   ```

   The answer is `402 Payment Required`, on purpose. The thing the
   agent wants, a settled group checkout, is not delivered until
   every buyer has approved. The response carries a
   `PAYMENT-REQUIRED` header, base64 JSON in the x402 v2 shape:

   ```json
   {
     "x402Version": 2,
     "error": "Payment required: every buyer in accepts must approve...",
     "resource": { "url": ".../api/agent/deals/<token>", "...": "..." },
     "accepts": [
       {
         "scheme": "exact",
         "network": "stellar:testnet",
         "amount": "20000000",
         "asset": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
         "payTo": "G...merchant",
         "maxTimeoutSeconds": 900,
         "extra": {
           "areFeesSponsored": true,
           "group": true,
           "allBuyersMustApprove": true,
           "dealId": "...",
           "buyer": "G...buyer1",
           "assetCode": "XLM",
           "share": "2"
         }
       }
     ],
     "extensions": {
       "snapsplitGroup": {
         "unsignedXdr": "...the one envelope every buyer signs...",
         "approve": { "method": "POST", "url": ".../approve" }
       }
     }
   }
   ```

   `amount` is atomic units (stroops). `asset` is the asset's
   Soroban token contract, the way standard Stellar x402 names it,
   with code and issuer repeated in `extra`. The body mirrors the
   header and adds `agentPath`, `dealPath` (the human group link for
   the same deal) and the merchant `adminToken`.

2. Approve. Each buyer agent decodes the header, checks that the
   entry naming them has the share, asset and `payTo` they agreed
   to, signs `unsignedXdr` with only their own key, and posts it
   back:

   ```
   POST /api/agent/deals/<token>/approve
   PAYMENT-SIGNATURE: base64({
     "x402Version": 2,
     "scheme": "exact",
     "network": "stellar:testnet",
     "payload": { "signedXdr": "..." }
   })
   ```

   `X-PAYMENT` is accepted as the legacy header alias, and a plain
   JSON body `{ "signedXdr": "..." }` works for simple agents. All
   three doors run the same checks as the web page: the envelope
   must hash to the deal's canonical hash and the signature must
   verify against a named buyer. A changed amount, a swapped
   destination, a foreign or mainnet signature: refused, nothing
   merged. Signing is not paying.

   While buyers are missing the answer stays `402`, and `accepts`
   shrinks to only the buyers who have not approved yet.

3. Settle. The last approval submits the one atomic transaction
   itself. The answer is `200` with a `PAYMENT-RESPONSE` header,
   base64 JSON: `success`, `transaction` (the settled hash),
   `network`, `payer` (the coordinator that submitted and paid the
   network fee), and a `snapsplitGroup` extension listing every
   buyer and share, because one payer field cannot honestly name a
   group. Polling `GET /api/agent/deals/<token>` after settlement
   answers the same `200` plus receipt. Before settlement that GET
   answers `402` with the current requirement, so an agent can
   always re-read what is still owed.

   If every approval is in but settlement hit a fixable problem
   (a balance dropped, the network was unreachable), the answer is
   `409` with the reason, and `POST .../settle` retries the same
   signed transaction. It cannot pay twice: the deal has one
   coordinator sequence slot. A deal that ends failed, expired or
   cancelled answers `410` with a `PAYMENT-RESPONSE` receipt whose
   `success` is false and whose `errorReason` says why.

## Honest scope

This is a group extension of the x402 shape, not the single-payer
Stellar `exact` scheme a facilitator settles.

- In standard x402, paying any ONE `accepts[]` entry unlocks the
  resource. Here EVERY entry must approve, because the merchant is
  only paid when the whole group pays. That rule is stated in the
  header itself (`allBuyersMustApprove`), not hidden.
- The approval payload is a signed classic Stellar envelope, one
  payment op per buyer, not the Soroban auth-entry transaction the
  standard Stellar scheme carries. SnapSplit's server is the
  facilitator: it verifies each signature and submits.
- So an off-the-shelf x402 client or facilitator cannot settle
  this deal. An agent that reads the header and follows the
  extension can, which is what the proof script does.
- Agent deals name G-account buyers upfront, in one exact asset
  (XLM or Circle testnet USDC). Open spots, XLM-for-USDC path deals
  and smart wallet (C) buyers keep their own lanes and are refused
  here with a plain message, not half-supported.
- The classic web flow is untouched. An agent deal is a normal
  SnapSplit deal, and its `dealPath` opens on the same deal page.
- On the hosted demo the token is the encrypted deal link, so each
  answer hands back the newest `agentPath`. Use the latest one,
  same rule as the group link.

## Proof

`npm run demo:x402` runs the whole flow with fresh testnet
accounts against a local server. `BASE_URL=https://snapsplit.pages.dev
npm run demo:x402` runs it against the hosted demo. The script
asserts the 402 status, decodes both headers, checks every amount
and `payTo`, watches `accepts` shrink after the first approval,
and reads the merchant balance back from Horizon. The latest run
is recorded in `docs/x402-agent-result.json`.
