// deno-lint-ignore-file no-explicit-any no-control-regex -- Stripe event objects are untyped JSON; clean() is copied from intake
// Hansol CPA online payments: Stripe Checkout for fixed-price items and for invoices the firm issues.
// No Stripe SDK: the Stripe REST API is called with fetch. Card details are only ever entered on Stripe's
// hosted page; this code never sees them. Amounts are integer cents and come only from prices.ts (fixed
// items) or from the stored invoice, never from the browser.
// index.ts wires this handler to Supabase and Deno.serve; the tests import this module directly.
import { CURRENCY, isProduct, type ProductCode, PRODUCTS } from "./prices.ts";

export const STRIPE_VERSION = "2025-08-27.basil"; // pin; the webhook endpoint in Stripe must use the same version
const STRIPE_API = "https://api.stripe.com/v1";
const CHECKOUT_PREFIX = "https://checkout.stripe.com/";
const ALLOWED = new Set(["https://hansolcpa.com", "https://www.hansolcpa.com"]);
const SIG_TOLERANCE_S = 300;
const MIN_CENTS = 100;
const MAX_CENTS = 5_000_000;
const MAX_WEBHOOK_BYTES = 256 * 1024;
const SESSION_TTL_S = 35 * 60; // Stripe's minimum is 30 minutes
const REUSE_WINDOW_MS = 30 * 60_000; // reuse an invoice's open session younger than this
const MIN_ADMIN_TOKEN = 32;
const LIMITS = { checkout: 10, invoice: 30, invoiceCheckout: 10, adminFailPerIp: 10, adminFailAlert: 50 }; // per hour
// Ceilings across ALL addresses per hour, so many addresses together cannot make unlimited Stripe pages or lookups.
// Far above this firm's real traffic; when one is reached the owner is emailed once an hour.
const CEILINGS = { checkout: 200, invoice: 600, invoiceCheckout: 200 };
const WINDOW_S = 3600;
// An invoice attempt whose Stripe page is not on record yet (another request is creating it, or one died half-way):
// wait this long for it, and within RETRY_CREATE_MS ask Stripe again with the SAME idempotency key and parameters.
// Two separate windows with a quiet minute between them, so a re-sent create request can never overlap with the
// check that decides an attempt has no page: a create is only SENT while the attempt is younger than RESEND_UNTIL_MS
// (looked at immediately before sending; the request itself is cut off after 10 s), and Stripe is only asked "was a
// page made for this attempt?" once it is older than RETRY_CREATE_MS.
const ATTEMPT_WAIT_MS = 4000, ATTEMPT_POLL_MS = 400, RESEND_UNTIL_MS = 3 * 60_000, RETRY_CREATE_MS = 4 * 60_000;
const IP_RE = /^[0-9A-Fa-f:.]{3,45}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDLED = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "charge.refunded",
]);

export type Lang = "en" | "ko";
export type PayStatus = "created" | "processing" | "paid" | "failed" | "expired" | "refunded" | "mismatch";
export type InvoiceStatus = "open" | "paid" | "void";
export type EventState = "new" | "pending" | "processed";

export interface PaymentRow {
  id: string;
  kind: "product" | "invoice";
  product: ProductCode | null;
  invoice_id: string | null;
  name: string;
  email: string;
  amount_cents: number;
  currency: string;
  lang: Lang;
  status: PayStatus;
  livemode: boolean;
  stripe_session_id: string | null;
  stripe_session_url: string | null;
  stripe_payment_intent: string | null;
  created_at: string;
}
export interface InvoiceRow {
  id: string;
  token: string;
  client_name: string;
  client_email: string;
  description: string;
  amount_cents: number;
  currency: string;
  lang: Lang;
  status: InvoiceStatus;
  livemode: boolean;
  paid_at: string | null;
  stripe_session_id: string | null;
}

/** Everything the handler needs from the database. db.ts implements it with the service-role Supabase client. */
export interface Store {
  /** Rows in pay_request_log of this kind since `sinceIso`; ipHash null counts all IPs. Read only. */
  countRequests(ipHash: string | null, kind: string, sinceIso: string): Promise<number>;
  /**
   * Counts and records one request in a single atomic step (a database function holding a lock), so simultaneous
   * requests cannot all slip under the limit. Returns the id of the recorded row (> 0) when allowed, 0 when this
   * address already has `max` in the window, -1 when all addresses together have `globalMax`. Nothing is recorded
   * when it is refused.
   */
  rateHit(ipHash: string, kind: string, max: number, windowSeconds: number, globalMax: number | null): Promise<number>;
  /** Removes a row recorded by rateHit (used when a reserved "failed attempt" turns out to be a correct token). */
  rateRelease(id: number): Promise<void>;
  insertPayment(p: PaymentRow): Promise<void>;
  /** Records the session on a row that has none yet, whatever its status (used by the webhook). */
  setPaymentSession(id: string, sessionId: string, sessionUrl: string): Promise<void>;
  /**
   * Records the session on a row ONLY if the row is still "created" and has no session yet: one atomic update.
   * True if this call recorded it. It is the counterpart of writeOffAttempt: of the two, exactly one can succeed
   * on a row, so a page's address is only ever handed out for an attempt that was not written off.
   */
  claimPaymentSession(id: string, sessionId: string, sessionUrl: string): Promise<boolean>;
  /**
   * Closes an attempt that has NO session on record: "created" with no session becomes "expired", one atomic update.
   * True if it did. False means a session was recorded meanwhile (or the row already moved on): look again.
   */
  writeOffAttempt(id: string): Promise<boolean>;
  getPayment(id: string): Promise<PaymentRow | null>;
  getPaymentBySession(sessionId: string): Promise<PaymentRow | null>;
  getPaymentByIntent(paymentIntent: string): Promise<PaymentRow | null>;
  /** Conditional update: changes the row only if its status is in `from`. True if a row changed. */
  updatePayment(id: string, from: PayStatus[], patch: Partial<PaymentRow>): Promise<boolean>;
  invoiceHasProcessing(invoiceId: string): Promise<boolean>;
  /**
   * The invoice's payment rows that still matter for "may another Stripe page be made?", read in ONE query so they
   * are a consistent picture: its open attempt (status "created" or "processing"; the database allows only one,
   * which is what makes "one payable Stripe page per invoice" hold under concurrency) and any "paid" row (a payment
   * that arrived; if the invoice still says open, its settlement is still in progress).
   */
  invoiceLiveRows(invoiceId: string): Promise<PaymentRow[]>;
  /**
   * Reserves the invoice's one open attempt in a single database step that locks the invoice row (function
   * pay_reserve_invoice_attempt), so it is atomic with or without the unique index. The new row's name, email, amount,
   * currency and mode are copied from the invoice inside the database. Answers: "reserved"; "exists" (it already
   * has an open attempt); "processing" (a payment arrived and is being settled); "paid" / "void" (not open);
   * "not_found".
   */
  reserveInvoiceAttempt(id: string, invoiceId: string, lang: Lang, createdAtIso: string): Promise<string>;
  /**
   * Voids an open invoice under the same invoice lock (function pay_void_invoice). Answers: "voided"; "paid" / "void"
   * (it was not open); "payment_received" (a payment for it has arrived and is being recorded: not voided);
   * "not_found".
   */
  voidInvoice(id: string): Promise<string>;
  /**
   * Marks a payment paid (from created, processing or expired) under the invoice lock (function
   * pay_mark_payment_paid), so it cannot interleave with a void or a new reservation. True if the row changed.
   */
  markPaymentPaid(id: string, paymentIntent: string | null): Promise<boolean>;
  /**
   * Marks a payment "processing" (from created: Stripe reported the page completed, a bank debit is on its way)
   * under the same invoice lock (function pay_mark_payment_processing), so a void either sees it or commits first.
   */
  markPaymentProcessing(id: string, paymentIntent: string | null): Promise<boolean>;
  /** All "created" payments for the invoice that have a Stripe session. */
  openSessionsForInvoice(invoiceId: string): Promise<PaymentRow[]>;
  insertInvoice(inv: InvoiceRow): Promise<void>;
  getInvoice(id: string): Promise<InvoiceRow | null>;
  getInvoiceByToken(token: string): Promise<InvoiceRow | null>;
  updateInvoice(id: string, from: InvoiceStatus[], patch: Partial<InvoiceRow>): Promise<boolean>;
  /** Inserts the event on first receipt. Otherwise reports whether an earlier delivery finished processing it. */
  recordEvent(eventId: string, type: string): Promise<EventState>;
  markEventProcessed(eventId: string): Promise<void>;
}

export interface Deps {
  fetch: typeof fetch;
  db: Store;
  env: (name: string) => string | undefined;
  now: () => number; // epoch milliseconds
  timeoutMs?: number; // outbound HTTP timeout, default 10 s
  sleep?: (ms: number) => Promise<void>; // waiting for an attempt another request is creating (tests: instant)
}

// ---------- small helpers (same conventions as the intake function) ----------
const enc = new TextEncoder();
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clean = (s: unknown, max: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i;
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sha256 = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? "";

function cors(origin: string | null): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", "Vary": "Origin", "Cache-Control": "no-store" };
  if (origin && ALLOWED.has(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "content-type, authorization, apikey";
  }
  return h;
}
const json = (body: unknown, status: number, origin: string | null) =>
  new Response(JSON.stringify(body), { status, headers: cors(origin) });

/** Constant-time comparison of two byte arrays of possibly different length. */
export function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** $1,234.56 from integer cents, without floating-point rounding. */
export function money(cents: number): string {
  const d = Math.floor(cents / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${d}.${String(cents % 100).padStart(2, "0")}`;
}

/**
 * Client address for rate limiting, from ONE header that the gateway in front of the function overwrites with the
 * address it saw (Supabase Edge Functions sit behind Cloudflare: CF-Connecting-IP). X-Forwarded-For and X-Real-IP
 * are never read: a caller can send any value there and get a fresh allowance each time. If the header is missing
 * or is not an address, every such request shares one "unknown" allowance. Checked against the live function
 * after each deployment (see the site README, "Payments").
 */
export function clientIp(req: Request, header = "cf-connecting-ip"): string {
  const v = req.headers.get(header)?.trim() ?? "";
  return IP_RE.test(v) ? v.toLowerCase() : "unknown";
}

/** Verifies a Stripe-Signature header against the raw body bytes. */
export async function verifyStripeSignature(
  header: string,
  raw: Uint8Array,
  secret: string,
  nowMs: number,
): Promise<boolean> {
  let t = NaN;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "t" && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === "v1" && v) v1.push(v);
  }
  if (!Number.isSafeInteger(t) || !v1.length || !secret) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - t) > SIG_TOLERANCE_S) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const prefix = enc.encode(`${t}.`);
  const signed = new Uint8Array(prefix.length + raw.length);
  signed.set(prefix);
  signed.set(raw, prefix.length);
  const expected = enc.encode(hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, signed))));
  let ok = false;
  for (const v of v1) ok = safeEqual(enc.encode(v.toLowerCase()), expected) || ok; // check every v1, no early exit
  return ok;
}

// ---------- email ----------
const wrap = (inner: string) =>
  `<div style="font-family:Arial,'Noto Sans KR',sans-serif;max-width:600px;margin:0 auto;color:#2b2b2b;line-height:1.6">
  <div style="border-bottom:3px solid #225a33;padding:14px 0;font-weight:700;color:#225a33;font-size:18px">HANSOL CPA · 한솔회계법인</div>
  ${inner}
  <p style="font-size:12px;color:#777;border-top:1px solid #e6e9e4;padding-top:12px;margin-top:28px">
  Hansol CPA LLC · 4550 N Point Pkwy, Suite 200, Alpharetta, GA 30022 · (770) 383-5455<br>
  This message is general information, not tax advice for your situation. No client relationship exists until an engagement letter is signed.</p></div>`;

const NEXT_STEP: Record<"review" | "call" | "invoice", Record<Lang, string>> = {
  review: { en: "We will contact you by email about the next step.", ko: "다음 단계는 이메일로 안내해 드리겠습니다." },
  call: { en: "We will email you to confirm a call time.", ko: "통화 시간은 이메일로 확정해 드리겠습니다." },
  invoice: { en: "Your payment has been recorded.", ko: "결제 내역을 반영했습니다." },
};
const nextStepKey = (p: PaymentRow) =>
  p.kind === "invoice" ? "invoice" : p.product === "CALL20" || p.product === "CALL45" ? "call" : "review";

// ---------- the handler ----------
export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  const { db } = deps;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const env = (k: string) => (deps.env(k) ?? "").trim();
  const siteUrl = () => (env("SITE_URL") || "https://hansolcpa.com").replace(/\/+$/, "");
  const stripeKey = () => env("STRIPE_SECRET_KEY"); // env() trims surrounding whitespace
  /**
   * Fails closed: "live" only for sk_live_/rk_live_, "test" only for sk_test_/rk_test_. Anything else (unset,
   * quoted, a publishable pk_ key, a typo) means payments are off.
   */
  const keyMode = (): "live" | "test" | null => {
    const k = stripeKey();
    return /^(sk|rk)_live_/.test(k) ? "live" : /^(sk|rk)_test_/.test(k) ? "test" : null;
  };
  /** true = live key, false = test key, null = no usable key (payments off). */
  const keyLive = (): boolean | null => (keyMode() === null ? null : keyMode() === "live");
  const enabled = () => keyMode() !== null && !!env("STRIPE_WEBHOOK_SECRET");
  /**
   * Real people may only be emailed for live rows, and never while a test key is configured. With no usable key
   * (webhook-only operation) the row's own livemode decides.
   */
  const isLive = (rowLive: boolean) => rowLive && keyLive() !== false;
  const nowIso = () => new Date(deps.now()).toISOString();
  const ownerEmail = () => env("OWNER_EMAIL") || "hansolcpa@gmail.com";

  /** fetch with a timeout that stays active until the whole response body has been read. */
  async function timedFetch(url: string, init: RequestInit): Promise<{ ok: boolean; status: number; text: string }> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await deps.fetch(url, { ...init, signal: ctl.signal });
      const text = await r.text();
      return { ok: r.ok, status: r.status, text };
    } finally {
      clearTimeout(timer);
    }
  }

  // PAY_IP_HEADER lets the header be changed without a code change if the gateway ever changes; default Cloudflare's.
  const ipHeader = () => (/^[a-z0-9-]{3,40}$/.test(env("PAY_IP_HEADER").toLowerCase()) ? env("PAY_IP_HEADER").toLowerCase() : "cf-connecting-ip");
  const ipHash = async (req: Request) => hex((await sha256(clientIp(req, ipHeader()) + "|hansol")).slice(0, 12));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  /** One atomic count-and-record per request. True = refuse with 429. */
  async function limited(req: Request, kind: string, max: number, ceiling: number): Promise<boolean> {
    const r = await db.rateHit(await ipHash(req), kind, max, WINDOW_S, ceiling);
    if (r > 0) return false;
    if (r === -1) {
      const hour = Math.floor(deps.now() / 3600_000);
      try {
        await alertOwner("Payment function: hourly ceiling reached", [
          `More than ${ceiling} "${kind}" requests arrived in the last hour across all addresses, so further ones are refused until the hour passes.`,
          "Real clients may see \"Too many attempts\" meanwhile. If this is not expected traffic, it is likely automated.",
        ], `hansol-ceiling-${kind}-${hour}`, true);
      } catch { /* the refusal does not depend on the alert */ }
    }
    return true;
  }

  async function readJson(req: Request): Promise<Record<string, unknown> | null> {
    try {
      const text = await req.text();
      if (text.length > 20000) return null;
      const v = JSON.parse(text);
      return v && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  }

  async function stripePost(path: string, params: [string, string][], idempotencyKey: string) {
    const r = await timedFetch(`${STRIPE_API}${path}`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${stripeKey()}`,
        "Stripe-Version": STRIPE_VERSION,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": idempotencyKey,
      },
      body: new URLSearchParams(params).toString(),
    });
    const text = r.text;
    if (!r.ok) {
      let info: Record<string, unknown> = {};
      try {
        const e = JSON.parse(text)?.error ?? {};
        info = { type: e.type, code: e.code, message: String(e.message ?? "").slice(0, 200) };
      } catch { /* not JSON: log nothing from the body */ }
      console.error("pay: stripe error", r.status, info);
      throw Object.assign(new Error("stripe_request_failed"), { stripeStatus: r.status, stripeType: info.type });
    }
    return JSON.parse(text);
  }
  /** Stripe refused a re-sent request because the same idempotency key was first used with other parameters. */
  const isKeyMismatch = (e: unknown) => (e as { stripeStatus?: number })?.stripeStatus === 400 && (e as { stripeType?: unknown })?.stripeType === "idempotency_error";
  async function stripeGet(path: string) {
    const r = await timedFetch(`${STRIPE_API}${path}`, {
      method: "GET",
      headers: { "Authorization": `Bearer ${stripeKey()}`, "Stripe-Version": STRIPE_VERSION },
    });
    if (!r.ok) {
      console.error("pay: stripe error", r.status);
      throw new Error("stripe_request_failed");
    }
    return JSON.parse(r.text);
  }

  /**
   * Makes sure a Stripe page can no longer be paid and says what became of it. "expired": it is dead.
   * "complete": someone finished paying on it. "open": Stripe would not expire it. Throws if Stripe cannot be asked,
   * so a page whose fate is unknown is never treated as gone.
   */
  async function closeSession(sessionId: string): Promise<"expired" | "complete" | "open"> {
    const path = `/checkout/sessions/${encodeURIComponent(sessionId)}`;
    try {
      const r = await stripePost(`${path}/expire`, [], `hansol-expire-${sessionId}`);
      if (r?.status === "expired") return "expired";
    } catch { /* already expired or already paid: read its state below */ }
    const s = await stripeGet(path);
    return s?.status === "expired" ? "expired" : s?.status === "complete" ? "complete" : "open";
  }

  /**
   * After an invoice was voided: an attempt with no Stripe session on record yet (its page is being made right now).
   * Waits briefly for the session and closes it. Returns 1 if a page may still be open afterwards, else 0. Never throws.
   */
  async function closeInFlightAttempt(invoiceId: string): Promise<number> {
    try {
      const cur = (await db.invoiceLiveRows(invoiceId)).find((r) => r.status === "created" && !r.stripe_session_id);
      if (!cur) return 0;
      for (let waited = 0; waited <= ATTEMPT_WAIT_MS; waited += ATTEMPT_POLL_MS) {
        const again = await db.getPayment(cur.id);
        if (!again || again.status !== "created") return 0; // its own request already closed it
        if (again.stripe_session_id) {
          const st = await closeSession(again.stripe_session_id).catch(() => "open" as const);
          if (st === "expired") await db.updatePayment(again.id, ["created"], { status: "expired" });
          return st === "expired" ? 0 : 1;
        }
        await sleep(ATTEMPT_POLL_MS);
      }
      return 1;
    } catch (e) {
      console.error("pay: could not check for an attempt in flight", invoiceId, e instanceof Error ? e.message : "error");
      return 1;
    }
  }

  /**
   * For an attempt with NO session on record: asks Stripe whether a Checkout Session was nevertheless created for it
   * (the answer to the create request may have been lost). Sessions carry the attempt id as client_reference_id.
   * Returns the session's id and status, or null if Stripe has none. Throws if Stripe cannot be asked or the list is
   * too long to be sure, so "none" is only ever said when Stripe really shows none.
   */
  async function findSessionOfAttempt(p: PaymentRow): Promise<{ id: string; status: string } | null> {
    const t0 = Math.floor(Date.parse(p.created_at) / 1000);
    let after = "";
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ "created[gte]": String(t0 - 120), "created[lte]": String(t0 + RETRY_CREATE_MS / 1000 + 120), limit: "100" });
      if (after) q.set("starting_after", after);
      const r = await stripeGet(`/checkout/sessions?${q}`);
      const data: Record<string, any>[] = Array.isArray(r?.data) ? r.data : [];
      const hit = data.find((s) => s?.client_reference_id === p.id && typeof s?.id === "string");
      if (hit) return { id: hit.id, status: String(hit.status ?? "") };
      if (r?.has_more !== true || !data.length) return null;
      after = String(data[data.length - 1].id);
    }
    throw new Error("stripe_list_too_long");
  }

  /**
   * Closes an attempt that has no session on record, after making sure at Stripe that no page for it can be paid:
   * a session found open is expired first. "closed": written off. "complete": someone paid on a page of it (the
   * session is now recorded on the row and the webhook settles it). "busy": could not be made sure; nothing changed.
   */
  async function closeAttemptWithoutSession(p: PaymentRow): Promise<"closed" | "complete" | "busy"> {
    let found: { id: string; status: string } | null;
    try {
      found = await findSessionOfAttempt(p);
      if (found && found.status !== "expired") {
        const st = await closeSession(found.id);
        if (st === "complete") {
          await db.setPaymentSession(p.id, found.id, "");
          return "complete";
        }
        if (st !== "expired") return "busy";
      }
    } catch (e) {
      console.error("pay: could not check Stripe for an attempt's session", p.id, e instanceof Error ? e.message : "error");
      return "busy";
    }
    await db.writeOffAttempt(p.id);
    return "closed";
  }

  async function createCheckout(p: PaymentRow, itemName: string, meta: [string, string][]): Promise<string> {
    const params: [string, string][] = [
      ["mode", "payment"],
      ["line_items[0][quantity]", "1"],
      ["line_items[0][price_data][currency]", p.currency],
      ["line_items[0][price_data][unit_amount]", String(p.amount_cents)],
      ["line_items[0][price_data][product_data][name]", itemName.slice(0, 250)],
      ["customer_email", p.email],
      ["client_reference_id", p.id],
      ["metadata[kind]", p.kind],
      ["metadata[payment_id]", p.id],
      ["metadata[lang]", p.lang],
      ...meta.map(([k, v]) => [`metadata[${k}]`, v] as [string, string]),
      ["success_url", `${siteUrl()}/?paid=1&session_id={CHECKOUT_SESSION_ID}#paid`],
      ["cancel_url", `${siteUrl()}/?paid=0#pricing`],
      ["locale", p.lang === "ko" ? "ko" : "en"],
      // From the attempt's own creation time, so asking Stripe again for the same attempt sends identical parameters
      // (same idempotency key, same answer: the one session).
      ["expires_at", String(Math.floor(Date.parse(p.created_at) / 1000) + SESSION_TTL_S)],
      ["adaptive_pricing[enabled]", "false"], // keep the amount in USD; no conversion to the payer's currency
    ];
    const s = await stripePost("/checkout/sessions", params, `hansol-checkout-${p.id}`);
    if (typeof s?.id !== "string" || typeof s?.url !== "string" || !s.url.startsWith(CHECKOUT_PREFIX)) {
      console.error("pay: unexpected checkout session response");
      throw new Error("stripe_bad_response");
    }
    if (!(await db.claimPaymentSession(p.id, s.id, s.url))) {
      // Not recorded by this call. Fine if a simultaneous request for the same attempt recorded this very session.
      // Otherwise the attempt was closed while Stripe was answering: this page must not be handed out or stay payable.
      const now = await db.getPayment(p.id);
      if (!(now && now.status === "created" && now.stripe_session_id === s.id)) {
        await closeSession(s.id).catch(() => "open" as const);
        throw new Error("attempt_closed");
      }
    }
    return s.url;
  }

  /**
   * Best effort: expire an invoice's other open Checkout Sessions so it cannot be paid twice. Never throws.
   * Returns how many sessions may still be open (null if they could not even be listed).
   */
  async function expireOtherSessions(invoiceId: string, keepSessionId: string | null): Promise<number | null> {
    let failed = 0;
    try {
      for (const o of await db.openSessionsForInvoice(invoiceId)) {
        if (!o.stripe_session_id || o.stripe_session_id === keepSessionId) continue;
        try {
          await stripePost(`/checkout/sessions/${encodeURIComponent(o.stripe_session_id)}/expire`, [], `hansol-expire-${o.stripe_session_id}`);
        } catch (e) {
          failed++;
          console.error("pay: could not expire session", o.stripe_session_id, e instanceof Error ? e.message : "error");
        }
      }
      return failed;
    } catch (e) {
      console.error("pay: could not list open sessions", invoiceId, e instanceof Error ? e.message : "error");
      return null;
    }
  }

  async function sendEmail(to: string, subject: string, html: string, idempotencyKey: string): Promise<boolean> {
    const key = env("RESEND_API_KEY");
    if (!key) {
      console.error("pay: email not sent (RESEND_API_KEY not set)");
      return false;
    }
    try {
      const r = await timedFetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ from: env("MAIL_FROM") || "Hansol CPA <info@hansolcpa.com>", to: [to], reply_to: ownerEmail(), subject, html }),
      });
      if (!r.ok) console.error("pay: email failed", r.status);
      return r.ok;
    } catch (e) {
      console.error("pay: email error", e instanceof Error ? e.name : "error");
      return false;
    }
  }

  /** Client-facing email. In test mode it goes to the owner only, marked [TEST], so strangers are never emailed. */
  function sendToClient(live: boolean, to: string, subject: string, inner: string, idempotencyKey: string) {
    if (live) return sendEmail(to, subject, wrap(inner), idempotencyKey);
    const note = `<p style="background:#fdf5e4;border-left:4px solid #b98a2f;padding:10px 12px;font-size:13px">Stripe test mode: this copy was sent to you instead of the client (${esc(to)}).</p>`;
    return sendEmail(ownerEmail(), `[TEST] ${subject}`, wrap(note + inner), idempotencyKey);
  }

  async function alertOwner(subject: string, lines: string[], idempotencyKey: string, live: boolean) {
    await sendEmail(ownerEmail(), `${live ? "" : "[TEST] "}${subject}`, wrap(lines.map((l) => `<p>${esc(l)}</p>`).join("")), idempotencyKey);
  }

  async function itemLabel(p: PaymentRow, lang: Lang): Promise<string> {
    if (p.kind === "product" && p.product) return PRODUCTS[p.product][lang];
    const inv = p.invoice_id ? await db.getInvoice(p.invoice_id) : null;
    return inv ? inv.description : lang === "ko" ? "청구서" : "Invoice";
  }

  // Safe to run more than once: the Resend idempotency keys stop duplicate emails.
  async function notifyPaid(p: PaymentRow, s: Record<string, any>) {
    const live = isLive(p.livemode);
    const amount = money(p.amount_cents);
    const ownerItem = await itemLabel(p, "en");
    const clientItem = await itemLabel(p, p.lang);
    const step = NEXT_STEP[nextStepKey(p)];
    const ownerNext = nextStepKey(p) === "call"
      ? "Email the client to confirm a call time."
      : nextStepKey(p) === "review"
      ? "Contact the client by email about the next step."
      : "Nothing further is needed for this invoice.";
    await sendEmail(
      ownerEmail(),
      `${live ? "" : "[TEST] "}Payment received: ${amount} — ${ownerItem} — ${p.name}`,
      wrap(`<p><b>Payment received</b>${live ? "" : " (Stripe test mode, no real charge)"}</p>
<p><b>${esc(p.name)}</b> · ${esc(p.email)} · language: ${esc(p.lang)}</p>
<p>${esc(ownerItem)}: <b>${esc(amount)}</b></p>
<p><b>Next:</b> ${esc(ownerNext)}</p>
<p style="font-size:12px;color:#777">Checkout session ${esc(s.id)}${p.invoice_id ? ` · invoice ${esc(p.invoice_id)}` : ""}</p>`),
      `hansol-paid-owner-${p.id}`,
    );
    const inner = p.lang === "ko"
      ? `<p>${esc(p.name)} 님, 안녕하세요.</p>
<p><b>${esc(clientItem)}</b> 결제 ${esc(amount)}를 받았습니다. 감사합니다.</p>
<p>${esc(step.ko)}</p>`
      : `<p>Hello ${esc(p.name)},</p>
<p>We received your payment of ${esc(amount)} for <b>${esc(clientItem)}</b>. Thank you.</p>
<p>${esc(step.en)}</p>`;
    await sendToClient(live, p.email, p.lang === "ko" ? "[한솔회계법인] 결제가 완료되었습니다" : "Hansol CPA: payment received", inner, `hansol-paid-client-${p.id}`);
  }

  // ----- webhook helpers -----
  async function paymentForSession(s: Record<string, any>): Promise<PaymentRow | null> {
    if (typeof s?.id !== "string") return null;
    let p = await db.getPaymentBySession(s.id);
    if (!p && typeof s.client_reference_id === "string" && UUID_RE.test(s.client_reference_id)) {
      // The row exists but saving the session id failed after Stripe created the session.
      p = await db.getPayment(s.client_reference_id);
      if (p && p.stripe_session_id && p.stripe_session_id !== s.id) p = null;
      if (p && !p.stripe_session_id) await db.setPaymentSession(p.id, s.id, typeof s.url === "string" ? s.url : "");
    }
    if (!p) console.error("pay: webhook for unknown checkout session", s.id);
    return p;
  }

  /** True if the invoice is now paid by this session (whether by this call or by an earlier, interrupted one). */
  async function settleInvoice(invoiceId: string, sessionId: string): Promise<boolean> {
    if (await db.updateInvoice(invoiceId, ["open"], { status: "paid", paid_at: nowIso(), stripe_session_id: sessionId })) return true;
    const inv = await db.getInvoice(invoiceId);
    return !!inv && inv.status === "paid" && inv.stripe_session_id === sessionId;
  }

  // Idempotent: every step either moves a row conditionally or recognises that an earlier run already did,
  // so a retry after a crash finishes the job (invoice, other sessions, emails) instead of stopping early.
  async function markPaid(p0: PaymentRow, s: Record<string, any>) {
    let p = p0;
    const intent = typeof s.payment_intent === "string" ? s.payment_intent : p.stripe_payment_intent;
    const amount = s.amount_total;
    const currency = String(s.currency ?? "").toLowerCase();
    if (amount !== p.amount_cents || currency !== p.currency) {
      // "expired" too: Stripe can complete a page after the row was closed, and a paid amount that
      // does not match is a fact that needs a person either way (the flag was missing there — audit follow-up).
      // The conditional update is the notification gate: only the write that flips the row sends the
      // alert, and no transition returns a row to a from-state, so exactly one alert is sent per
      // payment and the row itself is the durable per-payment notification state. The Resend
      // idempotency key is only a second line of defence. That removes both retry hazards: a replay -
      // same or new event id, also after the key's 24h expiry - finds the row already mismatched and
      // sends nothing, so no key is ever reused with a changed payload (Resend answers 409 to that)
      // and nothing is delivered twice. Known residual: a crash between the flag write and the send
      // loses the alert email; the flag is what the audit item is about, and the row stays visible in
      // the dashboard either way.
      const moved = await db.updatePayment(p.id, ["created", "processing", "expired"], { status: "mismatch", stripe_payment_intent: intent });
      console.error("pay: amount mismatch", p.id);
      if (!moved) return;
      const inv = p.invoice_id ? await db.getInvoice(p.invoice_id) : null;
      // Claim only what the rows show: an explicit invoice status ("paid" here means the invoice is
      // paid, not that THIS session settled it - a later attempt may have), never the payment row's
      // own state (a refund racing in can move it on before the owner reads the mail), and no claim
      // at all when the invoice is missing or in a state outside the schema's three.
      const invNote = !p.invoice_id ? ""
        : inv?.status === "paid" ? " The invoice is paid."
        : inv?.status === "void" ? " The invoice is void."
        : inv?.status === "open" ? " The invoice is open."
        : "";
      await alertOwner("Payment amount mismatch — check Stripe", [
        `Checkout session ${s.id} reported a payment that does not match what was stored.`,
        `Expected ${p.amount_cents} ${p.currency}; Stripe reported ${amount} ${currency}.`,
        `Client: ${p.name} (${p.email}).${invNote}`,
        "Review the payment in the Stripe dashboard and refund or reconcile it by hand.",
      ], `hansol-mismatch-${p.id}`, isLive(p.livemode));
      return;
    }
    if (p.status !== "paid") {
      // "expired" too: Stripe saying "paid" is the fact, even if this attempt had already been written off here.
      const changed = await db.markPaymentPaid(p.id, intent ?? null);
      if (!changed) {
        const fresh = await db.getPayment(p.id);
        if (!fresh || fresh.status !== "paid") return; // failed, expired, refunded or mismatch: leave it
        p = fresh;
      }
    }
    if (p.kind === "invoice" && p.invoice_id) {
      if (!(await settleInvoice(p.invoice_id, s.id))) {
        // The invoice was voided or paid by another session: tell the owner, do not tell the client "received".
        await alertOwner("Payment for an invoice that was not open", [
          `Invoice ${p.invoice_id} received a payment of ${money(p.amount_cents)} (session ${s.id}) but was no longer open (void or already paid).`,
          `Client: ${p.name} (${p.email}). Check for a double payment and refund if needed.`,
        ], `hansol-notopen-${p.id}`, isLive(p.livemode));
        return;
      }
      await expireOtherSessions(p.invoice_id, s.id);
    }
    await notifyPaid(p, s);
  }

  async function modeAlert(event: Record<string, any>, why: string) {
    console.error("pay: ignored event with mismatched mode", event.id, why);
    await alertOwner("Stripe event ignored: test/live mode mismatch", [
      `Event ${event.id} (${event.type}, livemode ${event.livemode === true}) was ignored: ${why}.`,
      "No payment or invoice was changed. Check that the webhook endpoint, its signing secret and STRIPE_SECRET_KEY are all test or all live.",
    ], `hansol-mode-${event.id}`, keyLive() ?? event.livemode === true);
  }

  // A bank debit that did not go through. Safe to re-run: the emails carry idempotency keys.
  async function notifyFailed(p: PaymentRow) {
    const live = isLive(p.livemode);
    const amount = money(p.amount_cents);
    const inv = p.invoice_id ? await db.getInvoice(p.invoice_id) : null;
    const item = p.kind === "product" && p.product ? PRODUCTS[p.product] : null;
    const label = (lang: Lang) => item ? item[lang] : inv?.description ?? (lang === "ko" ? "청구서" : "Invoice");
    const payAgain = inv && inv.status === "open" ? `${siteUrl()}/#pay=${inv.token}` : null;
    await alertOwner(`Bank payment failed: ${amount} — ${label("en")} — ${p.name}`, [
      `The bank payment of ${amount} for ${label("en")} from ${p.name} (${p.email}) did not go through.`,
      p.invoice_id ? "The invoice is open again and the client can pay it with the same link." : "Nothing was delivered for this payment.",
    ], `hansol-failed-owner-${p.id}`, live);
    const link = payAgain
      ? `<p><a href="${esc(payAgain)}" style="display:inline-block;background:#225a33;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:700">${p.lang === "ko" ? "청구서 다시 결제하기" : "Pay the invoice again"}</a></p>`
      : "";
    const inner = p.lang === "ko"
      ? `<p>${esc(p.name)} 님, 안녕하세요.</p>
<p><b>${esc(label("ko"))}</b> ${esc(amount)} 은행 결제가 처리되지 않았습니다.</p>
<p>${payAgain ? "청구서는 아직 미결제 상태이며, 아래 링크에서 다시 결제하실 수 있습니다." : "hansolcpa.com 에서 다시 결제하시거나 이 이메일에 회신해 주십시오."}</p>${link}`
      : `<p>Hello ${esc(p.name)},</p>
<p>Your bank payment of ${esc(amount)} for <b>${esc(label("en"))}</b> did not go through.</p>
<p>${payAgain ? "The invoice is still open, and you can pay it again with the link below." : "You can try again at hansolcpa.com, or reply to this email."}</p>${link}`;
    await sendToClient(live, p.email, p.lang === "ko" ? "[한솔회계법인] 은행 결제가 처리되지 않았습니다" : "Hansol CPA: your bank payment did not go through", inner, `hansol-failed-client-${p.id}`);
  }

  async function handleEvent(event: Record<string, any>) {
    if (!HANDLED.has(event.type)) return; // acknowledge so Stripe does not retry
    const obj = event?.data?.object ?? {};
    const evLive = event.livemode === true;
    const kl = keyLive();
    if (kl !== null && evLive !== kl) return modeAlert(event, `the configured Stripe key is ${kl ? "live" : "test"}`);

    if (event.type === "charge.refunded") {
      const pi = typeof obj.payment_intent === "string" ? obj.payment_intent : null;
      const p = pi ? await db.getPaymentByIntent(pi) : null;
      if (!p) return;
      if (p.livemode !== evLive) return modeAlert(event, `payment ${p.id} was created in ${p.livemode ? "live" : "test"} mode`);
      if (obj.refunded === true) await db.updatePayment(p.id, ["paid", "mismatch"], { status: "refunded" });
      else console.error("pay: partial refund recorded in Stripe only", p.id);
      return;
    }

    const p = await paymentForSession(obj);
    if (!p) return;
    if (p.livemode !== evLive) return modeAlert(event, `payment ${p.id} was created in ${p.livemode ? "live" : "test"} mode`);
    switch (event.type) {
      case "checkout.session.completed":
        if (obj.payment_status === "paid") await markPaid(p, obj);
        else if (obj.payment_status === "unpaid") { // e.g. a bank debit that has not cleared yet
          await db.markPaymentProcessing(p.id, typeof obj.payment_intent === "string" ? obj.payment_intent : null);
        }
        return;
      case "checkout.session.async_payment_succeeded":
        return markPaid(p, obj);
      case "checkout.session.async_payment_failed": {
        await db.updatePayment(p.id, ["created", "processing"], { status: "failed" });
        if (p.invoice_id) { // the invoice is payable again; undo a paid mark only if this session set it
          const inv = await db.getInvoice(p.invoice_id);
          if (inv && inv.status === "paid" && inv.stripe_session_id === obj.id) {
            await db.updateInvoice(inv.id, ["paid"], { status: "open", paid_at: null, stripe_session_id: null });
          }
        }
        if ((await db.getPayment(p.id))?.status === "failed") await notifyFailed(p);
        return;
      }
      case "checkout.session.expired":
        await db.updatePayment(p.id, ["created"], { status: "expired" });
        return;
    }
  }

  // The per-address limit is checked before the token is compared: a limited address is refused even with the
  // correct token. There is no global lock (anyone could then lock the owner out); instead, many failures across
  // all addresses send the owner one alert per hour.
  async function isAdmin(req: Request): Promise<"ok" | "disabled" | "denied" | "limited"> {
    const expected = env("ADMIN_TOKEN");
    if (expected.length < MIN_ADMIN_TOKEN) return "disabled";
    const h = await ipHash(req);
    const since = new Date(deps.now() - WINDOW_S * 1000).toISOString();
    // A "failed attempt" slot is reserved atomically BEFORE the token is compared, and given back if the token is
    // right. So simultaneous wrong guesses cannot outrun the limit: at most adminFailPerIp comparisons per hour.
    const slot = await db.rateHit(h, "pay_admin_fail", LIMITS.adminFailPerIp, WINDOW_S, null);
    if (slot <= 0) return "limited";
    const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (given && safeEqual(await sha256(given), await sha256(expected))) {
      await db.rateRelease(slot);
      return "ok";
    }
    await maybeAlertAdminFailures(since);
    return "denied";
  }

  async function maybeAlertAdminFailures(sinceIso: string) {
    const total = await db.countRequests(null, "pay_admin_fail", sinceIso);
    if (total < LIMITS.adminFailAlert) return;
    const hour = Math.floor(deps.now() / 3600_000);
    // One alert per clock hour, reserved atomically (one row per hour) so simultaneous failures cannot both send it.
    if ((await db.rateHit(`hour-${hour}`, "pay_admin_alert", 1, 2 * WINDOW_S, null)) <= 0) return;
    await alertOwner("Many failed admin attempts on the payment function", [
      `${total} requests with a wrong admin token in the last hour, across all addresses.`,
      "Each address is blocked after 10 failures; your own correct token keeps working from other addresses.",
      "If this was not you, consider replacing ADMIN_TOKEN (openssl rand -hex 32) in the Supabase secrets.",
    ], `hansol-admin-alert-${hour}`, true);
  }

  /** Reads the body but stops (and cancels the stream) as soon as it exceeds `max` bytes; null if too large. */
  async function readAtMost(req: Request, max: number): Promise<Uint8Array | null> {
    if (!req.body) return new Uint8Array(0);
    const reader = req.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  // ----- routes -----
  async function route(req: Request): Promise<Response> {
    const origin = req.headers.get("origin");
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*?\/pay(?=\/|$)/, "").replace(/\/+$/, "") || "/";
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });

    // Stripe calls this. No CORS and no rate limit; the signature is the authentication.
    if (path === "/webhook") {
      if (req.method !== "POST") return json({ ok: false, error: "method" }, 405, null);
      const secret = env("STRIPE_WEBHOOK_SECRET");
      if (!secret) return json({ ok: false, error: "disabled" }, 503, null);
      const declared = Number(req.headers.get("content-length") ?? "0");
      if (!Number.isFinite(declared) || declared > MAX_WEBHOOK_BYTES) return json({ ok: false, error: "too_large" }, 413, null);
      const raw = await readAtMost(req, MAX_WEBHOOK_BYTES); // also covers a missing or false Content-Length
      if (!raw) return json({ ok: false, error: "too_large" }, 413, null);
      const ok = await verifyStripeSignature(req.headers.get("stripe-signature") ?? "", raw, secret, deps.now());
      if (!ok) return json({ ok: false, error: "signature" }, 400, null);
      let event: Record<string, any>;
      try {
        event = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return json({ ok: false, error: "bad_json" }, 400, null);
      }
      if (typeof event?.id !== "string" || typeof event?.type !== "string") return json({ ok: false, error: "bad_event" }, 400, null);
      // Recorded on receipt, marked processed only after handling succeeds. An event that was received but never
      // finished (error or crash) is handled again on redelivery; the conditional updates make that safe.
      if ((await db.recordEvent(event.id, event.type)) === "processed") return json({ received: true, duplicate: true }, 200, null);
      await handleEvent(event); // throws -> 500 -> Stripe retries
      await db.markEventProcessed(event.id);
      return json({ received: true }, 200, null);
    }

    if (path === "/config" && req.method === "GET") {
      return json({ enabled: enabled(), mode: enabled() ? keyMode() : null }, 200, origin);
    }

    if (path.startsWith("/admin/")) {
      if (req.method !== "POST") return json({ ok: false, error: "method" }, 405, null);
      const auth = await isAdmin(req);
      if (auth === "disabled") return json({ ok: false, error: "not_found" }, 404, null);
      if (auth === "limited") return json({ ok: false, error: "rate_limited" }, 429, null);
      if (auth !== "ok") return json({ ok: false, error: "unauthorized" }, 401, null);
      const body = await readJson(req);
      if (!body) return json({ ok: false, error: "bad_json" }, 400, null);

      if (path === "/admin/invoice") {
        const client_name = clean(body.client_name, 120);
        const client_email = clean(body.client_email, 200).toLowerCase();
        const description = clean(body.description, 200);
        const amount = body.amount_cents;
        const lang: Lang = body.lang === "ko" ? "ko" : "en";
        if (client_name.length < 2) return json({ ok: false, error: "client_name" }, 400, null);
        if (!EMAIL_RE.test(client_email)) return json({ ok: false, error: "client_email" }, 400, null);
        if (description.length < 2) return json({ ok: false, error: "description" }, 400, null);
        if (typeof amount !== "number" || !Number.isInteger(amount) || amount < MIN_CENTS || amount > MAX_CENTS) {
          return json({ ok: false, error: "amount_cents" }, 400, null);
        }
        // No usable Stripe key or webhook secret: nothing is stored and nobody is emailed.
        const mode = keyLive();
        if (!enabled() || mode === null) return json({ ok: false, error: "payments_not_configured" }, 503, null);
        const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
        const inv: InvoiceRow = {
          id: crypto.randomUUID(), token, client_name, client_email, description, amount_cents: amount,
          currency: CURRENCY, lang, status: "open", livemode: mode, paid_at: null, stripe_session_id: null,
        };
        await db.insertInvoice(inv);
        // The token is in the fragment (#...), which browsers never send to a web server, so it does not reach the
        // site host's logs. The page takes it out of the address bar as soon as it loads.
        const pay_url = `${siteUrl()}/#pay=${token}`;
        let emailed = false;
        if (body.send_email === true) {
          const a = money(amount);
          const inner = lang === "ko"
            ? `<p>${esc(client_name)} 님, 안녕하세요.</p>
<p>한솔회계법인 청구서를 보내 드립니다.</p>
<p>내용: <b>${esc(description)}</b><br>금액: <b>${esc(a)}</b></p>
<p><a href="${esc(pay_url)}" style="display:inline-block;background:#225a33;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:700">온라인으로 결제하기</a></p>
<p style="font-size:13px;color:#555">링크를 누르면 hansolcpa.com 결제 페이지가 열립니다. 카드 정보는 이 사이트가 아니라 Stripe의 보안 결제 페이지에서 입력합니다. 문의 사항은 이 이메일에 회신해 주십시오.</p>`
            : `<p>Hello ${esc(client_name)},</p>
<p>Your invoice from Hansol CPA is ready.</p>
<p>Description: <b>${esc(description)}</b><br>Amount: <b>${esc(a)}</b></p>
<p><a href="${esc(pay_url)}" style="display:inline-block;background:#225a33;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:700">Pay online</a></p>
<p style="font-size:13px;color:#555">The link opens a payment page on hansolcpa.com. Card details are entered on Stripe's secure payment page, not on our site. If you have a question, reply to this email.</p>`;
          emailed = await sendToClient(isLive(inv.livemode), client_email, lang === "ko" ? "[한솔회계법인] 청구서 안내" : "Hansol CPA: your invoice", inner, `hansol-invoice-${inv.id}`);
        }
        return json({ ok: true, id: inv.id, token, pay_url, emailed, livemode: inv.livemode }, 200, null);
      }

      if (path === "/admin/invoice/void") {
        const id = clean(body.id, 40);
        if (!UUID_RE.test(id)) return json({ ok: false, error: "id" }, 400, null);
        const r = await db.voidInvoice(id);
        if (r === "voided") {
          const notExpired = await expireOtherSessions(id, null);
          // A payment attempt whose Stripe page is being made at this very moment has no session on record yet, so
          // the step above cannot see it. Wait briefly for it and close it; if it does not show up, say so. (The
          // request making it also closes it when Stripe answers, and never hands its address to the visitor.)
          const inFlight = await closeInFlightAttempt(id);
          // Sessions that could not be expired can still be paid until Stripe expires them (at most 35 minutes);
          // such a payment only alerts the owner. null = the open sessions could not even be listed.
          return json(notExpired === 0 && !inFlight ? { ok: true, status: "void" }
            : { ok: true, status: "void", open_sessions_not_expired: notExpired === null ? null : notExpired + inFlight }, 200, null);
        }
        if (r === "not_found") return json({ ok: false, error: "not_found" }, 404, null);
        // A payment for this invoice has already arrived and is being recorded: it is not voided. It will show as
        // paid within moments (or after Stripe redelivers the event); refund it in Stripe if it was not wanted.
        if (r === "payment_received") return json({ ok: false, error: "payment_received", status: "open" }, 409, null);
        // A bank payment for it is on its way (Stripe reported the page completed, the debit has not cleared yet): it
        // is not voided either. It becomes paid when the debit clears, or open again (and voidable) if the debit fails.
        if (r === "payment_processing") return json({ ok: false, error: "payment_processing", status: "open" }, 409, null);
        return json({ ok: false, error: "not_open", status: r }, 409, null);
      }
      return json({ ok: false, error: "not_found" }, 404, null);
    }

    if (req.method === "POST" && (path === "/invoice" || path === "/checkout" || path === "/invoice-checkout")) {
      if (!origin || !ALLOWED.has(origin)) return json({ ok: false, error: "origin" }, 403, origin);
      const body = await readJson(req);
      if (!body) return json({ ok: false, error: "bad_json" }, 400, origin);
      const lang: Lang = body.lang === "ko" ? "ko" : "en";
      // Invoices created under the other Stripe mode (test vs live), or any invoice while payments are off,
      // are treated as not found.
      const findInvoice = async (): Promise<InvoiceRow | null> => {
        const token = clean(body.token, 100);
        const inv = token ? await db.getInvoiceByToken(token) : null;
        const mode = keyLive();
        return inv && mode !== null && inv.livemode === mode ? inv : null;
      };

      // The token is in the POST body, not the URL, so it does not land in request logs.
      if (path === "/invoice") {
        if (await limited(req, "pay_invoice", LIMITS.invoice, CEILINGS.invoice)) return json({ ok: false, error: "rate_limited" }, 429, origin);
        const inv = await findInvoice();
        // Unknown and malformed tokens take the same path and get the same answer.
        const processing = await db.invoiceHasProcessing(inv?.id ?? NIL_UUID);
        if (!inv) return json({ ok: false, error: "not_found" }, 404, origin);
        return json({
          ok: true,
          invoice: {
            description: inv.description,
            amount_cents: inv.amount_cents,
            currency: inv.currency,
            status: inv.status === "open" && processing ? "processing" : inv.status,
            first_name: firstName(inv.client_name),
          },
        }, 200, origin);
      }

      if (!enabled()) return json({ ok: false, error: "disabled" }, 503, origin);

      if (path === "/checkout") {
        if (await limited(req, "pay_checkout", LIMITS.checkout, CEILINGS.checkout)) return json({ ok: false, error: "rate_limited" }, 429, origin);
        const product = body.product;
        if (!isProduct(product)) return json({ ok: false, error: "product" }, 400, origin);
        const name = clean(body.name, 120);
        const email = clean(body.email, 200).toLowerCase();
        if (name.length < 2) return json({ ok: false, error: "name" }, 400, origin);
        if (!EMAIL_RE.test(email)) return json({ ok: false, error: "email" }, 400, origin);
        // Any amount or currency the browser sends is ignored: the price comes from prices.ts only.
        const p: PaymentRow = {
          id: crypto.randomUUID(), kind: "product", product, invoice_id: null, name, email,
          amount_cents: PRODUCTS[product].cents, currency: CURRENCY, lang, status: "created", livemode: keyLive() === true,
          stripe_session_id: null, stripe_session_url: null, stripe_payment_intent: null, created_at: nowIso(),
        };
        await db.insertPayment(p);
        const itemName = lang === "ko" ? `한솔회계법인 · ${PRODUCTS[product].ko}` : `Hansol CPA · ${PRODUCTS[product].en}`;
        const checkoutUrl = await createCheckout(p, itemName, [["product", product]]);
        return json({ ok: true, url: checkoutUrl }, 200, origin);
      }

      // /invoice-checkout
      if (await limited(req, "pay_invoice_checkout", LIMITS.invoiceCheckout, CEILINGS.invoiceCheckout)) {
        return json({ ok: false, error: "rate_limited" }, 429, origin);
      }
      const inv = await findInvoice();
      if (!inv) return json({ ok: false, error: "not_found" }, 404, origin);
      if (inv.status !== "open") return json({ ok: false, error: inv.status }, 409, origin);
      if (await db.invoiceHasProcessing(inv.id)) return json({ ok: false, error: "processing" }, 409, origin);
      // An invoice has ONE open payment attempt at a time, enforced by the database (unique index), so two tabs, two
      // clicks or two simultaneous requests can never get two payable Stripe pages. A new attempt starts only after
      // Stripe confirms the previous page can no longer be paid.
      // Everything Stripe is asked for comes from the attempt row (its language, its creation time), never from the
      // request in hand: a retry of the same attempt, even from the page in the other language, sends identical parameters.
      const start = async (p: PaymentRow): Promise<Response> => {
        const itemName = (p.lang === "ko" ? "한솔회계법인 · 청구서: " : "Hansol CPA · Invoice: ") + inv.description;
        const checkoutUrl = await createCheckout(p, itemName, [["invoice_id", inv.id]]);
        // The invoice may have been voided or paid while Stripe was making the page: then it must not stay payable.
        const fresh = await db.getInvoice(inv.id);
        if (!fresh || fresh.status !== "open") {
          const made = await db.getPayment(p.id);
          const st = made?.stripe_session_id ? await closeSession(made.stripe_session_id).catch(() => "open" as const) : "expired";
          if (st === "expired") await db.updatePayment(p.id, ["created"], { status: "expired" });
          return json({ ok: false, error: fresh?.status ?? "not_found" }, 409, origin);
        }
        return json({ ok: true, url: checkoutUrl }, 200, origin);
      };
      /** Hands out an existing page's address only if the invoice is still open at this moment. */
      const give = async (url: string): Promise<Response> => {
        const fresh = await db.getInvoice(inv.id);
        return fresh && fresh.status === "open" ? json({ ok: true, url }, 200, origin) : json({ ok: false, error: fresh?.status ?? "not_found" }, 409, origin);
      };
      // An attempt is written off ("expired") only after Stripe confirmed that no page of it can be paid: its page
      // was expired or had expired, or (for an attempt with no page on record) Stripe was asked and shows no open
      // session made for it. A page's address is only returned after claimPaymentSession recorded it on an attempt
      // that is still open, and that cannot succeed on a written-off attempt.
      for (let round = 0; round < 5; round++) { // more than one round only when an earlier attempt had to be closed first
        const rows = await db.invoiceLiveRows(inv.id);
        // A payment already arrived for this invoice and the invoice still says open: its settlement is in progress
        // (the webhook finishes it, on Stripe's redelivery if need be). No other page may be made meanwhile.
        if (rows.some((r) => r.status === "paid")) return json({ ok: false, error: "processing" }, 409, origin);
        if (rows.some((r) => r.status === "processing")) return json({ ok: false, error: "processing" }, 409, origin);
        // Oldest first: rows left by the function that ran before this rule existed are closed one by one.
        const cur = rows.filter((r) => r.status === "created").sort((x, y) => x.created_at.localeCompare(y.created_at))[0] ?? null;
        if (!cur) {
          const id = crypto.randomUUID();
          const r = await db.reserveInvoiceAttempt(id, inv.id, lang, nowIso());
          if (r === "exists") continue; // another request reserved the invoice first: use its attempt
          if (r !== "reserved") return json({ ok: false, error: r }, 409, origin); // processing, paid, void or not_found
          const p = await db.getPayment(id);
          if (!p) throw new Error("reserved attempt not found");
          return start(p);
        }
        const age = deps.now() - Date.parse(cur.created_at);
        const open = rows.filter((r) => r.status === "created").length;
        if (cur.stripe_session_url?.startsWith(CHECKOUT_PREFIX) && age < REUSE_WINDOW_MS && open === 1) return give(cur.stripe_session_url);
        if (!cur.stripe_session_id) {
          // Reserved, but its Stripe page is not on record yet: another request is creating it, or one died half-way.
          if (age < RETRY_CREATE_MS) {
            for (let waited = 0; waited < ATTEMPT_WAIT_MS; waited += ATTEMPT_POLL_MS) {
              await sleep(ATTEMPT_POLL_MS);
              const again = await db.getPayment(cur.id);
              if (again?.stripe_session_url?.startsWith(CHECKOUT_PREFIX)) return give(again.stripe_session_url);
              if (!again || again.status !== "created") break;
            }
            const again = await db.getPayment(cur.id);
            if (!again || again.status !== "created") continue;
            if (again.stripe_session_id) continue; // recorded meanwhile: look again
            // Looked at again here, after the wait: past this point no create request is sent for the attempt.
            if (deps.now() - Date.parse(again.created_at) >= RESEND_UNTIL_MS) return json({ ok: false, error: "busy" }, 409, origin);
            try {
              // Same attempt, same idempotency key, same parameters: Stripe returns the one session, never a second.
              return await start(again);
            } catch (e) {
              // Stripe says this key was first used with other parameters: the attempt was made by the version of this
              // function that ran before (it sent a different expiry time), so it cannot be asked for again. It waits
              // until the retry window is over and is then closed like any attempt without a page (below).
              if (!isKeyMismatch(e)) throw e;
              return json({ ok: false, error: "busy" }, 409, origin);
            }
          }
          // The retry window is over and there is still no page on record. Stripe is asked whether one was made
          // after all (its answer may have been lost); if so it is expired before the attempt is closed.
          const end = await closeAttemptWithoutSession(cur);
          if (end === "complete") return json({ ok: false, error: "processing" }, 409, origin);
          if (end === "busy") return json({ ok: false, error: "busy" }, 409, origin);
          continue;
        }
        // It has a page (older than the reuse window, or one of several left from before): the page must be dead at
        // Stripe before another one is made.
        const st = await closeSession(cur.stripe_session_id);
        if (st === "complete") return json({ ok: false, error: "processing" }, 409, origin); // paid just now; the webhook records it
        if (st !== "expired") return json({ ok: false, error: "busy" }, 409, origin);
        await db.updatePayment(cur.id, ["created"], { status: "expired" });
      }
      return json({ ok: false, error: "busy" }, 409, origin);
    }

    return json({ ok: false, error: "not_found" }, 404, origin);
  }

  return async (req: Request) => {
    try {
      return await route(req);
    } catch (e) {
      console.error("pay: unhandled error", e instanceof Error ? e.message : "error");
      return json({ ok: false, error: "server" }, 500, req.headers.get("origin"));
    }
  };
}
