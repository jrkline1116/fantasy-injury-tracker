// Runs every minute from pg_cron. Each job decides for itself whether it's due.
//   Players + depth charts (Sleeper)   once a day
//   Schedule (ESPN scoreboard)         every 3 hours
//   Injury statuses (ESPN)             every 2 min near games, every 15 min otherwise
//   Free agent pickups                 right after each injury check
//   Held quiet-hours alerts            every run
//   Pre-game check                     every run when games are close
//   Bye-week warning                   every 30 min (sends Thursday 9am local)
//   Tuesday waiver report + auto-clear every 10 min (sends Tuesday 8am local, once per user)
//   Expired if/then rules cleanup      every hour
import { pointsToWin } from "../_shared/ptw.ts";
import { linkedTargets } from "../_shared/ptw-linked.ts";
import { syncLeague } from "../_shared/leagues.ts";
import { parsePractice, practiceDigest, savePractice } from "../_shared/practice.ts";
import { pickupAlerts } from "../_shared/pickups.ts";
import { weeklyJob } from "../_shared/weekly.ts";
import {
  adminClient, newsAlerts, byeLines, deliver, fetchAll, inChunks, json, loadUser, loadWatchers,
  localClock, mapStatus, normName, normTeam, pregameLines, pushAlert, statusAlerts, weekContext,
  type Admin, type AlertRow,
} from "../_shared/core.ts";

const SLEEPER_PLAYERS = "https://api.sleeper.app/v1/players/nfl";
const ESPN_SCOREBOARD = "/apis/site/v2/sports/football/nfl/scoreboard";
const ESPN_INJURIES = "/apis/site/v2/sports/football/nfl/injuries";
// ESPN's unofficial API sometimes blocks a host or a user agent. Try a few combinations
// and remember which one worked, so the next run starts with it.
const ESPN_HOSTS = ["https://site.api.espn.com", "https://site.web.api.espn.com"];
const ESPN_AGENTS: (Record<string, string> | undefined)[] = [
  { "user-agent": "FantasyInjuryTracker/1.0", accept: "application/json" },
  undefined,
  { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36", accept: "application/json", referer: "https://www.espn.com/" },
];
let espnPreferred = 0;
async function espnJson(path: string) {
  const combos: [string, Record<string, string> | undefined][] = [];
  for (const h of ESPN_HOSTS) for (const a of ESPN_AGENTS) combos.push([h, a]);
  const order = [...combos.keys()].sort((x, y) => (x === espnPreferred ? -1 : y === espnPreferred ? 1 : x - y));
  const tried: string[] = [];
  for (const i of order) {
    const [host, headers] = combos[i];
    try {
      const res = await fetch(host + path, headers ? { headers } : undefined);
      if (res.ok) { espnPreferred = i; return await res.json(); }
      tried.push(`${new URL(host).hostname}/${headers ? headers["user-agent"].split("/")[0] : "default"}:${res.status}`);
    } catch (e) { tried.push(`${host}:${(e as Error).message}`); }
  }
  throw new Error(`ESPN ${path.split("/").pop()} failed (${tried.join(", ")})`);
}
const FANTASY_POS = new Set(["QB", "RB", "WR", "TE", "K", "DEF", "DL", "DE", "DT", "LB", "DB", "CB", "S"]);

Deno.serve(async (req) => {
  if (req.headers.get("x-cron-secret") !== Deno.env.get("CRON_SECRET")) return new Response("forbidden", { status: 403 });
  const admin = adminClient();
  const now = new Date();
  const log: Record<string, unknown> = {};
  const state = await getState(admin);
  const due = (key: string, minutes: number) => !state.ran[key] || now.getTime() - new Date(state.ran[key]).getTime() >= minutes * 60000 - 5000;
  // info records how each job is doing, so public.server_health() (migration 020) can tell when one keeps failing.
  // bad_since is set as a job starts and cleared when it works, which also catches a run that gets cut off.
  const run = async (key: string, fn: () => Promise<unknown>) => {
    const prev = state.info[key] ?? {};
    const open = { ok_at: prev.ok_at ?? null, bad_since: prev.bad_since ?? now.toISOString(), tries: (prev.tries ?? 0) + 1, error: prev.error ?? null };
    try {
      await setState(admin, key, now, open);
      log[key] = await fn();
      await admin.from("job_state").update({ info: { ok_at: now.toISOString() } }).eq("key", key);
    } catch (e) {
      const error = String((e as Error).message ?? e);
      log[key] = `error: ${error}`; console.error(key, e);
      await admin.from("job_state").update({ info: { ...open, error: error.slice(0, 300) } }).eq("key", key);
    }
  };

  if (due("players", 20 * 60)) await run("players", () => syncPlayers(admin));
  if (due("schedule", 180) || (state.ran.schedule_failed && due("schedule", 15))) {
    await run("schedule", async () => {
      try { const r = await syncSchedule(admin); await admin.from("job_state").delete().eq("key", "schedule_failed"); return r; }
      catch (e) { await setState(admin, "schedule_failed", now); throw e; }
    });
  }

  const { data: gamesData } = await admin.from("games").select("*")
    .gte("kickoff", new Date(now.getTime() - 5 * 3600e3).toISOString())
    .lte("kickoff", new Date(now.getTime() + 8 * 86400e3).toISOString()).order("kickoff");
  const games = gamesData ?? [];
  const hot = games.some((g) => { const k = new Date(g.kickoff).getTime(); return k - now.getTime() < 3 * 3600e3 && now.getTime() - k < 4 * 3600e3; });

  if (due("injuries", hot ? 2 : 15)) {
    const week = await weekContext(admin, now);
    await run("injuries", () => pollInjuries(admin, now, !state.ran.injuries, week));
    if (state.ran.injuries) await run("pickups", () => pickupAlerts(admin, now, week));
  }
  await run("held", () => sendHeld(admin, now));
  if (games.some((g) => { const m = (new Date(g.kickoff).getTime() - now.getTime()) / 60000; return m > 0 && m <= 125; })) {
    await run("pregame", () => pregame(admin, now, games));
  }
  // Points to Win: every minute from the first kickoff until its games are over. Also every ten minutes in the day
  // before a kickoff, so a matchup that's down to its last players shows up ahead of time.
  const started = games.some((g) => new Date(g.kickoff).getTime() <= now.getTime());
  const soon = games.some((g) => { const wait = new Date(g.kickoff).getTime() - now.getTime(); return wait > 0 && wait <= 24 * 3600e3; });
  if (started || (soon && now.getMinutes() % 10 === 0)) await run("ptw", async () => {
    // each half runs even if the other fails, then a failure is reported
    const [manual, linked] = await Promise.allSettled([pointsToWin(admin, now, espnJson), linkedTargets(admin, now, espnJson)]);
    const bad = [manual, linked].find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad) throw bad.reason;
    return { manual: (manual as any).value, linked: (linked as any).value };
  });
  if (due("bye", 30)) await run("bye", () => byeWeek(admin, now, games));
  if (due("leagues", hot ? 30 : 180)) await run("leagues", async () => {
    const { data: leagues } = await admin.from("leagues").select("*").neq("status", "reconnect");
    const out: Record<string, unknown> = {};
    for (const l of leagues ?? []) {
      try { out[l.name] = await syncLeague(admin, l); } catch (e) { out[l.name] = `error: ${(e as Error).message}`; }
    }
    return out;
  });
  if (due("practice", 20)) await run("practice", () => practiceDigest(admin, now));
  if (due("weekly", 10)) await run("weekly", () => weeklyJob(admin, now));
  if (due("cleanup", 60)) await run("cleanup", async () => {
    const { count } = await admin.from("rules").delete({ count: "exact" }).lt("expires_at", new Date(now.getTime() - 86400e3).toISOString());
    return { rulesRemoved: count ?? 0 };
  });

  return json({ ok: true, hot, log });
});

async function getState(admin: Admin): Promise<{ ran: Record<string, string>; info: Record<string, any> }> {
  const { data } = await admin.from("job_state").select("key,ran_at,info");
  return { ran: Object.fromEntries((data ?? []).map((r) => [r.key, r.ran_at])), info: Object.fromEntries((data ?? []).map((r) => [r.key, r.info])) };
}
async function setState(admin: Admin, key: string, when: Date, info: unknown = null) {
  await admin.from("job_state").upsert({ key, ran_at: when.toISOString(), info });
}

/* ---------- players and depth charts from Sleeper ---------- */
async function syncPlayers(admin: Admin) {
  const res = await fetch(SLEEPER_PLAYERS);
  if (!res.ok) throw new Error(`Sleeper players ${res.status}`);
  const all = await res.json() as Record<string, any>;
  // ESPN ids we learned from the injury feed (2.9.1): keep them when Sleeper has none
  const known = new Map((await fetchAll<{ id: string; espn_id: string }>(
    (a, b) => admin.from("nfl_players").select("id,espn_id").not("espn_id", "is", null).order("id").range(a, b))).map((r) => [r.id, r.espn_id]));
  const rows: Record<string, unknown>[] = [];
  for (const p of Object.values(all)) {
    const pos = p.position === "DEF" ? "DEF" : p.position;
    if (!FANTASY_POS.has(pos)) continue;
    if (!p.team && !p.active) continue;
    const full = pos === "DEF" ? `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() : (p.full_name ?? `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim());
    if (!full) continue;
    const depthOk = p.depth_chart_position && String(p.depth_chart_position).replace(/^[LR]/, "") === pos;
    rows.push({
      id: String(p.player_id), full_name: full, search_name: normName(full), pos, team: p.team ?? null,
      depth_order: depthOk ? (p.depth_chart_order ?? null) : (pos === "QB" || pos === "RB" ? (p.depth_chart_order ?? null) : null),
      espn_id: p.espn_id ? String(p.espn_id) : (known.get(String(p.player_id)) ?? null),
      // Sleeper knows about IR / PUP / NFI / suspensions that ESPN's injury feed leaves out
      sleeper_status: mapStatus(p.injury_status ?? (p.status && p.status !== "Active" ? p.status : null)),
      // the injury itself, shown on the injury report (2.9.0, migration 015)
      injury_body_part: p.injury_body_part ? String(p.injury_body_part).slice(0, 40) : null,
      injury_start: /^\d{4}-\d{2}-\d{2}$/.test(String(p.injury_start_date ?? "")) ? p.injury_start_date : null,
      updated_at: new Date().toISOString(),
    });
  }
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await admin.from("nfl_players").upsert(rows.slice(i, i + 500), { onConflict: "id" });
    if (error) throw error;
  }
  return { players: rows.length };
}

/* ---------- schedule from ESPN ---------- */
async function syncSchedule(admin: Admin) {
  const d = await espnJson(ESPN_SCOREBOARD);
  const events = [...(d.events ?? [])];
  // also load next week, so Tuesday's waiver report knows next week's byes
  const wk = Number(d.week?.number), type = Number(d.season?.type);
  let nextWeek: unknown = null;
  if (wk && type === 2 && wk < 18) {
    try {
      const n = await espnJson(`${ESPN_SCOREBOARD}?seasontype=2&week=${wk + 1}${d.season?.year ? `&dates=${d.season.year}` : ""}`);
      for (const ev of n.events ?? []) events.push({ ...ev, week: ev.week ?? { number: wk + 1 } });
      nextWeek = (n.events ?? []).length;
    } catch (e) { nextWeek = `error: ${(e as Error).message}`; }
  }
  const rows = events.map((ev: any) => {
    const cs = ev.competitions?.[0]?.competitors ?? [];
    return {
      id: String(ev.id), season: ev.season?.year ?? d.season?.year ?? null, week: ev.week?.number ?? d.week?.number ?? null,
      kickoff: ev.date, state: ev.status?.type?.state ?? null,
      home: normTeam(cs.find((c: any) => c.homeAway === "home")?.team?.abbreviation),
      away: normTeam(cs.find((c: any) => c.homeAway === "away")?.team?.abbreviation),
    };
  }).filter((r: any) => r.home && r.away && r.kickoff);
  if (rows.length) {
    const { error } = await admin.from("games").upsert(rows, { onConflict: "id" });
    if (error) throw error;
  }
  return { games: rows.length, nextWeek };
}

/* ---------- injury statuses from ESPN ---------- */
type Inj = { espnId: string | null; name: string; team: string | null; status: string; detail: string | null };
/** ESPN notes sometimes arrive truncated ("... limited in practice .."). Tidy the ends. */
function cleanNote(raw?: string | null): string | null {
  if (!raw) return null;
  let t = String(raw).replace(/\s+/g, " ").trim().replace(/[.\u2026]{2,}$/, "").trim();
  if (!t) return null;
  if (!/[.!?]$/.test(t)) t += ".";
  return t.slice(0, 300);
}
function extractInjuries(data: unknown): Inj[] {
  const out: Inj[] = [];
  const walk = (o: any, team?: string | null) => {
    if (Array.isArray(o)) { o.forEach((x) => walk(x, team)); return; }
    if (!o || typeof o !== "object") return;
    const here = typeof o.abbreviation === "string" && o.abbreviation.length <= 4 ? o.abbreviation : team;
    if (o.athlete && typeof o.athlete === "object" && typeof o.status === "string") {
      const a = o.athlete;
      const id = a.id ? String(a.id) : (JSON.stringify(a.links ?? "").match(/\/id\/(\d+)/)?.[1] ?? null);
      out.push({ espnId: id, name: a.displayName ?? a.fullName ?? "", team: normTeam(a.team?.abbreviation ?? here ?? null), status: o.status, detail: cleanNote(o.shortComment ?? o.longComment ?? o.type?.description ?? null) });
      return;
    }
    for (const k of Object.keys(o)) walk(o[k], here);
  };
  walk(data);
  return out;
}

async function pollInjuries(admin: Admin, now: Date, firstRun: boolean, week: Awaited<ReturnType<typeof weekContext>>) {
  const entries = extractInjuries(await espnJson(ESPN_INJURIES));
  if (entries.length < 50) throw new Error(`injury feed looked incomplete (${entries.length} entries); skipped`);

  const players = await fetchAll<{ id: string; espn_id: string | null; search_name: string; team: string | null; sleeper_status: string | null }>(
    (a, b) => admin.from("nfl_players").select("id,espn_id,search_name,team,sleeper_status").order("id").range(a, b));
  const byEspn = new Map<string, string>();
  const hasEspn = new Set<string>(), learned = new Map<string, string>();
  const byName = new Map<string, { id: string; team: string | null }[]>();
  for (const p of players) {
    if (p.espn_id) { byEspn.set(p.espn_id, p.id); hasEspn.add(p.id); }
    const arr = byName.get(p.search_name) ?? []; arr.push(p); byName.set(p.search_name, arr);
  }

  const rank: Record<string, number> = { ACT: 0, Q: 1, D: 2, O: 3, SUS: 4, IR: 5 };
  const next = new Map<string, { status: string; detail: string | null }>();
  for (const e of entries) {
    let pid = e.espnId ? byEspn.get(e.espnId) : undefined;
    if (!pid) {
      const c = byName.get(normName(e.name)) ?? [];
      pid = (c.find((x) => x.team === e.team) ?? (c.length === 1 ? c[0] : undefined))?.id;
      // Sleeper has no ESPN id for some players (e.g. Michael Penix): learn it here so news and links work
      if (pid && e.espnId && !hasEspn.has(pid)) { learned.set(pid, e.espnId); byEspn.set(e.espnId, pid); hasEspn.add(pid); }
    }
    if (!pid) continue;
    const code = mapStatus(e.status);
    const prev = next.get(pid);
    if (!prev || rank[code] > rank[prev.status]) next.set(pid, { status: code, detail: e.detail });
  }

  for (const [id, espnId] of learned) {
    const { error } = await admin.from("nfl_players").update({ espn_id: espnId }).eq("id", id).is("espn_id", null);
    if (error) console.error("learn espn_id", id, error);
  }

  // players ESPN doesn't list but Sleeper says are unavailable long-term
  for (const p of players) {
    if (!p.sleeper_status || !["IR", "SUS"].includes(p.sleeper_status)) continue;
    if (!next.has(p.id)) next.set(p.id, { status: p.sleeper_status, detail: null });
  }

  const current = await fetchAll<{ player_id: string; status: string; detail: string | null }>(
    (a, b) => admin.from("player_status").select("player_id,status,detail").order("player_id").range(a, b));
  const cur = new Map(current.map((c) => [c.player_id, c]));
  const changes: { playerId: string; from: string; to: string; eventId?: string | number }[] = [];
  for (const [pid, v] of next) if ((cur.get(pid)?.status ?? "ACT") !== v.status) changes.push({ playerId: pid, from: cur.get(pid)?.status ?? "ACT", to: v.status });
  for (const [pid, c] of cur) if (!next.has(pid) && c.status !== "ACT") changes.push({ playerId: pid, from: c.status, to: "ACT" });
  // notes that changed without a status change: saved quietly, no alert
  const noteOnly = [...next].filter(([pid, v]) => {
    const c = cur.get(pid);
    return c && c.status === v.status && (c.detail ?? null) !== (v.detail ?? null);
  }).map(([pid, v]) => ({ player_id: pid, status: v.status, detail: v.detail, updated_at: new Date().toISOString() }));

  const clears = changes.filter((c) => c.to === "ACT").length;
  if (!firstRun && clears > 150) throw new Error(`${clears} players cleared at once; feed probably partial, skipped`);

  const fresh = [...next].filter(([pid, v]) => (cur.get(pid)?.detail ?? null) !== (v.detail ?? null)).map(([pid, v]) => ({ playerId: pid, note: v.detail }));
  const practiceSaved = await savePractice(admin, fresh, now).catch((e) => { console.error("practice", e); return 0; });
  const stamp = now.toISOString();
  const upserts = [...changes.map((c) => ({ player_id: c.playerId, status: c.to, detail: next.get(c.playerId)?.detail ?? null, updated_at: stamp })), ...noteOnly];
  for (let i = 0; i < upserts.length; i += 500) {
    const { error } = await admin.from("player_status").upsert(upserts.slice(i, i + 500), { onConflict: "player_id" });
    if (error) throw error;
  }
  // injury news: notes that changed while the status stayed the same
  let newsPushed = 0;
  if (!firstRun) {
    const news = noteOnly.filter((n) => n.detail && !parsePractice(n.detail, now)).map((n) => ({ playerId: n.player_id, note: n.detail as string }));
    if (news.length) {
      const nctx = await loadWatchers(admin, news.map((n) => n.playerId));
      if (nctx) newsPushed = await deliver(admin, newsAlerts(nctx, news, { now, week }));
    }
  }
  if (!changes.length) return { entries: entries.length, changes: 0, notes: noteOnly.length, practiceSaved, newsPushed };
  const { data: ev } = await admin.from("status_events")
    .insert(changes.map((c) => ({ player_id: c.playerId, from_status: c.from, to_status: c.to }))).select("id,player_id");
  for (const c of changes) c.eventId = ev?.find((x) => x.player_id === c.playerId)?.id;
  if (firstRun) return { entries: entries.length, seeded: changes.length };

  const ctx = await loadWatchers(admin, changes.map((c) => c.playerId));
  if (!ctx) return { entries: entries.length, changes: changes.length, alerts: 0 };
  for (const c of changes) ctx.statuses.set(c.playerId, c.to);
  const pushed = await deliver(admin, statusAlerts(ctx, changes, { now, week }));
  if (ctx.fired.length) await admin.from("rules").update({ fired_at: now.toISOString() }).in("id", ctx.fired);
  return { entries: entries.length, changes: changes.length, pushed, rulesFired: ctx.fired.length };
}

/* ---------- alerts held for quiet hours ---------- */
async function sendHeld(admin: Admin, now: Date) {
  const { data } = await admin.from("alerts").select("*").is("pushed_at", null).eq("push", true)
    .not("held_until", "is", null).lte("held_until", now.toISOString()).limit(200);
  for (const a of data ?? []) await pushAlert(admin, a);
  return { sent: data?.length ?? 0 };
}

/* ---------- pre-game check ---------- */
async function pregame(admin: Admin, now: Date, games: any[]) {
  const groups = new Map<string, Set<string>>();
  for (const g of games) {
    const mins = (new Date(g.kickoff).getTime() - now.getTime()) / 60000;
    if (mins <= 0 || mins > 125) continue;
    const key = new Date(g.kickoff).toISOString();
    const s = groups.get(key) ?? new Set<string>(); s.add(g.home); s.add(g.away); groups.set(key, s);
  }
  let sent = 0;
  for (const [kick, playing] of groups) {
    const mins = Math.round((new Date(kick).getTime() - now.getTime()) / 60000);
    const pl = await inChunks<{ id: string }>([...playing], (t) => admin.from("nfl_players").select("id").in("team", t), 40);
    const starters = await inChunks<{ user_id: string }>(pl.map((p) => p.id), (ids) => admin.from("roster").select("user_id").eq("slot", "start").in("player_id", ids));
    const users = [...new Set(starters.map((s) => s.user_id))];
    if (!users.length) continue;
    const { data: sets } = await admin.from("user_settings").select("user_id,tx_on,tx_minutes").in("user_id", users);
    const setMap = new Map((sets ?? []).map((s) => [s.user_id, s]));
    for (const uid of users) {
      const s = setMap.get(uid) ?? { tx_on: true, tx_minutes: 10 };
      if (!s.tx_on || mins > s.tx_minutes) continue;
      const key = `pregame:${uid}:${kick}`;
      const { data: exists } = await admin.from("alerts").select("id").eq("dedupe_key", key).maybeSingle();
      if (exists) continue;
      const ctx = await loadUser(admin, uid);
      if (!ctx) continue;
      const lines = pregameLines(ctx, uid, playing);
      if (!lines.length) continue;
      sent += await deliver(admin, [{ user_id: uid, kind: "pregame", title: `Kickoff in ${mins} min`, lines, dedupe_key: key, held_until: null, push: true }]);
    }
  }
  return { sent };
}

/* ---------- bye week (Thursday 9am in each user's time zone) ---------- */
async function byeWeek(admin: Admin, now: Date, games: any[]) {
  const upcoming = games.filter((g) => new Date(g.kickoff).getTime() > now.getTime() - 12 * 3600e3);
  if (!upcoming.length) return { skipped: "no games" };
  const { week, season } = upcoming[0];
  const { data: wk } = await admin.from("games").select("home,away").eq("week", week).eq("season", season);
  const playing = new Set<string>((wk ?? []).flatMap((g) => [g.home, g.away]));
  if (playing.size < 20) return { skipped: "schedule incomplete" };
  const { data: sets } = await admin.from("user_settings").select("user_id,bye,timezone").eq("bye", true);
  const rows: AlertRow[] = [];
  for (const s of sets ?? []) {
    const { min, weekday } = localClock(s.timezone, now);
    if (weekday !== "Thu" || min < 9 * 60) continue;
    const key = `bye:${s.user_id}:${season}-${week}`;
    const { data: exists } = await admin.from("alerts").select("id").eq("dedupe_key", key).maybeSingle();
    if (exists) continue;
    const ctx = await loadUser(admin, s.user_id);
    if (!ctx) continue;
    const lines = byeLines(ctx, s.user_id, playing);
    if (lines.length) rows.push({ user_id: s.user_id, kind: "bye", title: `Week ${week} bye-week check`, lines, dedupe_key: key, held_until: null, push: true });
  }
  return { sent: await deliver(admin, rows) };
}
