// Points to Win from linked leagues (ESPN and Sleeper, not Yahoo: that needs Yahoo's written approval).
// When one side of a matchup is finished and the other still has starters left, make a target
// automatically and score it with the league's own live points. Also when both sides are down to their last few starters.
import { deliver, inChunks, normTeam, type Admin } from "./core.ts";
import { fetchEspnWeek, fetchSleeperWeek, type WeekTeam } from "./leagues.ts";
import { nextAlerts, sum } from "./ptw-engine.js";

const OUT = new Set(["O", "IR", "SUS"]);
const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

type State = "pre" | "in" | "post";
export type Row = { id: string; name: string; pos: string; team: string | null; points: number; state: State | "none"; detail: string; opp?: boolean };
type Side = "mine" | "theirs" | "both";
const LAST_FEW = 2; // most starters each team can have left when a "both" target starts

/** Which side is worth watching, or null. Exported for tests. */
export function pickSide(mine: Row[], theirs: Row[], myTotal: number, theirTotal: number, both = true): Side | null {
  const left = (rows: Row[]) => rows.filter((r) => r.state === "pre" || r.state === "in");
  const m = left(mine).length, t = left(theirs).length;
  if (m && t) return both && m <= LAST_FEW && t <= LAST_FEW ? "both" : null;
  if (m) return "mine";
  if (t && myTotal >= theirTotal) return "theirs"; // already behind with nobody left: nothing to wait for
  return null;
}

/** Turn league totals into the shape the alert rules use. Exported for tests. */
export function linkedEval(side: Side, watched: Row[], myTotal: number, theirTotal: number) {
  const total = sum(watched);
  const need = side === "theirs" ? r2(myTotal - (theirTotal - total)) : r2(theirTotal - (myTotal - total));
  const lead = side === "theirs" ? r2(theirTotal - myTotal) : r2(myTotal - theirTotal);
  return {
    rows: watched, total, need, left: r2(-lead), status: lead > 0 ? "ahead" : lead === 0 ? "tied" : "behind",
    known: true, over: watched.every((r) => r.state === "post" || r.state === "none"),
    live: watched.some((r) => r.state === "in"), started: watched.some((r) => r.state === "in" || r.state === "post"),
  };
}

async function idFor(key: string) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))).slice(0, 16);
  h[6] = (h[6] & 15) | 80; h[8] = (h[8] & 63) | 128;
  const s = [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

const SETTLE = 5 * 60e3; // league scores can trail the final whistle, so wait before calling a winner

export async function linkedTargets(admin: Admin, now: Date, espn: (path: string) => Promise<any>) {
  const { data: on, error } = await admin.from("user_settings").select("user_id,ptw").eq("ptw->>auto", "true");
  if (error) throw error;
  if (!on?.length) return { people: 0 };
  const opts = new Map(on.map((s: any) => [s.user_id, s.ptw]));
  const uts = await inChunks<any>([...opts.keys()] as string[], (c) => admin.from("user_teams").select("id,user_id,name,league_team_id, league_teams(external_team_id, leagues(*))").in("user_id", c).neq("notify", "off").not("league_team_id", "is", null));
  const byLeague = new Map<string, { league: any; teams: any[] }>();
  for (const ut of uts) {
    const league = ut.league_teams?.leagues;
    if (!league || league.platform === "yahoo" || league.status === "reconnect") continue;
    if (!byLeague.has(league.id)) byLeague.set(league.id, { league, teams: [] });
    byLeague.get(league.id)!.teams.push(ut);
  }
  if (!byLeague.size) return { people: on.length, leagues: 0 };

  const board = await espn("/apis/site/v2/sports/football/nfl/scoreboard");
  const week = Number(board.week?.number);
  if (Number(board.season?.type) !== 2 || !week) return { people: on.length, skipped: "not the regular season" };
  const game = new Map<string, { state: State; detail: string }>();
  for (const ev of board.events ?? []) {
    const t = ev.status?.type ?? {}, state: State = t.state === "in" ? "in" : t.state === "post" && t.completed ? "post" : "pre";
    for (const c of ev.competitions?.[0]?.competitors ?? []) game.set(normTeam(c.team?.abbreviation) ?? "", { state, detail: t.shortDetail ?? "" });
  }

  // Before the week's first kickoff nobody is down to their last players.
  if (![...game.values()].some((g) => g.state !== "pre")) return { people: on.length, idle: true };
  // Every minute during games and for a while after, so matchups show up right after a game ends. Otherwise every ten.
  const recent = (board.events ?? []).some((ev: any) => { const ago = now.getTime() - new Date(ev.date).getTime(); return ago >= 0 && ago < 5 * 3600e3; });
  if (now.getMinutes() % 10 && !recent && ![...game.values()].some((g) => g.state === "in")) return { people: on.length, idle: true };

  let watching = 0, pushed = 0, failed = 0;
  const one = async ({ league, teams }: { league: any; teams: any[] }) => {
    try {
      const wk = league.platform === "sleeper" ? await fetchSleeperWeek(admin, league, week) : await fetchEspnWeek(admin, league, week);
      if (!wk) return; // best ball, or a round that ends in a later week
      const ids = [...new Set([...wk.values()].flatMap((t: WeekTeam) => t.starters.map((s) => s.id)))].filter(Boolean) as string[];
      const status = new Map((await inChunks<any>(ids, (c) => admin.from("player_status").select("player_id,status").in("player_id", c))).map((s) => [s.player_id, s.status]));
      const rows = (t: WeekTeam): Row[] => t.starters.map((s) => {
        const g = s.team ? game.get(s.team) : undefined;
        const state = !g ? "none" : g.state === "pre" && OUT.has(status.get(s.id) ?? "") ? "none" : g.state;
        return { id: s.id, name: s.name, pos: s.pos === "DEF" ? "D/ST" : s.pos, team: s.team, points: r2(s.points), state, detail: g?.detail ?? "" };
      });
      for (const ut of teams) try {
        const me = wk.get(String(ut.league_teams.external_team_id)), opp = me?.oppId ? wk.get(me.oppId) : undefined;
        if (!me || !opp) continue;
        const id = await idFor(`${ut.id}:${league.season}:${week}`);
        const { data: row } = await admin.from("ptw_targets").select("*").eq("id", id).eq("user_id", ut.user_id).maybeSingle();
        const have = row && Array.isArray(row.data?.auto?.watch) && ["mine", "theirs", "both"].includes(row.data.side) ? row : null; // ignore anything we didn't write
        if (have?.done || opts.get(ut.user_id)?.skip?.includes(id)) continue;
        const mine = rows(me), theirs = rows(opp);
        const side: Side | null = have ? have.data.side : pickSide(mine, theirs, me.total, opp.total, (opts.get(ut.user_id) as any)?.both !== false);
        if (!side) continue;
        const pool = side === "mine" ? mine : side === "theirs" ? theirs : [...mine, ...theirs.map((r) => ({ ...r, opp: true }))];
        const still = pool.filter((r) => r.state === "pre" || r.state === "in").map((r) => r.id);
        // Once a target exists it keeps watching the same players, even after one of them finishes.
        const watchIds: string[] = !have ? still : side === "both" ? [...new Set([...have.data.auto.watch, ...still])] as string[] : have.data.auto.watch; // both: late lineup swaps join in
        const watched = pool.filter((r) => watchIds.includes(r.id));
        if (!watched.length) continue;
        const ev = linkedEval(side, watched, me.total, opp.total);
        // Not final while the other side can still score, for example after a late lineup swap.
        if (side !== "both" && (side === "mine" ? theirs : mine).some((r) => r.state === "pre" || r.state === "in")) ev.over = false;
        const overAt = ev.over ? have?.data.live?.overAt ?? now.toISOString() : null;
        if (ev.over && now.getTime() - new Date(overAt).getTime() < SETTLE) ev.over = false;
        const o: any = opts.get(ut.user_id) ?? {};
        const target = { side, name: ut.name, need: ev.need };
        // Already ahead when the target starts: no "you take the lead" alert, just the ending.
        const before = have ? have.sent : ev.status === "ahead" && side === "mine" ? { hit: true } : {};
        const { alerts, sent } = nextAlerts(target, ev, before, { tie: o.tie !== false, close: !!o.close, when: o.when });
        const data = { ...target, players: [], rules: {}, opts: {}, auto: { week, watch: watchIds, league: league.name }, live: { ...ev, scores: [me.total, opp.total], overAt, at: now.toISOString() } };
        // Alert first: each one goes out once by its key, so a failed save only means trying again next minute.
        if (alerts.length) pushed += await deliver(admin, alerts.map((a: any) => ({ user_id: ut.user_id, kind: "ptw", title: a.title, lines: [{ team: "", text: a.text }], dedupe_key: `ptw:${id}:${a.key}`, held_until: null, push: true })) as any);
        const { error: e2 } = await admin.from("ptw_targets").upsert({ id, user_id: ut.user_id, data, sent, done: !!(sent as any).final }, { onConflict: "id" });
        if (e2) throw e2;
        watching++;
      } catch (e) { failed++; console.error("ptw team", ut.id, (e as Error).message); }
    } catch (e) { failed++; console.error("ptw league", league.id, (e as Error).message); }
  };
  const queue = [...byLeague.values()];
  await Promise.all(Array.from({ length: 4 }, async () => { for (let x; (x = queue.shift());) await one(x); }));
  return { people: on.length, leagues: byLeague.size, watching, pushed, failed };
}
