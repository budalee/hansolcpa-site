# hansolcpa.com

- `index.html` is built: edit `src/template.html`, `src/prices.json` (prices) or `src/rules.json` (questionnaire and document requests), then run `python3 src/build.py .`
- `supabase/functions/intake/` is the backend function (Supabase project `hansolcpa-site`). `rules.ts` must match `src/rules.json`.
- Branch `main` is the live site. Branch `redesign` is the renewal awaiting approval.

- Hosting: `.github/workflows/cloudflare-pages.yml` publishes `index.html` and `favicon.png` to the Cloudflare Pages project `hansolcpa-site` once the repository variable `CLOUDFLARE_ACCOUNT_ID` and secret `CLOUDFLARE_API_TOKEN` exist. GitHub Pages keeps serving the domain until its DNS is moved.
