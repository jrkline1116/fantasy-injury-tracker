// Watches the backend and the site, and sends the owner a push when something stays broken.
// Runs every 5 minutes from pg_cron (supabase/watch-cron.sql), separately from "tick", so it still works when tick doesn't.
// It can't report an outage of Supabase itself: the "Site health" workflow in fantasy-football-assist is the backup for that.
// The owner is job_state "watch" -> info.owner, set in watch-cron.sql. Post {"test":true} for a test push.
import { adminClient, json, sendPush } from "../_shared/core.ts";
import { decide } from "../_shared/watch-rules.js";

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

Deno.serve(async (req) => {
  if (req.headers.get("x-cron-secret") !== Deno.env.get("CRON_SECRET")) return new Response("forbidden", { status: 403 });
  const admin = adminClient(), now = new Date();
  const body = await req.json().catch(() => ({}));
  const { data: row, error } = await admin.from("job_state").select("info").eq("key", "watch").maybeSingle();
  if (error) throw error;
  const owner = row?.info?.owner;
  if (!owner) return json({ ok: false, error: "No owner set" });
  const push = (m: { title: string; body: string }) => sendPush(admin, owner, { ...m, tag: "site-health", url: "./" });
  if (body?.test) return json({ ok: true, devices: await push({ title: "Test: problem alerts are working", body: "Nothing is wrong. Real alerts will look like this." }) });

  const problems = await look(admin);
  const { info, send } = decide(row.info, problems, now);
  let devices: number | null = null;
  if (send) devices = await push(send);
  // If no device got it, forget it was sent so the next run tries again.
  const saved = send && !devices ? { ...info, told: row.info.told ?? [], sent_at: row.info.sent_at ?? null, unreached_at: now.toISOString() } : info;
  await admin.from("job_state").update({ ran_at: now.toISOString(), info: saved }).eq("key", "watch");
  return json({ ok: true, problems, sent: send?.title ?? null, devices });
});
