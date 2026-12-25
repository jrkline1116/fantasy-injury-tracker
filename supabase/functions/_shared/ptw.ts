// Points to Win: each minute, score the active targets from ESPN's live box scores and push alerts.
// These alerts skip quiet hours on purpose: they only matter while the game is on.
import { deliver, type Admin } from "./core.ts";
import { evaluate, nextAlerts, readGame } from "./ptw-engine.js";

const HOUR = 3600e3;
const MAX_PER_USER = 30;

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
  const games = new Map<string, any>();
  let failed = 0;
  await Promise.all(ids.map(async (id) => {
    const k = kickoff.get(id);
    if (k == null) return;                                                              // not an NFL game we know
    if (k > now.getTime()) { games.set(id, { state: "pre", detail: "", players: new Map() }); return; }
    try { games.set(id, readGame(await espn(`/apis/site/v2/sports/football/nfl/summary?event=${id}`))); }
    catch (e) { failed++; console.error("ptw game", id, (e as Error).message); }
  }));

  let pushed = 0, finished = 0;
  for (const t of targets as any[]) {
    try {
      const ev = evaluate(t.data, games);
      const { alerts, sent } = nextAlerts(t.data, ev, t.sent ?? {}, t.data.opts ?? {});
      if (alerts.length) {
        pushed += await deliver(admin, alerts.map((a: any) => ({
          user_id: t.user_id, kind: "ptw", title: a.title, lines: [{ team: "", text: a.text }],
          dedupe_key: `ptw:${t.id}:${a.key}`, held_until: null, push: true,
        })) as any);
      }
      const done = !!sent.final || now.getTime() - new Date(t.created_at).getTime() > 8 * 24 * HOUR;
      if (alerts.length || done) await admin.from("ptw_targets").update({ sent, done }).eq("id", t.id);
      if (done) finished++;
    } catch (e) { console.error("ptw target", t.id, e); }
  }
  return { targets: targets.length, games: games.size, failed, pushed, finished };
}
