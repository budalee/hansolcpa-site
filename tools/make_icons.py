"""Makes logo.png (the page logo, one cached file) and favicon.ico from src/mark.png and favicon.png. Needs Pillow.
Run after changing the mark: python3 tools/make_icons.py ."""
import sys, pathlib
from PIL import Image
root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".")
m = Image.open(root / "src" / "mark.png").convert("RGBA")
w = round(m.width * 120 / m.height)
m.resize((w, 120), Image.LANCZOS).save(root / "logo.png", optimize=True)
Image.open(root / "favicon.png").convert("RGBA").save(root / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
print("logo.png", w, "x 120; favicon.ico")
