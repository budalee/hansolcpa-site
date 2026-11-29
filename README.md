# hansolcpa.com

- `index.html` is built: edit `src/template.html`, `src/prices.json` (prices) or `src/rules.json` (questionnaire and document requests), then run `python3 src/build.py .`
- `supabase/functions/intake/` is the backend function (Supabase project `hansolcpa-site`). `rules.ts` must match `src/rules.json`.
- Branch `main` is the live site. Branch `redesign` is the renewal awaiting approval.
