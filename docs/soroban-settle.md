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

In plain words: signatures made for the full group cannot be
reused to settle only part of it. The contract rejects: mismatched list lengths, fewer than 2 or more than 19 buyers,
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
`0193aec53e76e3b19872042f6bbd00ff9cbc3ed9750f03795b6ee74b4e6a8690`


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
| Settle, buyer 3 short, failed, no share moved, coordinator fee only, previous contract | [`41c44da9…337a9e`](https://stellar.expert/explorer/testnet/tx/41c44da9be7eb629a6753c2e1d9eaa72d0bd53e96fcd5c5b093603339b337a9e) |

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
- Wired into the app on 27 Dec 2026: deal page Soroban mode panel,
  `POST /api/soroban/prepare` and `POST /api/soroban/submit` in
  `lib/sorobanMode.js`, classic flow unchanged and still the default.
  Wired proof, 2 buyers 5 + 10 XLM, merchant 10000 to 10015:
  [8906a3c1...](https://stellar.expert/explorer/testnet/tx/8906a3c182ed8c607951296873b999c165d305c6ee022705165f82e6add76fef)
  Rerun with `node docs/soroban-mode-proof.mjs`. The subset-attack
  and full-settle proof above reruns with
  `node scripts/soroban-group-proof.js`, and a fresh contract
  deploys with `node scripts/deploy-soroban.js`.
- Wallet signing is tested with the real Varial extension (5.54.0),
  27 Dec 2026: buyer 1 confirmed the auth-entry popup, buyer 2 signed
  with a local key, one call settled, merchant 10000 to 10010 XLM:
  [21daea25...](https://stellar.expert/explorer/testnet/tx/21daea257843a34f65d1ecf6c71bc64ec8c3135114c4ef9c321150284ef9ee9b)
  Wallets sign the authorization preimage, not the entry; the server
  rebuilds the signed entry from the returned signature.
- Phone signing in Soroban mode works through the passkey wallet
  on the live page, proven from a real phone on 27 Dec 2026: the
  passkey wallet paid 1 XLM, a demo buyer paid 1 XLM, and the
  merchant got 2 XLM in one call on the current contract
  `CA2VF2XA...`, [aa9812cc...](https://stellar.expert/explorer/testnet/tx/aa9812ccaafab5fe3d9cfad47fd876c85cdefe5b3aad389c2156315ed40dfe76). The earlier phone run
  settled the same way on the previous contract `CCABEA65...`,
  [49e8c043...](https://stellar.expert/explorer/testnet/tx/49e8c043ea27424a02b2a5bd1f1cd39748db6ef1450e82960323b719183fbbfe).
  WalletConnect phone signing is not wired: the Stellar Wallets Kit
  WalletConnect module cannot sign auth entries and needs our own
  WalletConnect project ID. Classic phone signing goes over SEP-7,
  callback proven with a real signed XDR, a real mobile wallet scan
  not tested yet.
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
- Buyers pay in one token per deal. Merchant and buyers in Soroban
  mode may be G or C addresses; in the classic flow both are G only.
  Contract (C...) smart wallet buyers are accepted and proven on
  testnet, first with a simulated passkey (e0c89ac9..., 27 Dec 2026
  NPT, not a real device) and then from a real phone on the
  current contract `CA2VF2XA...` (aa9812cc...); the earlier phone
  run was on the previous contract `CCABEA65...` (49e8c043...).
  See `docs/smart-account-buyer.md` and `docs/passkey-wallet.md`.
  Submit re-simulates in enforce mode after signing, because
  recording simulation never runs a smart wallet's `__check_auth`
  and its footprint would miss the wallet's signer storage.
