// Run: deno test supabase/functions/pay/pay_test.ts
// Everything is faked: no network, no Stripe, no Supabase, no Resend.
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import {
  clientIp,
  createHandler,
  type EventState,
  type InvoiceRow,
  money,
  type PaymentRow,
  type Store,
  STRIPE_VERSION,
} from "./handler.ts";
import { PRODUCTS } from "./prices.ts";

const BASE = "https://example.supabase.co/functions/v1/pay";
const ORIGIN = "https://hansolcpa.com";
const WH_SECRET = "whsec_unit_test_only";
const ADMIN = "admin-token-for-tests-only-0123456789"; // 37 characters
const NOW = 1_800_000_000_000; // fixed clock (ms)
const OWNER = "owner@example.com";

// ---------- fakes ----------
class MemStore implements Store {
  log: { id: number; ipHash: string; kind: string; at: string }[] = [];
  payments = new Map<string, PaymentRow>();
  invoices = new Map<string, InvoiceRow>();
  events = new Map<string, { type: string; processed: boolean }>();
  constructor(private nowIso: () => string) {}
  countRequests(ipHash: string | null, kind: string, sinceIso: string) {
    return Promise.resolve(this.log.filter((r) => (ipHash === null || r.ipHash === ipHash) && r.kind === kind && r.at >= sinceIso).length);
  }
  private seq = 0;
  // Same rule as the database function: count and record in one step; nothing recorded when refused.
  rateHit(ipHash: string, kind: string, max: number, windowSeconds: number, globalMax: number | null) {
    const since = new Date(Date.parse(this.nowIso()) - windowSeconds * 1000).toISOString();
    const rows = this.log.filter((r) => r.kind === kind && r.at >= since);
    if (globalMax !== null && rows.length >= globalMax) return Promise.resolve(-1);
    if (rows.filter((r) => r.ipHash === ipHash).length >= max) return Promise.resolve(0);
    const id = ++this.seq;
    this.log.push({ id, ipHash, kind, at: this.nowIso() });
    return Promise.resolve(id);
  }
  rateRelease(id: number) {
    this.log = this.log.filter((r) => r.id !== id);
    return Promise.resolve();
  }
  insertPayment(p: PaymentRow) {
    this.payments.set(p.id, { ...p });
    return Promise.resolve();
  }
  setPaymentSession(id: string, sessionId: string, url: string) {
    const p = this.payments.get(id);
    if (p && !p.stripe_session_id) Object.assign(p, { stripe_session_id: sessionId, stripe_session_url: url || null });
    return Promise.resolve();
  }
  // Each is one conditional update, like the database: on a given row exactly one of the two can succeed.
  claimPaymentSession(id: string, sessionId: string, url: string) {
    const p = this.payments.get(id);
    if (!p || p.status !== "created" || p.stripe_session_id) return Promise.resolve(false);
    Object.assign(p, { stripe_session_id: sessionId, stripe_session_url: url || null });
    return Promise.resolve(true);
  }
  writeOffAttempt(id: string) {
    const p = this.payments.get(id);
    if (!p || p.status !== "created" || p.stripe_session_id) return Promise.resolve(false);
    p.status = "expired";
    return Promise.resolve(true);
  }
  getPayment(id: string) {
    return Promise.resolve(this.payments.has(id) ? { ...this.payments.get(id)! } : null);
  }
  getPaymentBySession(s: string) {
    const p = [...this.payments.values()].find((x) => x.stripe_session_id === s);
    return Promise.resolve(p ? { ...p } : null);
  }
  getPaymentByIntent(pi: string) {
    const p = [...this.payments.values()].find((x) => x.stripe_payment_intent === pi);
    return Promise.resolve(p ? { ...p } : null);
  }
  updatePayment(id: string, from: PaymentRow["status"][], patch: Partial<PaymentRow>) {
    const p = this.payments.get(id);
    if (!p || !from.includes(p.status)) return Promise.resolve(false);
    Object.assign(p, patch);
    return Promise.resolve(true);
  }
  invoiceHasProcessing(invoiceId: string) {
    return Promise.resolve([...this.payments.values()].some((p) => p.invoice_id === invoiceId && p.status === "processing"));
  }
  private open = (p: PaymentRow, invoiceId: string) => p.kind === "invoice" && p.invoice_id === invoiceId && (p.status === "created" || p.status === "processing");
  invoiceLiveRows(invoiceId: string) {
    return Promise.resolve([...this.payments.values()].filter((p) => this.open(p, invoiceId) || (p.kind === "invoice" && p.invoice_id === invoiceId && p.status === "paid")).map((p) => ({ ...p })));
  }
  // The next three mirror the database functions, which lock the invoice row: each is one indivisible step here
  // too (no await inside), so the tests exercise the same rules.
  reserveInvoiceAttempt(id: string, invoiceId: string, lang: "en" | "ko", createdAtIso: string) {
    const inv = this.invoices.get(invoiceId);
    if (!inv) return Promise.resolve("not_found");
    if (inv.status !== "open") return Promise.resolve(inv.status as string);
    const rows = [...this.payments.values()].filter((p) => p.kind === "invoice" && p.invoice_id === invoiceId);
    if (rows.some((p) => p.status === "paid")) return Promise.resolve("processing");
    if (rows.some((p) => p.status === "created" || p.status === "processing")) return Promise.resolve("exists");
    this.payments.set(id, {
      id, kind: "invoice", product: null, invoice_id: invoiceId, name: inv.client_name, email: inv.client_email, amount_cents: inv.amount_cents,
      currency: inv.currency, lang, status: "created", livemode: inv.livemode, stripe_session_id: null, stripe_session_url: null,
      stripe_payment_intent: null, created_at: createdAtIso,
    });
    return Promise.resolve("reserved");
  }
  voidInvoice(id: string) {
    const inv = this.invoices.get(id);
    if (!inv) return Promise.resolve("not_found");
    if (inv.status !== "open") return Promise.resolve(inv.status as string);
    if ([...this.payments.values()].some((p) => p.kind === "invoice" && p.invoice_id === id && p.status === "paid")) return Promise.resolve("payment_received");
    if ([...this.payments.values()].some((p) => p.kind === "invoice" && p.invoice_id === id && p.status === "processing")) return Promise.resolve("payment_processing");
    inv.status = "void";
    return Promise.resolve("voided");
  }
  markPaymentProcessing(id: string, intent: string | null) {
    const p = this.payments.get(id);
    if (!p || p.status !== "created") return Promise.resolve(false);
    Object.assign(p, { status: "processing", stripe_payment_intent: intent });
    return Promise.resolve(true);
  }
  markPaymentPaid(id: string, intent: string | null) {
    const p = this.payments.get(id);
    if (!p || !["created", "processing", "expired"].includes(p.status)) return Promise.resolve(false);
    Object.assign(p, { status: "paid", stripe_payment_intent: intent });
    return Promise.resolve(true);
  }
  openSessionsForInvoice(invoiceId: string) {
    return Promise.resolve(
      [...this.payments.values()].filter((p) => p.invoice_id === invoiceId && p.status === "created" && p.stripe_session_id).map((p) => ({ ...p })),
    );
  }
  insertInvoice(inv: InvoiceRow) {
    this.invoices.set(inv.id, { ...inv });
    return Promise.resolve();
  }
  getInvoice(id: string) {
    return Promise.resolve(this.invoices.has(id) ? { ...this.invoices.get(id)! } : null);
  }
  getInvoiceByToken(token: string) {
    const i = [...this.invoices.values()].find((x) => x.token === token);
    return Promise.resolve(i ? { ...i } : null);
  }
  updateInvoice(id: string, from: InvoiceRow["status"][], patch: Partial<InvoiceRow>) {
    const i = this.invoices.get(id);
    if (!i || !from.includes(i.status)) return Promise.resolve(false);
    Object.assign(i, patch);
    return Promise.resolve(true);
  }
  recordEvent(id: string, type: string): Promise<EventState> {
    const e = this.events.get(id);
    if (!e) {
      this.events.set(id, { type, processed: false });
      return Promise.resolve("new");
    }
    return Promise.resolve(e.processed ? "processed" : "pending");
  }
  markEventProcessed(id: string) {
    const e = this.events.get(id);
    if (e) e.processed = true;
    return Promise.resolve();
  }
}

type Call = { url: string; headers: Record<string, string>; body: string };
type Mail = { to: string[]; subject: string; html: string; key: string };

function setup(envOverrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    STRIPE_SECRET_KEY: "sk_test_unit_test_only",
    STRIPE_WEBHOOK_SECRET: WH_SECRET,
    ADMIN_TOKEN: ADMIN,
    RESEND_API_KEY: "re_unit_test_only",
    OWNER_EMAIL: OWNER,
    MAIL_FROM: "Hansol CPA <info@example.com>",
    ...envOverrides,
  };
  let clock = NOW;
  const db = new MemStore(() => new Date(clock).toISOString());
  const stripe: Call[] = [];
  const expired: string[] = [];
  const emailCalls: Call[] = [];
  const emails: Mail[] = []; // delivered, deduplicated by Idempotency-Key the way Resend does
  const o = { sessionN: 0, emailFails: false, stripe: "ok" as "ok" | "hang" | "hangbody" | "error" | "badurl", expireFails: false, getFails: false, listFails: false };
  /** client_reference_id of each session the pretend Stripe made (what its list endpoint is searched by). */
  const refs = new Map<string, string>();
  /** What the pretend Stripe knows: each session's state, and which session an idempotency key made. */
  const sessions = new Map<string, "open" | "expired" | "complete">();
  const byKey = new Map<string, { id: string; body: string }>();
  // Resend idempotency state: the first payload accepted per Idempotency-Key.
  const mailKeys = new Map<string, string>();
  const fakeFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = String(init?.body ?? "");
    if (url.startsWith("https://api.stripe.com/")) {
      stripe.push({ url, headers, body });
      const m = url.match(/\/checkout\/sessions\/([^/]+)\/expire$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        expired.push(id);
        // Like Stripe: only an open session can be expired.
        if (o.expireFails || sessions.get(id) !== "open") return Promise.resolve(new Response('{"error":{"type":"invalid_request_error"}}', { status: 400 }));
        sessions.set(id, "expired");
        return Promise.resolve(new Response(JSON.stringify({ id, status: "expired" })));
      }
      if ((init?.method ?? "GET") === "GET" && /\/checkout\/sessions\?/.test(url)) {
        // Like Stripe's list: sessions created in the asked interval (the tests use one clock, so all of them).
        const qs = new URL(url).searchParams;
        if (o.listFails || !qs.get("created[gte]") || !qs.get("created[lte]")) return Promise.resolve(new Response('{"error":{"type":"api_error"}}', { status: 500 }));
        const data = [...sessions.entries()].map(([id, status]) => ({ id, status, client_reference_id: refs.get(id) ?? null }));
        return Promise.resolve(new Response(JSON.stringify({ object: "list", has_more: false, data })));
      }
      const g = (init?.method ?? "GET") === "GET" ? url.match(/\/checkout\/sessions\/([^/?]+)$/) : null;
      if (g) {
        const id = decodeURIComponent(g[1]);
        if (o.getFails || !sessions.has(id)) return Promise.resolve(new Response('{"error":{"type":"api_error"}}', { status: 500 }));
        return Promise.resolve(new Response(JSON.stringify({ id, status: sessions.get(id) })));
      }
      if (o.stripe === "hangbody") { // headers arrive at once, the body never finishes until aborted
        const body = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"id":"cs_slow",'));
            init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      }
      if (o.stripe === "hang") {
        return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      }
      if (o.stripe === "error") {
        return Promise.resolve(
          new Response(JSON.stringify({
            error: { type: "card_error", code: "x_code", message: "short message", raw_customer_secret: "SECRET_DETAIL_SHOULD_NOT_BE_LOGGED" },
          }), { status: 400 }),
        );
      }
      const host = o.stripe === "badurl" ? "https://evil.example/" : "https://checkout.stripe.com/c/pay/";
      // Like Stripe: the same idempotency key returns the same session, and refuses different parameters.
      const idem = headers["idempotency-key"] ?? "";
      const seen = byKey.get(idem);
      if (seen) {
        if (seen.body !== body) return Promise.resolve(new Response('{"error":{"type":"idempotency_error"}}', { status: 400 }));
        return Promise.resolve(new Response(JSON.stringify({ id: seen.id, url: `${host}${seen.id}` })));
      }
      o.sessionN++;
      const id = `cs_test_${o.sessionN}`;
      sessions.set(id, "open");
      refs.set(id, new URLSearchParams(body).get("client_reference_id") ?? "");
      if (idem) byKey.set(idem, { id, body });
      return Promise.resolve(new Response(JSON.stringify({ id, url: `${host}${id}` })));
    }
    if (url.startsWith("https://api.resend.com/")) {
      emailCalls.push({ url, headers, body });
      if (o.emailFails) return Promise.reject(new Error("network down"));
      const key = headers["idempotency-key"];
      // Like the real API: a reused idempotency key with a DIFFERENT payload is a conflict
      // (HTTP 409); the same payload is silently deduplicated. (https://resend.com/changelog/idempotency-keys)
      const seen = mailKeys.get(key);
      if (seen !== undefined) {
        if (seen !== body) return Promise.resolve(new Response('{"error":"idempotency_conflict"}', { status: 409 }));
        return Promise.resolve(new Response("{}"));
      }
      mailKeys.set(key, body);
      emails.push({ ...JSON.parse(body), key });
      return Promise.resolve(new Response("{}"));
    }
    return Promise.reject(new Error("unexpected fetch " + url));
  };
  const handler = createHandler({
    fetch: fakeFetch as typeof fetch, db, env: (k) => env[k], now: () => clock, timeoutMs: 50,
    sleep: (ms) => { clock += ms; return Promise.resolve(); }, // waiting moves the pretend clock, instantly
  });
  return {
    db, env, stripe, expired, emails, emailCalls, handler, o, sessions, handlerFetch: fakeFetch,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
    failEmails: () => (o.emailFails = true),
  };
}
type H = ReturnType<typeof setup>;

const req = (path: string, init: RequestInit & { json?: unknown } = {}) => {
  const headers = new Headers(init.headers);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", "203.0.113.7");
  return new Request(BASE + path, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
};
const post = (path: string, json: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
  req(path, { method: "POST", json, headers });
const admin = (path: string, json: unknown, token = ADMIN, ip = "198.51.100.1") =>
  req(path, { method: "POST", json, headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": ip } });
const lookup = (h: H, token: string) => h.handler(post("/invoice", { token }));

async function sign(payload: string, t: number, secret = WH_SECRET) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}
let evN = 0;
async function webhook(
  h: H,
  type: string,
  object: unknown,
  opts: { id?: string; t?: number; secret?: string; sig?: string; livemode?: boolean } = {},
) {
  const payload = JSON.stringify({ id: opts.id ?? `evt_${++evN}`, type, livemode: opts.livemode ?? false, data: { object } });
  const t = opts.t ?? Math.floor(h.now() / 1000);
  const v1 = opts.sig ?? await sign(payload, t, opts.secret);
  return h.handler(req("/webhook", { method: "POST", body: payload, headers: { "stripe-signature": `t=${t},v1=${v1}` } }));
}

async function checkoutProduct(h: H, product = "REVIEW") {
  const r = await h.handler(post("/checkout", { product, name: "Jane Client", email: "jane@example.com", lang: "en" }));
  assertEquals(r.status, 200);
  return [...h.db.payments.values()].at(-1)!;
}
async function makeInvoice(h: H, amount_cents = 125000) {
  const r = await h.handler(
    admin("/admin/invoice", { client_name: "Min Park", client_email: "min@example.com", description: "2025 tax return", amount_cents, lang: "ko", send_email: false }),
  );
  assertEquals(r.status, 200);
  return await r.json() as { id: string; token: string; pay_url: string };
}
async function invoiceCheckout(h: H, token: string) {
  const r = await h.handler(post("/invoice-checkout", { token, lang: "en" }));
  return { status: r.status, body: await r.json() };
}
const session = (p: PaymentRow, extra: Record<string, unknown> = {}) => ({
  id: p.stripe_session_id,
  client_reference_id: p.id,
  payment_status: "paid",
  amount_total: p.amount_cents,
  currency: "usd",
  payment_intent: `pi_${p.id.slice(0, 8)}`,
  ...extra,
});
async function captureErrors(fn: () => Promise<unknown>): Promise<string> {
  const orig = console.error;
  const lines: string[] = [];
  console.error = (...a: unknown[]) => lines.push(a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" "));
  try {
    await fn();
  } finally {
    console.error = orig;
  }
  return lines.join("\n");
}

// ---------- /config ----------
Deno.test("config: disabled when Stripe keys are missing", async () => {
  for (const env of [{ STRIPE_SECRET_KEY: undefined }, { STRIPE_WEBHOOK_SECRET: undefined }, { STRIPE_SECRET_KEY: "", STRIPE_WEBHOOK_SECRET: "" }]) {
    const h = setup(env);
    assertEquals((await (await h.handler(req("/config"))).json()).enabled, false);
  }
});
Deno.test("config: enabled in test mode, never returns key material", async () => {
  const h = setup();
  const r = await h.handler(req("/config", { headers: { origin: ORIGIN } }));
  const text = await r.text();
  assertEquals(JSON.parse(text), { enabled: true, mode: "test" });
  assertFalse(text.includes("sk_") || text.includes("whsec"));
  assertEquals(r.headers.get("access-control-allow-origin"), ORIGIN);
});
Deno.test("config: live mode", async () => {
  const h = setup({ STRIPE_SECRET_KEY: "sk_live_unit_test_only" });
  assertEquals(await (await h.handler(req("/config"))).json(), { enabled: true, mode: "live" });
});

// ---------- /checkout ----------
Deno.test("checkout: rejects unknown product, annual plans and bad input", async () => {
  const h = setup();
  for (const product of ["CORE", "WEALTH", "PRIVATE", "FREE", "", "__proto__", "toString"]) {
    const r = await h.handler(post("/checkout", { product, name: "Jane Client", email: "jane@example.com" }));
    assertEquals(r.status, 400, product);
    assertEquals((await r.json()).error, "product");
  }
  const bad = await h.handler(post("/checkout", { product: "REVIEW", name: "Jane Client", email: "not-an-email" }));
  assertEquals([bad.status, (await bad.json()).error], [400, "email"]);
  const noName = await h.handler(post("/checkout", { product: "REVIEW", name: " ", email: "jane@example.com" }));
  assertEquals((await noName.json()).error, "name");
  assertEquals(h.stripe.length, 0);
});
Deno.test("checkout: requires an allowed origin and enabled Stripe", async () => {
  const h = setup();
  const r = await h.handler(post("/checkout", { product: "REVIEW", name: "Jane", email: "jane@example.com" }, { origin: "https://evil.example" }));
  assertEquals(r.status, 403);
  const off = setup({ STRIPE_SECRET_KEY: undefined });
  const r2 = await off.handler(post("/checkout", { product: "REVIEW", name: "Jane", email: "jane@example.com" }));
  assertEquals(r2.status, 503);
  assertEquals(h.stripe.length + off.stripe.length, 0);
});
Deno.test("checkout: sends the server price, expires_at and test livemode; ignores a client amount", async () => {
  const h = setup();
  const r = await h.handler(post("/checkout", {
    product: "CALL45", name: "Jane Client", email: "Jane@Example.com", lang: "ko",
    amount: 1, amount_cents: 1, unit_amount: 1, price: 1, currency: "krw",
  }));
  assertEquals(r.status, 200);
  assertEquals(await r.json(), { ok: true, url: "https://checkout.stripe.com/c/pay/cs_test_1" });
  const c = h.stripe[0];
  assertEquals(c.url, "https://api.stripe.com/v1/checkout/sessions");
  assertEquals(c.headers["authorization"], "Bearer sk_test_unit_test_only");
  assertEquals(c.headers["stripe-version"], STRIPE_VERSION);
  assert(c.headers["idempotency-key"]?.length > 10);
  const f = new URLSearchParams(c.body);
  assertEquals(f.get("line_items[0][price_data][unit_amount]"), String(PRODUCTS.CALL45.cents));
  assertEquals(f.get("line_items[0][price_data][unit_amount]"), "18000");
  assertEquals(f.get("line_items[0][price_data][currency]"), "usd");
  assertEquals(f.get("mode"), "payment");
  assertEquals(f.get("customer_email"), "jane@example.com");
  assertEquals([f.get("metadata[kind]"), f.get("metadata[product]"), f.get("metadata[lang]"), f.get("locale")], ["product", "CALL45", "ko", "ko"]);
  assertEquals(f.get("success_url"), "https://hansolcpa.com/?paid=1&session_id={CHECKOUT_SESSION_ID}#paid");
  assertEquals(f.get("cancel_url"), "https://hansolcpa.com/?paid=0#pricing");
  assertEquals(f.get("expires_at"), String(NOW / 1000 + 35 * 60));
  assertFalse([...f.keys()].some((k) => k.startsWith("payment_method_types")));
  const p = [...h.db.payments.values()][0];
  assertEquals(f.get("client_reference_id"), p.id);
  assertEquals(
    [p.status, p.amount_cents, p.stripe_session_id, p.stripe_session_url, p.livemode],
    ["created", 18000, "cs_test_1", "https://checkout.stripe.com/c/pay/cs_test_1", false],
  );
});
Deno.test("checkout: rate limited per IP", async () => {
  const h = setup();
  let last = 0;
  for (let i = 0; i < 11; i++) last = (await h.handler(post("/checkout", { product: "REVIEW", name: "Jane", email: "jane@example.com" }))).status;
  assertEquals(last, 429);
  assertEquals(h.stripe.length, 10);
});

// ---------- item 5: client IP ----------
Deno.test("clientIp reads ONE gateway header and nothing a caller can choose (audit H-03)", () => {
  const r = (h: Record<string, string>) => new Request(BASE, { headers: h });
  assertEquals(clientIp(r({ "cf-connecting-ip": "1.1.1.1", "x-real-ip": "2.2.2.2", "x-forwarded-for": "3.3.3.3" })), "1.1.1.1");
  assertEquals(clientIp(r({ "x-real-ip": "2.2.2.2", "x-forwarded-for": "3.3.3.3" })), "unknown");
  assertEquals(clientIp(r({ "x-forwarded-for": "6.6.6.6, 10.0.0.1 , 203.0.113.9" })), "unknown");
  assertEquals(clientIp(r({ "cf-connecting-ip": "2001:DB8::1" })), "2001:db8::1");
  assertEquals(clientIp(r({ "cf-connecting-ip": "1.1.1.1, 9.9.9.9" })), "unknown"); // not a single address
  assertEquals(clientIp(r({ "cf-connecting-ip": "x".repeat(500) })), "unknown");
  assertEquals(clientIp(r({ "fly-client-ip": "4.4.4.4" }), "fly-client-ip"), "4.4.4.4"); // PAY_IP_HEADER
  assertEquals(clientIp(r({})), "unknown");
});
Deno.test("rate limit cannot be dodged by sending X-Forwarded-For or X-Real-IP values", async () => {
  const h = setup();
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    const r = req("/checkout", {
      method: "POST",
      json: { product: "REVIEW", name: "Jane", email: "jane@example.com" },
      headers: { origin: ORIGIN, "x-forwarded-for": `9.9.9.${i}`, "x-real-ip": `8.8.8.${i}` },
    });
    statuses.push((await h.handler(r)).status);
  }
  assertEquals(statuses, [...Array(10).fill(200), 429, 429]);
  assertEquals(h.stripe.length, 10);
});
Deno.test("requests without the gateway header share ONE allowance", async () => {
  const h = setup();
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) {
    const r = new Request(BASE + "/checkout", {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": `9.9.9.${i}` },
      body: JSON.stringify({ product: "REVIEW", name: "Jane", email: "jane@example.com" }),
    });
    statuses.push((await h.handler(r)).status);
  }
  assertEquals(statuses, [...Array(10).fill(200), 429]);
});
Deno.test("simultaneous requests cannot exceed the limit; refused requests are not recorded (audit H-03)", async () => {
  const h = setup();
  const body = { product: "REVIEW", name: "Jane", email: "jane@example.com" };
  const rs = await Promise.all(Array.from({ length: 40 }, () => h.handler(post("/checkout", body))));
  assertEquals(rs.filter((r) => r.status === 200).length, 10);
  assertEquals(rs.filter((r) => r.status === 429).length, 30);
  assertEquals(h.stripe.length, 10);
  assertEquals(h.db.log.filter((r) => r.kind === "pay_checkout").length, 10); // the table does not grow with refusals
});
Deno.test("a ceiling across all addresses stops unlimited Stripe pages and alerts the owner once", async () => {
  const h = setup();
  const body = { product: "REVIEW", name: "Jane", email: "jane@example.com" };
  const from = (i: number) => post("/checkout", body, { origin: ORIGIN, "cf-connecting-ip": `198.51.${Math.floor(i / 250)}.${i % 250}` });
  for (let i = 0; i < 200; i++) assertEquals((await h.handler(from(i))).status, 200);
  assertEquals((await h.handler(from(200))).status, 429);
  assertEquals((await h.handler(from(201))).status, 429);
  assertEquals(h.stripe.length, 200);
  assertEquals(h.emails.filter((m) => m.subject.includes("hourly ceiling reached")).length, 1);
  h.advance(3600_000 + 1);
  assertEquals((await h.handler(from(202))).status, 200);
});
Deno.test("admin: simultaneous wrong tokens get at most 10 comparisons an hour; a correct token uses up no allowance", async () => {
  const h = setup();
  const good = { client_name: "Min Park", client_email: "min@example.com", description: "x invoice", amount_cents: 5000 };
  for (let i = 0; i < 25; i++) assertEquals((await h.handler(admin("/admin/invoice", good))).status, 200);
  assertEquals(h.db.log.filter((r) => r.kind === "pay_admin_fail").length, 0);
  const rs = await Promise.all(Array.from({ length: 40 }, () => h.handler(admin("/admin/invoice", {}, "wrong"))));
  assertEquals(rs.filter((r) => r.status === 401).length, 10);
  assertEquals(rs.filter((r) => r.status === 429).length, 30);
  assertEquals(h.db.log.filter((r) => r.kind === "pay_admin_fail").length, 10);
});

// ---------- item 10: timeouts, logging, redirect target ----------
Deno.test("Stripe calls time out; logs carry only error type/code/message; non-Stripe URLs are refused", async () => {
  const h = setup();
  h.o.stripe = "hang";
  const t0 = Date.now();
  const hung = await h.handler(post("/checkout", { product: "REVIEW", name: "Jane", email: "jane@example.com" }));
  assertEquals(hung.status, 500);
  assert(Date.now() - t0 < 2000);
  h.o.stripe = "error";
  const logs = await captureErrors(async () => {
    const r = await h.handler(post("/checkout", { product: "REVIEW", name: "Jane", email: "jane@example.com" }));
    assertEquals(await r.json(), { ok: false, error: "server" });
  });
  assert(logs.includes("card_error") && logs.includes("short message"));
  assertFalse(logs.includes("SECRET_DETAIL_SHOULD_NOT_BE_LOGGED"));
  h.o.stripe = "badurl";
  assertEquals((await h.handler(post("/checkout", { product: "REVIEW", name: "Jane", email: "jane@example.com" }))).status, 500);
});
Deno.test("without RESEND_API_KEY the log says only 'email not sent'", async () => {
  const h = setup({ RESEND_API_KEY: undefined });
  const p = await checkoutProduct(h, "CALL20");
  const logs = await captureErrors(async () => assertEquals((await webhook(h, "checkout.session.completed", session(p))).status, 200));
  assert(logs.includes("email not sent"));
  for (const leak of ["Jane", "jane@example.com", "$90", "90.00"]) assertFalse(logs.includes(leak), leak);
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
});

// ---------- /webhook ----------
Deno.test("webhook: rejects a bad signature, a missing header and a stale timestamp", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { secret: "whsec_wrong" })).status, 400);
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { sig: "00" })).status, 400);
  assertEquals((await h.handler(req("/webhook", { method: "POST", body: "{}" }))).status, 400);
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { t: Math.floor(NOW / 1000) - 301 })).status, 400);
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { t: Math.floor(NOW / 1000) + 301 })).status, 400);
  assertEquals(h.db.payments.get(p.id)!.status, "created");
  assertEquals(h.db.events.size, 0);
});
Deno.test("webhook: bodies over 256 KB are refused by Content-Length and by actual size", async () => {
  const h = setup();
  const declared = await h.handler(
    req("/webhook", { method: "POST", body: "{}", headers: { "content-length": String(300 * 1024), "stripe-signature": "t=1,v1=00" } }),
  );
  assertEquals(declared.status, 413);
  const big = new TextEncoder().encode("x".repeat(257 * 1024));
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(big);
      c.close();
    },
  });
  const actual = await h.handler(new Request(BASE + "/webhook", { method: "POST", body: stream, headers: { "stripe-signature": "t=1,v1=00" } }));
  assertEquals(actual.status, 413);
});
Deno.test("webhook: valid signature marks paid once; test mode sends the client copy to the owner only", async () => {
  const h = setup();
  const p = await checkoutProduct(h, "CALL20");
  const r = await webhook(h, "checkout.session.completed", session(p), { t: Math.floor(NOW / 1000) - 299 });
  assertEquals(r.status, 200);
  const row = h.db.payments.get(p.id)!;
  assertEquals(row.status, "paid");
  assert(row.stripe_payment_intent?.startsWith("pi_"));
  assertEquals(h.emails.length, 2);
  for (const m of h.emails) {
    assertEquals(m.to, [OWNER]); // never the client address in test mode
    assert(m.subject.startsWith("[TEST] "), m.subject);
  }
  const clientCopy = h.emails.find((m) => m.subject.includes("Hansol CPA: payment received"))!;
  assert(clientCopy.html.includes("We will email you to confirm a call time."));
  assert(clientCopy.html.includes("instead of the client (jane@example.com)"));
  assert(h.db.events.get(`evt_${evN}`)!.processed);
});
Deno.test("webhook: live key and live event email the real client without [TEST]", async () => {
  const h = setup({ STRIPE_SECRET_KEY: "sk_live_unit_test_only" });
  const p = await checkoutProduct(h);
  assertEquals(p.livemode, true);
  await webhook(h, "checkout.session.completed", session(p), { livemode: true });
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
  const client = h.emails.find((m) => m.to[0] === "jane@example.com")!;
  assertEquals(client.subject, "Hansol CPA: payment received");
  const owner = h.emails.find((m) => m.to[0] === OWNER)!;
  assertFalse(owner.subject.includes("[TEST]"));
});
Deno.test("webhook: accepts a header with several v1 signatures (secret rotation)", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  const payload = JSON.stringify({ id: "evt_rot", type: "checkout.session.completed", livemode: false, data: { object: session(p) } });
  const t = Math.floor(NOW / 1000);
  const good = await sign(payload, t);
  const r = await h.handler(
    req("/webhook", { method: "POST", body: payload, headers: { "stripe-signature": `t=${t},v1=${"ab".repeat(32)},v0=zzz,v1=${good}` } }),
  );
  assertEquals(r.status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
});
Deno.test("webhook: a processed duplicate is a no-op", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { id: "evt_dup" })).status, 200);
  h.db.payments.get(p.id)!.status = "created"; // even if state were reset, a replay of a processed event must not re-run
  const again = await webhook(h, "checkout.session.completed", session(p), { id: "evt_dup" });
  assertEquals([again.status, (await again.json()).duplicate], [200, true]);
  assertEquals(h.db.payments.get(p.id)!.status, "created");
  assertEquals(h.emailCalls.length, 2);
});
Deno.test("webhook: concurrent duplicate deliveries do not double-send", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  const rs = await Promise.all([1, 2, 3].map(() => webhook(h, "checkout.session.completed", session(p), { id: "evt_conc" })));
  for (const r of rs) assertEquals(r.status, 200);
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
  assertEquals(new Set(h.emailCalls.map((c) => c.headers["idempotency-key"])).size, 2);
  assertEquals(h.emails.length, 2);
  assertFalse(h.emails.some((m) => m.subject.includes("not open")));
});

// ---------- item 1: re-runnable markPaid ----------
Deno.test("webhook: DB error after the payment is marked paid, then Stripe's retry finishes the invoice and emails", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  const orig = h.db.updateInvoice.bind(h.db);
  h.db.updateInvoice = () => Promise.reject(new Error("db down"));
  const first = await webhook(h, "checkout.session.completed", session(p), { id: "evt_retry" });
  assertEquals([first.status, await first.json()], [500, { ok: false, error: "server" }]);
  assertEquals(h.db.payments.get(p.id)!.status, "paid"); // the failure happened after this step
  assertEquals(h.db.invoices.get(inv.id)!.status, "open");
  assertFalse(h.db.events.get("evt_retry")!.processed);
  assertEquals(h.emails.length, 0);

  h.db.updateInvoice = orig;
  const retry = await webhook(h, "checkout.session.completed", session(p), { id: "evt_retry" });
  assertEquals(retry.status, 200);
  const row = h.db.invoices.get(inv.id)!;
  assertEquals([row.status, row.stripe_session_id], ["paid", p.stripe_session_id]);
  assertEquals(h.emails.length, 2);
  assert(h.db.events.get("evt_retry")!.processed);
  assertFalse(h.emails.some((m) => m.subject.includes("not open")));
  assertEquals((await invoiceCheckout(h, inv.token)).status, 409); // no second payment possible
});
Deno.test("webhook: failure after the invoice was settled but before emails; redelivery sends them once", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  h.failEmails();
  await webhook(h, "checkout.session.completed", session(p), { id: "evt_mail" });
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
  h.o.emailFails = false;
  h.db.events.get("evt_mail")!.processed = false; // as if the isolate died before marking it processed
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { id: "evt_mail" })).status, 200);
  assertEquals(h.emails.length, 2);
  assertFalse(h.emails.some((m) => m.subject.includes("not open")));
});
Deno.test("webhook: isolate died right after the event row was inserted; redelivery is handled, not skipped", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  h.db.events.set("evt_died", { type: "checkout.session.completed", processed: false });
  const r = await webhook(h, "checkout.session.completed", session(p), { id: "evt_died" });
  assertEquals(r.status, 200);
  assertFalse((await r.json()).duplicate);
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
  assert(h.db.events.get("evt_died")!.processed);
});

Deno.test("webhook: a second, different event for the same session does not email twice", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  await webhook(h, "checkout.session.completed", session(p));
  await webhook(h, "checkout.session.async_payment_succeeded", session(p));
  assertEquals(h.emails.length, 2);
});
Deno.test("webhook: amount mismatch marks mismatch, alerts owner, invoice stays open", async () => {
  const h = setup();
  const inv = await makeInvoice(h, 125000);
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
  const p = [...h.db.payments.values()][0];
  assertEquals(p.amount_cents, 125000);
  await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }));
  assertEquals(h.db.payments.get(p.id)!.status, "mismatch");
  assertEquals(h.db.invoices.get(inv.id)!.status, "open");
  assertEquals(h.emails.length, 1);
  assertEquals(h.emails[0].to, [OWNER]);
  assert(h.emails[0].subject.includes("mismatch"));
  const h2 = setup();
  const p2 = await checkoutProduct(h2);
  await webhook(h2, "checkout.session.completed", session(p2, { currency: "eur" }));
  assertEquals(h2.db.payments.get(p2.id)!.status, "mismatch");
});
Deno.test("webhook: amount mismatch on an expired attempt is flagged and alerted; the invoice stays open", async () => {
  const h = setup();
  const inv = await makeInvoice(h, 125000);
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
  const p = [...h.db.payments.values()][0];
  await webhook(h, "checkout.session.expired", session(p, { payment_status: "unpaid" }));
  assertEquals(h.db.payments.get(p.id)!.status, "expired");
  // Stripe completes the page anyway, with an amount that does not match: the row must not stay "expired".
  await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }));
  assertEquals(h.db.payments.get(p.id)!.status, "mismatch");
  assertEquals(h.db.invoices.get(inv.id)!.status, "open");
  assertEquals(h.emails.length, 1);
  assertEquals(h.emails[0].to, [OWNER]);
  assert(h.emails[0].subject.includes("mismatch"));
  // The alert states the open invoice as such, claims no payment-row state, and quotes the numbers.
  const mail = h.emails.find((m) => m.key === `hansol-mismatch-${p.id}`)!;
  assert(mail.html.includes("The invoice is open."));
  assert(mail.html.includes("does not match what was stored"));
  assert(!mail.html.includes('marked "mismatch"'));
  // A second event for the same session changes nothing and does not email twice: the row IS the
  // notification state, so the conditional update flips nothing and no send is even attempted -
  // the idempotency key is never reused (Resend 409s a reused key with a changed payload, and its
  // keys expire after 24h; neither hazard can arise when only the flip ever sends).
  const r2 = await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }));
  assertEquals(r2.status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "mismatch");
  assertEquals(h.emails.length, 1);
  assertEquals(h.emailCalls.filter((c) => c.headers["idempotency-key"] === `hansol-mismatch-${p.id}`).length, 1);
});
Deno.test("webhook: an expired attempt with the matching amount is still paid", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  await webhook(h, "checkout.session.expired", session(p, { payment_status: "unpaid" }));
  assertEquals(h.db.payments.get(p.id)!.status, "expired");
  await webhook(h, "checkout.session.completed", session(p));
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
});
Deno.test("webhook: a mismatch arriving after a later attempt paid the invoice does not claim the invoice is open", async () => {
  const h = setup();
  const inv = await makeInvoice(h, 125000);
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
  const p = [...h.db.payments.values()][0];
  await webhook(h, "checkout.session.expired", session(p, { payment_status: "unpaid" }));
  // The client checks out again and the new attempt pays before the old mismatched completion arrives.
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
  const p2 = [...h.db.payments.values()].at(-1)!;
  await webhook(h, "checkout.session.completed", session(p2));
  assertEquals([h.db.payments.get(p2.id)!.status, h.db.invoices.get(inv.id)!.status], ["paid", "paid"]);
  await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }));
  assertEquals(h.db.payments.get(p.id)!.status, "mismatch");
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
  assertEquals(h.emails.length, 3); // the two paid receipts plus the one mismatch alert
  const mail = h.emails.find((m) => m.key === `hansol-mismatch-${p.id}`)!;
  assert(mail.subject.includes("mismatch"));
  assert(mail.html.includes("The invoice is paid."));
  assert(!mail.html.includes("The invoice is open."));
});
Deno.test("webhook: the mismatch alert survives a refund that moved the row on; a retry sends nothing instead of reusing the key", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }));
  assertEquals(h.db.payments.get(p.id)!.status, "mismatch");
  assertEquals(h.emails.length, 1);
  // A full refund arrives and moves the row on; a concurrent one can land before the alert is sent
  // (the mismatch branch used to re-read the row and skip the alert in that window).
  await webhook(h, "charge.refunded", { id: "ch_1", payment_intent: session(p).payment_intent, refunded: true });
  assertEquals(h.db.payments.get(p.id)!.status, "refunded");
  assertEquals(h.emails.length, 1);
  // Stripe retries the completed event (new event id, same session). The row no longer moves, so the
  // gate holds: no second send is attempted, the idempotency key is never reused, and the owner
  // still has exactly the one mismatch email from when the row flipped.
  const r = await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }));
  assertEquals(r.status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "refunded");
  assertEquals(h.emails.length, 1);
  assertEquals(h.emailCalls.filter((c) => c.headers["idempotency-key"] === `hansol-mismatch-${p.id}`).length, 1);
});
Deno.test("webhook: a replayed mismatch event - even after the idempotency key expired - does not alert twice", async () => {
  const h = setup();
  const inv = await makeInvoice(h, 125000);
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
  const p = [...h.db.payments.values()][0];
  await webhook(h, "checkout.session.expired", session(p, { payment_status: "unpaid" }), { id: "evt_mm_expired" });
  const r = await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }), { id: "evt_mm_done" });
  assertEquals(r.status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "mismatch");
  assertEquals(h.emails.length, 1);
  // The interrupted-event case: the delivery was never marked processed (crash after the row flip),
  // and Stripe replays it days later - past the 24h key expiry. The replay re-processes, the gate
  // finds the row already mismatched, and nothing is sent again.
  h.db.events.get("evt_mm_done")!.processed = false;
  h.advance(25 * 3600_000);
  const r2 = await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }), { id: "evt_mm_done" });
  assertEquals(r2.status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "mismatch");
  assertEquals(h.emails.length, 1);
  assertEquals(h.emailCalls.filter((c) => c.headers["idempotency-key"] === `hansol-mismatch-${p.id}`).length, 1);
});
Deno.test("webhook: a mismatch event arriving after the invoice state changed sends no second, differently-worded alert", async () => {
  const h = setup();
  const inv = await makeInvoice(h, 125000);
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
  const p = [...h.db.payments.values()][0];
  await webhook(h, "checkout.session.expired", session(p, { payment_status: "unpaid" }));
  assertEquals((await webhook(h, "checkout.session.completed", session(p, { amount_total: 100 }))).status, 200);
  const mail = h.emails.find((m) => m.key === `hansol-mismatch-${p.id}`)!;
  assert(mail.html.includes("The invoice is open."));
  // A later attempt pays the invoice, so any resend under the same idempotency key would carry a
  // DIFFERENT payload than the first alert - the 409 conflict the review flagged.
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
  const p2 = [...h.db.payments.values()].at(-1)!;
  assertEquals((await webhook(h, "checkout.session.completed", session(p2))).status, 200);
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
  // The async variant of the FIRST session now arrives (distinct event id): the gate holds, so the
  // changed-payload conflict and the duplicate delivery are both impossible, not just collapsed.
  const r2 = await webhook(h, "checkout.session.async_payment_succeeded", session(p, { amount_total: 100 }));
  assertEquals(r2.status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "mismatch");
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
  assertEquals(h.emails.filter((m) => m.key === `hansol-mismatch-${p.id}`).length, 1);
  assertEquals(h.emailCalls.filter((c) => c.headers["idempotency-key"] === `hansol-mismatch-${p.id}`).length, 1);
});
Deno.test("webhook: invoice paid flow marks invoice paid and blocks a second checkout", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await h.handler(post("/invoice-checkout", { token: inv.token, lang: "ko" }));
  const p = [...h.db.payments.values()][0];
  const f = new URLSearchParams(h.stripe[0].body);
  assertEquals([f.get("metadata[kind]"), f.get("metadata[invoice_id]"), f.get("line_items[0][price_data][unit_amount]")], ["invoice", inv.id, "125000"]);
  await webhook(h, "checkout.session.completed", session(p));
  const row = h.db.invoices.get(inv.id)!;
  assertEquals([row.status, row.stripe_session_id], ["paid", p.stripe_session_id]);
  assert(row.paid_at);
  assert(h.emails.some((m) => m.html.includes("결제 내역을 반영했습니다.")));
  const again = await invoiceCheckout(h, inv.token);
  assertEquals([again.status, again.body.error], [409, "paid"]);
});
Deno.test("webhook: bank debit pending, then async failure reopens the invoice", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  await webhook(h, "checkout.session.completed", session(p, { payment_status: "unpaid" }));
  assertEquals(h.db.payments.get(p.id)!.status, "processing");
  assertEquals((await (await lookup(h, inv.token)).json()).invoice.status, "processing");
  const blocked = await invoiceCheckout(h, inv.token);
  assertEquals([blocked.status, blocked.body.error], [409, "processing"]);
  assertEquals(h.emails.length, 0);
  await webhook(h, "checkout.session.async_payment_failed", session(p, { payment_status: "unpaid" }));
  assertEquals(h.db.payments.get(p.id)!.status, "failed");
  assertEquals(h.db.invoices.get(inv.id)!.status, "open");
  assertEquals((await (await lookup(h, inv.token)).json()).invoice.status, "open");
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
});
Deno.test("webhook: async success marks paid; expired keeps invoice open; refund matched by payment intent", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  await webhook(h, "checkout.session.completed", session(p, { payment_status: "unpaid" }));
  await webhook(h, "checkout.session.async_payment_succeeded", session(p));
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
  await webhook(h, "charge.refunded", { id: "ch_1", payment_intent: session(p).payment_intent, refunded: true, amount_refunded: 14900 });
  assertEquals(h.db.payments.get(p.id)!.status, "refunded");
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p2 = [...h.db.payments.values()].at(-1)!;
  await webhook(h, "checkout.session.expired", session(p2, { payment_status: "unpaid" }));
  assertEquals(h.db.payments.get(p2.id)!.status, "expired");
  assertEquals(h.db.invoices.get(inv.id)!.status, "open");
});
Deno.test("webhook: unhandled event types and unknown sessions return 2xx; email failure does not fail it", async () => {
  const h = setup();
  assertEquals((await webhook(h, "customer.created", { id: "cus_1" })).status, 200);
  assertEquals((await webhook(h, "checkout.session.completed", { id: "cs_unknown", payment_status: "paid" })).status, 200);
  h.failEmails();
  const p = await checkoutProduct(h);
  assertEquals((await webhook(h, "checkout.session.completed", session(p))).status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
});

// ---------- item 6: double payment of one invoice ----------
Deno.test("invoice checkout reuses a session younger than 30 minutes, then creates a new one", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const a = await invoiceCheckout(h, inv.token);
  h.advance(29 * 60_000);
  const b = await invoiceCheckout(h, inv.token);
  assertEquals(b.body.url, a.body.url);
  assertEquals(h.stripe.length, 1);
  h.advance(2 * 60_000);
  const c = await invoiceCheckout(h, inv.token);
  assert(c.body.url !== a.body.url);
  // The old page was expired at Stripe BEFORE the new one was made, and its row closed.
  assertEquals(h.stripe.map((x) => x.url.replace("https://api.stripe.com/v1", "")), ["/checkout/sessions", "/checkout/sessions/cs_test_1/expire", "/checkout/sessions"]);
  assertEquals([...h.db.payments.values()].map((p) => p.status), ["expired", "created"]);
  assertEquals(h.sessions.get("cs_test_1"), "expired");
});

// ---------- one open payment attempt per invoice (audit H-01) ----------
Deno.test("simultaneous invoice payments get the SAME Stripe page: one attempt, one session", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const [a, b, c] = await Promise.all([invoiceCheckout(h, inv.token), invoiceCheckout(h, inv.token), invoiceCheckout(h, inv.token)]);
  assertEquals([a.status, b.status, c.status], [200, 200, 200]);
  assertEquals(new Set([a.body.url, b.body.url, c.body.url]).size, 1);
  assertEquals(h.sessions.size, 1);
  assertEquals(h.db.payments.size, 1);
});
Deno.test("reserving an attempt: one open attempt per invoice, none while a payment is being settled, none unless open", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const at = new Date(h.now()).toISOString();
  const reserve = () => h.db.reserveInvoiceAttempt(crypto.randomUUID(), inv.id, "en", at);
  assertEquals(await reserve(), "reserved");
  const first = [...h.db.payments.values()][0];
  assertEquals([first.name, first.email, first.amount_cents, first.livemode], ["Min Park", "min@example.com", 125000, false]); // copied from the invoice
  assertEquals(await reserve(), "exists");
  await h.db.updatePayment(first.id, ["created"], { status: "processing" });
  assertEquals(await reserve(), "exists");
  await h.db.updatePayment(first.id, ["processing"], { status: "failed" });
  assertEquals(await reserve(), "reserved");
  const second = [...h.db.payments.values()][1];
  assertEquals(await h.db.markPaymentPaid(second.id, "pi_1"), true);
  assertEquals(await reserve(), "processing"); // paid, invoice not yet marked paid
  assertEquals(await h.db.voidInvoice(inv.id), "payment_received");
  await h.db.updateInvoice(inv.id, ["open"], { status: "paid" });
  assertEquals(await reserve(), "paid");
  assertEquals(await h.db.voidInvoice(inv.id), "paid");
  assertEquals(await h.db.reserveInvoiceAttempt(crypto.randomUUID(), crypto.randomUUID(), "en", at), "not_found");
});
Deno.test("an invoice whose payment has arrived cannot be voided; the redelivered event settles it and the client gets the receipt (review 2)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  // The webhook marked the payment paid, then failed before it could mark the invoice paid.
  const orig = h.db.updateInvoice.bind(h.db);
  h.db.updateInvoice = () => Promise.reject(new Error("db down"));
  await captureErrors(async () => assertEquals((await webhook(h, "checkout.session.completed", session(p))).status, 500));
  h.db.updateInvoice = orig;
  const v = await h.handler(admin("/admin/invoice/void", { id: inv.id }));
  assertEquals([v.status, await v.json()], [409, { ok: false, error: "payment_received", status: "open" }]);
  assertEquals(h.db.invoices.get(inv.id)!.status, "open");
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { id: "evt_again" })).status, 200);
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
  assertEquals(h.emails.filter((m) => m.to[0] === OWNER && /received|Payment/i.test(m.subject)).length >= 1, true);
  assertEquals(h.emails.some((m) => m.subject.includes("not open")), false);
});
Deno.test("an old page that cannot be confirmed dead at Stripe blocks a new one (no second payable page)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  h.advance(31 * 60_000);
  h.o.expireFails = true; // Stripe refuses to expire and still reports the page open
  await captureErrors(async () => assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "busy" } }));
  assertEquals(h.sessions.size, 1);
  assertEquals([...h.db.payments.values()].map((p) => p.status), ["created"]);
  h.o.getFails = true; // Stripe cannot be asked at all: the request fails, and still no second page
  await captureErrors(async () => assertEquals((await invoiceCheckout(h, inv.token)).status, 500));
  assertEquals(h.sessions.size, 1);
});
Deno.test("an old page that was just paid is not replaced; the late paid event is still recorded", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  h.advance(31 * 60_000);
  h.sessions.set(p.stripe_session_id!, "complete"); // the client paid; the webhook has not arrived yet
  await captureErrors(async () => assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "processing" } }));
  assertEquals(h.sessions.size, 1);
  assertEquals((await webhook(h, "checkout.session.completed", session(p))).status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
});
Deno.test("a paid event for an attempt already written off as expired is still recorded as paid", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  await h.db.updatePayment(p.id, ["created"], { status: "expired" });
  assertEquals((await webhook(h, "checkout.session.completed", session(p))).status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
});
Deno.test("an attempt whose Stripe call died is retried with the same key and gets the one session", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  h.o.stripe = "hang";
  await captureErrors(async () => assertEquals((await invoiceCheckout(h, inv.token)).status, 500));
  assertEquals(h.db.payments.size, 1);
  h.o.stripe = "ok";
  const a = await invoiceCheckout(h, inv.token);
  assertEquals(a.status, 200);
  const b = await invoiceCheckout(h, inv.token);
  assertEquals(b.body.url, a.body.url);
  assertEquals(h.db.payments.size, 1);
  assertEquals(h.sessions.size, 1);
  const creates = h.stripe.filter((x) => x.url.endsWith("/checkout/sessions"));
  assertEquals(new Set(creates.map((x) => x.headers["idempotency-key"])).size, 1);
  assertEquals(new Set(creates.map((x) => x.body)).size, 1); // identical parameters, including expires_at
});
Deno.test("an attempt that never got a page on record is closed after the retry window and a new attempt starts", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  h.o.stripe = "hang";
  await captureErrors(async () => assertEquals((await invoiceCheckout(h, inv.token)).status, 500));
  h.o.stripe = "ok";
  h.advance(5 * 60_000); // too late to ask Stripe again with identical parameters
  const r = await invoiceCheckout(h, inv.token);
  assertEquals(r.status, 200);
  assertEquals([...h.db.payments.values()].map((p) => [p.status, !!p.stripe_session_id]), [["expired", false], ["created", true]]);
  assertEquals(h.sessions.size, 1);
});
Deno.test("claiming a page and writing an attempt off exclude each other; a page made for a written-off attempt is closed, not handed out", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const at = new Date(h.now()).toISOString();
  const id = crypto.randomUUID();
  assertEquals(await h.db.reserveInvoiceAttempt(id, inv.id, "en", at), "reserved");
  assertEquals(await h.db.writeOffAttempt(id), true);
  assertEquals(await h.db.claimPaymentSession(id, "cs_x", "https://checkout.stripe.com/c/pay/cs_x"), false);
  const id2 = crypto.randomUUID();
  assertEquals(await h.db.reserveInvoiceAttempt(id2, inv.id, "en", at), "reserved");
  assertEquals(await h.db.claimPaymentSession(id2, "cs_y", "https://checkout.stripe.com/c/pay/cs_y"), true);
  assertEquals(await h.db.writeOffAttempt(id2), false);

  // A slow request: its attempt is written off while Stripe is still answering. Its page is closed and not returned.
  const h2 = setup();
  const inv2 = await makeInvoice(h2);
  const claim = h2.db.claimPaymentSession.bind(h2.db);
  h2.db.claimPaymentSession = async (pid: string, sid: string, url: string) => {
    await h2.db.writeOffAttempt(pid); // another request gave up on this attempt in the meantime
    return claim(pid, sid, url);
  };
  await captureErrors(async () => assertEquals((await invoiceCheckout(h2, inv2.token)).status, 500));
  assertEquals(h2.sessions.get("cs_test_1"), "expired");
  assertEquals([...h2.db.payments.values()].map((p) => [p.status, p.stripe_session_id]), [["expired", null]]);
  h2.db.claimPaymentSession = claim;
  assertEquals((await invoiceCheckout(h2, inv2.token)).status, 200); // the next request simply makes a new attempt
  assertEquals([...h2.sessions.values()], ["expired", "open"]);
});
Deno.test("a page Stripe made but whose answer was lost is found at Stripe and expired before a new page is made (final check 1)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const id = crypto.randomUUID();
  assertEquals(await h.db.reserveInvoiceAttempt(id, inv.id, "en", new Date(h.now()).toISOString()), "reserved");
  // Stripe made page A for the attempt; the function never learned its id.
  await h.handlerFetch("https://api.stripe.com/v1/checkout/sessions", { method: "POST", headers: { "Idempotency-Key": "lost-answer" }, body: `mode=payment&client_reference_id=${id}` });
  assertEquals([...h.sessions.values()], ["open"]);
  h.advance(5 * 60_000);
  const r = await invoiceCheckout(h, inv.token);
  assertEquals(r.status, 200);
  assert(r.body.url.endsWith("cs_test_2"));
  assertEquals([...h.sessions.entries()], [["cs_test_1", "expired"], ["cs_test_2", "open"]]); // A is dead: one payable page
  assertEquals([...h.db.payments.values()].map((p) => [p.status, p.stripe_session_id]), [["expired", null], ["created", "cs_test_2"]]);
  const calls = h.stripe.map((x) => `${x.url.includes("?") ? "LIST" : x.url.replace("https://api.stripe.com/v1", "")}`);
  assert(calls.indexOf("LIST") < calls.lastIndexOf("/checkout/sessions")); // Stripe was asked before the new page was made
});
Deno.test("that lost page was already paid on: no new page, the session is recorded and the webhook settles it", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const id = crypto.randomUUID();
  assertEquals(await h.db.reserveInvoiceAttempt(id, inv.id, "en", new Date(h.now()).toISOString()), "reserved");
  await h.handlerFetch("https://api.stripe.com/v1/checkout/sessions", { method: "POST", headers: { "Idempotency-Key": "lost-answer" }, body: `mode=payment&client_reference_id=${id}` });
  h.sessions.set("cs_test_1", "complete");
  h.advance(5 * 60_000);
  await captureErrors(async () => assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "processing" } }));
  assertEquals([h.db.payments.get(id)!.status, h.db.payments.get(id)!.stripe_session_id], ["created", "cs_test_1"]);
  assertEquals(h.sessions.size, 1);
});
Deno.test("no create request is sent for an attempt in its last minute before Stripe is asked about it (re-check 1)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const id = crypto.randomUUID();
  assertEquals(await h.db.reserveInvoiceAttempt(id, inv.id, "en", new Date(h.now()).toISOString()), "reserved");
  h.advance(3 * 60_000 - 2000); // the wait inside the request (4 s) carries it past the 3-minute mark
  assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "busy" } });
  assertEquals(h.stripe.length, 0); // nothing was sent to Stripe
  h.advance(30_000);                // 3.5 minutes: still the quiet minute
  assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "busy" } });
  assertEquals(h.stripe.filter((x) => !x.url.includes("?")).length, 0);
  h.advance(60_000);                // past 4 minutes: Stripe is asked, shows no page, the attempt is replaced
  assertEquals((await invoiceCheckout(h, inv.token)).status, 200);
  assertEquals([...h.db.payments.values()].map((p) => p.status), ["expired", "created"]);
  assertEquals(h.sessions.size, 1);
});
Deno.test("if Stripe cannot be asked about an attempt without a page, nothing is closed and no page is made", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const id = crypto.randomUUID();
  assertEquals(await h.db.reserveInvoiceAttempt(id, inv.id, "en", new Date(h.now()).toISOString()), "reserved");
  h.advance(5 * 60_000);
  h.o.listFails = true;
  await captureErrors(async () => assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "busy" } }));
  assertEquals(h.db.payments.get(id)!.status, "created");
  assertEquals(h.sessions.size, 0);
});
Deno.test("an attempt left by the previous version (Stripe refuses the re-sent request) waits, then its page is expired and a new one made (review 4)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  // The previous version reserved the row and sent Stripe a request with other parameters; the answer was lost.
  const id = crypto.randomUUID();
  assertEquals(await h.db.reserveInvoiceAttempt(id, inv.id, "en", new Date(h.now()).toISOString()), "reserved");
  await h.handlerFetch("https://api.stripe.com/v1/checkout/sessions", { method: "POST", headers: { "Idempotency-Key": `hansol-checkout-${id}` }, body: `mode=payment&older=version&client_reference_id=${id}` });
  await captureErrors(async () => assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "busy" } }));
  assertEquals([h.db.payments.get(id)!.status, [...h.sessions.values()].join()], ["created", "open"]); // nothing closed yet, no second page
  h.advance(5 * 60_000);
  const x = await invoiceCheckout(h, inv.token);
  assertEquals(x.status, 200);
  assert(x.body.url.endsWith("cs_test_2"));
  assertEquals([...h.sessions.entries()], [["cs_test_1", "expired"], ["cs_test_2", "open"]]);
});
Deno.test("rows left by the old function (two open attempts) are closed one by one, after asking Stripe, before a new page is made (review 1)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const base: PaymentRow = { id: "", kind: "invoice", product: null, invoice_id: inv.id, name: "Min Park", email: "min@example.com", amount_cents: 125000, currency: "usd",
    lang: "en", status: "created", livemode: false, stripe_session_id: null, stripe_session_url: null, stripe_payment_intent: null, created_at: "" };
  const ago = (min: number) => new Date(h.now() - min * 60_000).toISOString();
  h.db.payments.set("old1", { ...base, id: "old1", created_at: ago(50) });                                                    // timed out, no page
  h.db.payments.set("old2", { ...base, id: "old2", created_at: ago(20), stripe_session_id: "cs_old2", stripe_session_url: "https://checkout.stripe.com/c/pay/cs_old2" });
  h.sessions.set("cs_old2", "open");
  h.db.payments.set("old3", { ...base, id: "old3", created_at: ago(10), stripe_session_id: "cs_old3", stripe_session_url: "https://checkout.stripe.com/c/pay/cs_old3" });
  h.sessions.set("cs_old3", "open");
  const r = await invoiceCheckout(h, inv.token);
  // The one without a page is closed; the older of the two pages is expired at Stripe; the newest page is the one
  // open attempt left and is reused. No new page is made, and exactly one page can be paid.
  assertEquals([r.status, r.body.url], [200, "https://checkout.stripe.com/c/pay/cs_old3"]);
  assertEquals([h.sessions.get("cs_old2"), h.sessions.get("cs_old3")], ["expired", "open"]);
  assertEquals([...h.db.payments.values()].map((p) => p.status), ["expired", "expired", "created"]);
  assertEquals(h.stripe.filter((x) => x.url.endsWith("/checkout/sessions")).length, 0);
});
Deno.test("an invoice with a bank payment on its way cannot be voided (review 3)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  assertEquals((await webhook(h, "checkout.session.completed", session(p, { payment_status: "unpaid" }))).status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "processing");
  const v = await h.handler(admin("/admin/invoice/void", { id: inv.id }));
  assertEquals([v.status, await v.json()], [409, { ok: false, error: "payment_processing", status: "open" }]);
  // The debit clears: paid, with the normal receipt. (Had it failed, the invoice would be open and voidable.)
  assertEquals((await webhook(h, "checkout.session.async_payment_succeeded", session(p))).status, 200);
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
  const h2 = setup();
  const inv2 = await makeInvoice(h2);
  await invoiceCheckout(h2, inv2.token);
  const p2 = [...h2.db.payments.values()][0];
  await webhook(h2, "checkout.session.completed", session(p2, { payment_status: "unpaid" }));
  await webhook(h2, "checkout.session.async_payment_failed", session(p2));
  assertEquals(await (await h2.handler(admin("/admin/invoice/void", { id: inv2.id }))).json(), { ok: true, status: "void" });
});
Deno.test("an invoice voided while its Stripe page was being made does not leave a payable page", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const orig = h.db.claimPaymentSession.bind(h.db);
  h.db.claimPaymentSession = async (...a: Parameters<typeof orig>) => {
    const r = await orig(...a);
    await h.db.updateInvoice(inv.id, ["open"], { status: "void" });
    return r;
  };
  assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "void" } });
  assertEquals(h.sessions.get("cs_test_1"), "expired");
  assertEquals([...h.db.payments.values()].map((p) => p.status), ["expired"]);
});
Deno.test("a paid invoice whose settlement did not finish cannot get another Stripe page (review 1)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  // The webhook marked the payment paid, then failed before it could mark the invoice paid.
  const orig = h.db.updateInvoice.bind(h.db);
  h.db.updateInvoice = () => Promise.reject(new Error("db down"));
  await captureErrors(async () => assertEquals((await webhook(h, "checkout.session.completed", session(p))).status, 500));
  assertEquals([h.db.payments.get(p.id)!.status, h.db.invoices.get(inv.id)!.status], ["paid", "open"]);
  assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "processing" } });
  assertEquals(h.sessions.size, 1);
  h.db.updateInvoice = orig; // Stripe redelivers; the invoice is settled
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { id: "evt_again" })).status, 200);
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
  assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "paid" } });
});
Deno.test("voiding while a Stripe page is being made: the void waits for it and closes it; nobody is given its address (review 1)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const attempt: PaymentRow = { id: crypto.randomUUID(), kind: "invoice", product: null, invoice_id: inv.id, name: "Min Park", email: "min@example.com",
    amount_cents: 125000, currency: "usd", lang: "en", status: "created", livemode: false, stripe_session_id: null, stripe_session_url: null,
    stripe_payment_intent: null, created_at: new Date(h.now()).toISOString() };
  assertEquals(await h.db.reserveInvoiceAttempt(attempt.id, inv.id, "en", attempt.created_at), "reserved");
  // No session shows up within the wait: the void says a page may still be open.
  const v1 = await h.handler(admin("/admin/invoice/void", { id: inv.id }));
  assertEquals(await v1.json(), { ok: true, status: "void", open_sessions_not_expired: 1 });

  // Second case: the session arrives while the void is waiting; the void closes it and reports a clean result.
  const h2 = setup();
  const inv2 = await makeInvoice(h2);
  const a2 = { ...attempt, id: crypto.randomUUID(), invoice_id: inv2.id, created_at: new Date(h2.now()).toISOString() };
  assertEquals(await h2.db.reserveInvoiceAttempt(a2.id, inv2.id, "en", a2.created_at), "reserved");
  const getP = h2.db.getPayment.bind(h2.db);
  let looks = 0;
  h2.db.getPayment = async (id: string) => {
    if (id === a2.id && ++looks === 3) { h2.sessions.set("cs_test_mid", "open"); await h2.db.setPaymentSession(a2.id, "cs_test_mid", "https://checkout.stripe.com/c/pay/cs_test_mid"); }
    return getP(id);
  };
  const v2 = await h2.handler(admin("/admin/invoice/void", { id: inv2.id }));
  assertEquals(await v2.json(), { ok: true, status: "void" });
  assertEquals(h2.sessions.get("cs_test_mid"), "expired");
  assertEquals(h2.db.payments.get(a2.id)!.status, "expired");
});
Deno.test("an existing page's address is not handed out if the invoice was voided a moment ago (review 1)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  // The request passes its first "is it open" look, then the invoice is voided before the address is returned.
  const byToken = h.db.getInvoiceByToken.bind(h.db);
  h.db.getInvoiceByToken = async (tok: string) => {
    const row = await byToken(tok);
    await h.db.updateInvoice(inv.id, ["open"], { status: "void" });
    return row;
  };
  assertEquals(await invoiceCheckout(h, inv.token), { status: 409, body: { ok: false, error: "void" } });
});
Deno.test("a retry of the same attempt from the page in the other language sends Stripe identical parameters (review 4)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  h.o.stripe = "hang";
  await captureErrors(async () => assertEquals((await h.handler(post("/invoice-checkout", { token: inv.token, lang: "en" }))).status, 500));
  h.o.stripe = "ok";
  assertEquals((await h.handler(post("/invoice-checkout", { token: inv.token, lang: "ko" }))).status, 200);
  const creates = h.stripe.filter((x) => x.url.endsWith("/checkout/sessions"));
  assertEquals(creates.length, 2);
  assertEquals(creates[0].body, creates[1].body);
  assertEquals(h.sessions.size, 1);
});
Deno.test("paying an invoice closes any other open session left for it (failures do not fail the webhook)", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const first = [...h.db.payments.values()][0];
  // A leftover open row from before the one-attempt rule (the rule itself no longer lets one be made).
  h.db.payments.set("old", { ...first, id: "old", stripe_session_id: "cs_test_old", stripe_session_url: "https://checkout.stripe.com/c/pay/cs_test_old" });
  h.o.expireFails = true;
  const r = await captureErrors(() => webhook(h, "checkout.session.completed", session(first)));
  void r;
  assertEquals(h.expired, ["cs_test_old"]);
  assertEquals(h.db.invoices.get(inv.id)!.status, "paid");
});
Deno.test("voiding an invoice expires its open sessions", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  assertEquals((await h.handler(admin("/admin/invoice/void", { id: inv.id }))).status, 200);
  assertEquals(h.expired, [p.stripe_session_id]);
});
Deno.test("a payment for an invoice that is no longer open alerts the owner and sends the client nothing", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  await h.handler(admin("/admin/invoice/void", { id: inv.id }));
  await webhook(h, "checkout.session.completed", session(p));
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
  assertEquals(h.db.invoices.get(inv.id)!.status, "void");
  assertEquals(h.emails.length, 1);
  assert(h.emails[0].subject.includes("not open"));
  assertFalse(h.emails.some((m) => m.subject.includes("payment received")));
});

// ---------- item 7: test and live kept apart ----------
Deno.test("events whose livemode differs from the key or the row are ignored with an owner alert", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  const r = await webhook(h, "checkout.session.completed", session(p), { livemode: true, id: "evt_live" });
  assertEquals(r.status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "created");
  assertEquals(h.emails.length, 1);
  assert(h.emails[0].subject.includes("mode mismatch"));
  // row created under a test key, key since switched to live, live event arrives
  h.env.STRIPE_SECRET_KEY = "sk_live_unit_test_only";
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { livemode: true, id: "evt_row" })).status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "created");
  assertEquals(h.emails.length, 2);
  // a test-mode event while a live key is set
  await webhook(h, "charge.refunded", { payment_intent: "pi_x", refunded: true }, { livemode: false, id: "evt_ref" });
  assertEquals(h.emails.length, 3);
});
Deno.test("an invoice from the other mode is not found for lookup or checkout", async () => {
  const h = setup();
  const inv = await makeInvoice(h); // created under the test key
  h.env.STRIPE_SECRET_KEY = "sk_live_unit_test_only";
  const r = await lookup(h, inv.token);
  assertEquals([r.status, await r.json()], [404, { ok: false, error: "not_found" }]);
  assertEquals((await invoiceCheckout(h, inv.token)).status, 404);
  h.env.STRIPE_SECRET_KEY = "sk_test_unit_test_only";
  assertEquals((await lookup(h, inv.token)).status, 200);
});

// ---------- admin ----------
Deno.test("admin: rejects missing and wrong tokens; disabled without ADMIN_TOKEN or with one under 32 characters", async () => {
  const h = setup();
  const body = { client_name: "Min Park", client_email: "min@example.com", description: "x invoice", amount_cents: 5000 };
  assertEquals((await h.handler(req("/admin/invoice", { method: "POST", json: body }))).status, 401);
  assertEquals((await h.handler(admin("/admin/invoice", body, "wrong"))).status, 401);
  assertEquals((await h.handler(admin("/admin/invoice", body, ADMIN + "x"))).status, 401);
  assertEquals((await h.handler(admin("/admin/invoice/void", { id: crypto.randomUUID() }, "wrong"))).status, 401);
  assertEquals(h.db.invoices.size, 0);
  const off = setup({ ADMIN_TOKEN: undefined });
  assertEquals((await off.handler(admin("/admin/invoice", body, ""))).status, 404);
  const short = "a".repeat(31);
  assertEquals((await setup({ ADMIN_TOKEN: short }).handler(admin("/admin/invoice", body, short))).status, 404);
  const ok32 = "b".repeat(32);
  assertEquals((await setup({ ADMIN_TOKEN: ok32 }).handler(admin("/admin/invoice", body, ok32))).status, 200);
});
Deno.test("admin: per-IP limit is checked before the token; a correct token is refused while limited", async () => {
  const h = setup();
  for (let i = 0; i < 10; i++) assertEquals((await h.handler(admin("/admin/invoice", {}, "wrong"))).status, 401);
  assertEquals((await h.handler(admin("/admin/invoice", {}, "wrong"))).status, 429);
  const good = { client_name: "Min Park", client_email: "min@example.com", description: "x invoice", amount_cents: 5000 };
  assertEquals((await h.handler(admin("/admin/invoice", good))).status, 429);
  assertEquals((await h.handler(admin("/admin/invoice", good, ADMIN, "198.51.100.2"))).status, 200); // other IP unaffected
  h.advance(3600_000 + 1);
  assertEquals((await h.handler(admin("/admin/invoice", good))).status, 200);
});
Deno.test("admin: 50+ failures across all IPs send ONE owner alert per hour and never lock the owner out", async () => {
  const h = setup();
  const good = { client_name: "Min Park", client_email: "min@example.com", description: "x invoice", amount_cents: 5000 };
  for (let ip = 0; ip < 5; ip++) for (let i = 0; i < 10; i++) await h.handler(admin("/admin/invoice", {}, "wrong", `192.0.2.${ip}`));
  const alerts = () => h.emails.filter((m) => m.subject.includes("failed admin attempts"));
  assertEquals(alerts().length, 1);
  assertEquals(alerts()[0].to, [OWNER]);
  for (let ip = 5; ip < 9; ip++) for (let i = 0; i < 10; i++) await h.handler(admin("/admin/invoice", {}, "wrong", `192.0.2.${ip}`));
  assertEquals(alerts().length, 1); // still one this hour
  const alertCalls = h.emailCalls.filter((c) => c.body.includes("failed admin attempts"));
  assertEquals(alertCalls.length, 1); // one send attempt, not one per failure
  assertEquals(alertCalls[0].headers["idempotency-key"], `hansol-admin-alert-${Math.floor(h.now() / 3600_000)}`);
  assertEquals((await h.handler(admin("/admin/invoice", good, ADMIN, "203.0.113.99"))).status, 200); // owner still gets in
  assertEquals((await h.handler(admin("/admin/invoice", good, ADMIN, "192.0.2.0"))).status, 429); // a limited address does not
  h.advance(3600_000);
  for (let i = 0; i < 50; i++) await h.handler(admin("/admin/invoice", {}, "wrong", `198.18.0.${i}`));
  assertEquals(alerts().length, 2); // next hour, next alert
});
Deno.test("admin: amount must be an integer between 100 and 5,000,000 cents", async () => {
  const h = setup();
  const base = { client_name: "Min Park", client_email: "min@example.com", description: "Tax return" };
  for (const amount_cents of [99, 0, -500, 5_000_001, 100.5, "1000", null, 1e20, NaN]) {
    const r = await h.handler(admin("/admin/invoice", { ...base, amount_cents }));
    assertEquals([r.status, (await r.json()).error], [400, "amount_cents"], String(amount_cents));
  }
  assertEquals((await h.handler(admin("/admin/invoice", { ...base, amount_cents: 100 }))).status, 200);
  assertEquals((await h.handler(admin("/admin/invoice", { ...base, amount_cents: 5_000_000 }))).status, 200);
  assertEquals((await h.handler(admin("/admin/invoice", { ...base, client_email: "bad", amount_cents: 500 }))).status, 400);
});
Deno.test("admin: invoice email goes to the owner as [TEST] in test mode, to the client in live mode; text is escaped", async () => {
  const body = { client_name: "Min <b>Park</b>", client_email: "min@example.com", description: "2025 return <script>", amount_cents: 280000, lang: "en", send_email: true };
  const h = setup();
  const j = await (await h.handler(admin("/admin/invoice", body))).json();
  assert(/^[A-Za-z0-9_-]{43}$/.test(j.token));
  assertEquals(j.pay_url, `https://hansolcpa.com/#pay=${j.token}`);
  assertEquals([j.emailed, j.livemode], [true, false]);
  const m = h.emails[0];
  assertEquals(m.to, [OWNER]);
  assert(m.subject.startsWith("[TEST] "));
  assert(m.html.includes("$2,800.00"));
  assert(m.html.includes("&lt;script&gt;") && !m.html.includes("<script>"));
  assert(!m.html.includes("<b>Park</b>"));
  assertFalse(JSON.stringify(m).includes(ADMIN));
  assertFalse(m.html.includes("bank"));
  const live = setup({ STRIPE_SECRET_KEY: "sk_live_unit_test_only" });
  await live.handler(admin("/admin/invoice", body));
  assertEquals(live.emails[0].to, ["min@example.com"]);
  assertFalse(live.emails[0].subject.includes("[TEST]"));
});
Deno.test("admin: void only while open", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  assertEquals(await (await h.handler(admin("/admin/invoice/void", { id: inv.id }))).json(), { ok: true, status: "void" });
  assertEquals((await h.handler(admin("/admin/invoice/void", { id: inv.id }))).status, 409);
  assertEquals((await h.handler(admin("/admin/invoice/void", { id: crypto.randomUUID() }))).status, 404);
  assertEquals((await (await lookup(h, inv.token)).json()).invoice.status, "void");
  assertEquals((await invoiceCheckout(h, inv.token)).status, 409);
});

// ---------- invoice lookup (POST) ----------
Deno.test("invoice lookup is a POST with the token in the body and returns only public fields", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  const j = await (await lookup(h, inv.token)).json();
  assertEquals(j, { ok: true, invoice: { description: "2025 tax return", amount_cents: 125000, currency: "usd", status: "open", first_name: "Min" } });
  const text = JSON.stringify(j);
  for (const hidden of ["min@example.com", "Park", inv.id, inv.token]) assertFalse(text.includes(hidden), hidden);
  for (const token of ["A".repeat(43), "<x>", ""]) {
    const x = await lookup(h, token);
    assertEquals([x.status, await x.json()], [404, { ok: false, error: "not_found" }]);
  }
  assertEquals((await h.handler(req(`/invoice?token=${inv.token}`))).status, 404); // GET is gone
  assertEquals((await h.handler(post("/invoice", { token: inv.token }, { origin: "https://evil.example" }))).status, 403);
});
Deno.test("invoice lookup is rate limited", async () => {
  const h = setup();
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await lookup(h, "x")).status;
  assertEquals(last, 429);
});

// ---------- misc ----------
Deno.test("money formats integer cents", () => {
  assertEquals(money(14900), "$149.00");
  assertEquals(money(5_000_000), "$50,000.00");
  assertEquals(money(105), "$1.05");
});
Deno.test("unknown route is 404, CORS preflight only allows the site origins", async () => {
  const h = setup();
  assertEquals((await h.handler(req("/nope"))).status, 404);
  const ok = await h.handler(req("/checkout", { method: "OPTIONS", headers: { origin: "https://www.hansolcpa.com" } }));
  assertEquals(ok.headers.get("access-control-allow-origin"), "https://www.hansolcpa.com");
  const bad = await h.handler(req("/checkout", { method: "OPTIONS", headers: { origin: "https://evil.example" } }));
  assertEquals(bad.headers.get("access-control-allow-origin"), null);
});

// ---------- third review ----------
Deno.test("mode detection fails closed: only sk_/rk_ live or test keys enable payments; whitespace is trimmed", async () => {
  for (const [key, enabled, mode] of [
    ["  sk_test_unit_test_only \n", true, "test"], ["rk_live_unit_test_only", true, "live"], ["sk_live_unit_test_only", true, "live"],
    ['"sk_live_unit_test_only"', false, null], ["pk_live_unit_test_only", false, null], ["sk_lve_typo", false, null],
    ["live", false, null], [undefined, false, null],
  ] as [string | undefined, boolean, string | null][]) {
    const h = setup({ STRIPE_SECRET_KEY: key });
    assertEquals(await (await h.handler(req("/config"))).json(), { enabled, mode }, String(key));
    const co = await h.handler(post("/checkout", { product: "REVIEW", name: "Jane", email: "jane@example.com" }));
    assertEquals(co.status, enabled ? 200 : 503, String(key));
    const r = await h.handler(admin("/admin/invoice", { client_name: "Min Park", client_email: "min@example.com", description: "x invoice", amount_cents: 5000, send_email: true }));
    if (enabled) assertEquals(r.status, 200);
    else {
      assertEquals([r.status, (await r.json()).error], [503, "payments_not_configured"], String(key));
      assertEquals(h.db.invoices.size, 0);
      assertEquals(h.emailCalls.length, 0);
    }
  }
});
Deno.test("with payments off, invoices are not found and invoice checkout refuses", async () => {
  const h = setup({ STRIPE_SECRET_KEY: "sk_live_unit_test_only" });
  const inv = await makeInvoice(h);
  h.env.STRIPE_SECRET_KEY = "pk_live_oops";
  assertEquals((await lookup(h, inv.token)).status, 404);
  assertEquals((await invoiceCheckout(h, inv.token)).status, 503);
});
Deno.test("webhook works with only STRIPE_WEBHOOK_SECRET, using the row's livemode", async () => {
  const h = setup({ STRIPE_SECRET_KEY: "sk_live_unit_test_only" });
  const p = await checkoutProduct(h);
  h.env.STRIPE_SECRET_KEY = undefined; // payments switched off after the checkout
  assertEquals((await webhook(h, "checkout.session.completed", session(p), { livemode: true })).status, 200);
  assertEquals(h.db.payments.get(p.id)!.status, "paid");
  assert(h.emails.some((m) => m.to[0] === "jane@example.com" && !m.subject.includes("[TEST]")));
  const h2 = setup();
  const p2 = await checkoutProduct(h2);
  h2.env.STRIPE_SECRET_KEY = undefined;
  await webhook(h2, "checkout.session.completed", session(p2), { livemode: false });
  assertEquals(h2.db.payments.get(p2.id)!.status, "paid");
  for (const m of h2.emails) assertEquals(m.to, [OWNER]); // a test row still never emails the client
  assertEquals((await webhook(h2, "checkout.session.completed", session(p2), { livemode: true, id: "evt_wrongmode" })).status, 200);
  assert(h2.emails.some((m) => m.subject.includes("mode mismatch")));
});
Deno.test("async_payment_failed alerts the owner and, in live mode, tells the client the invoice can be paid again", async () => {
  const h = setup({ STRIPE_SECRET_KEY: "sk_live_unit_test_only" });
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  const p = [...h.db.payments.values()][0];
  await webhook(h, "checkout.session.completed", session(p, { payment_status: "unpaid" }), { livemode: true });
  await webhook(h, "checkout.session.async_payment_failed", session(p, { payment_status: "unpaid" }), { livemode: true, id: "evt_fail" });
  const owner = h.emails.filter((m) => m.to[0] === OWNER);
  const client = h.emails.filter((m) => m.to[0] === "min@example.com");
  assertEquals(owner.length, 1);
  assert(owner[0].subject.startsWith("Bank payment failed: $1,250.00"));
  assertEquals(client.length, 1);
  assertEquals(client[0].subject, "Hansol CPA: your bank payment did not go through"); // page language was en
  assert(client[0].html.includes("The invoice is still open"));
  assert(client[0].html.includes(`/#pay=${inv.token}`));
  // redelivery does not send again
  h.db.events.get("evt_fail")!.processed = false;
  await webhook(h, "checkout.session.async_payment_failed", session(p, { payment_status: "unpaid" }), { livemode: true, id: "evt_fail" });
  assertEquals(h.emails.length, 2);
});
Deno.test("async_payment_failed in test mode sends the client copy to the owner only", async () => {
  const h = setup();
  const p = await checkoutProduct(h);
  await webhook(h, "checkout.session.completed", session(p, { payment_status: "unpaid" }));
  await webhook(h, "checkout.session.async_payment_failed", session(p, { payment_status: "unpaid" }));
  assertEquals(h.emails.length, 2);
  for (const m of h.emails) {
    assertEquals(m.to, [OWNER]);
    assert(m.subject.startsWith("[TEST] "));
  }
  assert(h.emails.some((m) => m.html.includes("You can try again at hansolcpa.com")));
});
Deno.test("checkout sessions turn off adaptive pricing so amounts stay in USD", async () => {
  const h = setup();
  await checkoutProduct(h);
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  for (const c of h.stripe) assertEquals(new URLSearchParams(c.body).get("adaptive_pricing[enabled]"), "false");
  assertEquals(h.stripe.length, 2);
});
Deno.test("void reports sessions that could not be expired", async () => {
  const h = setup();
  const inv = await makeInvoice(h);
  await invoiceCheckout(h, inv.token);
  h.o.expireFails = true;
  assertEquals(await (await h.handler(admin("/admin/invoice/void", { id: inv.id }))).json(), { ok: true, status: "void", open_sessions_not_expired: 1 });
  const inv2 = await makeInvoice(h);
  await invoiceCheckout(h, inv2.token);
  h.o.expireFails = false;
  assertEquals(await (await h.handler(admin("/admin/invoice/void", { id: inv2.id }))).json(), { ok: true, status: "void" });
});
Deno.test("the fetch timeout also covers a response body that never finishes", async () => {
  const h = setup();
  h.o.stripe = "hangbody";
  const t0 = Date.now();
  const r = await h.handler(post("/checkout", { product: "REVIEW", name: "Jane", email: "jane@example.com" }));
  assertEquals(r.status, 500);
  assert(Date.now() - t0 < 2000);
});
Deno.test("webhook without Content-Length stops reading after 256 KB, before any signature work", async () => {
  const h = setup();
  let pulled = 0;
  const endless = new ReadableStream({
    pull(c) {
      pulled++;
      c.enqueue(new Uint8Array(64 * 1024));
    },
  });
  const r = await h.handler(new Request(BASE + "/webhook", { method: "POST", body: endless, headers: { "stripe-signature": "t=1,v1=00" } }));
  assertEquals(r.status, 413);
  assert(pulled <= 6, `pulled ${pulled} chunks`);
  assertEquals(h.db.events.size, 0);
});
