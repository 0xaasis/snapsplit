# 90 second demo video script

The shipped video (`docs/snapsplit-demo-90s.mp4`, 90.5s, 1280x720) is
built from the real UI screenshots in this folder plus proof cards,
with a spoken voiceover and captions on screen. Rebuild it with
`scripts/build-demo-video.py` (needs ffmpeg, Pillow and edge-tts).
The lines below are exactly what the voice says.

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

"Third signature lands. One transaction, three payments, merchant up
thirty XLM, to ten thousand thirty. The hash is on the explorer."

Caption carries the success tx `058702b8...3243`.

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
with a simulated passkey, not a real device one yet."

Proof card: smart wallet `CAB634LC...JGPXVM`, 10 + 25 + 15 = 50 XLM
in one settle call, tx `e0c89ac9...c5bee`. The passkey was simulated
on a computer, not a real device passkey. See
`docs/smart-account-buyer.md`.

## Scene 9, close

"Classic flow needs no contract. No escrow, no pool. Forty-nine
attack tests, fresh proof every run. Testnet only."

The classic flow needs no contract; Soroban is an optional second
mode with the same all-or-nothing rule. 49/49 attack tests against
the real API, `npm test`. Fresh proof every run, `npm run demo`.

## Audio check

The voiceover is a real spoken track, not silence. Verified with
ffmpeg `volumedetect` on the shipped file: mean volume -17.8 dB,
max volume -1.5 dB. Numbers are also in `docs/demo-video-result.json`.
