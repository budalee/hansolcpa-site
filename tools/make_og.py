"""Draws og.png (1200x630), the picture shown when hansolcpa.com is shared in messages and social posts.

    python3 tools/make_og.py .        # needs Pillow (pip install pillow)

English only on purpose: the build machine may have no Korean font.
"""
import sys, pathlib
from PIL import Image, ImageDraw, ImageFont

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".")
W, H = 1200, 630
F9, F7, G3, SAGE, GOLD, CREAM = "#0c2116", "#1a4129", "#225a33", "#8fb39a", "#d8b45a", "#f6f1e4"

def font(size, bold=True):
    names = (["DejaVuSans-Bold.ttf", "Arial Bold.ttf", "Arial-BoldMT.ttf", "LiberationSans-Bold.ttf"] if bold
             else ["DejaVuSans.ttf", "Arial.ttf", "LiberationSans-Regular.ttf"])
    dirs = ["", "/usr/share/fonts/truetype/dejavu/", "/usr/share/fonts/truetype/liberation/",
            "/System/Library/Fonts/Supplemental/", "/Library/Fonts/", "C:/Windows/Fonts/"]
    for d in dirs:
        for n in names:
            try:
                return ImageFont.truetype(d + n, size)
            except OSError:
                pass
    return ImageFont.load_default()

img = Image.new("RGB", (W, H), F9)
d = ImageDraw.Draw(img)
# dawn sky bands
for i, c in enumerate(["#0f2a1b", "#12301f", "#163824"]):
    d.rectangle([0, 150 + i * 120, W, H], fill=c)
# low gold sun behind the ridge
d.ellipse([820, 250, 1060, 490], fill=GOLD)
# layered pine ridges
d.polygon([(0, 470), (180, 390), (330, 440), (520, 360), (700, 430), (900, 350), (1080, 420), (1200, 380), (1200, 630), (0, 630)], fill=F7)
d.polygon([(0, 540), (220, 470), (420, 520), (640, 455), (860, 515), (1040, 470), (1200, 500), (1200, 630), (0, 630)], fill=G3)
d.rectangle([0, 600, W, H], fill=GOLD)

mark = root / "src" / "mark.png"
x = 80
if mark.exists():
    m = Image.open(mark).convert("RGBA")
    m.thumbnail((96, 96))
    img.paste(m, (x, 70), m)
    x += 120
d.text((x, 82), "HANSOL CPA", font=font(56), fill=CREAM)
d.text((x + 2, 150), "HANSOL CPA LLC  ·  ALPHARETTA, GEORGIA", font=font(22, False), fill=SAGE)
d.text((80, 240), "Tax planning by a CPA and", font=font(46), fill=CREAM)
d.text((80, 300), "former IRS Revenue Agent", font=font(46), fill=GOLD)
d.text((80, 380), "English and Korean consultation", font=font(28, False), fill=SAGE)

out = root / "og.png"
img.save(out, optimize=True)
print("wrote", out, out.stat().st_size, "bytes")
