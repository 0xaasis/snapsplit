# Demo video script

The shipped video (hosted at snapsplit.pages.dev/snapsplit-demo-90s.mp4,
about two minutes, 126.2s, 1920x1080, hosted with the demo at
docs/snapsplit-demo-90s.mp4, the 90s in the filename is old) is a real screen recording of the
live app and the Stellar explorer, with a spoken voiceover and
word by word captions burned in, synced to the voice. The caption
file is `docs/snapsplit-demo-captions.ass`. The scene
notes below describe what it shows and the proof behind each scene.

## Scene 1, the problem

"This is SnapSplit. A group pays a merchant together, and nobody pays
unless everybody pays."

Show: home page. Caption: "Nobody pays unless everybody pays."

## Scene 2, one link, open spots

"The merchant shares one link. No buyer addresses up front. Each buyer
claims a spot, the deal locks, then everyone signs."

## Scene 3, signing is not paying

"Signing is not paying. Two of three signed, merchant still has
nothing. Money moves only when the whole group settles."

## Scene 4, it settles

"Fourth signature lands. One transaction, four payments of ten XLM,
merchant up forty. The hash is on the explorer."

Video explorer frame carries success tx
`3b2acce981910d015fd01f8ce55c9544ddc1b04a5af55036bd3a32848bf17a02`
(27 Dec 2026, 4 buyers x 10 XLM).

## Scene 5, it refuses

"The fail case: one buyer is short, so the network refuses
everything. Balances unchanged. Only the coordinator paid a tiny fee."

Proof card: `tx_failed` / `op_underfunded`, merchant and buyer
balances unchanged, coordinator fee 0.00003 XLM, fail tx
`9d87434d...4d14d`. Buyers never pay the fee.

## Scene 6, USDC, path payments, phone signing

"USDC works too, with capped path payments. Phone wallets sign over
SEP-7: callback proven, real phone scan not tested yet."

The SEP-7 callback is proven with a real signed XDR on testnet. A
real mobile wallet scan is not tested yet, and the caption says so.

## Scene 7, second mode: Soroban

"Second mode: Soroban. Each buyer signs only their own entry. One
contract call pays the merchant, and never holds the money."

Show: Varial "Confirm Authorizations" popup (settle + transfer).

## Scene 8, smart wallet buyer

"Smart wallets work there too. A C address paid its share on testnet,
That passkey was simulated
on a computer."

Video explorer frame: test passkey settle tx
`b7b02bfb17c7e896a484d86f0600749ed8a2d221d404dc6b743c8c4699ded70`,
1 + 1 = 2 XLM in one settle call. The passkey in the video
was simulated on a computer, not a real device passkey, and the
video says so. After the video was made, the group test was run
from a real phone on 27 Dec 2026 and settled, passkey wallet
1 XLM + demo buyer 1 XLM, merchant got 2 XLM in one call:
[49e8c043...](https://stellar.expert/explorer/testnet/tx/49e8c043ea27424a02b2a5bd1f1cd39748db6ef1450e82960323b719183fbbfe).
See `docs/passkey-wallet.md`.

## Scene 9, close

"Classic flow needs no contract of ours. No escrow, no pool.
Fifty-two gate tests, fresh proof every run. Testnet only."
(caption in the current video says gate tests)

The classic flow needs no SnapSplit contract; Soroban is an optional
second mode with the same all-or-nothing rule. 52/52 gate tests against
the real API, `npm test`. Fresh proof every run, `npm run demo`.

## Audio check

The voiceover is a real spoken track, not silence. Verified with
ffmpeg `volumedetect` on the shipped file: mean volume -17.9 dB,
max volume -0.8 dB. Numbers are also in `docs/demo-video-result.json`.
