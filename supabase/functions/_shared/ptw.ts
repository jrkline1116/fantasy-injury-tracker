// Points to Win: each minute, score the active targets from live stats and push alerts.
// Sleeper's stats usually show a play sooner than ESPN's box score, so both are read (see ptw-sleeper.js).
// ESPN alone still works if Sleeper is down.
// These alerts skip quiet hours on purpose: they only matter while the game is on.
import { deliver, inChunks, type Admin } from "./core.ts";
import { evaluate, nextAlerts, readGame } from "./ptw-engine.js";
import { evaluateBoth, fromSleeper } from "./ptw-sleeper.js";

const HOUR = 3600e3;
const MAX_PER_USER = 30;
const LATE = 3 * 60e3;   // with Sleeper missing, how long a lead change must last before ESPN alone is believed
const SETTLE = 5 * 60e3; // after the last whistle, how long to wait for the two sources to match

/** Sleeper's stats for these ESPN player ids, or null if it didn't answer. Regular season only: week numbers restart in the playoffs. */
async function sleeperStats(admin: Admin, weeks: Map<string, Set<string>>): Promise<Map<string, any> | null> {
  try {
    const out = new Map<string, any>();
    const ids = [...new Set([...weeks.values()].flatMap((s) => [...s]))];
    const people = await inChunks<{ id: string; espn_id: string }>(ids, (c) => admin.from("nfl_players").select("id,espn_id").in("espn_id", c));
    if (!people.length) return out;
    for (const [week, wanted] of weeks) {
      const res = await fetch(`https://api.sleeper.app/v1/stats/nfl/regular/${week}`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`Sleeper stats ${res.status}`);
      const stats = await res.json();
      if (!stats || !Object.keys(stats).length) throw new Error("Sleeper stats were empty");
      for (const p of people) if (wanted.has(p.espn_id) && stats[p.id]) out.set(p.espn_id, fromSleeper(stats[p.id]));
    }
    return out;
  } catch (e) { console.error("ptw sleeper", (e as Error).message); return null; }
}

// espn: the tick function's fetcher, which already copes with ESPN blocking a host or user agent
export async function pointsToWin(admin: Admin, now: Date, espn: (path: string) => Promise<any>) {
  const { data, error } = await admin.from("ptw_targets").select("*").eq("done", false).order("created_at", { ascending: false }).limit(5000);
  if (error) throw error;
  const perUser = new Map<string, number>(), stale: string[] = [];
  const targets = (data ?? []).filter((t: any) => {
    if (t.data?.auto) { // made from a linked league: scored in ptw-linked.ts, only tidied up here
      if (now.getTime() - new Date(t.created_at).getTime() > 8 * 24 * HOUR) stale.push(t.id);
      return false;
    }
    const n = (perUser.get(t.user_id) ?? 0) + 1;
    perUser.set(t.user_id, n);
    return n <= MAX_PER_USER && Array.isArray(t.data?.players) && t.data.players.length > 0 && t.data.players.length <= 12;
  });
  if (stale.length) await admin.from("ptw_targets").update({ done: true }).in("id", stale);
  if (!targets.length) return { targets: 0 };

  const ids = [...new Set(targets.flatMap((t: any) => t.data.players.map((p: any) => String(p.game))))].filter((x) => /^\d{5,12}$/.test(x as string)) as string[];
  const { data: rows } = await admin.from("games").select("id,kickoff").in("id", ids);
  const kickoff = new Map((rows ?? []).map((g: any) => [g.id, new Date(g.kickoff).getTime()]));
  const games = new Map<string, any>(), weekOf = new Map<string, string>();
  let failed = 0;
  await Promise.all(ids.map(async (id) => {
    const k = kickoff.get(id);
    if (k == null) return;                                                              // not an NFL game we know
    if (k > now.getTime()) { games.set(id, { state: "pre", detail: "", players: new Map() }); return; }
    try {
      const summary = await espn(`/apis/site/v2/sports/football/nfl/summary?event=${id}`), h = summary?.header;
      games.set(id, readGame(summary));
      if (Number(h?.season?.type) === 2 && h.season.year && h.week) weekOf.set(id, `${h.season.year}/${h.week}`);
    }
    catch (e) { failed++; console.error("ptw game", id, (e as Error).message); }
  }));

  // which players to look up on Sleeper, by "season/week"
  const weeks = new Map<string, Set<string>>();
  for (const t of targets as any[]) for (const p of t.data.players) {
    const w = weekOf.get(String(p.game));
    if (!w || String(p.id).startsWith("dst:") || games.get(String(p.game))?.state === "pre") continue;
    if (!weeks.has(w)) weeks.set(w, new Set());
    weeks.get(w)!.add(String(p.id));
  }
  const sleeper = weeks.size ? await sleeperStats(admin, weeks) : new Map<string, any>();

  let pushed = 0, finished = 0;
  for (const t of targets as any[]) {
    try {
      const before = t.sent ?? {};
      let ev: any = evaluateBoth(t.data, games, sleeper), overAt = before.overAt;
      if (ev.over) {
        overAt ??= now.toISOString();
        // ESPN's box score decides the result, once Sleeper matches it or it has had time to catch up
        if (ev.agree || now.getTime() - new Date(overAt).getTime() >= SETTLE) ev = evaluate(t.data, games);
        else ev.over = false;
      } else overAt = undefined;
      // Sleeper may have put them ahead, so ESPN alone being behind doesn't mean the lead is gone
      const hold = before.hit && !before.lost && !ev.over && ev.sure === false && ev.status !== "ahead";
      // The lead can change hands for real when both sides are playing, so there it only waits a few minutes
      const flip = t.data.side === "both" && !ev.over && ev.sure === false && before.lead && ev.status !== before.lead;
      const flipAt = flip ? before.flipAt ?? now.toISOString() : undefined;
      const wait = flip && now.getTime() - new Date(flipAt).getTime() < LATE;
      const { alerts, sent } = hold || wait ? { alerts: [], sent: { ...before } } : nextAlerts(t.data, ev, before, t.data.opts ?? {});
      if (overAt) sent.overAt = overAt; else delete sent.overAt;
      if (flipAt && wait) sent.flipAt = flipAt; else delete sent.flipAt;
      if (alerts.length) {
        pushed += await deliver(admin, alerts.map((a: any) => ({
          user_id: t.user_id, kind: "ptw", title: a.title, lines: [{ team: "", text: a.text }],
          dedupe_key: `ptw:${t.id}:${a.key}`, held_until: null, push: true,
        })) as any);
      }
      const done = !!sent.final || now.getTime() - new Date(t.created_at).getTime() > 8 * 24 * HOUR;
      if (alerts.length || done || overAt !== before.overAt || sent.lead !== before.lead || sent.flipAt !== before.flipAt) await admin.from("ptw_targets").update({ sent, done }).eq("id", t.id);
      if (done) finished++;
    } catch (e) { console.error("ptw target", t.id, e); }
  }
  return { targets: targets.length, games: games.size, failed, sleeper: sleeper ? sleeper.size : "failed", pushed, finished };
}
