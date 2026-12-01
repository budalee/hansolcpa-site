"""Fails if the server prices in supabase/functions/pay/prices.ts differ from the page prices in src/prices.json.
Run from the repo root: python3 tools/check_prices.py"""
import json, pathlib, re, sys

root = pathlib.Path(__file__).resolve().parent.parent
page = json.loads((root / "src" / "prices.json").read_text(encoding="utf-8"))
ts = (root / "supabase" / "functions" / "pay" / "prices.ts").read_text(encoding="utf-8")
server = {k: int(v) for k, v in re.findall(r"^\s*([A-Z0-9_]+)\s*:\s*\{\s*cents\s*:\s*(\d+)\s*,", ts, re.M)}

errors = []
if not server:
    errors.append("no products found in prices.ts")
for code, cents in sorted(server.items()):
    if code not in page:
        errors.append(f"{code}: in prices.ts but not in src/prices.json")
        continue
    dollars = page[code].replace(",", "").strip()
    if not re.fullmatch(r"\d+(\.\d{2})?", dollars):
        errors.append(f"{code}: cannot read page price {page[code]!r}")
        continue
    whole, _, frac = dollars.partition(".")
    page_cents = int(whole) * 100 + int(frac or 0)
    if page_cents != cents:
        errors.append(f"{code}: page ${page[code]} = {page_cents} cents, server {cents} cents")
    else:
        print(f"ok  {code}: {cents} cents = ${page[code]}")

if errors:
    print("PRICE MISMATCH:\n  " + "\n  ".join(errors), file=sys.stderr)
    sys.exit(1)
