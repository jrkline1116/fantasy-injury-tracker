// The AI's part of the Ask tab: turn a question into a lookup, then put the finished table into words.
// It never does math. ask-stats.js makes every number, and a sentence with any other number in it is thrown away.
import { lookup, numbersOk, plain, through } from "./ask-stats.js";

// Dollars per million tokens (platform.claude.com pricing, checked Dec 27, 2026). A model that isn't here can't be used.
export const PRICES = { "claude-haiku-5-5": { in: 0.10, out: 0.50 }, "claude-sonnet-5-6": { in: 2, out: 10 } };
export const MAX_CALLS = 3, MAX_TOKENS = 1500, MAX_QUESTION = 300;
const MAX_INPUT = 8000; // a generous guess at the longest prompt one question can build
export const cost = (model, u) => ((u.in * PRICES[model].in + u.out * PRICES[model].out) / 1e6);
export const reserve = (model) => cost(model, { in: MAX_CALLS * MAX_INPUT, out: MAX_CALLS * MAX_TOKENS });

const TOOL = {
  name: "player_stats",
  description: "Look up one NFL quarterback, running back, receiver or tight end's stats this season, for the whole season or split into groups to compare. Returns finished numbers.",
  strict: true,
  input_schema: {
    type: "object", additionalProperties: false, required: ["player"],
    properties: {
      player: { type: "string", description: "Full name. Fix obvious misspellings." },
      team: { type: "string", description: "Team abbreviation such as LAC. Only when needed to tell two players apart." },
      event_id: { type: "string", description: "Id of a listed team change. Compares his games before and after it. Leave groups out when using this." },
      groups: {
        type: "array", description: "One to four groups of games to compare. Leave out for the whole season.",
        items: {
          type: "object", additionalProperties: false,
          properties: {
            passer: { type: "string", description: "Only throws from this quarterback" },
            from_week: { type: "integer" }, to_week: { type: "integer" },
            last_games: { type: "integer", description: "His most recent N games" },
            with_teammate: { type: "string", description: "Only games this teammate played" },
            without_teammate: { type: "string", description: "Only games this teammate missed" },
          },
        },
      },
    },
  },
};

export function systemPrompt(db) {
  return `You answer fantasy football questions about NFL player stats for the ${db.raw.season} regular season. Data: ${through(db)}.

Use the player_stats tool for every stats question. The tool does all the math and its table is shown to the person under your answer.

Team changes you can split on:
${db.events.map((e) => `- ${e.id} (${e.date}): ${e.what}`).join("\n") || "- none listed"}
If someone asks about a team change that isn't listed, don't guess the date. Ask which week it happened.

After the tool returns, write one to three short sentences that answer the question:
- Copy numbers exactly as the tool wrote them, decimals included. Never add, subtract, divide, round or estimate, and never use a number the tool didn't give you.
- Use "changes" to say which side is higher or lower.
- If there is a small-sample warning, don't call the difference a trend.
- Don't explain why something happened, and don't predict. No stats from memory.
- Plain sentences only: no lists, tables, bold or greeting.

If the tool returns a problem you can fix, such as a misspelled name, try once more. Otherwise pass the problem on.
If the question isn't about ${db.raw.season} regular-season stats for a quarterback, running back, receiver or tight end, say in one sentence that you can only answer those. That covers start/sit advice, projections, injuries, past seasons, kickers and defenses.`;
}

export class AskError extends Error { constructor(code, message) { super(message); this.code = code; } }

// call(body) sends one request to the Claude API and returns the parsed reply. usage is filled in as it goes,
// so the cost is known even if a later step fails.
export async function answer({ db, question, model, call, usage }) {
  const messages = [{ role: "user", content: question }];
  const results = [], lookups = [];
  let problem = null, text = "";
  for (let i = 0; i < MAX_CALLS; i++) {
    const res = await call({
      model, max_tokens: MAX_TOKENS, system: systemPrompt(db), messages, output_config: { effort: "low" },
      // The last call has to be the written answer, not another lookup.
      tools: [TOOL], tool_choice: { type: i === MAX_CALLS - 1 ? "none" : "auto" },
    });
    const u = res.usage ?? {};
    usage.in += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    usage.out += u.output_tokens ?? 0;
    if (res.stop_reason === "refusal") break;
    const uses = (res.content ?? []).filter((b) => b.type === "tool_use");
    text = (res.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(" ").trim();
    if (res.stop_reason === "max_tokens") text = "";
    if (res.stop_reason !== "tool_use" || !uses.length) break;
    text = "";
    messages.push({ role: "assistant", content: res.content });
    messages.push({
      role: "user", content: uses.map((b, n) => {
        if (n > 1 || results.length > 1) return { type: "tool_result", tool_use_id: b.id, is_error: true, content: "Two lookups is the limit for one question." };
        const r = lookup(db, b.input ?? {});
        lookups.push(b.input);
        if (r.ok) results.push(r); else problem = r.message;
        const { log: _log, ...brief } = r; // the week-by-week log is for the page, not the AI
        return { type: "tool_result", tool_use_id: b.id, ...(r.ok ? {} : { is_error: true }), content: JSON.stringify(brief) };
      }),
    });
  }
  text = text.replace(/\*\*|__|^#+\s*/gm, "");
  if (results.length) {
    const ok = text && numbersOk(text, question, results);
    return { answered: true, text: ok ? text : results.map(plain).join(" "), byCode: !ok, results, lookups };
  }
  // No table, so nothing backs up a number.
  const safe = text && numbersOk(text, `${question} ${db.raw.season}`, []);
  return { answered: false, text: problem ?? (safe ? text : "I can only answer questions about this season's stats for quarterbacks, running backs, receivers and tight ends."), byCode: !safe, results, lookups };
}
