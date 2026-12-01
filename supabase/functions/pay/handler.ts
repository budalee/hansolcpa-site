// deno-lint-ignore-file no-explicit-any no-control-regex -- Stripe event objects are untyped JSON; clean() is copied from intake
// Hansol CPA online payments: Stripe Checkout for fixed-price items and for invoices the firm issues.
// No Stripe SDK: the Stripe REST API is called with fetch. Card details are only ever entered on Stripe's
// hosted page; this code never sees them. Amounts are integer cents and come only from prices.ts (fixed
// items) or from the stored invoice, never from the browser.
// index.ts wires this handler to Supabase and Deno.serve; the tests import this module directly.
import { CURRENCY, isProduct, type ProductCode, PRODUCTS } from "./prices.ts";

export const STRIPE_VERSION = "2025-03-31.basil"; // pin; the webhook endpoint in Stripe must use the same version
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
  /** Rows in pay_request_log of this kind since `sinceIso`; ipHash null counts all IPs. */
  countRequests(ipHash: string | null, kind: string, sinceIso: string): Promise<number>;
  logRequest(ipHash: string, kind: string): Promise<void>;
  insertPayment(p: PaymentRow): Promise<void>;
  setPaymentSession(id: string, sessionId: string, sessionUrl: string): Promise<void>;
  getPayment(id: string): Promise<PaymentRow | null>;
  getPaymentBySession(sessionId: string): Promise<PaymentRow | null>;
  getPaymentByIntent(paymentIntent: string): Promise<PaymentRow | null>;
  /** Conditional update: changes the row only if its status is in `from`. True if a row changed. */
  updatePayment(id: string, from: PayStatus[], patch: Partial<PaymentRow>): Promise<boolean>;
  invoiceHasProcessing(invoiceId: string): Promise<boolean>;
  /** Newest "created" payment for the invoice with a session id and url, created at or after sinceIso. */
  findReusableSession(invoiceId: string, sinceIso: string): Promise<PaymentRow | null>;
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
 * Client IP for rate limiting. RE-CHECK THIS AGAINST THE DEPLOYED GATEWAY: only headers set by the proxy in
 * front of the function can be trusted. The first X-Forwarded-For value is whatever the client sent, so it is
 * never used; proxies append the address they saw, which makes the last value the one added by our gateway.
 */
export function clientIp(req: Request): string {
  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const xff = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff.at(-1) ?? "unknown";
}

async function ipHash(req: Request): Promise<string> {
  return hex((await sha256(clientIp(req) + "|hansol")).slice(0, 12));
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

  async function limited(req: Request, kind: string, max: number): Promise<boolean> {
    const h = await ipHash(req);
    const n = await db.countRequests(h, kind, new Date(deps.now() - 3600_000).toISOString());
    await db.logRequest(h, kind);
    return n >= max;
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
      throw new Error("stripe_request_failed");
    }
    return JSON.parse(text);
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
      ["expires_at", String(Math.floor(deps.now() / 1000) + SESSION_TTL_S)],
      ["adaptive_pricing[enabled]", "false"], // keep the amount in USD; no conversion to the payer's currency
    ];
    const s = await stripePost("/checkout/sessions", params, `hansol-checkout-${p.id}`);
    if (typeof s?.id !== "string" || typeof s?.url !== "string" || !s.url.startsWith(CHECKOUT_PREFIX)) {
      console.error("pay: unexpected checkout session response");
      throw new Error("stripe_bad_response");
    }
    await db.setPaymentSession(p.id, s.id, s.url);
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
      await db.updatePayment(p.id, ["created", "processing"], { status: "mismatch", stripe_payment_intent: intent });
      const now = await db.getPayment(p.id);
      console.error("pay: amount mismatch", p.id);
      if (now?.status === "mismatch") {
        await alertOwner("Payment amount mismatch — check Stripe", [
          `Checkout session ${s.id} was paid, but the amount does not match what was stored.`,
          `Expected ${p.amount_cents} ${p.currency}; Stripe reported ${amount} ${currency}.`,
          `Client: ${p.name} (${p.email}). The payment is marked "mismatch"${p.invoice_id ? " and the invoice was left open" : ""}.`,
          "Review the payment in the Stripe dashboard and refund or reconcile it by hand.",
        ], `hansol-mismatch-${p.id}`, isLive(p.livemode));
      }
      return;
    }
    if (p.status !== "paid") {
      const changed = await db.updatePayment(p.id, ["created", "processing"], { status: "paid", stripe_payment_intent: intent });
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
    const payAgain = inv && inv.status === "open" ? `${siteUrl()}/?pay=${inv.token}#pay` : null;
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
          await db.updatePayment(p.id, ["created"], {
            status: "processing",
            stripe_payment_intent: typeof obj.payment_intent === "string" ? obj.payment_intent : null,
          });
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
    const since = new Date(deps.now() - 3600_000).toISOString();
    if ((await db.countRequests(h, "pay_admin_fail", since)) >= LIMITS.adminFailPerIp) return "limited";
    const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (given && safeEqual(await sha256(given), await sha256(expected))) return "ok";
    await db.logRequest(h, "pay_admin_fail");
    await maybeAlertAdminFailures(since);
    return "denied";
  }

  async function maybeAlertAdminFailures(sinceIso: string) {
    const total = await db.countRequests(null, "pay_admin_fail", sinceIso);
    if (total < LIMITS.adminFailAlert) return;
    const hour = Math.floor(deps.now() / 3600_000);
    const hourStart = new Date(hour * 3600_000).toISOString();
    if ((await db.countRequests(null, "pay_admin_alert", hourStart)) > 0) return; // already alerted this clock hour
    await db.logRequest("all", "pay_admin_alert");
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
        const pay_url = `${siteUrl()}/?pay=${token}#pay`;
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
        if (await db.updateInvoice(id, ["open"], { status: "void" })) {
          const notExpired = await expireOtherSessions(id, null);
          // Sessions that could not be expired can still be paid until Stripe expires them (at most 35 minutes);
          // such a payment only alerts the owner. null = the open sessions could not even be listed.
          return json(notExpired === 0 ? { ok: true, status: "void" } : { ok: true, status: "void", open_sessions_not_expired: notExpired }, 200, null);
        }
        const inv = await db.getInvoice(id);
        if (!inv) return json({ ok: false, error: "not_found" }, 404, null);
        return json({ ok: false, error: "not_open", status: inv.status }, 409, null);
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
        if (await limited(req, "pay_invoice", LIMITS.invoice)) return json({ ok: false, error: "rate_limited" }, 429, origin);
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
        if (await limited(req, "pay_checkout", LIMITS.checkout)) return json({ ok: false, error: "rate_limited" }, 429, origin);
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
      if (await limited(req, "pay_invoice_checkout", LIMITS.invoiceCheckout)) {
        return json({ ok: false, error: "rate_limited" }, 429, origin);
      }
      const inv = await findInvoice();
      if (!inv) return json({ ok: false, error: "not_found" }, 404, origin);
      if (inv.status !== "open") return json({ ok: false, error: inv.status }, 409, origin);
      if (await db.invoiceHasProcessing(inv.id)) return json({ ok: false, error: "processing" }, 409, origin);
      // A recent unfinished session for this invoice is reused, so two tabs or two clicks cannot pay twice.
      const reuse = await db.findReusableSession(inv.id, new Date(deps.now() - REUSE_WINDOW_MS).toISOString());
      if (reuse?.stripe_session_url?.startsWith(CHECKOUT_PREFIX)) return json({ ok: true, url: reuse.stripe_session_url }, 200, origin);
      const p: PaymentRow = {
        id: crypto.randomUUID(), kind: "invoice", product: null, invoice_id: inv.id, name: inv.client_name,
        email: inv.client_email, amount_cents: inv.amount_cents, currency: inv.currency, lang, status: "created",
        livemode: inv.livemode, stripe_session_id: null, stripe_session_url: null, stripe_payment_intent: null, created_at: nowIso(),
      };
      await db.insertPayment(p);
      const itemName = (lang === "ko" ? "한솔회계법인 · 청구서: " : "Hansol CPA · Invoice: ") + inv.description;
      const checkoutUrl = await createCheckout(p, itemName, [["invoice_id", inv.id]]);
      return json({ ok: true, url: checkoutUrl }, 200, origin);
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
