"""Builds index.html from src/template.html. Prices live in src/prices.json, questionnaire rules in src/rules.json."""
import base64, json, sys, pathlib
root = pathlib.Path(sys.argv[1]); src = root / "src"
t = (src / "template.html").read_text(encoding="utf-8")
t = t.replace("__MARK__", base64.b64encode((src / "mark.png").read_bytes()).decode())
t = t.replace("__RULES__", json.dumps(json.loads((src / "rules.json").read_text(encoding="utf-8")), ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/"))
for k, v in json.loads((src / "prices.json").read_text()).items():
    t = t.replace("__P_%s__" % k, v)
assert "__" not in t.replace("__proto__", ""), "unfilled placeholder"
(root / "index.html").write_text(t, encoding="utf-8")
