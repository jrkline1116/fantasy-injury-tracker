// Run: node --test supabase/tests/pickups.test.mjs
import test from "node:test"; import assert from "node:assert/strict";
import { expectedToMiss, isFree, nextBack, parseBackfields } from "../functions/_shared/pickup-rules.js";
const norm = (s) => s.toLowerCase();
const b = (id, depth_order, status = "ACT") => ({ id, search_name: id, depth_order, status });
const f = (name, l2, half, o = {}) => ({ id: "x" + name, name, l2, l2g: 2, rank: { half }, ...o });
const every = { starter: "xstar", handcuff: "xbackup", backs: [f("star", 70, 4), f("backup", 20, 60), f("third", 25, 80)] };
const backs = [b("star", 1, "D"), b("third", 2), b("backup", 3)];
test("the handcuff comes first even if the depth chart says otherwise", () => assert.equal(nextBack(backs[0], backs, every, norm).id, "backup"));
test("a hurt backup is skipped", () => assert.equal(nextBack(backs[0], [backs[0], backs[1], b("backup", 3, "O")], every, norm).id, "third"));
test("a backup getting hurt isn't news", () => assert.equal(nextBack(b("third", 2, "O"), backs, every, norm), null));
test("only top 10 backs count", () => { const r = (n) => ({ ...every, backs: [f("star", 70, n), f("backup", 20, 60)] }); assert.equal(nextBack(backs[0], backs, r(10), norm).id, "backup"); assert.equal(nextBack(backs[0], backs, r(11), norm), null); });
test("no Handcuff data, no guess", () => assert.equal(nextBack(backs[0], backs, null, norm), null));
test("nobody healthy behind him", () => assert.equal(nextBack(backs[0], [backs[0]], every, norm), null));
test("report wording", () => {
  assert.ok(expectedToMiss("McCaffrey (kidney) is expected to miss Sunday's game against the Eagles, Ian Rapoport reports."));
  assert.ok(!expectedToMiss("Smith is expected to miss Thursday's practice.")); assert.ok(!expectedToMiss("Smith isn't expected to miss Sunday's game."));
  assert.ok(!expectedToMiss("Smith is not expected to miss Sunday's game.")); assert.ok(!expectedToMiss(null));
});
test("availability: rostered, unmatched name, free, and no rosters loaded", () => {
  const p = b("backup", 2);
  assert.ok(!isFree(p, [{ roster: [{ player_id: "backup" }] }], norm)); assert.ok(!isFree(p, [{ roster: [], unmatched: ["Backup"] }], norm));
  assert.ok(isFree(p, [{ roster: [{ player_id: "star" }], unmatched: [] }], norm)); assert.ok(!isFree(p, [], norm));
});
test("bad data files are ignored", () => assert.equal(parseBackfields("<html>"), null));
