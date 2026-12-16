"""Fails if the server prices in supabase/functions/pay/prices.ts differ from the page prices in src/prices.json.
Run from the repo root: python3 tools/check_prices.py"""
import json, pathlib, re, sys

def unique_prices(pairs, source="src/prices.json"):
    result = {}
    for code, value in pairs:
        if code in result:
            sys.exit(f"PRICE MISMATCH:\n  duplicate product code in {source}: {code}")
        result[code] = value
    return result


root = pathlib.Path(__file__).resolve().parent.parent
page = json.loads(
    (root / "src" / "prices.json").read_text(encoding="utf-8"),
    object_pairs_hook=unique_prices,
)
ts = (root / "supabase" / "functions" / "pay" / "prices.ts").read_text(encoding="utf-8")
# Server schema: one product per line, with cents first. Check keys
# before extracting values so a malformed duplicate cannot disappear.
# Only standalone lines delimit the literal. A comment or quoted label
# containing the closing text must never truncate the checked rows.
if 'export const PRODUCTS' in ts:
    lines = ts.splitlines()
    starts = [i for i, line in enumerate(lines)
              if re.fullmatch(r'export const PRODUCTS\s*=\s*\{', line.strip())]
    ends = [i for i, line in enumerate(lines) if line.strip() == '} as const;']
    if len(starts) != 1 or len(ends) != 1 or ends[0] <= starts[0]:
        sys.exit("PRICE MISMATCH:\n  unsupported product entry in prices.ts")
    ts = '\n'.join(lines[starts[0] + 1:ends[0]])
rows = []
for line in ts.splitlines():
    row = line.strip()
    if not row or row.startswith("//"):
        continue
    match = re.fullmatch(
        r'''([A-Z0-9_]+|"[A-Z0-9_]+"|'[A-Z0-9_]+')\s*:\s*\{([^{}]*)\}\s*,?\s*(?://.*)?''', row)
    if not match:
        sys.exit("PRICE MISMATCH:\n  unsupported product entry in prices.ts")
    key, body = match.groups()
    rows.append((key.strip("'\""), body))
server = {}
for code, body in unique_prices(rows, "prices.ts").items():
    # Accept only literal label fields after cents. Reject comments, spreads,
    # computed properties and repeated cents rather than guessing their meaning.
    cents = re.fullmatch(
        r'\s*cents\s*:\s*([0-9]+)\s*,\s*'
        r'(?:(?:en|ko)\s*:\s*"(?:[^"\\]|\\.)*"\s*(?:,\s*|$))*', body)
    if not cents:
        sys.exit("PRICE MISMATCH:\n  unsupported product entry in prices.ts")
    server[code] = int(cents.group(1))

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
