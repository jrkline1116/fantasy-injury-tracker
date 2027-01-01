// Run: deno test -A supabase/tests/pickups-run.test.ts    The whole job against stand-in tables. Sends nothing.
import { pickupAlerts } from "../functions/_shared/pickups.ts";
import assert from "node:assert/strict";
const now = new Date("2026-12-31T23:37:00Z"), at = "2026-12-31T23:35:02Z";
const rb = (id: string, full_name: string, depth_order: number) => ({ id, full_name, search_name: full_name.toLowerCase(), pos: "RB", team: "SF", depth_order });
const ro = (...ids: string[]) => ids.map((player_id) => ({ player_id }));
function setup(o: any = {}) {
  const t: Record<string, any[]> = {
    user_settings: [{ user_id: "u1", pickups: true }, { user_id: "u2", pickups: false }],
    status_events: [{ player_id: "1", from_status: "Q", to_status: "D", created_at: o.at ?? at }],
    player_status: [{ player_id: "1", status: o.status ?? "D", detail: "", updated_at: at }],
    nfl_players: [rb("1", "Christian McCaffrey", 1), rb("2", "Kaelon Black", 2), rb("3", "Jordan James", 4)],
    user_teams: [{ id: "a", user_id: "u1", name: "Open team", notify: "inherit", league_team_id: "A1" }, { id: "b", user_id: "u1", name: "Taken team", notify: "inherit", league_team_id: "B1" },
      { id: "c", user_id: "u1", name: "Off team", notify: "off", league_team_id: "A1" }, { id: "d", user_id: "u2", name: "Not opted in", notify: "inherit", league_team_id: "A1" }],
    league_teams: [{ id: "A1", league_id: "A", roster: ro("9"), unmatched: [] }, { id: "A2", league_id: "A", roster: ro("1"), unmatched: [] }, { id: "B1", league_id: "B", roster: ro("2"), unmatched: [] }],
    leagues: [{ id: "A", platform: "x", status: "ok", synced_at: o.synced ?? now.toISOString() }, { id: "B", status: "ok", synced_at: now.toISOString() }],
    alerts: [], push_subscriptions: [], league_secrets: [],
  };
  const from = (name: string) => {
    let rows = t[name]; if (!rows) throw new Error("no table " + name);
    const q: any = {
      select: () => q, order: () => q, update: () => q, maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
      eq: (k: string, v: any) => (rows = rows.filter((r) => r[k] === v), q), in: (k: string, v: any[]) => (rows = rows.filter((r) => v.includes(r[k])), q),
      gte: (k: string, v: any) => (rows = rows.filter((r) => Date.parse(r[k]) >= Date.parse(v)), q), not: (k: string) => (rows = rows.filter((r) => r[k] != null), q),
      upsert: (x: any[]) => { const add = x.filter((r) => !t[name].some((y) => y.dedupe_key === r.dedupe_key)).map((r) => ({ ...r, held_until: "test: don't push" })); t[name].push(...add); rows = add; return q; },
      then: (f: any, r: any) => Promise.resolve({ data: rows, error: null }).then(f, r),
    };
    return q;
  };
  return { t, admin: { from } as any };
}
const week = (live: string[] = []) => ({ live: new Set(live), started: new Set<string>(), played: new Set<string>() });
const back = (name: string, l2: number, half: number) => ({ id: name, name, l2, l2g: 2, rank: { half } });
const sf = { abbr: "SF", starter: "Christian McCaffrey", handcuff: "Kaelon Black", backs: [back("Christian McCaffrey", 68, 4), back("Kaelon Black", 23, 65)] };
const file = "window.FHA_DATA = " + JSON.stringify({ teams: [sf, ...Array(31).fill({ abbr: "X", backs: [] })] }) + ";";
globalThis.fetch = ((u: any) => String(u).includes("backfields") ? Promise.resolve(new Response(file)) : Promise.reject(new Error("offline"))) as any;
Deno.test("the McCaffrey case: one alert at Doubtful, only the league where Black is free, never repeated", async () => {
  const { t, admin } = setup(); await pickupAlerts(admin, now, week()); await pickupAlerts(admin, now, week());
  assert.equal(t.alerts.length, 1); console.log(t.alerts[0].title, t.alerts[0].lines);
  assert.match(t.alerts[0].title, /Kaelon Black/); assert.deepEqual(t.alerts[0].lines.map((l: any) => l.team), ["", "Open team"]); assert.equal(t.alerts[0].user_id, "u1");
});
Deno.test("waits while his game is being played", async () => { const { t, admin } = setup(); await pickupAlerts(admin, now, week(["SF"])); assert.equal(t.alerts.length, 0); });
Deno.test("old news and cleared players are ignored", async () => { for (const o of [{ at: "2026-12-30T00:00:00Z" }, { status: "ACT" }]) { const { t, admin } = setup(o); await pickupAlerts(admin, now, week()); assert.equal(t.alerts.length, 0); } });
Deno.test("if the league can't be read, it says so", async () => { const { t, admin } = setup({ synced: "2026-12-31T10:00:00Z" }); await pickupAlerts(admin, now, week()); assert.match(t.alerts[0].lines[1].text, /couldn't be checked/); });
