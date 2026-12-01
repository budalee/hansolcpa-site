#!/usr/bin/env bash
# Create an invoice that a client can pay online, and print its pay link.
#
#   export HANSOL_ADMIN_TOKEN=...            # same value as ADMIN_TOKEN in Supabase; never pass it as an argument
#   tools/invoice.sh "Client Name" client@example.com 1250.00 "2025 individual tax return" en --send
#
# Arguments: name, email, amount in US dollars (e.g. 950 or 950.00), description, language (en|ko), optional --send
# --send emails the pay link to the client. Without it, only the link is printed.
# Set HANSOL_PAY_API to point at another deployment (for example a test project).
set -euo pipefail

API="${HANSOL_PAY_API:-https://qxzqwxlzbsxzlmwbuhet.supabase.co/functions/v1/pay}"

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

[[ $# -eq 5 || $# -eq 6 ]] || usage
name="$1"; email="$2"; amount="$3"; description="$4"; lang="$5"; send="false"
if [[ $# -eq 6 ]]; then
  [[ "$6" == "--send" ]] || usage
  send="true"
fi
[[ "$lang" == "en" || "$lang" == "ko" ]] || { echo "language must be en or ko" >&2; exit 2; }
[[ -n "${HANSOL_ADMIN_TOKEN:-}" ]] || { echo "Set HANSOL_ADMIN_TOKEN in the environment first." >&2; exit 2; }
[[ ${#HANSOL_ADMIN_TOKEN} -ge 32 ]] || { echo "HANSOL_ADMIN_TOKEN must be at least 32 characters (the server ignores shorter tokens)." >&2; exit 2; }
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 2; }

# Build the JSON body in Python from argv, so nothing typed here is interpolated into JSON by the shell.
# Dollars are converted to integer cents with exact decimal arithmetic (no floating point).
body="$(python3 -c '
import json, re, sys
name, email, amount, description, lang, send = sys.argv[1:]
amount = amount.replace(",", "").replace("$", "").strip()
if not re.fullmatch(r"\d+(\.\d{1,2})?", amount):
    sys.exit("amount must look like 1250 or 1250.00")
whole, _, frac = amount.partition(".")
cents = int(whole) * 100 + int((frac + "00")[:2])
if not 100 <= cents <= 5_000_000:
    sys.exit("amount must be between $1.00 and $50,000.00")
print(json.dumps({"client_name": name, "client_email": email, "description": description,
                  "amount_cents": cents, "lang": lang, "send_email": send == "true"}))
' "$name" "$email" "$amount" "$description" "$lang" "$send")"

# The token is handed to curl as a config file (process substitution), so it never appears in the process list.
# Use a token of at least 32 letters, digits, "-" or "_" (e.g. openssl rand -hex 32).
response="$(printf '%s' "$body" | curl -sS --fail-with-body \
  -H "Content-Type: application/json" \
  -K <(printf 'header = "Authorization: Bearer %s"\n' "$HANSOL_ADMIN_TOKEN") \
  --data-binary @- \
  "$API/admin/invoice")" || { echo "Request failed: $response" >&2; exit 1; }

printf '%s' "$response" | python3 -c '
import json, sys
r = json.load(sys.stdin)
if not r.get("ok"):
    sys.exit("Error: " + str(r.get("error")))
print("Invoice id:", r["id"])
print("Pay link:  ", r["pay_url"])
if r.get("emailed"):
    print("The link was emailed to the client.")
elif sys.argv[1] == "true":
    print("The email was NOT sent (check RESEND_API_KEY). Send the link yourself.")
' "$send"
