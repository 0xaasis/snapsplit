# 90 second demo video script

One take, screen recording, no slides. Terminal on the left, browser on
the right. Speak plain, show the hashes, do not rush the fail scene.

## 0:00 to 0:10, the problem

"This is SnapSplit. A group wants to pay a merchant together. Normally
one person fronts the whole amount and chases everyone else. Here,
nobody pays unless everybody pays."

Show: the create page, title filled in, open spots mode, three spots
at 10 XLM each. The merchant pastes no buyer addresses.

## 0:10 to 0:35, scene 1, it settles

Create the deal. Copy the group link. Open it as buyer 1 and claim a
spot. Claim the other two spots. Point at the deal locking when the
group fills.

"The merchant never collected addresses. Each buyer claims a spot
from the link. When the group is full the deal locks, and only then
does anyone sign. Signing is not paying. The money only moves if the
whole group settles."

Sign as buyer 1 and buyer 2. Point at "2 of 3 signed, merchant still
has nothing." Sign as buyer 3.

"Third signature lands, one transaction settles. Merchant went from
10000 to 10030. One hash, here it is on the explorer."

Click the explorer link. Show the three payment operations.

## 0:35 to 0:55, scene 2, it refuses

"This is the part that matters. Same group, but one buyer is a few XLM
short of their share."

Show the blocked deal and the plain reason on the page. Then the raw
submit in the terminal, `npm run demo` scene 2, or a prepared terminal
with the result.

"Pre-flight stops it before any fee is spent. And if you skip the
check and submit raw, the network refuses the whole transaction.
Merchant balance unchanged, buyer balances unchanged. Only the
coordinator paid a fee of 0.00003 XLM. That fee is the honest cost of
a failed group payment, and buyers never pay it."

## 0:55 to 1:05, scene 3 and 4, USDC and path payments

"Same deal in USDC settles the same way. And buyers do not all need
to hold USDC. In a path deal they pay XLM, capped at a number they see
before signing, and the merchant receives the exact USDC amount.
Still one transaction, still all or nothing."

Show the path deal page with "pay up to" per buyer, then the settled
hash.

## 1:05 to 1:15, sponsored fee and SEP-7

Show the fee line on the deal page, then the SEP-7 QR details.

"Buyers never paid the network fee, the coordinator is the
transaction source. The fee-bump wrap means the fee can rise
without asking anyone to re-sign. And a phone wallet can sign over
SEP-7: the wallet posts the signed transaction back to our callback.
That callback is proven with a real signed XDR on testnet. A real
mobile wallet scan is not tested yet, and we say so."

## 1:15 to 1:30, close

"No escrow, no pool, no contract. Stellar atomic transactions are the
contract. 48 attack tests against the real API, `npm test`. Fresh
proof every run, `npm run demo`. Testnet only, and the README says
exactly what is not proven yet."

End on the README proof section with the explorer links.

## Recording notes

- Run `npm run demo` once before recording so friendbot accounts and
  the USDC scene are warm in your head, then record with fresh runs.
- Zoom the browser to 125 percent. The share number and the signed
  count must be readable without pausing.
- If a scene stalls on the network, keep talking about the fail scene.
  Do not cut the coordinator fee line, judges check for it.
