# SnapSplit submit checklist

Concept: Stellar merchant group checkout. Merchant deal banata hai, har buyer apna payment sign karta hai ek atomic transaction me. Sab sign kare to merchant ko poora paisa ek saath, ek bhi reh jaye to kisi buyer ka paisa nahi hilta. No escrow, no custody, no collateral. Coordinator ka chhota network fee fail pe bhi lagta hai, ye sach likha hai.

## Done, proof ke saath
- Live demo: https://snapsplit.pages.dev
- Public repo: https://github.com/0xaasis/snapsplit
- Demo video 90s success+fail, voiceover ke saath: https://snapsplit.pages.dev/snapsplit-demo-90s.mp4
- Classic atomic flow default, Varial real popup proof tx 2d5d5d89...
- Soroban second mode wired, contract CCABEA65...44JIUC, success 52279566..., failure 41c44da9..., real Varial popup settle 21daea25...
- Smart wallet C-address buyer, simulated passkey proof e0c89ac9..., real device nahi, sach likha hai
- Phone signing SEP-7 QR/callback live, proof 5d131ecf..., real phone scan untested likha hai
- USDC settle + path payment proof, open-slot join link proof
- Signature life 30 minute, confirmation card sign se pehle
- Tests 52 pass, proof table README me clickable
- DoraHacks submission andar hai, under review: https://dorahacks.io/build/56619
- Telegram group join ho gaya 26 Dec, submission ka organiser answer edit nahi hota, waisa hi rahega

## Baki
- Submission description update naye proof ke saath, DoraHacks code Aasis dega
- CI badge nahi, workflow push permission 403, YAML Aasis web UI se dalega (snapsplit-ci/check.yml), npm run check hai
- x402 agent deal hosted proof 0e029fb1, relayer fee dono mode proof bad27568 + f716379d
- Passkey wiring proof 8db37240 software authenticator se, real phone group settle proof 49e8c043... 27 Dec, merchant ko 2 XLM ek call me
- WalletConnect phone signing nahi, projectId chahiye, SEP-7 wala rasta hai
- Merchant pilot nahi hua, draft ready, bheja nahi

## Rule
- Deadline 29 Dec 2026 20:00 UTC, 2 ghante pehle freeze
- Jo code back na kare wo dawa nahi, first kabhi nahi bolna, OneTab pehle tha
