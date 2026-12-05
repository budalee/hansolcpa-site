"""Builds the site: one page per language from src/page.html and src/i18n/<lang>.json.
   python3 src/build.py .            every language must be complete (used before deploying)
   python3 src/build.py . --preview  missing text falls back to English (local checks only)
Output: index.html (English) and <code>/index.html for every other language, plus _headers and sitemap.xml.
Prices live in src/prices.json. The questionnaire is the FirmKit widget (its text is in the FirmKit tenant settings)."""
import base64, datetime, hashlib, html, json, re, sys, pathlib
from urllib.parse import urlsplit

root = pathlib.Path(sys.argv[1]); src = root / "src"
PREVIEW = "--preview" in sys.argv
SITE = "https://hansolcpa.com"
# code, native name, short label (phones), html lang, og:locale, direction. English first, then Korean (the firm's
# second language), then the other most spoken languages in U.S. homes (Census ACS 2025, table B16001).
LANGS = [
    ("en", "English", "EN", "en", "en_US", "ltr"),
    ("ko", "한국어", "한", "ko", "ko_KR", "ltr"),
    ("es", "Español", "ES", "es", "es_US", "ltr"),
    ("zh", "中文（简体）", "中", "zh-Hans", "zh_CN", "ltr"),
    ("tl", "Tagalog", "TL", "tl", "tl_PH", "ltr"),
    ("vi", "Tiếng Việt", "VI", "vi", "vi_VN", "ltr"),
    ("ar", "العربية", "ع", "ar", "ar_AR", "rtl"),
    ("fr", "Français", "FR", "fr", "fr_FR", "ltr"),
    ("pt", "Português", "PT", "pt-BR", "pt_BR", "ltr"),
    ("hi", "हिन्दी", "हि", "hi", "hi_IN", "ltr"),
]
HUMAN = {"en", "ko"}  # written by the firm; every other language is AI-translated and says so in the footer

page = (src / "page.html").read_text(encoding="utf-8")
page = page.replace("__MARK__", base64.b64encode((src / "mark.png").read_bytes()).decode())
prices = json.loads((src / "prices.json").read_text())
EN = json.loads((src / "i18n" / "en.json").read_text(encoding="utf-8"))
url = lambda c: SITE + "/" if c == "en" else f"{SITE}/{c}/"
path = lambda c: "/" if c == "en" else f"/{c}/"
TAG = re.compile(r"</?[a-zA-Z][^>]*>")
ALLOWED = {"<b>", "</b>", "<strong>", "</strong>", "<small>", "</small>", "<br>", "<em class=\"it\">", "</em>", "<span class=\"cpa\">", "<span class=\"hl\">", "<span class=\"pay-ui pay-flag\" hidden>", "</span>"}

def flat(d, pre=""):
    out = {}
    for k, v in d.items():
        if isinstance(v, dict): out.update(flat(v, pre + k + "."))
        else: out[pre + k] = v
    return out
EN_FLAT = flat(EN)

def build(code, native, short, html_lang, locale, direction):
    f = src / "i18n" / f"{code}.json"
    T = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    flatT = flat(T)
    missing = [k for k in EN_FLAT if not str(flatT.get(k, "")).strip()]
    if missing and not PREVIEW: raise SystemExit(f"{code}: {len(missing)} texts missing, e.g. {missing[:5]}")
    extra = [k for k in flatT if k not in EN_FLAT]
    if extra: raise SystemExit(f"{code}: unknown keys {extra[:5]}")
    for k, v in EN_FLAT.items():  # translations may use only these exact tags (no new attributes or links can slip in)
        tv = flatT.get(k)
        bad = [x for x in TAG.findall(tv) if x not in ALLOWED] if isinstance(tv, str) else []
        if bad: raise SystemExit(f"{code}: markup not allowed in {k}: {bad[:3]}")
        if isinstance(tv, str) and tv.strip() and sorted(re.findall(r"\{[a-z]+\}", v)) != sorted(re.findall(r"\{[a-z]+\}", tv)):
            raise SystemExit(f"{code}: placeholders in {k} differ from English")
    get = lambda k: flatT[k] if str(flatT.get(k, "")).strip() else EN_FLAT[k]
    js = json.loads(json.dumps(EN["js"]))
    def fill(node, pre):
        for k in node:
            if isinstance(node[k], dict): fill(node[k], pre + k + ".")
            else: node[k] = get(pre + k)
    fill(js, "js.")
    def sub(m):
        v = get(m.group(1))
        before = page[:m.start()]
        in_tag = before.rfind("<") > before.rfind(">")  # inside a tag: an attribute value, or <title>-like text? see below
        v = html.escape(html.unescape(v), quote=True)  # sources may hold "&amp;" or "&": encode exactly once
        if not in_tag and not before.endswith("<title>"):
            for tag in ALLOWED: v = v.replace(html.escape(tag, quote=True), tag)  # only the allowed tags come back
        return v.replace("{p}", m.group(2)) if m.group(2) is not None else v
    t = re.sub(r"\{\{([a-z0-9_.]+)(?:\|([^}]*))?\}\}", sub, page)
    cur = ' aria-current="true"'
    lang_list = "".join(f'<li><a href="{"/?lang=en" if c == "en" else path(c)}" hreflang="{hl}" lang="{hl}" data-lang="{c}"{cur if c == code else ""}>{n}</a></li>' for c, n, _, hl, _, _ in LANGS)
    hreflang = "\n".join(f'<link rel="alternate" hreflang="{hl}" href="{url(c)}">' for c, _, _, hl, _, _ in LANGS) + f'\n<link rel="alternate" hreflang="x-default" href="{url("en")}">'
    ai_note = "" if code in HUMAN else f'<p class="ai-note">{html.escape(get("ai.note"))} <a href="/?lang=en" hreflang="en" lang="en" data-lang="en">English</a></p>'
    reps = {"__HTML_LANG__": html_lang, "__DIR__": direction, "__LANG__": code, "__LANG_NATIVE__": native, "__LANG_SHORT__": short,
            "__LANG_LIST__": lang_list, "__CANONICAL__": url(code), "__HREFLANG__": hreflang, "__OG_LOCALE__": locale,
            "__AI_NOTE__": ai_note, "__I18N_JSON__": json.dumps(js, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")}
    for k, v in reps.items(): t = t.replace(k, v)
    for k, v in prices.items(): t = t.replace("__P_%s__" % k, v)
    assert "__" not in t.replace("__proto__", ""), "unfilled placeholder in " + code
    assert "{{" not in t, "unfilled text key in " + code
    out = root / ("index.html" if code == "en" else f"{code}/index.html")
    out.parent.mkdir(exist_ok=True)
    out.write_text(t, encoding="utf-8")
    return t, len(missing)

pages = {}
for L in LANGS:
    pages[L[0]], miss = build(*L)
    if miss: print(f"{L[0]}: {miss} texts shown in English (preview)")

# Security headers for Cloudflare Pages (file `_headers`). The inline scripts are allowed by their SHA-256 hash; they
# hold no language text (that is in a non-executable JSON block), so every language page has the same hashes.
def origin(u):
    p = urlsplit(u); return "%s://%s" % (p.scheme, p.netloc)
def inline_scripts(t):
    return [m.group(2) for m in re.finditer(r"<script([^>]*)>(.*?)</script>", t, re.S)
            if "src=" not in m.group(1) and "application/ld+json" not in m.group(1) and "application/json" not in m.group(1)]
first = pages["en"]
for c, t in pages.items():
    assert inline_scripts(t) == inline_scripts(first), f"inline scripts differ on the {c} page"
    assert not re.search(r"\son[a-z]+\s*=\s*[\"']", re.sub(r"<script.*?</script>", "", t, flags=re.S)), "inline event handler: not allowed by the CSP"
hashes = " ".join("'sha256-%s'" % base64.b64encode(hashlib.sha256(s.encode("utf-8")).digest()).decode() for s in inline_scripts(first))
ext = re.findall(r"<script[^>]*\ssrc=\"(https://[^\"]+)\"", first)
script_src = sorted({u.split("?")[0].rsplit("/", 1)[0] + "/" for u in ext})
connect = sorted({origin(u) for u in re.findall(r"data-api=\"(https://[^\"]+)\"", first) + re.findall(r"payApi:\s*\"(https://[^\"]+)\"", first)})
assert all(u.startswith("https://") for u in script_src + connect)
csp = "; ".join([
    "default-src 'self'",
    "script-src 'self' %s %s" % (hashes, " ".join(script_src)),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self' %s" % " ".join(connect),
    "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "object-src 'none'", "upgrade-insecure-requests",
])
(root / "_headers").write_text("""# Generated by src/build.py. Do not edit by hand: run `python3 src/build.py .` after changing the page.
/*
  Content-Security-Policy: %s
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Cross-Origin-Opener-Policy: same-origin

# Copies of the site on Cloudflare's own addresses must not appear in search results.
https://hansolcpa-site.pages.dev/*
  X-Robots-Tag: noindex
https://:branch.hansolcpa-site.pages.dev/*
  X-Robots-Tag: noindex
""" % csp, encoding="utf-8")

today = datetime.date.today().isoformat()
alts = "".join(f'\n    <xhtml:link rel="alternate" hreflang="{hl}" href="{url(c)}"/>' for c, _, _, hl, _, _ in LANGS)
alts += f'\n    <xhtml:link rel="alternate" hreflang="x-default" href="{url("en")}"/>'
entries = "".join(f"\n  <url>\n    <loc>{url(c)}</loc>\n    <lastmod>{today}</lastmod>{alts}\n  </url>" for c, *_ in LANGS)
(root / "sitemap.xml").write_text(f'<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">{entries}\n</urlset>\n', encoding="utf-8")
print("built", ", ".join(pages))
