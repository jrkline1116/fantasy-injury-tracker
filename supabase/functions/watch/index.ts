// Watches the backend and the site, and sends the owner a push when something stays broken.
// Runs every 5 minutes from pg_cron (supabase/watch-cron.sql), separately from "tick", so it still works when tick doesn't.
// It can't report an outage of Supabase itself: the "Site health" workflow in fantasy-football-assist is the backup for that.
// The owner is job_state "watch" -> info.owner, set in watch-cron.sql. Post {"test":true} for a test push.
import { adminClient, json, sendPush } from "../_shared/core.ts";
import { decide } from "../_shared/watch-rules.js";
import { decideMail, span } from "../_shared/mail-rules.js";

const SITE = "https://fantasyfootballassist.com";

async function look(admin: ReturnType<typeof adminClient>): Promise<string[]> {
  const out: string[] = [];
  const attempt = async (what: string, url: string, init: RequestInit, check: (r: Response) => Promise<string> | string) => {
    try { const bad = await check(await fetch(url, { ...init, signal: AbortSignal.timeout(20000) })); if (bad) out.push(`${what} ${bad}`); }
    catch (_e) { out.push(`${what} isn't answering`); }
  };
  await Promise.all([
    (async () => {
      const { data, error } = await admin.rpc("server_health");
      if (error) out.push("The database health check isn't working"); else if (!data?.ok) out.push(...(data?.problems ?? []));
    })(),
    ...[["Home page", "/"], ["Injury page", "/app/"]].map(([n, p]) => attempt(n, SITE + p, {}, async (r) =>
      r.status !== 200 ? `returned error ${r.status}` : /Football Assist/.test(await r.text()) ? "" : "loaded without its content")),
    ...["api", "league-history"].map((f) => attempt(`Server function "${f}"`, `${Deno.env.get("SUPABASE_URL")}/functions/v1/${f}`,
      { method: "OPTIONS", headers: { origin: SITE, "access-control-request-method": "POST" } }, async (r) => { await r.body?.cancel(); return r.status < 400 ? "" : `returned error ${r.status}`; })),
  ]);
  return out.sort();
}

// Sign-in emails: warns near Resend's daily limit and when the sign-in form reports a failure. Needs migration 024.
// Returns the "mail" part of the saved info. A problem here never stops the other checks.
async function mailCheck(admin: ReturnType<typeof adminClient>, mail: any, now: Date, push: (m: { title: string; body: string }, tag: string) => Promise<number>) {
  try {
    const when = span(mail, now);
    const [count, failed] = await Promise.all([
      admin.rpc("signin_emails_sent", { p_from: when.from, p_to: when.to }),
      admin.from("job_state").select("info").eq("key", "signin_mail").maybeSingle()]);
    if (count.error) throw count.error;
    if (failed.error) throw failed.error;
    const r = decideMail(mail, when, count.data ?? 0, failed.data?.info?.failed_at, now);
    const reached = r.send ? await push(r.send, "signin-mail") : 0;
    return { mail: reached ? r.told : r.mail, total: r.total, sent: r.send?.title ?? null };
  } catch (e) { console.error("sign-in email check", e); return { mail, total: null, sent: null }; }
}

Deno.serve(async (req) => {
  if (req.headers.get("x-cron-secret") !== Deno.env.get("CRON_SECRET")) return new Response("forbidden", { status: 403 });
  const admin = adminClient(), now = new Date();
  const body = await req.json().catch(() => ({}));
  const { data: row, error } = await admin.from("job_state").select("info").eq("key", "watch").maybeSingle();
  if (error) throw error;
  const owner = row?.info?.owner;
  if (!owner) return json({ ok: false, error: "No owner set" });
  const push = (m: { title: string; body: string }, tag = "site-health") => sendPush(admin, owner, { ...m, tag, url: "./" });
  if (body?.test) return json({ ok: true, devices: await push({ title: "Test: problem alerts are working", body: "Nothing is wrong. Real alerts will look like this." }) });

  const problems = await look(admin);
  const { info, send } = decide(row.info, problems, now);
  let devices: number | null = null;
  if (send) devices = await push(send);
  // If no device got it, forget it was sent so the next run tries again.
  const saved = send && !devices ? { ...info, told: row.info.told ?? [], sent_at: row.info.sent_at ?? null, unreached_at: now.toISOString() } : info;
  const mail = await mailCheck(admin, row.info.mail, now, push);
  await admin.from("job_state").update({ ran_at: now.toISOString(), info: { ...saved, mail: mail.mail } }).eq("key", "watch");
  return json({ ok: true, problems, sent: send?.title ?? null, devices, signin_emails: mail.total, mail_sent: mail.sent });
});
