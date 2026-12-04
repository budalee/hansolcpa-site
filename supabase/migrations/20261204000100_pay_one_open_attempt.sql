-- Payment hardening after the 2026-12-04 security audit, part 2 of 2 (H-01). Safe to run more than once.
-- One open payment attempt per invoice, enforced by the database as a second safeguard. The function already
-- reserves attempts under a lock on the invoice (part 1), so apply this after the new function is deployed.
--
-- Everything is ONE statement (so one transaction, however it is run) and takes the table lock FIRST: payment
-- writes wait for the moment this takes instead of interleaving with it, so it cannot deadlock with a checkout.
--
-- Invoices that already have two open attempts (left by the function that ran before this change):
--  1. Attempts with NO Stripe page on record, older than one hour, are closed here. No visitor was ever given a
--     page for them (the request to Stripe failed or its answer was lost; a page whose address nobody received
--     lapses at Stripe 35 minutes after it was made), and nothing at Stripe will ever report on them.
--  2. Attempts WITH a Stripe page are never changed here. They end on their own when Stripe reports the page
--     expired or paid, and the new function also closes a dead one (after asking Stripe) the next time the client
--     presses Pay. If such a pair remains, this stops with a message and nothing at all is changed; run it later.
do $$ begin
  lock table public.pay_payments in share row exclusive mode;
  update public.pay_payments p set status = 'expired', updated_at = now()
   where p.kind = 'invoice' and p.status = 'created' and p.stripe_session_id is null
     and p.created_at < now() - interval '1 hour'
     and exists (select 1 from public.pay_payments q
                  where q.invoice_id = p.invoice_id and q.kind = 'invoice' and q.id <> p.id
                    and q.status in ('created', 'processing'));
  if exists (select 1 from public.pay_payments where kind = 'invoice' and status in ('created', 'processing')
              group by invoice_id having count(*) > 1) then
    raise exception 'pay: an invoice still has two open payment attempts with a Stripe page (or made in the last hour). Nothing was changed. Wait for the pages to lapse (35 minutes) or the payments to settle, or have the client press Pay once, then run this again.';
  end if;
  execute 'create unique index if not exists pay_payments_one_open_attempt_idx on public.pay_payments (invoice_id)
           where kind = ''invoice'' and status in (''created'', ''processing'')';
end $$;
