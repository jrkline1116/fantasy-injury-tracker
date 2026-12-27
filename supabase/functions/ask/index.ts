// The Ask tab (private beta). Signed-in people with a row in ask_access only. Actions:
//   status  whether this person can use it, their questions left and this month's count and cost
//   ask     answer one question
// Needs migration 022 and the Edge Function secret ANTHROPIC_API_KEY.
// The stats come from the fantasy-football-assist repo, refreshed by its "Update Ask tab stats" job.
import { adminClient, cors, json, type Admin } from "../_shared/core.ts";
import { open, through } from "../_shared/ask-stats.js";
import { answer, AskError, cost, MAX_QUESTION, PRICES, reserve } from "../_shared/ask-ai.js";

const DATA = Deno.env.get("ASK_DATA_URL") ?? "https://raw.githubusercontent.com/jrkline1116/fantasy-football-assist/main/ask/data/";
const API = Deno.env.get("ASK_API_URL") ?? "https://api.anthropic.com/v1/messages";
const FRESH_MS = 10 * 60 * 1000;

const SAY: Record<string, string> = {
  off: "The Ask tab is switched off right now.",
  no_access: "The Ask tab is a private test for now.",
  daily_limit: "You've used all of today's questions. More tomorrow.",
  monthly_cap: "The Ask tab has hit its spending limit for this month.",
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
