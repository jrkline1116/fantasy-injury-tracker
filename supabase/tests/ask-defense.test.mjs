// Run: node --test supabase/tests/ask-defense.test.mjs
// ask-defense-fixture.json is real 2026 data through Week 16 (Colts, Ravens, Lions and Chiefs offenses), frozen.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defenseLookup, dstPoints, lookup, numbersOk, open, plain } from "../functions/_shared/ask-stats.js";
import { answer } from "../functions/_shared/ask-ai.js";

const raw = JSON.parse(readFileSync(new URL("./ask-defense-fixture.json", import.meta.url)));
const db = open(raw, []);
const cell = (r, row, col) => r.rows[row].cells[r.columns.indexOf(col)];

test("raw stats match ESPN's page for every game against the Colts and Ravens", () => {
  // sacks, interceptions, fumbles recovered, touchdowns: read off two ESPN screenshots, Dec 30, 2026
  const espn = {
    IND: { 1: "2110", 2: "0100", 3: "4120", 4: "2110", 5: "1000", 6: "6211", 7: "4100", 8: "4211", 9: "2110", 10: "1201", 11: "2100", 12: "0101", 14: "2010", 15: "2010", 16: "1410" },
    BAL: { 1: "2010", 2: "3100", 3: "0000", 4: "2000", 5: "4011", 6: "3010", 7: "4100", 8: "4120", 9: "1210", 10: "2110", 11: "2120", 12: "0000", 14: "1121", 15: "3100", 16: "7111" },
  };
  for (const [team, weeks] of Object.entries(espn)) for (const [w, want] of Object.entries(weeks)) {
    const g = db.dst.find((x) => x.opp === team && x.week === Number(w));
    assert.equal(`${g.sk}${g.int}${g.fr}${g.td}`, want, `${team} Week ${w}`);
  }
});
test("scoring tables", () => {
  const g = { sk: 0, int: 0, fr: 0, td: 0, sf: 0, blk: 0, pa: 20, ya: 320 };
  assert.equal(dstPoints(g), 0);
  assert.equal(dstPoints({ ...g, sk: 3, int: 1, td: 1, pa: 0, ya: 90 }), 21);
  assert.equal(dstPoints({ ...g, pa: 46, ya: 600 }), -12);
});
test("Colts by quarterback, without naming the quarterbacks", () => {
  const r = defenseLookup(db, { offense: "Colts", by_quarterback: true });
  assert.deepEqual(r.rows.map((x) => [x.label, x.weeks]), [["Against Daniel Jones", "1–11"], ["Against Anthony Richardson", "12, 14–16"]]);
  assert.deepEqual([cell(r, 0, "Sacks/game"), cell(r, 1, "Sacks/game")], ["2.5", "1.3"]);
  assert.ok(r.notes.some((n) => /Anthony Richardson 21% of snaps in Week 8/.test(n)));
});
test("a quarterback who left early doesn't get the game", () => {
  const r = defenseLookup(db, { offense: "BAL", by_quarterback: true });
  assert.equal(r.rows.find((x) => /Fagnano/.test(x.label)).weeks, "8–9");
  assert.equal(r.rows.find((x) => /Lamar/.test(x.label)).weeks, "1–4");
});
test("which defense to play: each one's next opponent, with that team's current quarterback", () => {
  const r = defenseLookup(db, { compare_defenses: ["CIN", "Browns"] });
  assert.deepEqual(r.rows.map((x) => x.label), ["Bengals defense, facing the Ravens", "Browns defense, facing the Colts"]);
  assert.deepEqual([cell(r, 0, "Opponent's QB"), cell(r, 1, "Opponent's QB")], ["Jacoby Brissett", "Anthony Richardson"]);
  assert.match(r.changes[0], /^Better matchup.*Bengals defense/);
  assert.match(plain(r), /^Going by past games, the better matchup is the Bengals defense, facing the Ravens\. Defenses averaged 7\.8 points against Jacoby Brissett and 6\.5 points against Anthony Richardson\.$/);
  assert.ok(r.notes.some((n) => /Ravens going into Week 17: Lamar Jackson \(QB\) out, thumb/.test(n)));
});
test("who was hurt shows up", () => {
  const gibbs = defenseLookup(db, { offense: "DET", groups: [{ with_player: "Jahmyr Gibbs" }, { without_player: "Gibbs" }] });
  assert.equal(gibbs.rows[1].weeks, "14");
  assert.ok(gibbs.context.includes("Lions: Jahmyr Gibbs (RB) out, ankle, Week 14"));
  const kc = defenseLookup(db, { offense: "KC", groups: [{ without_player: "Kenneth Walker" }] });
  assert.ok(kc.context.includes("Chiefs: Kenneth Walker III (RB) out, groin, Weeks 10–12"));
  assert.match(kc.log.rows[0].at(-1), /Kenneth Walker III \(RB\) out, groin/);
  const goff = lookup(db, { player: "Jared Goff" });
  assert.match(goff.log.rows.find((x) => x[0] === "14").at(-1), /Jahmyr Gibbs/);
  assert.ok(!lookup(db, { player: "Jahmyr Gibbs" }).context.some((c) => /Gibbs/.test(c))); // not his own teammate
});
test("problems are said plainly", () => {
  assert.equal(defenseLookup(db, { offense: "XX" }).code, "no_team");
  assert.equal(defenseLookup(db, {}).code, "no_team");
  assert.equal(defenseLookup(db, { offense: "IND", groups: [{ quarterback: "Lamar Jackson" }] }).code, "not_found");
  assert.equal(defenseLookup(open({ ...raw, dst: undefined, next: undefined, missing: undefined }, []), { offense: "IND" }).code, "no_data");
  assert.equal(defenseLookup(open({ ...raw, next: [] }, []), { compare_defenses: ["CIN", "CLE"] }).code, "no_next");
});
test("the check on the AI's numbers knows minus signs and injuries", () => {
  const r = [defenseLookup(db, { offense: "KC", groups: [{ with_player: "Kenneth Walker" }, { without_player: "Kenneth Walker" }] })];
  const x = cell(r[0], 1, "D/ST points/game");
  assert.ok(parseFloat(x) < 0);
  assert.ok(numbersOk(`Defenses averaged ${x} points without him, in Weeks 10–12.`, "", r));
  assert.ok(numbersOk(`Defenses averaged minus ${x.slice(1)} points without him.`, "", r));
  assert.ok(!numbersOk(`Defenses averaged ${x}7 points without him.`, "", r));
  assert.ok(!numbersOk("Defenses averaged -23.3 points allowed.", "", r)); // 23.3 is right, the sign isn't
});
test("no broken values for any team, and the AI step picks the right tool", async () => {
  for (const t of ["IND", "BAL", "DET", "KC"]) for (const req of [{ offense: t }, { offense: t, by_quarterback: true }, { offense: t, groups: [{ last_games: 3 }, { from_week: 17 }] }]) {
    const r = defenseLookup(db, req);
    assert.ok(r.ok && !/NaN|undefined|Infinity|null/.test(JSON.stringify(r)), JSON.stringify(req));
    assert.ok(numbersOk(plain(r), "", [r]), plain(r));
  }
  const script = [{ stop_reason: "tool_use", content: [{ type: "tool_use", id: "a", name: "defense_stats", input: { compare_defenses: ["CIN", "CLE"] } }] }, { stop_reason: "end_turn", content: [{ type: "text", text: "Going by past games, the Bengals have the better matchup: defenses averaged 7.8 points against Jacoby Brissett. Lamar Jackson is out." }] }], sent = [];
  const a = await answer({ db, question: "Should I play the Bengals or Browns defense?", model: "claude-haiku-5-5", usage: { in: 0, out: 0 }, call: async (b) => { sent.push(structuredClone(b)); return script.shift(); } });
  assert.deepEqual([a.answered, a.byCode], [true, false]);
  assert.ok(sent[1].messages[2].content[0].content.includes("Lamar Jackson"));
  assert.ok(!sent[1].messages[2].content[0].content.includes("Offense was missing"));
});
