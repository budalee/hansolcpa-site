# hansolcpa.com

- `index.html` is built: edit `src/template.html`, `src/prices.json` (prices) or `src/rules.json` (questionnaire and document requests), then run `python3 src/build.py .`
- `supabase/functions/intake/` is the backend function (Supabase project `hansolcpa-site`). `rules.ts` must match `src/rules.json`.
- Branch `main` is the live site. Branch `redesign` is the renewal awaiting approval.
- Files served besides `index.html`: `404.html` (Cloudflare Pages returns it with status 404 for unknown paths), `logo.png` and `favicon.ico` (made by `python3 tools/make_icons.py .`, needs Pillow), `favicon.png`, `og.png`, `robots.txt`, `sitemap.xml`. Copy all of them when deploying (agent-org RUN-020).
- Search and sharing: `robots.txt`, `sitemap.xml` (update `lastmod` when the page changes), and `og.png`, the picture shown when the link is shared. Redraw it with `python3 tools/make_og.py .` (needs Pillow). The page head has the canonical URL, Open Graph tags and the firm's details as schema.org `AccountingService`; keep the address and phone there in step with the Contact section.

## Online payments

How it works:

1. The page calls `GET /functions/v1/pay/config`. Only if it answers `enabled: true` do the "Pay online" buttons, the step-4 sentence "Invoices can be paid online by card." and the return messages appear; otherwise the page is exactly the page without payments.
2. Tax Return Review, IRS Notice Review and the 20- and 45-minute calls can be paid directly. Annual plans cannot; they are billed by invoice.
3. The visitor enters a name and email, and the `pay` function creates a Stripe Checkout Session that expires after 35 minutes. The price comes only from `supabase/functions/pay/prices.ts`, never from the browser.
4. The visitor pays on Stripe's own page (card details never touch this site) and returns to `/?paid=1#paid` ("We will email you as soon as your payment is confirmed.") or `/?paid=0#pricing`. The page only redirects to `https://checkout.stripe.com/`.
5. For other work, create an invoice with `tools/invoice.sh`. The client gets a link `https://hansolcpa.com/?pay=<token>#pay`; the page looks the invoice up with a POST, so the token does not appear in request logs. Pressing "Pay invoice" again within 30 minutes reuses the same Stripe session, and when the invoice is paid or voided its other open sessions are expired.
6. Stripe reports the result to the webhook. Only the webhook marks anything paid. Each event is recorded on arrival and marked processed only after it was handled, so a failed or interrupted delivery is finished when Stripe retries it, without duplicate emails.
7. On a successful payment the function emails you and the client (Resend). If a bank debit fails later, you get an alert and the client is told the payment did not go through (for an invoice, with the link to pay again). An amount mismatch, a payment for an invoice that was no longer open, or an event from the wrong mode (test vs live) only alerts you. Checkout has adaptive pricing turned off, so clients always pay the USD amount.
8. Test and live are kept apart: every payment and invoice row stores `livemode`; invoices from the other mode are "not found", and events from the other mode are ignored. With a test key, emails meant for clients go to `OWNER_EMAIL` only, marked `[TEST]`. The mode comes only from the key's prefix: `sk_live_`/`rk_live_` is live, `sk_test_`/`rk_test_` is test, and anything else (unset, quoted, a `pk_` publishable key, a typo) means payments are OFF: `/config` reports `enabled: false`, checkout is refused, and creating an invoice returns `payments_not_configured` without storing or emailing anything.
9. Records are in `pay_payments`, `pay_invoices`, `pay_events` and `pay_request_log` (the pay function's own rate-limit log, so it never counts against the inquiry form). Only the service role can read them.
10. `prices.ts` must match `src/prices.json`: run `python3 tools/check_prices.py` before each deploy.

Supabase secrets to set (names only): `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `ADMIN_TOKEN` (at least 32 characters, e.g. `openssl rand -hex 32`; a shorter or missing token disables the admin routes). Already used by intake: `RESEND_API_KEY`, `MAIL_FROM`, `OWNER_EMAIL`. Optional: `SITE_URL` (default `https://hansolcpa.com`). `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided by Supabase.

Before each deploy, then apply the migration and deploy (the webhook and the public page send no Supabase JWT, so JWT checking is off for this function, like intake):

    python3 tools/check_prices.py        # must print ok for every item
    deno test supabase/functions/pay/pay_test.ts
    supabase db push                     # applies supabase/migrations/20261201000000_payments.sql
    supabase functions deploy pay --no-verify-jwt

Files: `index.ts` (entry point, always starts the server), `handler.ts` (all request handling), `db.ts` (Supabase access), `prices.ts`.

Stripe webhook (Dashboard → Developers → Webhooks → Add endpoint):

- URL: `https://qxzqwxlzbsxzlmwbuhet.supabase.co/functions/v1/pay/webhook`
- Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`
- API version: must be the same as `STRIPE_VERSION` in `supabase/functions/pay/handler.ts`.
- Copy the endpoint's signing secret into `STRIPE_WEBHOOK_SECRET`. Test-mode and live-mode endpoints have different secrets; use the one that matches `STRIPE_SECRET_KEY`.
- Payment methods are chosen in the Stripe Dashboard, not in code. The site's wording promises card payment only.
- For Stripe receipts, turn on "Successful payments" under Settings → Customer emails.

Create an invoice (the token is read from the environment, never from the command line):

    export HANSOL_ADMIN_TOKEN=...        # same value as the ADMIN_TOKEN secret (32+ characters)
    tools/invoice.sh "Client Name" client@example.com 1250.00 "2025 individual tax return" en --send

On Windows, double-click `tools\invoice.cmd` (or run `tools\invoice.ps1`) and answer the questions: client name, email, amount, description, language, and whether to email the link. It reads the token from `HANSOL_ADMIN_TOKEN` or asks for it without showing it, shows a summary before sending, and copies the pay link to the clipboard. `-DryRun` shows the request without sending it.

Arguments: name, email, amount in dollars, description, `en` or `ko`, and optional `--send` to email the link. To cancel an open invoice, POST `{"id": "<invoice id>"}` to `/functions/v1/pay/admin/invoice/void` with the same `Authorization: Bearer` header (there is no script command for this). Its open Stripe sessions are expired; if that fails for any of them, the answer includes `"open_sessions_not_expired": n` (or `null` if they could not be listed). Such a session can still be paid until Stripe expires it, at most 35 minutes after it was created; a payment for a void invoice only alerts you, so refund it in Stripe. Wrong tokens are counted: 10 failures per hour block that address, even for the correct token. There is no global lock (that would let anyone lock you out); instead, more than 50 failures per hour across all addresses send you one alert email per hour.

Rate limiting uses the client address from `cf-connecting-ip`, then `x-real-ip`, then the last `x-forwarded-for` value (`clientIp` in `handler.ts`). Re-check that order against the headers the deployed Supabase gateway actually sets.

Testing:

- Unit tests (no network, everything faked): `deno test supabase/functions/pay/pay_test.ts`, `deno check supabase/functions/pay/index.ts` and `deno lint supabase/functions/pay/`.
- End to end: set `STRIPE_SECRET_KEY` to a `sk_test_...` key and `STRIPE_WEBHOOK_SECRET` to the secret of a test-mode webhook endpoint. The site then shows "Test mode — no real charge" beside the pay buttons, and all client emails go to you. Pay with Stripe's test card `4242 4242 4242 4242` (any future date, any CVC). Rows created in test mode stay test rows; they are not visible once a live key is set.

Turn payments off: remove the `STRIPE_SECRET_KEY` secret (or set it to anything that is not an `sk_`/`rk_` live or test key). `/config` then reports `enabled: false`, all payment wording and buttons disappear, and checkout requests are refused. Keep `STRIPE_WEBHOOK_SECRET` set so that late webhooks (refunds, delayed payments) are still recorded.

Before going live:

1. Verify the client address header on the deployed function: send requests with a spoofed `X-Forwarded-For` (and `CF-Connecting-IP`, `X-Real-IP`) and confirm in `pay_request_log` that the rate limit still counts your real address. Adjust `clientIp` in `handler.ts` if not.
2. Turn on Stripe "Successful payments" customer emails (Settings → Customer emails), so clients get a receipt.
3. Confirm in the Stripe Dashboard that bank debits (US bank account / ACH) are off unless you want them; the site promises card payment only.
4. Void or delete the test invoices; test rows stay in the tables but are hidden from live mode.
5. Set the live `STRIPE_SECRET_KEY` (`sk_live_...` or `rk_live_...`) and the live webhook endpoint's `STRIPE_WEBHOOK_SECRET` (with the endpoint's API version equal to `STRIPE_VERSION`), and run `python3 tools/check_prices.py`.
6. Then merge the PR.
