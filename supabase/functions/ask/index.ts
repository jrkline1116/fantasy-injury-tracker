// The AI behind the Ask tab and the Analyze page (private beta). Signed-in people with a row in ask_access only. Actions:
//   status  whether this person can use it, their questions left and this month's count and cost
//   ask     answer one question
//   limits  answers left today, without loading any stats (Analyze page)
//   analyze explain this week's moves for one of your own linked teams
// Needs migration 022 and the Edge Function secret ANTHROPIC_API_KEY.
// The stats come from the fantasy-football-assist repo, refreshed by its "Update Ask tab stats" job.
import { adminClient, cors, json, type Admin } from "../_shared/core.ts";
import { open, through } from "../_shared/ask-stats.js";
import { analyzeTeam } from "../_shared/leagues.ts";
import { analyze, norm } from "../_shared/analyze-engine.js";
import { analyzeReserve, explain, facts, VERSION } from "../_shared/analyze-ai.js";
import { answer, AskError, cost, MAX_QUESTION, PRICES, reserve } from "../_shared/ask-ai.js";

const DATA = Deno.env.get("ASK_DATA_URL") ?? "https://raw.githubusercontent.com/jrkline1116/fantasy-football-assist/main/ask/data/";
const API = Deno.env.get("ASK_API_URL") ?? "https://api.anthropic.com/v1/messages";
const FRESH_MS = 10 * 60 * 1000;

const SAY: Record<string, string> = {
  off: "The AI is switched off right now.",
  no_access: "The AI is a private test for now.",
  daily_limit: "You've used all of today's AI answers. More tomorrow.",
  monthly_cap: "The AI has hit its spending limit for this month. Everything else still works.",
};

let loaded: { at: number; db: any } | null = null;
async function stats() {
  if (loaded && Date.now() - loaded.at < FRESH_MS) return loaded.db;
  try {
    const [a, b] = await Promise.all(["stats.json", "events.json"].map(async (f) => {
      const r = await fetch(DATA + f, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
      return r.json();
    }));
    loaded = { at: Date.now(), db: open(a, b.events) };
  } catch (e) {
    console.error(e);
    if (!loaded) throw new AskError("stats", "The stats didn't load. Try again in a minute."); // otherwise keep using the last copy
  }
  return loaded!.db;
}

async function claude(body: unknown) {
  const r = await fetch(API, {
    method: "POST", signal: AbortSignal.timeout(30000), body: JSON.stringify(body),
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": Deno.env.get("ANTHROPIC_API_KEY")! },
  });
  if (r.ok) return r.json();
  console.error("Claude API", r.status, (await r.text()).slice(0, 500));
  throw new AskError(`api_${r.status}`, r.status === 401 || r.status === 403 ? "The Claude API key isn't working." : r.status === 429 || r.status === 529 ? "The AI is busy. Try again in a minute." : "The AI didn't answer. Try again in a minute.");
}

async function month(admin: Admin, userId: string) {
  const now = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Phoenix", year: "numeric", month: "2-digit" }).format(new Date());
  const { data, error } = await admin.from("ask_usage").select("questions,cost_usd").eq("user_id", userId).eq("month", now).maybeSingle();
  if (error) throw error;
  return { questions: Number(data?.questions ?? 0), cost: Number(data?.cost_usd ?? 0) };
}

async function today(admin: Admin, userId: string) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Phoenix" }).format(new Date());
  const { count, error } = await admin.from("ask_questions").select("id", { count: "exact", head: true }).eq("user_id", userId).neq("status", "error").gte("created_at", `${day}T00:00:00-07:00`);
  if (error) throw error;
  return count ?? 0;
}

/* ---------- Analyze ---------- */
const zone = (z: unknown) => { try { return new Intl.DateTimeFormat("en-US", { timeZone: String(z) }).resolvedOptions().timeZone; } catch { return "America/New_York"; } };
const SITE = Deno.env.get("ANALYZE_DATA_URL") ?? "https://raw.githubusercontent.com/jrkline1116/fantasy-football-assist/main/";
const NEWS = Deno.env.get("ANALYZE_NEWS_URL") ?? "https://site.api.espn.com/apis/site/v2/sports/football/nfl/injuries";
let site: { at: number; x: any } | null = null;
async function siteData() {
  if (site && Date.now() - site.at < FRESH_MS) return site.x;
  const get = async (p: string) => { const r = await fetch(SITE + p, { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new AskError("stats", "The stats didn't load. Try again in a minute."); return r.text(); };
  const [stats, defense, back] = await Promise.all([get("ask/data/stats.json"), get("defense/data/defense.json"), get("handcuffs/data/backfields.js")]);
  site = { at: Date.now(), x: { stats: JSON.parse(stats), defense: JSON.parse(defense), backs: JSON.parse(back.slice(back.indexOf("{"), back.lastIndexOf("}") + 1)) } };
  return site.x;
}
// ESPN's injury reports, by player. The answer still works without them.
let newsError = "";
async function injuryNews(names: string[]) {
  try {
    const r = await fetch(NEWS, { headers: { accept: "application/json", "user-agent": "FantasyFootballAssist/1.0" }, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const want = new Map(names.map((n) => [norm(n), n])), out: Record<string, { date: string; text: string }> = {};
    for (const t of (await r.json()).injuries ?? []) for (const i of t.injuries ?? []) {
      const n = want.get(norm(i.athlete?.displayName)); if (n && i.shortComment && !(out[n]?.date > i.date)) out[n] = { date: i.date, text: i.shortComment };
    }
    return out;
  } catch (e) { console.error("injury news", e); newsError = String((e as Error)?.message ?? e).slice(0, 120); return {}; }
}
async function analyzeAction(admin: Admin, userId: string, limit: number, teamId: string, tz: string) {
  if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ error: "The Claude API key hasn't been added yet.", code: "no_key" }, 503);
  const { data: settings, error } = await admin.from("ask_settings").select("model").single(); if (error) throw error;
  const model = settings.model as keyof typeof PRICES; if (!PRICES[model]) return json({ error: "The AI is set to a model it has no price for.", code: "model" }, 503);
  let L; try { L = await analyzeTeam(admin, userId, teamId); } catch (e) { throw new AskError("league", (e as Error).message); }
  const r: any = analyze(L, await siteData());
  const others = r.finds.flatMap((f: any) => [...(f.mine ?? []), ...(f.free ?? [])].flatMap((d: any) => [d.matchup?.qb, ...(d.matchup?.other ?? []).map((o: any) => o.qb)]));
  const people = [...r.lineup, ...r.finds.flatMap((f: any) => [f.in, f.out, f.q, f.late, f.early, f.pickup, f.over, f.drop, f.p])].filter(Boolean).map((p: any) => p.name);
  newsError = ""; const news = await injuryNews([...new Set([...people, ...others].filter(Boolean))] as string[]);
  const x = facts(r, news, tz);
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([VERSION, model, teamId, x]))))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const { data: old, error: oldError } = await admin.from("ask_questions").select("answer").eq("user_id", userId).eq("facts_hash", hash).eq("status", "answered").order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (oldError) throw oldError;
  if (old?.answer) return json({ ok: true, r, ai: JSON.parse(old.answer), saved: true, left: Math.max(0, limit - await today(admin, userId)) });

  const { data: turn, error: beginError } = await admin.rpc("ask_begin", { p_user: userId, p_question: `Analyze ${x.yourTeam}, Week ${x.week}`, p_model: model, p_reserve: analyzeReserve(model) });
  if (beginError) throw beginError;
  if (!turn.ok) return json({ error: SAY[turn.code] ?? "Not available right now.", code: turn.code }, turn.code === "no_access" ? 403 : 429);
  const usage = { in: 0, out: 0 };
  const save = async (row: Record<string, unknown>) => { const { error } = await admin.from("ask_questions").update({ kind: "analyze", input_tokens: usage.in, output_tokens: usage.out, ...row }).eq("id", turn.id); if (error) console.error("analyze: could not save usage", error); };
  try {
    const ai = await explain({ facts: x, model, call: claude, usage }), spent = cost(model, usage);
    await save({ status: ai ? "answered" : "no_answer", cost_usd: spent, ...(ai ? { answer: JSON.stringify(ai), facts_hash: hash } : {}) });
    if (!ai) return json({ error: "The AI's answer didn't check out against the facts, so it isn't shown. The suggestions below still stand.", code: "unsupported", left: turn.left }, 502);
    return json({ ok: true, r, ai, cost: spent, left: turn.left, reports: Object.keys(news).length, ...(newsError ? { newsError } : {}) });
  } catch (e) {
    const known = e instanceof AskError && /^api_4/.test(e.code);
    await save({ status: "error", error: (e as Error).message?.slice(0, 300), ...(known ? { cost_usd: cost(model, usage) } : {}) });
    throw e;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = adminClient();
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: auth } = await admin.auth.getUser(token);
    const user = auth?.user;
    if (!user) return json({ error: "Your session expired. Sign in again.", code: "signed_out" }, 401);
    const body = await req.json().catch(() => ({}));

    const { data: access, error: accessError } = await admin.from("ask_access").select("daily_limit").eq("user_id", user.id).maybeSingle();
    if (accessError) throw accessError;
    if (!access) return json({ error: SAY.no_access, code: "no_access" }, 403);

    if (body.action === "status") {
      const db = await stats();
      return json({ ok: true, through: through(db), dailyLimit: access.daily_limit, month: await month(admin, user.id) });
    }
    if (body.action === "limits") return json({ ok: true, dailyLimit: access.daily_limit, left: Math.max(0, access.daily_limit - await today(admin, user.id)) });
    if (body.action === "analyze") return await analyzeAction(admin, user.id, access.daily_limit, String(body.teamId ?? ""), zone(body.tz));
    if (body.action !== "ask") return json({ error: "Unknown action." }, 400);

    const question = String(body.question ?? "").replace(/\s+/g, " ").trim();
    if (question.length < 5) return json({ error: "Type a question first." }, 400);
    if (question.length > MAX_QUESTION) return json({ error: `Keep it under ${MAX_QUESTION} characters.` }, 400);
    if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ error: "The Claude API key hasn't been added yet.", code: "no_key" }, 503);

    const { data: settings, error: settingsError } = await admin.from("ask_settings").select("model").single();
    if (settingsError) throw settingsError;
    const model = settings.model as keyof typeof PRICES;
    if (!PRICES[model]) return json({ error: "The Ask tab is set to a model it has no price for.", code: "model" }, 503);

    const db = await stats();
    const { data: turn, error: beginError } = await admin.rpc("ask_begin", { p_user: user.id, p_question: question, p_model: model, p_reserve: reserve(model) });
    if (beginError) throw beginError;
    if (!turn.ok) return json({ error: SAY[turn.code] ?? "Not available right now.", code: turn.code }, turn.code === "no_access" ? 403 : 429);

    const usage = { in: 0, out: 0 };
    const save = async (row: Record<string, unknown>) => {
      const { error } = await admin.from("ask_questions").update({ input_tokens: usage.in, output_tokens: usage.out, ...row }).eq("id", turn.id);
      if (error) console.error("ask: could not save usage", error); // the reserved cost stays, so the cap still holds
    };
    try {
      const a = await answer({ db, question, model, call: claude, usage });
      const spent = cost(model, usage);
      await save({ status: a.answered ? "answered" : "no_answer", cost_usd: spent, lookups: a.lookups, answer: a.text, by_code: a.byCode });
      return json({ ok: true, answered: a.answered, answer: a.text, byCode: a.byCode, results: a.results, cost: spent, left: turn.left, month: await month(admin, user.id) });
    } catch (e) {
      // A refused request (4xx) isn't billed. After a timeout or a crash the bill is unknown, so the safe high guess stays.
      const known = e instanceof AskError && /^api_4/.test(e.code);
      await save({ status: "error", error: (e as Error).message?.slice(0, 300), ...(known ? { cost_usd: cost(model, usage) } : {}) });
      throw e;
    }
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof AskError ? e.message : "Something went wrong. Try again in a minute.", code: e instanceof AskError ? e.code : "error" }, 500);
  }
});
