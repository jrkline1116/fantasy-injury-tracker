// Pickup alerts: a top 10 running back is Doubtful, Out, on IR, or expected to miss his game, and the back who takes over
// is unclaimed in a league you linked. It doesn't matter whose team the hurt player is on.
// One alert per hurt player per week. Comes through quiet hours, like ruled-out alerts.
import { deliver, inChunks, normName, shortName, teamOff, weekStart, word, type Admin, type AlertRow, type Line, type WeekCtx } from "./core.ts";
import { syncLeague } from "./leagues.ts";
import { expectedToMiss, isFree, nextBack, OPENS, parseBackfields } from "./pickup-rules.js";

const BACKFIELDS = "https://fantasyfootballassist.com/handcuffs/data/backfields.js";
// Looks back this far instead of only at the newest change, so a back hurt during a game is caught once it's over.
const WINDOW_MS = 6 * 3600e3;
const FRESH_MS = 5 * 60e3;

type Back = { id: string; full_name: string; search_name: string; pos: string; team: string; depth_order: number | null; status?: string };

export async function pickupAlerts(admin: Admin, now: Date, week: WeekCtx) {
  const { data: sets, error: e0 } = await admin.from("user_settings").select("user_id").eq("pickups", true);
  if (e0) throw e0;
  if (!sets?.length) return { skipped: "nobody has it on" };

  const since = new Date(now.getTime() - WINDOW_MS).toISOString();
  const [ev, notes] = await Promise.all([
    admin.from("status_events").select("player_id").gte("created_at", since).in("from_status", ["ACT", "Q", "D"]).in("to_status", [...OPENS]),
    admin.from("player_status").select("player_id,detail").eq("status", "Q").gte("updated_at", since),
  ]);
  if (ev.error) throw ev.error;
  if (notes.error) throw notes.error;
  const ids = [...new Set([...(ev.data ?? []).map((x) => x.player_id), ...(notes.data ?? []).filter((x) => expectedToMiss(x.detail)).map((x) => x.player_id)])];
  if (!ids.length) return { hurt: 0 };

  const cols = "id,full_name,search_name,pos,team,depth_order";
  const hurtRows = (await inChunks<Back>(ids, (c) => admin.from("nfl_players").select(cols).eq("pos", "RB").not("team", "is", null).in("id", c)))
    .filter((p) => !week.live.has(p.team));
  if (!hurtRows.length) return { hurt: 0 };
  const backs = await inChunks<Back>([...new Set(hurtRows.map((p) => p.team))], (c) => admin.from("nfl_players").select(cols).eq("pos", "RB").in("team", c));
  const stats = new Map((await inChunks<{ player_id: string; status: string }>(backs.map((b) => b.id), (c) => admin.from("player_status").select("player_id,status").in("player_id", c))).map((s) => [s.player_id, s.status]));
  for (const b of backs) b.status = stats.get(b.id) ?? "ACT";

  const fields = await fetch(BACKFIELDS).then((r) => r.ok ? r.text() : "").then(parseBackfields).catch(() => null);
  if (!fields) throw new Error("Handcuff data not available"); // tried again at the next check
  const pairs: { hurt: Back; next: Back }[] = [];
  for (const h of hurtRows) {
    const hurt = backs.find((b) => b.id === h.id);
    if (!hurt || hurt.status === "ACT") continue; // cleared since
    const field = fields.find((f: any) => (f.abbr === "LA" ? "LAR" : f.abbr) === hurt.team) ?? null;
    const next = nextBack(hurt, backs.filter((b) => b.team === hurt.team), field, normName) as Back | null;
    if (next) pairs.push({ hurt, next });
  }
  if (!pairs.length) return { hurt: hurtRows.length, top: 0 };

  const users = sets.map((s) => s.user_id);
  const teams = (await inChunks<any>(users, (c) => admin.from("user_teams").select("id,user_id,name,notify,league_team_id").not("league_team_id", "is", null).in("user_id", c))).filter((t) => !teamOff(t));
  if (!teams.length) return { top: pairs.length, teams: 0 };
  const own = await inChunks<any>([...new Set(teams.map((t) => t.league_team_id))], (c) => admin.from("league_teams").select("id,league_id").in("id", c));
  const leagueOf = new Map(own.map((x) => [x.id, x.league_id]));
  const leagueIds = [...new Set(own.map((x) => x.league_id))];
  const loadLeagues = async (l: string[]) => await inChunks<any>(l, (c) => admin.from("league_teams").select("league_id,roster,unmatched").in("league_id", c), 20);
  const leagueRows = new Map((await inChunks<any>(leagueIds, (c) => admin.from("leagues").select("*").in("id", c))).map((l) => [l.id, l]));
  let rosters = await loadLeagues(leagueIds);
  const free = (p: Back, lid: string) => isFree(p, rosters.filter((r) => r.league_id === lid), normName);

  const wk = weekStart(now).toISOString().slice(0, 10);
  const key = (uid: string, h: Back) => `pickup:${uid}:${h.id}:${wk}`;
  const sent = new Set((await inChunks<any>(pairs.flatMap((p) => users.map((u) => key(u, p.hurt))), (c) => admin.from("alerts").select("dedupe_key").in("dedupe_key", c), 50)).map((a) => a.dedupe_key));
  const open = () => pairs.flatMap((p) => teams
    .filter((t) => leagueOf.has(t.league_team_id) && !sent.has(key(t.user_id, p.hurt)) && free(p.next, leagueOf.get(t.league_team_id)))
    .map((t) => ({ ...p, team: t, league: leagueOf.get(t.league_team_id) as string })));

  // he looks available: read those leagues again first, so nobody chases a player who was just picked up
  const stale = [...new Set(open().map((o) => o.league))].filter((l) => {
    const x = leagueRows.get(l);
    return x && x.status !== "reconnect" && now.getTime() - new Date(x.synced_at ?? 0).getTime() > FRESH_MS;
  });
  const failed = new Set<string>([...leagueRows.values()].filter((l) => l.status === "reconnect").map((l) => l.id));
  for (const l of stale) { try { await syncLeague(admin, leagueRows.get(l)); } catch (e) { failed.add(l); console.error("pickup sync", l, e); } }
  if (stale.length) rosters = await loadLeagues(leagueIds);

  const byKey = new Map<string, AlertRow>();
  for (const o of open()) {
    const k = key(o.team.user_id, o.hurt);
    const line: Line = { team: o.team.name, text: failed.has(o.league) ? "looks available, but the league couldn't be checked just now" : "available now" };
    const row = byKey.get(k);
    if (row) { row.lines.push(line); continue; }
    const why = o.hurt.status === "Q" ? "expected to miss his game" : o.hurt.status === "IR" ? "on IR" : word(o.hurt.status ?? "");
    byKey.set(k, {
      user_id: o.team.user_id, kind: "pickup", title: `Pick up ${shortName(o.next)} RB, ${o.next.team}`,
      lines: [{ team: "", text: `${shortName(o.hurt)} is ${why}. ${shortName(o.next)} is next in line.` }, line],
      dedupe_key: k, player_id: o.next.id, held_until: null, push: true,
    });
  }
  return { top: pairs.length, checked: stale.length, sent: await deliver(admin, [...byKey.values()]) };
}
