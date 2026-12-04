-- Payment hardening after the 2026-12-04 security audit, part 1 of 2 (H-01, H-03): database functions. Used only
-- by the `pay` Edge Function through the service role. Safe to run more than once. Apply this BEFORE deploying the
-- function that calls them; the function deployed earlier does not use them and keeps working.

-- H-03: count and record a request in ONE step. The advisory locks make simultaneous requests wait their turn, so
-- they cannot all read "under the limit" and then all insert.
-- Returns the id of the recorded row (> 0) when allowed, 0 when this address has p_max rows of this kind in the
-- window, -1 when all addresses together have p_global_max. Nothing is recorded when it refuses, so a refused
-- caller cannot grow the table. Old rows are removed now and then.
create or replace function public.pay_rate_hit(
  p_ip_hash text, p_kind text, p_max integer, p_window_seconds integer, p_global_max integer default null
) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  v_since timestamptz := now() - make_interval(secs => p_window_seconds);
  v_id bigint;
begin
  if p_ip_hash is null or p_kind is null or p_max is null or p_max < 1 or p_window_seconds is null
     or p_window_seconds < 1 or p_window_seconds > 86400 or (p_global_max is not null and p_global_max < 1) then
    raise exception 'pay_rate_hit: bad arguments';
  end if;
  -- Always the kind-wide lock first, then the address lock: one order, so two calls cannot deadlock.
  if p_global_max is not null then
    perform pg_advisory_xact_lock(hashtextextended('pay_rate|' || p_kind, 0));
    if (select count(*) from public.pay_request_log where kind = p_kind and created_at >= v_since) >= p_global_max then
      return -1;
    end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('pay_rate|' || p_kind || '|' || p_ip_hash, 0));
  if (select count(*) from public.pay_request_log
       where ip_hash = p_ip_hash and kind = p_kind and created_at >= v_since) >= p_max then
    return 0;
  end if;
  insert into public.pay_request_log (ip_hash, kind) values (p_ip_hash, p_kind) returning id into v_id;
  if random() < 0.02 then
    delete from public.pay_request_log where created_at < now() - interval '2 days';
  end if;
  return v_id;
end $$;

-- H-01: the three steps that decide whether an invoice can get a Stripe page all lock the invoice row first
-- (select ... for update), so they happen one after another, never interleaved:
--   reserving the invoice's one open payment attempt, voiding the invoice, and marking one of its payments paid
--   or processing (a bank debit on its way).
-- This holds with or without the unique index of part 2, which is a second safeguard.

-- Reserves the one open attempt. The row's name, email, amount, currency and mode are copied from the invoice here,
-- not taken from the caller. Returns 'reserved', 'exists' (it already has an open attempt), 'processing' (a payment
-- has arrived and the invoice is about to be marked paid), the invoice's status if it is not open, or 'not_found'.
create or replace function public.pay_reserve_invoice_attempt(p_id uuid, p_invoice_id uuid, p_lang text, p_created_at timestamptz)
returns text
language plpgsql security definer set search_path = '' as $$
declare inv public.pay_invoices%rowtype;
begin
  select * into inv from public.pay_invoices where id = p_invoice_id for update;
  if not found then return 'not_found'; end if;
  if inv.status <> 'open' then return inv.status; end if;
  if exists (select 1 from public.pay_payments where invoice_id = p_invoice_id and kind = 'invoice' and status = 'paid') then
    return 'processing';
  end if;
  if exists (select 1 from public.pay_payments where invoice_id = p_invoice_id and kind = 'invoice' and status in ('created', 'processing')) then
    return 'exists';
  end if;
  insert into public.pay_payments (id, kind, invoice_id, name, email, amount_cents, currency, lang, status, livemode, created_at)
  values (p_id, 'invoice', p_invoice_id, inv.client_name, inv.client_email, inv.amount_cents, inv.currency,
          case when p_lang = 'ko' then 'ko' else 'en' end, 'created', inv.livemode, coalesce(p_created_at, now()));
  return 'reserved';
end $$;

-- Voids an open invoice. Returns 'voided', the invoice's status if it was not open, 'not_found', or, with nothing
-- changed: 'payment_received' when a payment for it has already been marked paid and the invoice is about to be
-- marked paid, 'payment_processing' when a bank payment for it is on its way. An invoice that is paid, or may be
-- paid by a payment already made, must not be reported as cleanly voided.
create or replace function public.pay_void_invoice(p_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  select status into v_status from public.pay_invoices where id = p_id for update;
  if not found then return 'not_found'; end if;
  if v_status <> 'open' then return v_status; end if;
  if exists (select 1 from public.pay_payments where invoice_id = p_id and kind = 'invoice' and status = 'paid') then
    return 'payment_received';
  end if;
  if exists (select 1 from public.pay_payments where invoice_id = p_id and kind = 'invoice' and status = 'processing') then
    return 'payment_processing';
  end if;
  update public.pay_invoices set status = 'void' where id = p_id;
  return 'voided';
end $$;

-- Marks a payment paid (from created, processing or expired). For an invoice payment the invoice row is locked first,
-- so this cannot slip between the checks and the write of a void or a reservation. True if the row changed.
create or replace function public.pay_mark_payment_paid(p_id uuid, p_intent text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_invoice uuid;
begin
  select invoice_id into v_invoice from public.pay_payments where id = p_id;
  if v_invoice is not null then
    perform 1 from public.pay_invoices where id = v_invoice for update;
  end if;
  update public.pay_payments set status = 'paid', stripe_payment_intent = p_intent, updated_at = now()
   where id = p_id and status in ('created', 'processing', 'expired');
  return found;
end $$;

-- Marks a payment "processing" (from created): Stripe reported its page completed and a bank debit is on its way.
-- Same lock on the invoice row, so a void either sees the processing payment and refuses, or commits first.
create or replace function public.pay_mark_payment_processing(p_id uuid, p_intent text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_invoice uuid;
begin
  select invoice_id into v_invoice from public.pay_payments where id = p_id;
  if v_invoice is not null then
    perform 1 from public.pay_invoices where id = v_invoice for update;
  end if;
  update public.pay_payments set status = 'processing', stripe_payment_intent = p_intent, updated_at = now()
   where id = p_id and status = 'created';
  return found;
end $$;

revoke all on function public.pay_rate_hit(text, text, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.pay_reserve_invoice_attempt(uuid, uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function public.pay_void_invoice(uuid) from public, anon, authenticated;
revoke all on function public.pay_mark_payment_paid(uuid, text) from public, anon, authenticated;
revoke all on function public.pay_mark_payment_processing(uuid, text) from public, anon, authenticated;
grant execute on function public.pay_rate_hit(text, text, integer, integer, integer) to service_role;
grant execute on function public.pay_reserve_invoice_attempt(uuid, uuid, text, timestamptz) to service_role;
grant execute on function public.pay_void_invoice(uuid) to service_role;
grant execute on function public.pay_mark_payment_paid(uuid, text) to service_role;
grant execute on function public.pay_mark_payment_processing(uuid, text) to service_role;
