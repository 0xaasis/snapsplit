# Demo video script

The shipped video is hosted with the demo at
[snapsplit.pages.dev/snapsplit-demo-90s.mp4](https://snapsplit.pages.dev/snapsplit-demo-90s.mp4).
It is not in the public repo: binary files are not pushed there, so a
fresh clone has no `docs/snapsplit-demo-90s.mp4`. The 90s in the
filename is old. The video runs about two minutes, 126.2 seconds,
1920x1080. It is a real screen recording of the live app and the
Stellar explorer, with a spoken voiceover and word by word captions
burned in, synced to the voice. The caption file is in the repo at
`docs/snapsplit-demo-captions.ass`, and the record behind the video
is `docs/demo-video-result.json`. The lines below are the actual
voiceover, taken from that caption file.

## Opening, the problem

"Ever tried splitting concert tickets with friends? One person
fronts the cash and chases everyone for weeks or the deal falls
apart. That's SnapSplit: group checkout on Stellar testnet where
nobody pays unless everybody pays. Each buyer signs their share
inside one atomic transaction. All sign, the merchant gets paid in
full. One misses, no buyer money moves. No escrow, no custody."

## Live deal, open spots

"Let's run it live on snapsplit.pages.dev. The merchant creates
four open spots at 10 testnet XLM each, no buyer addresses needed
up front. Friends open the group link, claim their spots, and once
full, the deal locks into one Stellar transaction. The classic flow
needs no smart contract. Stellar's atomic transactions do the work."

## Signing, then settling

"Each buyer signs their share. Signing isn't paying yet. When the
last signature lands, SnapSplit checks every balance and settles in
one shot. Paid. And here's that live transaction confirmed on
stellar.expert."

The explorer frame carries success tx
`3b2acce981910d015fd01f8ce55c9544ddc1b04a5af55036bd3a32848bf17a02`
(27 Dec 2026, 4 buyers x 10 XLM, merchant up 40 XLM).

## The refusal

"Now, what if one friend comes up short? Here, a buyer owes more
testnet XLM than they hold. SnapSplit catches it before submit.
Even pushed raw to testnet, Stellar rejects the whole transaction
with op_underfunded. Nobody's balance moves."

Proof behind that scene: fail tx `9d87434d...4d14d`,
`tx_failed` / `op_underfunded`, merchant and buyer balances
unchanged, only the coordinator paid the 0.00003 XLM network fee.
Buyers never pay the fee.

## More rails

"There's more wired in on testnet, SEP-7 phone QR signing, USDC,
and path payments where buyers pay XLM and the merchant gets exact
USDC."

The SEP-7 callback is proven with a real signed XDR on testnet. A
real mobile wallet scan is not tested yet, and is not claimed.

## Soroban mode and the test passkey

"SnapSplit also includes an optional second Soroban mode for smart
wallet buyers. Here's a test passkey wallet running live on Stellar
testnet, no seed phrase. It deploys a fresh C-address smart wallet,
signs with the test passkey, and settles a group deal on chain,
confirmed right here on Stellar Expert."

The explorer frame carries test passkey settle tx
`b7b02bfb17c7e896a484d86f06000749ed8a2d221d404dc6b743c8c4699ded70`,
1 + 1 = 2 XLM in one settle call. The passkey in the video was a
test passkey, simulated on a computer, not a real device passkey,
and the video says so. After the video was made, the group test was
run from a real phone on 27 Dec 2026 and settled, passkey wallet
1 XLM + demo buyer 1 XLM, merchant got 2 XLM in one call on
the current contract `CA2VF2XA...`:
[aa9812cc...](https://stellar.expert/explorer/testnet/tx/aa9812ccaafab5fe3d9cfad47fd876c85cdefe5b3aad389c2156315ed40dfe76). The earlier phone run settled the same
way on the previous contract `CCABEA65...`:
[49e8c043...](https://stellar.expert/explorer/testnet/tx/49e8c043ea27424a02b2a5bd1f1cd39748db6ef1450e82960323b719183fbbfe).
See `docs/passkey-wallet.md`.

## Agent checkout, relayer, close

"An AI agent can run checkout over HTTP 402, and the relayer covers
network fees, so buyers pay just their share. All 52 gate tests
pass with npm test with every testnet hash in the README proof
table. Try the live testnet demo at snapsplit.pages.dev, or check
the code at github.com/0xaasis/snapsplit."

The video says 52 gate tests. A 53rd gate test was added after
the video, on 27 Dec 2026, for the Soroban group bind above.
`npm test` now runs 53.

## Audio check

The voiceover is a real spoken track, not silence. Verified with
ffmpeg `volumedetect` on the shipped file: mean volume -17.9 dB,
max volume -0.8 dB. Numbers are also in `docs/demo-video-result.json`.
