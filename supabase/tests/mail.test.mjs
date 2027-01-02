import test from "node:test"; import assert from "node:assert/strict";
import { decideMail, span } from "../functions/_shared/mail-rules.js";
const T = (s) => new Date(s), run = (m, n, f, at) => { const now = T(at); return decideMail(m, span(m, now), n, f, now); };
const noon = "2027-08-20T19:00:00Z", F = (failed_at, capped = true) => ({ failed_at, capped });
test("quiet below 80", () => assert.equal(run({}, 79, null, noon).send, null));
test("warns at 80, once a day", () => { const r = run({}, 80, null, noon); assert.match(r.send.title, /80 of 100/); assert.equal(run(r.told, 5, null, "2027-08-20T19:05:00Z").send, null); });
test("adds up small counts, starts over at 5pm Arizona, can warn again the next day", () => {
  let m = {}; for (let i = 0; i < 8; i++) m = run(m, 9, null, `2027-08-20T1${i}:00:00Z`).mail;
  const r = run(m, 9, null, "2027-08-20T18:00:00Z"); assert.equal(r.total, 81); assert.ok(r.send);
  assert.equal(run(r.told, 3, null, "2027-08-20T23:59:00Z").total, 84);
  const n = run(r.told, 1, null, "2027-08-21T00:05:00Z"); assert.equal(n.total, 1); assert.ok(run(n.told, 80, null, "2027-08-21T02:00:00Z").send); });
test("failure at the cap says when it resets", () => { const r = run({}, 97, F("2027-08-20T18:59:00Z"), noon); assert.match(r.send.body, /hit Resend.*5:00 PM/); assert.equal(run(r.told, 0, F("2027-08-20T19:30:00Z"), "2027-08-20T20:00:00Z").send, null); assert.ok(run(r.told, 0, F("2027-08-21T01:30:00Z"), "2027-08-21T01:31:00Z").send); });
test("failure just before the reset still blames the cap", () => assert.match(run({ upto: "2027-08-20T23:55:00Z", total: 99 }, 0, F("2027-08-20T23:58:00Z"), "2027-08-21T00:02:00Z").send.body, /hit Resend/));
test("other failures point elsewhere", () => assert.match(run({}, 3, F("2027-08-20T18:59:00Z", false), noon).send.body, /probably not the daily limit/));
test("overnight waits until 7am", () => { const r = run({}, 90, F("2027-08-20T09:00:00Z"), "2027-08-20T09:01:00Z"); assert.equal(r.send, null); assert.ok(run(r.mail, 0, F("2027-08-20T09:00:00Z"), "2027-08-20T14:01:00Z").send); });
test("no device reached: tries again", () => assert.ok(run(run({}, 80, null, noon).mail, 0, null, "2027-08-20T19:05:00Z").send));
test("spans join up with no gap", () => { const a = run({}, 1, null, noon); assert.equal(span(a.mail, T("2027-08-20T19:05:00Z")).from, "2027-08-20T18:59:30.000Z"); });
