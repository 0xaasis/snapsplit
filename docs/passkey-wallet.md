# Passkey wallet

A buyer can pay from a smart wallet their phone passkey controls.
No seed phrase, no wallet app. Classic signing stays the default
for normal G accounts, this sits next to it in Soroban mode.

## Try it on a phone

Open the live page, scroll to "Passkey wallet, no seed phrase".

1. Tap **Create passkey wallet**, approve fingerprint, face, or PIN.
   The wallet deploys on testnet and gets funded with testnet XLM.
2. Tap **Run the group test**, approve once more. You pay 1 XLM
   from the passkey wallet, a labelled demo buyer pays 1 XLM, a
   throwaway testnet merchant gets 2 XLM in one contract call.

Already made a wallet on that phone? Tap **Connect existing
passkey**, not create. Connect always opens the passkey picker
(`connectWallet({ fresh: true })`), so an older wallet can be
chosen even after a second one was made by mistake; when the
browser knows two or more wallets, the page also lists them as
buttons. Create warns first when a wallet already exists on the
device and only makes another one on a second, deliberate tap.
Creating never deletes the older passkey or its balance. A brand
new wallet can take a minute to show up on an explorer; the page
waits for the chain to confirm it before calling it ready.

In a real deal: open the group link on the phone, claim a spot with
the passkey wallet, and sign your share in the Soroban panel when
the group is full. Signing is not paying. Nobody pays unless the
whole call settles.

## How it works

- The page loads smart-account-kit 0.11.1 bundled with the site
  (`public/passkey-kit.js`, rebuild with `npm run build:passkey`),
  only when a passkey button is tapped. The esm.sh transform of the
  kit was broken on iPhone Safari (`SmartAccountKit` undefined), so
  the kit ships with the page, no CDN. It deploys an OpenZeppelin smart
  account (stellar-accounts v0.8.0 WASM
  `c514d35e...b9e1`) whose only signer is the device passkey,
  checked by the shared WebAuthn verifier
  `CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F`.
- The kit deploys from a shared sign-only deployer, so the deploy
  needs a relayer. Ours is `POST /api/passkey/relay` in
  `lib/passkeyRelay.js`, instead of an OpenZeppelin Channels API
  key. It only submits a smart account deploy for the pinned WASM,
  signed by the shared deployer, and refuses everything else before
  a fee is spent. A throwaway friendbot coordinator pays the fee.
- "Ready" waits for the chain, not the kit. After create or
  connect the page asks `POST /api/passkey/check`, which reads the
  contract instance ledger entry (pinned WASM) and the native
  token balance over Soroban RPC. The ready wording, the explorer
  link and the group test button only appear once the contract
  exists and holds funds. A stored passkey whose deploy never
  landed gets no link and no ready claim, and the explorer itself
  can take a minute to index a fresh contract, which the page
  says next to the link.
- Signing a deal entry passes `contextRuleIds: [0, 0]`: one default
  rule id per auth context, the settle call and the token transfer
  under it. `[0]` alone fails on chain with contract error 3014.
- A C buyer entry keeps its V2 credentials from simulation. The V1
  downgrade G wallets get would break the passkey signature.

## Proof

Wiring proof, 27 Dec 2026: the exact browser code path ran against
a local server with a **software authenticator**, a P-256 key in a
script answering the kit's WebAuthn calls the way a phone would.
That is not a real device passkey and is not claimed as one.

- Wallet:
  `CDWGGQKKEDLGRVHPAX3NFQO3W4KSNZIAGB7MGLKASD4DQ2RPKYXDTRG3`
- Deploy:
  [97f99be9...](https://stellar.expert/explorer/testnet/tx/97f99be955bea740c662b101b7e98cae31799013561b6635bad8c81ad219b45d)
- Friendbot fund:
  [787feae2...](https://stellar.expert/explorer/testnet/tx/787feae296bd76b041b44a8abecfa8e007c48caf1eb4874ed1975b8a33ab652a)
- Group test settle, passkey wallet 1 XLM + demo buyer 1 XLM,
  merchant got 2 XLM in one call. Submit without the passkey entry
  was refused first:
  [8db37240...](https://stellar.expert/explorer/testnet/tx/8db3724052dc5f220c7b88134c6872746b8a6849d99ef351c82603bb00aa8cf0)

Real phone proof, 27 Dec 2026: a passkey wallet created on a real
phone ran the group test on the live page and settled.

- Wallet: `CDMVC45XZK72N362DWH47E7LQZRTGUE7I3NUTORBZ6TEV27YCGDM77VY`
- Group test settle on the current contract `CA2VF2XA...`,
  27 Dec 2026: passkey wallet `CDIB2F...PQQ2` 1 XLM + demo buyer
  1 XLM, merchant got 2 XLM in one `settle` call, successful on
  testnet: [aa9812cc...](https://stellar.expert/explorer/testnet/tx/aa9812ccaafab5fe3d9cfad47fd876c85cdefe5b3aad389c2156315ed40dfe76)
- Earlier group test settle, passkey wallet 1 XLM + demo buyer
  1 XLM, merchant got 2 XLM in one `settle` call on the previous
  contract `CCABEA65...`, successful on testnet:
  [49e8c043...](https://stellar.expert/explorer/testnet/tx/49e8c043ea27424a02b2a5bd1f1cd39748db6ef1450e82960323b719183fbbfe)

The chain alone cannot show which device held the passkey; the
wallet was created and the test was run from the phone on the live
page, and the settle above is the on-chain record of that run.
