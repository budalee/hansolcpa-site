#!/bin/sh
# After each deploy of the pay function: checks that a caller cannot dodge the rate limit by sending its own
# address headers. Sends 31 invoice lookups (limit: 30 an hour per address) with a different made-up
# CF-Connecting-IP / X-Forwarded-For / X-Real-IP each time. The token is made up, so each answer is 404 until the
# limit is reached; the last answer must be 429. Uses up this computer's invoice-lookup allowance for an hour.
API="${PAY_API:-https://qxzqwxlzbsxzlmwbuhet.supabase.co/functions/v1/pay}"
last=""
i=1
while [ "$i" -le 31 ]; do
  last=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/invoice" \
    -H 'Origin: https://hansolcpa.com' -H 'Content-Type: application/json' \
    -H "CF-Connecting-IP: 198.51.100.$i" -H "X-Forwarded-For: 198.51.100.$i" -H "X-Real-IP: 198.51.100.$i" \
    -d '{"token":"rate-limit-check-not-a-real-token"}')
  i=$((i + 1))
done
if [ "$last" = "429" ]; then echo "ok: request 31 was refused (429); made-up address headers do not reset the limit"; else echo "FAIL: request 31 answered $last, expected 429"; exit 1; fi
