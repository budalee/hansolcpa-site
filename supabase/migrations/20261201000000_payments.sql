-- Online payments (Stripe Checkout). Used only by the `pay` Edge Function through the service role.
-- Row level security is on with no policies, so the public anon key cannot read or write these tables.
-- Safe to run more than once.

create table if not exists public.pay_invoices (
  id                uuid primary key default gen_random_uuid(),
  token             text not null unique,
  client_name       text not null,
  client_email      text not null,
  description       text not null,
  amount_cents      integer not null check (amount_cents > 0),
  currency          text not null default 'usd',
  lang              text not null default 'en' check (lang in ('en', 'ko')),
  status            text not null default 'open' check (status in ('open', 'paid', 'void')),
  livemode          boolean not null,              -- created under a live (true) or test (false) Stripe key
  created_at        timestamptz not null default now(),
  paid_at           timestamptz,
  stripe_session_id text
);

create table if not exists public.pay_payments (
  id                    uuid primary key default gen_random_uuid(),
  kind                  text not null check (kind in ('product', 'invoice')),
  product               text,
  invoice_id            uuid references public.pay_invoices (id),
  name                  text not null,
  email                 text not null,
  amount_cents          integer not null check (amount_cents > 0),
  currency              text not null default 'usd',
  lang                  text not null default 'en' check (lang in ('en', 'ko')),
  status                text not null default 'created'
                        check (status in ('created', 'processing', 'paid', 'failed', 'expired', 'refunded', 'mismatch')),
  livemode              boolean not null,
  stripe_session_id     text unique,
  stripe_session_url    text,
  stripe_payment_intent text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  check ((kind = 'product' and product is not null) or (kind = 'invoice' and invoice_id is not null))
);

-- One row per Stripe event: inserted on receipt, processed_at set only after it was handled successfully.
create table if not exists public.pay_events (
  event_id     text primary key,
  type         text not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz
);

-- Rate limiting for the pay function only; intake's request_log is left alone.
create table if not exists public.pay_request_log (
  id         bigint generated always as identity primary key,
  ip_hash    text not null,
  kind       text not null,
  created_at timestamptz not null default now()
);

-- Columns added after the first draft of this migration (no-ops on a fresh database).
alter table public.pay_invoices add column if not exists livemode boolean not null;
alter table public.pay_payments add column if not exists livemode boolean not null;
alter table public.pay_payments add column if not exists stripe_session_url text;
alter table public.pay_events   add column if not exists processed_at timestamptz;

-- token and pay_payments.stripe_session_id are UNIQUE, which already gives them an index.
drop index if exists public.pay_invoices_token_idx;
drop index if exists public.pay_payments_stripe_session_idx;
drop index if exists public.pay_payments_invoice_status_idx;   -- replaced by the index below
create index if not exists pay_invoices_stripe_session_idx  on public.pay_invoices (stripe_session_id);
create index if not exists pay_payments_stripe_intent_idx   on public.pay_payments (stripe_payment_intent);
create index if not exists pay_payments_invoice_open_idx    on public.pay_payments (invoice_id, status, created_at);
create index if not exists pay_request_log_lookup_idx       on public.pay_request_log (ip_hash, kind, created_at);
create index if not exists pay_request_log_kind_idx         on public.pay_request_log (kind, created_at);

alter table public.pay_invoices    enable row level security;
alter table public.pay_payments    enable row level security;
alter table public.pay_events      enable row level security;
alter table public.pay_request_log enable row level security;
