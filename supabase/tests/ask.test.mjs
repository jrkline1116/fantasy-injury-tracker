// Run: node --test supabase/tests/ask.test.mjs
// ask-fixture.json is real 2026 data (Cardinals and Chargers, Weeks 1 to 15), frozen so the known answers don't move.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { find, lookup, numbersOk, open, plain, ranges } from "../functions/_shared/ask-stats.js";
import { answer, cost, reserve } from "../functions/_shared/ask-ai.js";

const EVENT = { id: "2026-LAC-OC", season: 2026, team: "LAC", date: "2026-12-07", what: "Chargers fired offensive coordinator Mike McDaniel.", short: "OC change" };
const db = open(JSON.parse(readFileSync(new URL("./ask-fixture.json", import.meta.url))), [EVENT, { ...EVENT, id: "old", season: 2025 }]);
const cell = (r, row, col) => r.rows[row].cells[r.columns.indexOf(col)];

const VIRGIL = { player: "Reggie Virgil", groups: [{ passer: "Beck" }, { passer: "Slovis" }] };
test("Virgil by quarterback: Beck 8 targets, 4-28-1; Slovis 6 targets, 3-165-2", () => {
  const r = lookup(db, VIRGIL);
  assert.equal(r.ok, true);
  assert.deepEqual(["Targets", "Catches", "Rec yards", "Rec TD"].map((c) => cell(r, 0, c)), ["8", "4", "28", "1"]);
  assert.deepEqual(["Targets", "Catches", "Rec yards", "Rec TD"].map((c) => cell(r, 1, c)), ["6", "3", "165", "2"]);
  assert.equal(r.rows[0].label, "From Carson Beck"); // not the Jets' Andrew Beck
  assert.equal(r.rows[0].weeks, "10, 15");           // no targets in Week 10, but they played together
  assert.equal(r.warnings.filter((w) => /^Small sample/.test(w)).length, 2);
  assert.ok(r.warnings.some((w) => /Both quarterbacks.*Week 15/.test(w)));
});
test("McConkey before and after the OC change", () => {
  const r = lookup(db, { player: "Ladd McConkey", event_id: "2026-LAC-OC" });
  assert.deepEqual(["Games", "Targets/game", "Target share", "Rec yards/game"].map((c) => cell(r, 0, c)), ["9", "5.2", "18.0%", "52.6"]);
  assert.deepEqual(["Games", "Targets/game", "Target share", "Rec yards/game"].map((c) => cell(r, 1, c)), ["2", "5.5", "16.4%", "46.5"]);
  assert.equal(r.rows[1].weeks, "14–15");
  assert.ok(r.warnings.some((w) => /^Small sample: After the OC change/.test(w)));
  assert.ok(r.changes.some((c) => /^Target share.*second is lower/.test(c)));
});
test("weeks, last games and teammates", () => {
  const by = lookup(db, { player: "Ladd McConkey", groups: [{ from_week: 1, to_week: 13 }, { from_week: 14 }] });
  assert.equal(cell(by, 0, "Targets/game"), "5.2");
  assert.equal(lookup(db, { player: "Ladd McConkey", groups: [{ last_games: 3 }] }).rows[0].weeks, "13–15");
  const qb = lookup(db, { player: "Ladd McConkey", groups: [{ with_teammate: "Justin Herbert" }, { without_teammate: "Justin Herbert" }] });
  assert.equal(Number(cell(qb, 0, "Games")) + Number(cell(qb, 1, "Games")), 11);
  assert.equal(lookup(db, { player: "McConkey", groups: [{ from_week: 9, to_week: 2 }] }).ok, false);
  assert.match(lookup(db, { player: "McConkey", groups: [{ from_week: 9, to_week: 10 }] }).warnings[0], /^No games/);
});
test("names: typos, shared names and strangers", () => {
  assert.equal(lookup(db, { player: "Lad McConky" }).title, "Ladd McConkey");
  assert.equal(lookup(db, { player: "Patrick Mahomes" }).code, "not_found");
  assert.equal(lookup(db, {}).ok, false);
  const twins = [{ key: "josh allen", name: "a" }, { key: "josh allen", name: "b" }];
  assert.equal(find(twins, "Josh Allen").hits.length, 2);
  assert.equal(lookup(db, { player: "Reggie Virgil", event_id: "2026-LAC-OC" }).code, "wrong_team");
  assert.equal(lookup(db, { player: "Ladd McConkey", event_id: "old" }).code, "no_event");
});
test("every player's table adds up", () => {
  for (const p of db.people) { const r = lookup(db, { player: p.name, team: p.team }); if (r.ok) { assert.ok(!JSON.stringify(r).match(/NaN|undefined|Infinity/), p.name); assert.equal(Number(r.rows[0].cells[0]), db.log.get(p.id).length); assert.ok(plain(r)); } }
  assert.equal(ranges([3, 1, 2, 6, 6]), "1–3, 6");
});
test("numbers the table doesn't have are caught", () => {
  const r = [lookup(db, { player: "Ladd McConkey", event_id: "2026-LAC-OC" })];
  assert.ok(numbersOk("He went from 5.2 targets a game to 5.5 in Weeks 14–15.", "", r));
  assert.ok(!numbersOk("His targets rose 6%.", "", r));
  assert.ok(numbersOk("In Weeks 1–4, 6, 8 and 11–13 his share was 18%, then 16.4% in Week 14 and Week 15, after the Dec 7 change.", "", r));
  assert.ok(numbersOk("The two games since are a small sample.", "", r));
  assert.ok(!numbersOk("He averaged 53 yards.", "", r));
  assert.ok(!numbersOk("His targets doubled.", "", r));
});

/* ---------- the AI step, with a scripted stand-in for the Claude API ---------- */
const tool = (input, id = "t1") => ({ stop_reason: "tool_use", content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "tool_use", id, name: "player_stats", input }], usage: { input_tokens: 1000, output_tokens: 100 } });
const say = (text, stop_reason = "end_turn") => ({ stop_reason, content: [{ type: "text", text }], usage: { input_tokens: 2000, output_tokens: 60 } });
async function run(script, question = "How has Virgil done with Beck vs Slovis?") {
  const sent = [], usage = { in: 0, out: 0 };
  const a = await answer({ db, question, model: "claude-haiku-5-5", usage, call: async (b) => { sent.push(structuredClone(b)); return script.shift(); } });
  return { a, sent, usage };
}
test("a good answer goes through, and its cost is counted", async () => {
  const { a, sent, usage } = await run([tool(VIRGIL), say("Beck threw him 8 targets for 28 yards. Slovis threw 6 for 165.")]);
  assert.equal(a.byCode, false);
  assert.match(a.text, /^Beck/);
  assert.deepEqual(usage, { in: 3000, out: 160 });
  assert.ok(Math.abs(cost("claude-haiku-5-5", usage) - 0.00038) < 1e-9);
  assert.ok(cost("claude-haiku-5-5", usage) < reserve("claude-haiku-5-5"));
  assert.equal(sent[1].messages[1].content[0].type, "thinking"); // thinking has to be sent back unchanged
  assert.ok(!sent[1].messages[2].content[0].content.includes("rec/tgt")); // no weekly log
});
test("a made-up number is replaced by our own wording", async () => {
  const { a } = await run([tool(VIRGIL), say("Beck threw him 9 targets.")]);
  assert.equal(a.byCode, true);
  assert.match(a.text, /8 targets, 4 catches, 28 yards, 1 TD/);
});
test("cut off, refused, off topic, unknown player, too many lookups", async () => {
  assert.equal((await run([tool(VIRGIL), say("Beck threw", "max_tokens")])).a.byCode, true);
  assert.equal((await run([tool(VIRGIL), { stop_reason: "refusal", content: [] }])).a.answered, true);
  const off = (await run([say("I can only answer questions about player stats this season.")], "Who should I start?")).a;
  assert.deepEqual([off.answered, off.byCode], [false, false]);
  assert.doesNotMatch((await run([say("He had 1,234 yards in 2019.")], "How was he in the past?")).a.text, /1,234/);
  assert.match((await run([tool({ player: "Nobody Here" }), say("Not found.")])).a.text, /No player named/);
  const { a, sent } = await run([tool(VIRGIL), tool(VIRGIL, "t2"), say("Slovis: 165 yards.")]);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].tool_choice.type, "none");
  assert.equal(a.results.length, 2);
});
