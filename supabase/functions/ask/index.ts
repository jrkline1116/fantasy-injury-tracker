// The AI behind the Ask tab. Anyone signed in can use it while ask_settings.open is true; otherwise only
// people with a row in ask_access. Actions:
//   status  whether this person can use it, and their questions left today
//   ask     answer one question
// Needs migrations 022 and 023 and the Edge Function secret ANTHROPIC_API_KEY.
// The stats come from the fantasy-football-assist repo, refreshed by its "Update Ask tab stats" job.
import { adminClient, cors, json, type Admin } from "../_shared/core.ts";
import { open, through } from "../_shared/ask-stats.js";
import { answer, AskError, cost, MAX_QUESTION, PRICES, reserve } from "../_shared/ask-ai.js";

const DATA = Deno.env.get("ASK_DATA_URL") ?? "https://raw.githubusercontent.com/jrkline1116/fantasy-football-assist/main/ask/data/";
const API = Deno.env.get("ASK_API_URL") ?? "https://api.anthropic.com/v1/messages";
const FRESH_MS = 10 * 60 * 1000;

const SAY: Record<string, string> = {
  off: "Ask is switched off right now.",
  no_access: "Ask isn't open yet.",
  daily_limit: "You've used all of today's questions. More tomorrow.",
  monthly_cap: "Ask has used up its budget for this month. It opens again on the 1st. Everything else still works.",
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

async function today(admin: Admin, userId: string) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Phoenix" }).format(new Date());
  const { count, error } = await admin.from("ask_questions").select("id", { count: "exact", head: true }).eq("user_id", userId).neq("status", "error").gte("created_at", `${day}T00:00:00-07:00`);
  if (error) throw error;
  return count ?? 0;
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

    const [{ data: settings, error: settingsError }, { data: access, error: accessError }] = await Promise.all([
      admin.from("ask_settings").select("model,enabled,open,open_daily_limit").single(),
      admin.from("ask_access").select("daily_limit").eq("user_id", user.id).maybeSingle(),
    ]);
    if (settingsError || accessError) throw settingsError ?? accessError;
    const limit = access?.daily_limit ?? (settings.open ? settings.open_daily_limit : null);
    if (limit == null) return json({ error: SAY.no_access, code: "no_access" }, 403);

    if (body.action === "status") {
      if (!settings.enabled) return json({ error: SAY.off, code: "off" }, 429);
      return json({ ok: true, through: through(await stats()), dailyLimit: limit, left: Math.max(0, limit - await today(admin, user.id)) });
    }
    if (body.action !== "ask") return json({ error: "Unknown action." }, 400);

    const question = String(body.question ?? "").replace(/\s+/g, " ").trim();
    if (question.length < 5) return json({ error: "Type a question first." }, 400);
    if (question.length > MAX_QUESTION) return json({ error: `Keep it under ${MAX_QUESTION} characters.` }, 400);
    if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ error: "The Claude API key hasn't been added yet.", code: "no_key" }, 503);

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
      return json({ ok: true, answered: a.answered, answer: a.text, byCode: a.byCode, results: a.results, left: turn.left });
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
