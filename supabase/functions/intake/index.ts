// Hansol CPA intake: receives inquiries and newsletter signups from hansolcpa.com,
// works out which documents to request, stores everything, and emails the client and the firm.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { RULES } from "./rules.ts";

const ALLOWED = new Set(["https://hansolcpa.com", "https://www.hansolcpa.com"]);
// Retired 2026-12-04 (security audit). The site's inquiry form and newsletter signup moved to FirmKit, and nothing on
// hansolcpa.com posts here any more. While it stayed open, anyone outside a browser could make it send firm-branded
// email to any address. The health check and the unsubscribe links in emails already sent (GET) keep working.
// To bring the old form back, set this to false and redeploy.
const RETIRED: boolean = true;
const OWNER_EMAIL = Deno.env.get("OWNER_EMAIL") ?? "hansolcpa@gmail.com";
const MAIL_FROM = Deno.env.get("MAIL_FROM") ?? "Hansol CPA <info@hansolcpa.com>";
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FN_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/intake`;

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

type Lang = "en" | "ko";
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clean = (s: unknown, max: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i;

function cors(origin: string | null): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", "Vary": "Origin" };
  if (origin && ALLOWED.has(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "content-type, authorization, apikey";
  }
  return h;
}
const json = (body: unknown, status: number, origin: string | null) =>
  new Response(JSON.stringify(body), { status, headers: cors(origin) });

async function ipHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + "|hansol"));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function tooMany(hash: string, kind: string): Promise<boolean> {
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count } = await db.from("request_log").select("id", { count: "exact", head: true })
    .eq("ip_hash", hash).gte("created_at", since);
  await db.from("request_log").insert({ ip_hash: hash, kind });
  return (count ?? 0) >= 8;
}

// Keep only answers that match the published questionnaire, then derive the document list.
function evaluate(service: string, raw: Record<string, unknown>) {
  const qs = (RULES.questions as Record<string, any[]>)[service] ?? [];
  const answers: Record<string, string[]> = {};
  const docs: string[] = [...((RULES.base as Record<string, string[]>)[service] ?? [])];
  let urgent = false;
  let conflict = false;
  for (const q of qs) {
    const given = Array.isArray(raw?.[q.id]) ? (raw[q.id] as unknown[]) : [raw?.[q.id]];
    const picked = q.opts.filter((o: any) => given.includes(o.v));
    const kept = q.multi ? picked : picked.slice(0, 1);
    if (!kept.length) continue;
    answers[q.id] = kept.map((o: any) => o.v);
    for (const o of kept) {
      if (o.urgent) urgent = true;
      if (o.conflict) conflict = true;
      for (const d of o.docs) if (!docs.includes(d)) docs.push(d);
    }
  }
  return { answers, docs, urgent, conflict };
}

function answerLines(service: string, answers: Record<string, string[]>, lang: Lang): string {
  const qs = (RULES.questions as Record<string, any[]>)[service] ?? [];
  return qs.filter((q) => answers[q.id]).map((q) => {
    const labels = q.opts.filter((o: any) => answers[q.id].includes(o.v)).map((o: any) => esc(o[lang])).join(", ");
    return `<li><b>${esc(q[lang])}</b><br>${labels}</li>`;
  }).join("");
}

const wrap = (inner: string) =>
  `<div style="font-family:Arial,'Noto Sans KR',sans-serif;max-width:600px;margin:0 auto;color:#2b2b2b;line-height:1.6">
  <div style="border-bottom:3px solid #225a33;padding:14px 0;font-weight:700;color:#225a33;font-size:18px">HANSOL CPA · 한솔회계법인</div>
  ${inner}
  <p style="font-size:12px;color:#777;border-top:1px solid #e6e9e4;padding-top:12px;margin-top:28px">
  Hansol CPA LLC · 4550 N Point Pkwy, Suite 200, Alpharetta, GA 30022 · (770) 383-5455<br>
  This message is general information, not tax advice for your situation. No client relationship exists until an engagement letter is signed.</p></div>`;

function clientEmail(name: string, service: string, docs: string[], lang: Lang, urgent: boolean) {
  const svc = (RULES.services as any)[service][lang];
  const list = docs.map((d) => `<li>${esc((RULES.docs as any)[d][lang])}</li>`).join("");
  if (lang === "ko") {
    return {
      subject: `[한솔회계법인] 문의 접수 및 준비 서류 안내`,
      html: wrap(`<p>${esc(name)} 님, 안녕하세요.</p>
<p><b>${esc(svc)}</b> 문의를 접수했습니다.${urgent ? " 회신 기한이 임박한 건으로 표시하여 우선 검토합니다." : ""}</p>
${list ? `<p>답변해 주신 내용을 기준으로, 상담 전에 아래 서류를 준비해 주시면 첫 통화에서 바로 구체적인 논의를 할 수 있습니다.</p><ol>${list}</ol>
<p><b>서류는 이메일로 보내지 마십시오.</b> 계약 후 서류를 안전하게 전달하는 방법을 안내해 드립니다. 사회보장번호(SSN)도 이메일에 적지 마십시오.</p>` : ""}
<p>다음 단계: 통화 시간 확정과 결제 링크를 이메일로 보내 드립니다. 60일 이내에 계약하시면 상담료 전액을 수임료에서 차감합니다.</p>`),
    };
  }
  return {
    subject: `Hansol CPA: we received your inquiry — documents to prepare`,
    html: wrap(`<p>Hello ${esc(name)},</p>
<p>We received your inquiry about <b>${esc(svc)}</b>.${urgent ? " We have marked it as time-sensitive and will review it first." : ""}</p>
${list ? `<p>Based on your answers, please have these documents ready before your call so we can get specific right away:</p><ol>${list}</ol>
<p><b>Please do not email documents.</b> After engagement we tell you how to share documents securely. Do not include your Social Security number in any email.</p>` : ""}
<p>Next step: we will email you to confirm a call time and send a payment link. The consultation fee is credited in full toward your engagement fee if you sign within 60 days.</p>`),
  };
}

async function deliver(rows: { lead_id: string | null; to_email: string; subject: string; body_html: string }[]) {
  const { data } = await db.from("email_outbox").insert(rows).select("id,to_email,subject,body_html");
  if (!RESEND_KEY || !data) return; // stays queued until an email key is configured
  for (const m of data) {
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: MAIL_FROM, to: [m.to_email], reply_to: OWNER_EMAIL, subject: m.subject, html: m.body_html }),
      });
      if (r.ok) await db.from("email_outbox").update({ status: "sent", sent_at: new Date().toISOString() }).eq("id", m.id);
      else await db.from("email_outbox").update({ status: "failed", error: (await r.text()).slice(0, 500) }).eq("id", m.id);
    } catch (e) {
      await db.from("email_outbox").update({ status: "failed", error: String(e).slice(0, 500) }).eq("id", m.id);
    }
  }
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  const url = new URL(req.url);

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });

  // One-click unsubscribe link from newsletter emails.
  if (req.method === "GET") {
    if (url.searchParams.has("health")) {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(RULES)));
      const h = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
      return new Response(JSON.stringify({ ok: true, rules: h, mail: RESEND_KEY ? "on" : "queued" }), { headers: { "Content-Type": "application/json" } });
    }
    const token = url.searchParams.get("unsub") ?? "";
    if (/^[0-9a-f-]{36}$/i.test(token)) {
      await db.from("newsletter_subscribers").update({ unsubscribed_at: new Date().toISOString() }).eq("unsubscribe_token", token);
    }
    return new Response("You have been unsubscribed from Hansol CPA emails. / 수신 거부가 처리되었습니다.", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405, origin);
  if (RETIRED) return json({ ok: false, error: "gone" }, 410, origin);
  if (!origin || !ALLOWED.has(origin)) return json({ ok: false, error: "origin" }, 403, origin);

  let body: any;
  try {
    const text = await req.text();
    if (text.length > 20000) return json({ ok: false, error: "too_large" }, 413, origin);
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: "bad_json" }, 400, origin);
  }
  // Spam trap (a hidden field people never see). Browser or password-manager autofill can fill it too, so a filled
  // trap no longer drops an inquiry silently: newsletter signups are still ignored, but inquiries are saved and sent
  // to the firm marked as possible spam, without emailing the address that was entered.
  const trapped = !!clean(body.website, 50);

  const hash = await ipHash(req);
  if (await tooMany(hash, clean(body.type, 20))) return json({ ok: false, error: "rate_limited" }, 429, origin);

  const lang: Lang = body.lang === "ko" ? "ko" : "en";
  const email = clean(body.email, 200).toLowerCase();
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: "email" }, 400, origin);

  if (body.type === "newsletter") {
    if (trapped) return json({ ok: true }, 200, origin);
    const { data: existing } = await db.from("newsletter_subscribers").select("id,unsubscribed_at").eq("email", email).maybeSingle();
    if (existing) {
      if (existing.unsubscribed_at) await db.from("newsletter_subscribers").update({ unsubscribed_at: null, lang }).eq("id", existing.id);
      return json({ ok: true }, 200, origin);
    }
    const { data: sub, error } = await db.from("newsletter_subscribers").insert({ email, lang }).select("unsubscribe_token").single();
    if (error) return json({ ok: false, error: "server" }, 500, origin);
    const unsub = `${FN_URL}?unsub=${sub.unsubscribe_token}`;
    await deliver([{
      lead_id: null,
      to_email: email,
      subject: lang === "ko" ? "[한솔회계법인] 뉴스레터 구독이 완료되었습니다" : "Hansol CPA: you are subscribed",
      body_html: wrap(lang === "ko"
        ? `<p>한솔회계법인 뉴스레터를 구독해 주셔서 감사합니다. 절세 전략과 IRS 관련 소식을 보내 드립니다.</p><p style="font-size:12px"><a href="${esc(unsub)}">수신 거부</a></p>`
        : `<p>Thank you for subscribing to the Hansol CPA newsletter. We send tax planning ideas and IRS updates.</p><p style="font-size:12px"><a href="${esc(unsub)}">Unsubscribe</a></p>`),
    }]);
    return json({ ok: true }, 200, origin);
  }

  if (body.type !== "lead") return json({ ok: false, error: "type" }, 400, origin);
  const name = clean(body.name, 120);
  const phone = clean(body.phone, 40);
  const service = clean(body.service, 30);
  const plan = clean(body.plan, 40) || null;
  const message = clean(body.message, 2000) || null;
  if (name.length < 2) return json({ ok: false, error: "name" }, 400, origin);
  if (!(service in RULES.services)) return json({ ok: false, error: "service" }, 400, origin);

  const { answers, docs, urgent, conflict } = evaluate(service, body.answers ?? {});
  const { data: lead, error } = await db.from("leads").insert({
    name, email, phone: phone || null, lang, service, plan, answers, checklist: docs, message,
    status: urgent ? "urgent" : "new",
  }).select("id").single();
  if (error) return json({ ok: false, error: "server" }, 500, origin);

  const c = clientEmail(name, service, docs, lang, urgent);
  const svcEn = (RULES.services as any)[service].en;
  const docsEn = docs.map((d) => `<li>${esc((RULES.docs as any)[d].en)}</li>`).join("");
  const ownerHtml = wrap(`${trapped ? `<p style="background:#fdf5e4;border-left:4px solid #b98a2f;padding:10px 12px"><b>Possible spam:</b> the hidden spam-trap field was filled (a bot, or browser autofill). No confirmation was emailed to the address below. If this is a real person, reply to them directly.</p>` : ""}<p><b>${urgent ? "URGENT — " : ""}New inquiry</b></p>
${conflict ? `<p style="background:#fdf5e4;border-left:4px solid #b98a2f;padding:10px 12px"><b>Conflict check (former IRS employment):</b> the client says an IRS employee already examined or contacted them on this matter. Before accepting, confirm you did not work on this matter or have official responsibility for it at the IRS (Circular 230 §10.25, 18 U.S.C. 207).</p>` : ""}
<p><b>Next:</b> confirm a call time and send the client a payment link.</p>
<p><b>${esc(name)}</b> · ${esc(email)}${phone ? " · " + esc(phone) : ""} · language: ${lang}</p>
<p>Service: <b>${esc(svcEn)}</b>${plan ? " · Plan of interest: <b>" + esc(plan) + "</b>" : ""}</p>
<ul>${answerLines(service, answers, "en")}</ul>
${message ? `<p><b>Message:</b><br>${esc(message)}</p>` : ""}
${docsEn ? `<p><b>Documents automatically requested:</b></p><ol>${docsEn}</ol>` : ""}`);

  const ownerMail = { lead_id: lead.id, to_email: OWNER_EMAIL, subject: `${trapped ? "[POSSIBLE SPAM] " : ""}${urgent ? "[URGENT] " : ""}${conflict ? "[CONFLICT CHECK] " : ""}New inquiry: ${name} — ${svcEn}`,
    body_html: ownerHtml };
  await deliver(trapped ? [ownerMail] : [
    { lead_id: lead.id, to_email: email, subject: c.subject, body_html: c.html },
    ownerMail,
  ]);
  return json({ ok: true, id: lead.id, docs, urgent }, 200, origin);
});
