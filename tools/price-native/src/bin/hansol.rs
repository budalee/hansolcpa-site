use serde_core::de::{Deserializer, MapAccess, Visitor};
use std::{collections::BTreeMap, fs};
fn fail(s: &str) -> ! {
    eprintln!("PRICE MISMATCH:\n  {s}");
    std::process::exit(1)
}
struct Page;
impl<'de> Visitor<'de> for Page {
    type Value = BTreeMap<String, String>;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("product map")
    }
    fn visit_map<M: MapAccess<'de>>(self, mut m: M) -> Result<Self::Value, M::Error> {
        let mut page = BTreeMap::new();
        while let Some((k, v)) = m.next_entry::<String, String>()? {
            if page.contains_key(&k) {
                fail(&format!("duplicate product code in src/prices.json: {k}"))
            }
            page.insert(k, v);
        }
        Ok(page)
    }
}
fn fallback() -> ! {
    std::process::exit(75)
}
fn bad() -> ! {
    fail("unsupported product entry in prices.ts")
}
fn cents(body: &str) -> Option<u64> {
    let s = body
        .trim()
        .strip_prefix("cents")?
        .trim_start()
        .strip_prefix(':')?
        .trim_start();
    let (n, mut tail) = s.split_once(',')?;
    let n = n.trim();
    if !n.bytes().all(|c| c.is_ascii_digit()) || n.is_empty() {
        return None;
    }
    let value = n.parse().unwrap_or_else(|_| fallback());
    loop {
        tail = tail.trim_start();
        if tail.is_empty() {
            return Some(value);
        }
        let (field, rest) = tail.split_once(':')?;
        if !matches!(field.trim(), "en" | "ko") {
            return None;
        }
        let s = rest.trim_start().strip_prefix('"')?;
        let mut escape = false;
        let end = s.char_indices().find_map(|(i, c)| {
            if escape {
                escape = false;
                None
            } else if c == '\\' {
                escape = true;
                None
            } else if c == '"' {
                Some(i)
            } else {
                None
            }
        })?;
        let suffix = s[end + 1..].trim_start();
        if suffix.is_empty() {
            return Some(value);
        }
        tail = suffix.strip_prefix(',')?;
    }
}
fn main() {
    let text = fs::read_to_string("src/prices.json").unwrap_or_else(|_| fallback());
    let mut de = serde_json::Deserializer::from_str(&text);
    let p = de.deserialize_map(Page).unwrap_or_else(|_| fallback());
    if de.end().is_err() {
        fallback()
    }
    let full =
        fs::read_to_string("supabase/functions/pay/prices.ts").unwrap_or_else(|_| fallback());
    if full.contains('\u{1f}') {
        fallback()
    }
    let block;
    let ts = if full.contains("export const PRODUCTS") {
        let lines: Vec<_> = full
            .split([
                '\n', '\r', '\u{2028}', '\u{2029}', '\u{c}', '\u{b}', '\u{85}', '\u{1c}', '\u{1d}',
                '\u{1e}',
            ])
            .collect();
        let starts: Vec<_> = lines
            .iter()
            .enumerate()
            .filter_map(|(i, line)| {
                line.trim()
                    .strip_prefix("export const PRODUCTS")
                    .and_then(|r| r.trim_start().strip_prefix('='))
                    .filter(|v| v.trim() == "{")
                    .map(|_| i)
            })
            .collect();
        let ends: Vec<_> = lines
            .iter()
            .enumerate()
            .filter_map(|(i, line)| (line.trim() == "} as const;").then_some(i))
            .collect();
        if starts.len() != 1 || ends.len() != 1 || ends[0] <= starts[0] {
            bad()
        }
        block = lines[starts[0] + 1..ends[0]].join("\n");
        block.as_str()
    } else {
        &full
    };
    let mut errors = vec![];
    let mut server = BTreeMap::new();
    let mut rows = Vec::new();
    for line in ts.split([
        '\n', '\r', '\u{2028}', '\u{2029}', '\u{c}', '\u{b}', '\u{85}', '\u{1c}', '\u{1d}',
        '\u{1e}',
    ]) {
        let l = line.trim();
        if l.is_empty() || l.starts_with("//") {
            continue;
        }
        let Some((key, b)) = l.split_once(':') else {
            bad()
        };
        let key = key.trim();
        let k = if key.starts_with(['\'', '"'])
            && key.len() >= 2
            && key.as_bytes().first() == key.as_bytes().last()
        {
            &key[1..key.len() - 1]
        } else {
            key
        };
        if k.is_empty()
            || !k
                .bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        {
            bad()
        }
        let Some((body, after)) = b
            .trim_start()
            .strip_prefix('{')
            .and_then(|s| s.split_once('}'))
        else {
            bad()
        };
        let after = after.trim();
        let after = after.strip_prefix(',').unwrap_or(after).trim();
        if body.contains('{') || (!after.is_empty() && !after.starts_with("//")) {
            bad()
        }
        rows.push((k, body))
    }
    let mut seen = std::collections::HashSet::new();
    for (k, _) in &rows {
        if !seen.insert(k) {
            fail(&format!("duplicate product code in prices.ts: {k}"))
        }
    }
    for (k, body) in rows {
        server.insert(k, cents(body).unwrap_or_else(|| bad()));
    }
    for raw in p.values() {
        if !raw.is_ascii()
            || raw.contains(['\'', '\\'])
            || raw.chars().any(char::is_control)
            || raw.len() > 16
        {
            fallback()
        }
    }
    if server.is_empty() {
        errors.push("no products found in prices.ts".to_owned())
    }
    for (k, n) in server {
        let Some(raw) = p.get(k) else {
            errors.push(format!("{k}: in prices.ts but not in src/prices.json"));
            continue;
        };
        let clean = raw.replace(',', "");
        let val = clean.trim();
        let (a, b) = val.split_once('.').unwrap_or((val, "00"));
        if a.is_empty() || b.len() != 2 || !a.bytes().chain(b.bytes()).all(|x| x.is_ascii_digit()) {
            errors.push(format!("{k}: cannot read page price '{raw}'"));
            continue;
        }
        let m = format!("{a}{b}").parse::<u64>().unwrap();
        if n != m {
            errors.push(format!("{k}: page ${raw} = {m} cents, server {n} cents"))
        } else {
            println!("ok  {k}: {n} cents = ${raw}")
        }
    }
    if !errors.is_empty() {
        eprintln!("PRICE MISMATCH:\n  {}", errors.join("\n  "));
        std::process::exit(1)
    }
}
