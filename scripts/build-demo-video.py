#!/usr/bin/env python3
"""Build SnapSplit 90s demo video with real TTS voiceover.

Needs ffmpeg, Pillow, edge-tts (pip install edge-tts). Writes
/tmp/snapvid/snapsplit-demo-90s.mp4; copy it to docs/ and dist-pages/.
Run with --synth to regenerate the voiceover, without it to reuse
the cached audio in /tmp/snapvid/audio/.
"""
import asyncio, json, os, ssl, subprocess, sys, textwrap
from PIL import Image, ImageDraw, ImageFont, ImageFilter

REPO = os.path.expanduser("~/workspace/snapsplit")
WORK = os.environ.get("SNAPVID_WORK", "/tmp/snapvid")
W, H = 3840, 2160  # 4K landscape, YouTube ratio
BG = (9, 16, 28)
PANEL = (16, 28, 46)
MINT = (31, 220, 160)
WHITE = (245, 248, 252)
MUTED = (168, 184, 205)
RED = (255, 107, 107)
FONT_B = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_R = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
FONT_M = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"

# title, caption (on screen), narration (spoken), image or None, card lines or None
SCENES = [
    ("SnapSplit \u2014 group checkout",
     "Nobody pays unless everybody pays.",
     "This is SnapSplit. A group pays a merchant together, and nobody pays unless everybody pays.",
     "docs/ui-upgrade-home-desktop.png", None),
    ("One link, open spots",
     "No buyer addresses collected up front. The deal locks when the group is full.",
     "The merchant shares one link. No buyer addresses up front. Each buyer claims a spot, the deal locks, then everyone signs.",
     "docs/ui-upgrade-filling-desktop.png", None),
    ("Signing is not paying",
     "2 of 3 signed \u2014 merchant still has nothing.",
     "Signing is not paying. Two of three signed, merchant still has nothing. Money moves only when the whole group settles.",
     "docs/ui-upgrade-deal-selected.png", None),
    ("It settles \u2014 one transaction",
     "Merchant 10,000 \u2192 10,030 XLM \u00b7 tx 058702b8\u20263243",
     "Third signature lands. One transaction, three payments, merchant up thirty X L M, to ten thousand thirty. The hash is on the explorer.",
     "docs/ui-upgrade-proof-desktop.png", None),
    ("It refuses \u2014 all or nothing",
     "Buyer short \u2192 whole transaction refused. Balances unchanged.",
     "The fail case: one buyer is short, so the network refuses everything. Balances unchanged. Only the coordinator paid a tiny fee.",
     None,
     [("tx_failed \u00b7 op_underfunded", RED),
      ("Merchant   10,030.0000000 \u2192 10,030.0000000 XLM", WHITE),
      ("Buyers      9,990 \u2192 9,990 XLM each (unchanged)", WHITE),
      ("Coordinator fee  0.00003 XLM  (buyers pay no fee)", MINT),
      ("fail tx 9d87434d\u20264d14d", MUTED)]),
    ("USDC, path payments, phone signing",
     "SEP-7 callback proven on testnet \u00b7 real phone scan not tested yet",
     "U S D C works too, with capped path payments. Phone wallets sign over S E P seven: callback proven, real phone scan not tested yet.",
     "docs/ui-upgrade-sep7-qr.png", None),
    ("Second mode: Soroban",
     "Each buyer signs only their own entry. Contract never holds the money.",
     "Second mode: Soroban. Each buyer signs only their own entry. One contract call pays the merchant, and never holds the money.",
     "docs/varial-soroban-popup.png", None),
    ("Smart wallet buyer (C address)",
     "Smart wallet paid on testnet \u00b7 simulated passkey, real phone tap still open",
     "Smart wallets work there too. A C address paid its share on testnet. That passkey was simulated on a computer, the real phone tap is still open.",
     None,
     [("Smart wallet  CAB634LC\u2026JGPXVM  (C address)", WHITE),
      ("Moves in one settle call: 10 + 25 + 15 = 50 XLM", WHITE),
      ("25 XLM came from the smart wallet", MINT),
      ("Simulated passkey \u00b7 real phone tap still open", MINT),
      ("tx e0c89ac9\u2026c5bee", MUTED)]),
    ("Classic flow needs no contract",
     "No escrow, no pool \u00b7 52 attack tests \u00b7 testnet only",
     "Classic flow needs no contract. No escrow, no pool. Fifty-two attack tests, fresh proof every run. Testnet only.",
     None,
     [("Classic: atomic Stellar transaction, no contract", MINT),
      ("Soroban: optional second mode, same all-or-nothing rule", WHITE),
      ("52 / 52 attack tests pass   \u00b7   npm test", WHITE),
      ("Fresh proof every run   \u00b7   npm run demo", WHITE),
      ("snapsplit.pages.dev", MUTED)]),
]


def synth_all(rate="+8%"):
    import edge_tts, edge_tts.communicate as comm
    ca = "/tmp/ca-combined.pem"
    if os.path.exists(ca):
        comm.SSL_CTX = ssl.create_default_context(cafile=ca)
    async def one(i, text):
        c = edge_tts.Communicate(text, voice="en-US-ChristopherNeural",
                                 rate=rate, proxy=os.environ["https_proxy"])
        await c.save(f"{WORK}/audio/scene{i}.mp3")
    async def main():
        for i, s in enumerate(SCENES):
            await one(i, s[2])
            print("synth", i)
    asyncio.run(main())


def dur(path):
    out = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries",
        "format=duration", "-of", "csv=p=0", path])
    return float(out)


def frame(i, title, caption, img_rel, card):
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    # accent bar + title
    d.rectangle([0, 0, 30, H], fill=MINT)
    d.text((144, 90), title, font=ImageFont.truetype(FONT_B, 118), fill=WHITE)
    d.text((144, 240), f"{i+1} / {len(SCENES)}", font=ImageFont.truetype(FONT_R, 58), fill=MUTED)
    top, bottom = 340, 1780
    if img_rel:
        shot = Image.open(os.path.join(REPO, img_rel)).convert("RGB")
        # fit into box, crop top part for tall screenshots
        box_w, box_h = W - 288, bottom - top
        if shot.width < 900:  # portrait popup: fit by height
            scale = box_h / shot.height
        else:
            # fill the width, crop the tall page to the box
            scale = box_w / shot.width
        nw, nh = int(shot.width * scale), int(shot.height * scale)
        shot = shot.resize((nw, nh), Image.LANCZOS).filter(ImageFilter.UnsharpMask(2, 80, 2))
        if nh > box_h:
            shot = shot.crop((0, 0, nw, box_h))
        x = (W - shot.width) // 2
        d.rounded_rectangle([x - 18, top - 18, x + shot.width + 18, top + shot.height + 18],
                            radius=40, fill=PANEL)
        im.paste(shot, (x, top))
    else:
        d.rounded_rectangle([144, top, W - 144, bottom], radius=48, fill=PANEL)
        y = top + 180
        for line, color in card:
            f = ImageFont.truetype(FONT_M, 88 if len(line) < 52 else 76)
            d.text((288, y), line, font=f, fill=color)
            y += 220
    # caption bar
    d.rectangle([0, 1836, W, H], fill=(4, 8, 16))
    d.rectangle([0, 1836, W, 1848], fill=MINT)
    lines = textwrap.wrap(caption, width=58)[:2]
    y = 1940 if len(lines) == 1 else 1900
    for ln in lines:
        f = ImageFont.truetype(FONT_B, 92)
        tw = d.textlength(ln, font=f)
        d.text(((W - tw) / 2, y), ln, font=f, fill=WHITE)
        y += 116
    path = f"{WORK}/frames/scene{i}.png"
    im.save(path)
    return path


def main():
    if "--synth" in sys.argv:
        synth_all()
    durs = [dur(f"{WORK}/audio/scene{i}.mp3") for i in range(len(SCENES))]
    print("audio durs", [round(x, 2) for x in durs], "total", round(sum(durs), 2))
    pad = 0.6
    seg_files = []
    for i, (title, caption, _, img_rel, card) in enumerate(SCENES):
        png = frame(i, title, caption, img_rel, card)
        seg_len = durs[i] + pad
        seg = f"{WORK}/seg/scene{i}.mp4"
        # subtle zoom-in on the still, fades, padded audio
        # editor zoom: even scenes push in, odd scenes pull out
        frames = int(seg_len * 30)
        if i % 2 == 0:
            zexpr = f"1+0.07*on/{frames}"
        else:
            zexpr = f"1.07-0.07*on/{frames}"
        vf = (f"scale=4224:2376,zoompan=z='{zexpr}':d={frames}"
              f":x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=3840x2160:fps=30,"
              f"fade=t=in:st=0:d=0.35,fade=t=out:st={seg_len-0.35:.2f}:d=0.35,format=yuv420p")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-loop", "1", "-i", png,
                        "-i", f"{WORK}/audio/scene{i}.mp3",
                        "-filter_complex",
                        f"[0:v]{vf}[v];[1:a]adelay=250|250,apad,atrim=0:{seg_len:.3f},"
                        f"loudnorm=I=-16:TP=-1.5:LRA=11[a]",
                        "-map", "[v]", "-map", "[a]", "-t", f"{seg_len:.3f}",
                        "-c:v", "libx264", "-preset", "veryfast", "-crf", "25",
                        "-c:a", "aac", "-b:a", "160k", "-ar", "48000", seg], check=True)
        seg_files.append(seg)
        print("seg", i, round(seg_len, 2))
    with open(f"{WORK}/concat.txt", "w") as f:
        for s in seg_files:
            f.write(f"file '{s}'\n")
    out = f"{WORK}/snapsplit-demo-90s.mp4"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
                    "-i", f"{WORK}/concat.txt", "-c", "copy",
                    "-movflags", "+faststart", out], check=True)
    print("OUT", out, "duration", round(dur(out), 2), "size", os.path.getsize(out))


if __name__ == "__main__":
    main()
