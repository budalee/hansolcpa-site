// Supabase (service role) implementation of the payment store used by handler.ts.
// Kept in its own module so the tests can run against an in-memory store without loading supabase-js.
import { createClient } from "jsr:@supabase/supabase-js@2";
import type { EventState, InvoiceRow, PaymentRow, Store } from "./handler.ts";

export function supabaseStore(url: string, serviceKey: string): Store {
  const db = createClient(url, serviceKey, { auth: { persistSession: false } });
  const must = <T>(r: { data: T; error: unknown }, what: string): T => {
    if (r.error) throw new Error(`${what}: ${JSON.stringify(r.error)}`);
    return r.data;
  };
  const now = () => new Date().toISOString();

  return {
    // Own table, so payment traffic never counts against the intake form's limit in request_log.
    async countRequests(ipHash, kind, sinceIso) {
      let q = db.from("pay_request_log").select("id", { count: "exact", head: true }).eq("kind", kind).gte("created_at", sinceIso);
      if (ipHash !== null) q = q.eq("ip_hash", ipHash);
      const r = await q;
      if (r.error) throw new Error(`pay_request_log count: ${JSON.stringify(r.error)}`);
      return r.count ?? 0;
    },
    // One database function call: lock, count, insert. See the 20261204 migration.
    async rateHit(ipHash, kind, max, windowSeconds, globalMax) {
      const n = must(await db.rpc("pay_rate_hit", { p_ip_hash: ipHash, p_kind: kind, p_max: max, p_window_seconds: windowSeconds, p_global_max: globalMax }), "pay_rate_hit");
      return Number(n);
    },
    async rateRelease(id) {
      must(await db.from("pay_request_log").delete().eq("id", id), "pay_request_log release");
    },

    async insertPayment(p) {
      must(await db.from("pay_payments").insert(p), "pay_payments insert");
    },
    async setPaymentSession(id, sessionId, sessionUrl) {
      must(await db.from("pay_payments").update({ stripe_session_id: sessionId, stripe_session_url: sessionUrl || null, updated_at: now() })
        .eq("id", id).is("stripe_session_id", null), "pay_payments set session");
    },
    // The next two are each ONE conditional UPDATE, so on a given row exactly one of them can succeed.
    async claimPaymentSession(id, sessionId, sessionUrl) {
      const rows = must(await db.from("pay_payments").update({ stripe_session_id: sessionId, stripe_session_url: sessionUrl || null, updated_at: now() })
        .eq("id", id).eq("status", "created").is("stripe_session_id", null).select("id"), "pay_payments claim session") as { id: string }[];
      return rows.length > 0;
    },
    async writeOffAttempt(id) {
      const rows = must(await db.from("pay_payments").update({ status: "expired", updated_at: now() })
        .eq("id", id).eq("status", "created").is("stripe_session_id", null).select("id"), "pay_payments write off") as { id: string }[];
      return rows.length > 0;
    },
    async getPayment(id) {
      return must(await db.from("pay_payments").select("*").eq("id", id).maybeSingle(), "pay_payments get") as PaymentRow | null;
    },
    async getPaymentBySession(sessionId) {
      return must(await db.from("pay_payments").select("*").eq("stripe_session_id", sessionId).maybeSingle(),
        "pay_payments by session") as PaymentRow | null;
    },
    async getPaymentByIntent(pi) {
      const rows = must(await db.from("pay_payments").select("*").eq("stripe_payment_intent", pi).limit(1),
        "pay_payments by intent") as PaymentRow[];
      return rows[0] ?? null;
    },
    // Conditional update: only rows whose current status is in `from` change. Returns true if a row changed,
    // which is how "first transition to paid" is detected without a race.
    async updatePayment(id, from, patch) {
      const rows = must(await db.from("pay_payments").update({ ...patch, updated_at: now() })
        .eq("id", id).in("status", from).select("id"), "pay_payments update") as { id: string }[];
      return rows.length > 0;
    },
    async invoiceHasProcessing(invoiceId) {
      const r = await db.from("pay_payments").select("id", { count: "exact", head: true })
        .eq("invoice_id", invoiceId).eq("status", "processing");
      if (r.error) throw new Error(`pay_payments processing: ${JSON.stringify(r.error)}`);
      return (r.count ?? 0) > 0;
    },
    // The three calls below are database functions that lock the invoice row first (20261204 migration), so a
    // reservation, a void and "this payment is paid" cannot interleave.
    async reserveInvoiceAttempt(id, invoiceId, lang, createdAtIso) {
      return String(must(await db.rpc("pay_reserve_invoice_attempt", { p_id: id, p_invoice_id: invoiceId, p_lang: lang, p_created_at: createdAtIso }), "pay_reserve_invoice_attempt"));
    },
    async voidInvoice(id) {
      return String(must(await db.rpc("pay_void_invoice", { p_id: id }), "pay_void_invoice"));
    },
    async markPaymentProcessing(id, paymentIntent) {
      return must(await db.rpc("pay_mark_payment_processing", { p_id: id, p_intent: paymentIntent }), "pay_mark_payment_processing") === true;
    },
    async markPaymentPaid(id, paymentIntent) {
      return must(await db.rpc("pay_mark_payment_paid", { p_id: id, p_intent: paymentIntent }), "pay_mark_payment_paid") === true;
    },
    async invoiceLiveRows(invoiceId) {
      return must(await db.from("pay_payments").select("*").eq("invoice_id", invoiceId).eq("kind", "invoice")
        .in("status", ["created", "processing", "paid"]).order("created_at", { ascending: false }).limit(20), "pay_payments live rows") as PaymentRow[];
    },
    async openSessionsForInvoice(invoiceId) {
      return must(await db.from("pay_payments").select("*").eq("invoice_id", invoiceId).eq("status", "created")
        .not("stripe_session_id", "is", null), "pay_payments open sessions") as PaymentRow[];
    },

    async insertInvoice(inv) {
      must(await db.from("pay_invoices").insert(inv), "pay_invoices insert");
    },
    async getInvoice(id) {
      return must(await db.from("pay_invoices").select("*").eq("id", id).maybeSingle(), "pay_invoices get") as InvoiceRow | null;
    },
    async getInvoiceByToken(token) {
      return must(await db.from("pay_invoices").select("*").eq("token", token).maybeSingle(),
        "pay_invoices by token") as InvoiceRow | null;
    },
    async updateInvoice(id, from, patch) {
      const rows = must(await db.from("pay_invoices").update(patch).eq("id", id).in("status", from).select("id"),
        "pay_invoices update") as { id: string }[];
      return rows.length > 0;
    },

    async recordEvent(eventId, type): Promise<EventState> {
      const r = await db.from("pay_events").insert({ event_id: eventId, type });
      if (!r.error) return "new";
      if ((r.error as { code?: string }).code !== "23505") throw new Error(`pay_events insert: ${JSON.stringify(r.error)}`);
      const row = must(await db.from("pay_events").select("processed_at").eq("event_id", eventId).maybeSingle(),
        "pay_events get") as { processed_at: string | null } | null;
      return row?.processed_at ? "processed" : "pending";
    },
    async markEventProcessed(eventId) {
      must(await db.from("pay_events").update({ processed_at: now() }).eq("event_id", eventId), "pay_events processed");
    },
  };
}
