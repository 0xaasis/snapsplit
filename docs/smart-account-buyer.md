# Smart wallet buyer (C address), Soroban mode

A smart wallet buyer pays through Soroban mode, next to the classic
flow. The classic flow is unchanged and still the default for plain
G accounts. A contract (C) address cannot be the source of a classic
payment operation or sign the classic envelope, so a deal with a C
buyer is marked Soroban-only: classic signing is off for that deal,
and the deal page settles it through the Soroban panel instead.

## Proof on testnet

One deal, 2 normal buyers and 1 smart wallet buyer, merchant paid
50 XLM in a single `settle` call:

- Transaction:
  [e0c89ac9...](https://stellar.expert/explorer/testnet/tx/e0c89ac97b2a047793bfdee58c090f288684dfcfa3acfb3481f17bb7e90c5bee)
- Smart wallet:
  `CAB634LCQX7YUD4N366YBQWXZX4YSIE42OPZOIMRL5UHC3HTDFJGPXVM`
  (OpenZeppelin smart account, the kind smart-account-kit creates)
- Moves in that call: 10 XLM, 25 XLM from the smart wallet, and
  15 XLM, all to the same merchant. Nobody held the money in
  between, and a wrong signature made the contract reject the call.

Honest limit: that signature was a **simulated passkey**. A
passkey-format key was made on a computer and signed in the same
format a device passkey would. It was not a real phone or browser
passkey, and this repo does not claim one from this tx. The real
device flow is built on the live page and was run from a real
phone on 27 Dec 2026: the passkey wallet `CDIB2F...PQQ2` paid
1 XLM in the group test and the merchant got 2 XLM in one call
on the current contract `CA2VF2XA...`,
[aa9812cc...](https://stellar.expert/explorer/testnet/tx/aa9812ccaafab5fe3d9cfad47fd876c85cdefe5b3aad389c2156315ed40dfe76). The earlier phone run used wallet
`CDMVC4...77VY` on the previous contract `CCABEA65...`,
[49e8c043...](https://stellar.expert/explorer/testnet/tx/49e8c043ea27424a02b2a5bd1f1cd39748db6ef1450e82960323b719183fbbfe).
See `docs/passkey-wallet.md`.

Rerun the check, plus a fresh prepare with that smart wallet as a
buyer through the real API:

```
node scripts/smart-buyer-demo.js
```

The script verifies the proof transaction on Horizon, prepares a
fresh deal with the smart wallet in the group, signs the normal
buyers, and shows submit is refused while the smart wallet entry is
missing. It cannot settle the fresh deal because it does not hold
the smart wallet key.

## What the app does now

- Buyers in Soroban mode may be G or C. Deal creation keeps the merchant G; Soroban prepare accepts a C merchant, not proven end to end.
  Muxed (M) addresses are refused with a plain message: an auth
  entry is signed by a G or C address, never by a muxed id.
- Named-buyer and open-spot deals accept a C buyer and flag the
  deal Soroban-only instead of building a classic transaction that
  could never settle.
- Submit re-simulates in **enforce mode** after every buyer has
  signed. Recording simulation never runs a smart wallet's
  `__check_auth`, so its footprint misses the wallet's signer
  storage and the call would fail on chain. Enforce mode runs the
  real authorization checks, proves every signature before a fee is
  spent, and returns the footprint the submit needs.
- Each buyer still signs only their own share of one deal
  (`deal_id`, merchant, token, amount, expiry). If any entry is
  missing, wrong, or short on balance, the whole call reverts and
  no buyer share moves, and the coordinator still pays the network
fee for a submitted failed call. The contract never holds funds.
