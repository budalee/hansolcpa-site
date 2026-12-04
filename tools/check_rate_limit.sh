#!/bin/sh
# After each deploy of the pay function: checks that a caller cannot dodge the rate limit with its own address headers.
# 1. One lookup with a made-up CF-Connecting-IP header. The gateway in front of the function (Cloudflare, in front of
#    Supabase) must refuse it with 403 before it reaches the function: that header is the one the function reads,
#    so a caller must not be able to send it.
# 2. 31 lookups (limit: 30 an hour per address) with a different made-up X-Forwarded-For / X-Real-IP each time. The
#    token is made up, so each answer is 404 until the limit is reached; the last answer must be 429.
# Uses up this computer's invoice-lookup allowance for an hour.
API="${PAY_API:-https://qxzqwxlzbsxzlmwbuhet.supabase.co/functions/v1/pay}"
BODY='{"token":"rate-limit-check-not-a-real-token"}'
cf=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/invoice" \
  -H 'Origin: https://hansolcpa.com' -H 'Content-Type: application/json' -H 'CF-Connecting-IP: 198.51.100.1' -d "$BODY")
last=""
i=1
while [ "$i" -le 31 ]; do
  last=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/invoice" \
    -H 'Origin: https://hansolcpa.com' -H 'Content-Type: application/json' \
    -H "X-Forwarded-For: 198.51.100.$i" -H "X-Real-IP: 198.51.100.$i" -d "$BODY")
  i=$((i + 1))
done
bad=0
if [ "$cf" = "403" ]; then echo "ok: a made-up CF-Connecting-IP header is refused by the gateway (403)"
else echo "FAIL: a request with a made-up CF-Connecting-IP header answered $cf, expected 403 from the gateway"; bad=1; fi
if [ "$last" = "429" ]; then echo "ok: request 31 was refused (429); made-up forwarding headers do not reset the limit"
else echo "FAIL: request 31 answered $last, expected 429"; bad=1; fi
exit $bad
