// All the math behind the Ask tab. No network, no AI: plain numbers in, a finished table out.
// The AI only fills in lookup()'s request. Everything a person sees as a number comes from here.
// Data: ask/data/stats.json in the fantasy-football-assist repo (built by ask/scripts/build_data.py).

export const normName = (s) => (s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[.'’`]/g, "").replace(/-/g, " ")
  .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

const TEAMS = { ARI: "Cardinals", ATL: "Falcons", BAL: "Ravens", BUF: "Bills", CAR: "Panthers", CHI: "Bears", CIN: "Bengals", CLE: "Browns", DAL: "Cowboys", DEN: "Broncos", DET: "Lions", GB: "Packers", HOU: "Texans", IND: "Colts", JAX: "Jaguars", KC: "Chiefs", LA: "Rams", LAC: "Chargers", LV: "Raiders", MIA: "Dolphins", MIN: "Vikings", NE: "Patriots", NO: "Saints", NYG: "Giants", NYJ: "Jets", PHI: "Eagles", PIT: "Steelers", SEA: "Seahawks", SF: "49ers", TB: "Buccaneers", TEN: "Titans", WAS: "Commanders" };
export const teamName = (t) => TEAMS[t] ?? t;
const FEW_GAMES = 4, FEW_CHANCES = 20;

/* ---------- small helpers ---------- */
const sum = (a, k) => a.reduce((n, x) => n + (x[k] ?? 0), 0);
const one = (n) => (Math.round((n + Number.EPSILON) * 10) / 10).toFixed(1);
const pct = (a, b) => (b ? `${one((a / b) * 100)}%` : "–");
const per = (a, b) => (b ? one(a / b) : "–");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const day = (d) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${d}T00:00:00Z`));
// [1,2,3,6] -> "1–3, 6"
export function ranges(weeks) {
  const w = [...new Set(weeks)].sort((a, b) => a - b), out = [];
  for (let i = 0; i < w.length; i++) { const from = w[i]; while (w[i + 1] === w[i] + 1) i++; out.push(from === w[i] ? `${from}` : `${from}–${w[i]}`); }
  return out.join(", ");
}
const wk = (weeks) => (weeks.length ? `Week${new Set(weeks).size === 1 ? "" : "s"} ${ranges(weeks)}` : "No games");

/* ---------- load once, look up many times ---------- */
export function open(raw, events = []) {
  const L = raw.logCols, P = raw.pairCols;
  const row = (cols, a) => Object.fromEntries(cols.map((c, i) => [c, a[i]]));
  const log = new Map(), pairs = new Map(), throws = new Map();
  for (const a of raw.log) { const r = row(L, a); if (!log.has(r.id)) log.set(r.id, []); log.get(r.id).push(r); }
  for (const a of raw.pairs) { const r = row(P, a); if (!pairs.has(r.id)) pairs.set(r.id, []); pairs.get(r.id).push(r); }
  for (const [k, n] of Object.entries(raw.thrown)) throws.set(k, n);
  const people = Object.entries(raw.players).map(([id, [name, pos, team]]) => ({ id, name, pos, team, key: normName(name) }));
  const dates = new Map();
  for (const [week, date, away, home] of raw.games) { dates.set(`${away}-${week}`, date); dates.set(`${home}-${week}`, date); }
  const dst = (raw.dst ?? []).map((a) => row(raw.dstCols, a));
  const missing = new Map();
  for (const [week, team, name, pos, status, why] of raw.missing ?? []) { const k = `${team}-${week}`; if (!missing.has(k)) missing.set(k, []); missing.get(k).push({ name, pos, status, why }); }
  return { raw, log, pairs, throws, people, dates, missing, dst, next: raw.next ?? [], events: events.filter((e) => e.season === raw.season) };
}
export function through(db) {
  const [done, all] = db.raw.weekGames;
  return `${db.raw.season} regular season through ${day(db.raw.lastGame)}${done < all ? `. Week ${db.raw.lastWeek} is still being played (${done} of ${all} games in)` : ` (Week ${db.raw.lastWeek})`}`;
}

/* ---------- who was missing ---------- */
// "Jahmyr Gibbs (RB) out, ankle". Key players only: the data file decides who counts.
const gone = (m) => `${m.name} (${m.pos === "OL" ? "lineman" : m.pos}) ${m.status}${m.why ? `, ${m.why}` : ""}`;
const away = (db, team, week, skip) => (db.missing.get(`${team}-${week}`) ?? []).filter((m) => m.name !== skip);
const awayCell = (db, team, week, skip) => away(db, team, week, skip).map(gone).join("; ") || "–";
// The same thing as a list for the AI and for the note under the table, with runs of weeks joined up.
function context(db, list, skip) {
  const by = new Map();
  for (const [team, week] of list) for (const m of away(db, team, week, skip)) { const k = `${teamName(team)}: ${gone(m)}`; if (!by.has(k)) by.set(k, []); by.get(k).push(week); }
  return [...by].map(([k, weeks]) => `${k}, ${wk(weeks)}`);
}

/* ---------- names ---------- */
function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
// Exact name, then last name, then close spellings. Never guesses between two people: it returns both.
export function find(list, name) {
  const q = normName(name);
  if (!q) return { hits: [] };
  const exact = list.filter((p) => p.key === q);
  if (exact.length) return exact.length === 1 ? { hit: exact[0] } : { hits: exact };
  const words = q.split(" ");
  const part = list.filter((p) => { const k = p.key.split(" "); return words.length === 1 ? k.slice(1).includes(q) || k[0] === q : k.at(-1) === words.at(-1) && k[0][0] === words[0][0]; });
  if (part.length) return part.length === 1 ? { hit: part[0] } : { hits: part };
  const near = list.map((p) => [distance(p.key, q), p]).filter(([d]) => d <= 2).sort((a, b) => a[0] - b[0]);
  return near.length === 1 ? { hit: near[0][1] } : { hits: near.map((x) => x[1]) };
}
const fail = (code, message) => ({ ok: false, code, message });
const who = (p) => `${p.name} (${p.pos}, ${teamName(p.team)})`;
function pick(list, name, what) {
  const r = find(list, name);
  if (r.hit) return r;
  if (!r.hits.length) return { bad: fail("not_found", `No ${what} named "${String(name).slice(0, 60)}" has played this season.`) };
  return { bad: fail("which_one", `More than one ${what} matches "${String(name).slice(0, 60)}": ${r.hits.slice(0, 5).map(who).join(", ")}. Which one?`) };
}

/* ---------- the lookup ---------- */
// req: { player, team?, event_id?, groups?: [{ passer?, from_week?, to_week?, last_games?, with_teammate?, without_teammate? }] }
export function lookup(db, req) {
  const abbr = String(req.team ?? "").toUpperCase(), team = { LAR: "LA", JAC: "JAX", WSH: "WAS" }[abbr] ?? abbr;
  const pool = TEAMS[team] ? db.people.filter((p) => db.log.get(p.id).some((r) => r.team === team)) : db.people;
  const got = pick(pool, req.player, "player");
  if (got.bad) return got.bad;
  const p = got.hit, games = db.log.get(p.id);

  let groups = (Array.isArray(req.groups) ? req.groups : []).slice(0, 4), event = null;
  if (req.event_id) {
    event = db.events.find((e) => e.id === req.event_id);
    if (!event) return fail("no_event", "That team change isn't on the list. Give the week it happened instead.");
    if (!games.some((g) => g.team === event.team)) return fail("wrong_team", `${p.name} hasn't played for the ${teamName(event.team)} this season.`);
    groups = [{ side: "before" }, { side: "after" }];
  }
  if (!groups.length) groups = [{}];

  const passers = groups.some((g) => g.passer);
  if (passers && p.pos === "QB") return fail("qb", `${p.name} is a quarterback, so he can't be split by who threw to him.`);
  const teams = new Set(games.map((g) => g.team));
  const mates = db.people.filter((x) => x.id !== p.id && db.log.get(x.id).some((r) => teams.has(r.team)));

  const rows = [];
  for (const g of groups) {
    let set = games;
    const name = [];
    let passer = null;
    if (g.side) {
      set = set.filter((r) => r.team === event.team && (g.side === "before" ? db.dates.get(`${r.team}-${r.week}`) <= event.date : db.dates.get(`${r.team}-${r.week}`) > event.date));
      name.push(`${g.side === "before" ? "Before" : "After"} the ${event.short}`);
    }
    if (g.passer) {
      const throwers = mates.filter((x) => db.log.get(x.id).some((r) => teams.has(r.team) && db.throws.has(`${x.id}-${r.week}`)));
      const q = pick(throwers, g.passer, `passer on his team`);
      if (q.bad) return q.bad;
      passer = q.hit;
      set = set.filter((r) => db.throws.has(`${passer.id}-${r.week}`) && db.log.get(passer.id).some((x) => x.week === r.week && x.team === r.team));
      name.push(`From ${passer.name}`);
    }
    for (const [k, word] of [["with_teammate", "With"], ["without_teammate", "Without"]]) {
      if (!g[k]) continue;
      const m = pick(mates, g[k], "teammate");
      if (m.bad) return m.bad;
      const there = new Set(db.log.get(m.hit.id).filter((r) => r.snaps !== 0).map((r) => `${r.team}-${r.week}`));
      set = set.filter((r) => there.has(`${r.team}-${r.week}`) === (word === "With"));
      name.push(`${word} ${m.hit.name}`);
    }
    const lo = int(g.from_week), hi = int(g.to_week), last = int(g.last_games);
    if (lo && hi && lo > hi) return fail("weeks", "The first week has to come before the last week.");
    if (lo || hi) { set = set.filter((r) => r.week >= (lo ?? 1) && r.week <= (hi ?? 99)); name.push(lo && hi ? (lo === hi ? `Week ${lo}` : `Weeks ${lo}–${hi}`) : lo ? `Week ${lo} on` : `Through Week ${hi}`); }
    if (last) { set = set.slice(-last); name.push(`Last ${plural(last, "game")}`); }
    rows.push({ label: name.join(", ") || "Season", passer, set });
  }

  const table = passers ? passerTable(db, p, rows) : gamesTable(db, p, rows);
  const warnings = rows.flatMap((r, i) => small(p, r, table.counts[i]));
  if (passers) {
    const shared = games.filter((g) => rows.filter((r) => r.passer && r.set.includes(g)).length > 1).map((g) => g.week);
    if (shared.length) warnings.push(`Both quarterbacks threw passes in ${wk(shared)}, so ${new Set(shared).size > 1 ? "those weeks count" : "that week counts"} for each of them. Targets are credited to whoever threw the ball.`);
  }
  const used = new Set(rows.flatMap((r) => r.set.map((g) => g.week)));
  const notes = [];
  if (event) notes.push(`${event.what} (${day(event.date)})`);
  const missed = missedWeeks(db, games, rows.length === 1 && !rows[0].passer && !hasTeammate(groups) ? groups[0] : {});
  if (missed.length) notes.push(`${p.name} didn't play on offense in ${wk(missed)}.`);
  if (!passers) notes.push("Per-game numbers count every game he played on offense, including games with no targets or carries.");
  return {
    ok: true,
    title: p.name, subtitle: `${p.pos}, ${teamName(p.team)}`,
    weeks: used.size ? wk([...used]) : "No games", through: through(db),
    columns: table.columns, rows: rows.map((r, i) => ({ label: r.label, weeks: r.set.length ? ranges(r.set.map((g) => g.week)) : "None", cells: table.cells[i] })),
    changes: changes(table, rows), warnings, notes,
    context: context(db, games.filter((g) => used.has(g.week)).map((g) => [g.team, g.week]), p.name),
    log: weekly(db, p, games.filter((g) => used.has(g.week)), passers ? rows.map((r) => r.passer).filter(Boolean) : []),
  };
}
/* ---------- defenses (D/ST) ---------- */
// Standard settings, the same ones the Defense page uses. Tables are [up to, points].
const YAHOO = { label: "Yahoo and Sleeper", pa: [[0, 10], [6, 7], [13, 4], [20, 1], [27, 0], [34, -1], [Infinity, -4]], ya: [[Infinity, 0]] };
const SCORING = { yahoo: YAHOO, sleeper: YAHOO, espn: { label: "ESPN", pa: [[0, 5], [6, 4], [13, 3], [17, 1], [27, 0], [34, -1], [45, -3], [Infinity, -5]],
  ya: [[99, 5], [199, 3], [299, 2], [349, 0], [399, -1], [449, -3], [499, -5], [549, -6], [Infinity, -7]] } };
const tier = (t, v) => t.find(([max]) => v <= max)[1];
export const dstPoints = (g, s = SCORING.espn) => g.sk + 2 * (g.int + g.fr + g.sf + g.blk) + 6 * g.td + tier(s.pa, g.pa) + tier(s.ya, g.ya);

const ALIAS = { LAR: "LA", JAC: "JAX", WSH: "WAS" };
function teamOf(name) {
  const t = String(name ?? "").trim(), up = t.toUpperCase(), abbr = ALIAS[up] ?? up;
  if (Object.hasOwn(TEAMS, abbr)) return abbr;
  const nick = normName(t).split(" ").pop();
  return Object.keys(TEAMS).find((k) => TEAMS[k].toLowerCase() === nick) ?? null;
}
const noTeam = (t) => fail("no_team", `"${String(t ?? "").slice(0, 40)}" isn't an NFL team I know.`);

// The quarterbacks a team used in a game, most snaps first. The first one gets credit for the game.
function qbs(db, team, week) {
  const amount = (x) => x.r.snaps ?? x.r.att;
  return db.people.filter((p) => p.pos === "QB").map((p) => ({ p, r: db.log.get(p.id).find((x) => x.week === week && x.team === team) })).filter((x) => x.r && amount(x) > 0).sort((a, b) => amount(b) - amount(a));
}
// Every defense's game against one offense, with its fantasy points and that offense's main quarterback.
function against(db, team, s) {
  return db.dst.filter((g) => g.opp === team).sort((a, b) => a.week - b.week).map((g) => { const q = qbs(db, team, g.week); return { ...g, pts: dstPoints(g, s), qb: q[0]?.p ?? null, others: q.slice(1) }; });
}
const avg = (a, k = "pts") => per(sum(a, k), a.length);
const takeaways = (a) => per(sum(a, "int") + sum(a, "fr"), a.length);

// req: { offense, by_quarterback?, groups?: [{ quarterback?, with_player?, without_player?, from_week?, to_week?, last_games? }], scoring? }   how defenses do against a team
//   or { compare_defenses: ["CIN", "CLE"], scoring? }                                                           each one's next matchup
export function defenseLookup(db, req) {
  if (!db.dst.length) return fail("no_data", "Defense stats aren't loaded yet. Try again later.");
  const s = SCORING[req.scoring] ?? SCORING.espn;
  const scored = `Scored with ${s.label} standard D/ST settings. Leagues with other settings will see different points.`;
  if (Array.isArray(req.compare_defenses) && req.compare_defenses.length) return compareDefenses(db, req.compare_defenses.slice(0, 4), s, scored);

  const team = teamOf(req.offense);
  if (!team) return noTeam(req.offense);
  const all = against(db, team, s), mine = [...new Map(all.filter((g) => g.qb).map((g) => [g.qb.id, g.qb])).values()];
  if (!all.length) return fail("no_games", `The ${teamName(team)} haven't played yet this season.`);
  let groups = (Array.isArray(req.groups) ? req.groups : []).slice(0, 4);
  if (req.by_quarterback && !groups.some((g) => g.quarterback)) {
    const span = groups[0] ?? {};
    groups = mine.map((q) => ({ ...span, quarterback: q.name })).slice(0, 5);
  }
  if (!groups.length) groups = [{}];
  const rows = [];
  for (const g of groups) {
    let set = all;
    const name = [];
    if (g.quarterback) {
      const q = pick(mine, g.quarterback, `main quarterback for the ${teamName(team)}`);
      if (q.bad) return q.bad;
      set = set.filter((x) => x.qb?.id === q.hit.id);
      name.push(`Against ${q.hit.name}`);
    }
    for (const [k, word] of [["with_player", "With"], ["without_player", "Without"]]) {
      if (!g[k]) continue;
      const m = pick(db.people.filter((x) => db.log.get(x.id).some((y) => y.team === team)), g[k], `player on the ${teamName(team)}`);
      if (m.bad) return m.bad;
      const there = new Set(db.log.get(m.hit.id).filter((y) => y.team === team && y.snaps !== 0).map((y) => y.week));
      set = set.filter((x) => there.has(x.week) === (word === "With"));
      name.push(`${word} ${m.hit.name}`);
    }
    const lo = int(g.from_week), hi = int(g.to_week), last = int(g.last_games);
    if (lo && hi && lo > hi) return fail("weeks", "The first week has to come before the last week.");
    if (lo || hi) { set = set.filter((x) => x.week >= (lo ?? 1) && x.week <= (hi ?? 99)); name.push(lo && hi ? (lo === hi ? `Week ${lo}` : `Weeks ${lo}–${hi}`) : lo ? `Week ${lo} on` : `Through Week ${hi}`); }
    if (last) { set = set.slice(-last); name.push(`Last ${plural(last, "game")}`); }
    if (!set.length && req.by_quarterback) continue;
    rows.push({ label: name.join(", ") || "Season", set });
  }
  if (!rows.length) return fail("no_games", "No games in those weeks.");
  const columns = ["Games", "D/ST points/game", "Best", "Worst", "Games with 10+", "Sacks/game", "Interceptions/game", "Fumbles recovered/game", "D/ST touchdowns", "Points allowed/game"];
  const cells = rows.map(({ set }) => [`${set.length}`, avg(set), ...(set.length ? [`${Math.max(...set.map((g) => g.pts))}`, `${Math.min(...set.map((g) => g.pts))}`] : ["–", "–"]), `${set.filter((g) => g.pts >= 10).length}`,
    avg(set, "sk"), avg(set, "int"), avg(set, "fr"), `${sum(set, "td")}`, avg(set, "pa")]);
  const table = { columns, cells, counts: rows.map((x) => ({ games: x.set.length })) };
  const used = all.filter((g) => rows.some((x) => x.set.includes(g)));
  const league = db.dst.map((g) => dstPoints(g, s));
  const notes = [`The average defense scored ${per(league.reduce((a, b) => a + b, 0), league.length)} a game this season.`];
  if (groups.some((g) => g.quarterback)) notes.push(...shared(used));
  notes.push(scored);
  return {
    ok: true, kind: "defense", title: `Defenses against the ${teamName(team)}`, subtitle: `D/ST points, ${s.label} scoring`,
    weeks: used.length ? wk(used.map((g) => g.week)) : "No games", through: through(db), columns,
    rows: rows.map((x, i) => ({ label: x.label, weeks: x.set.length ? ranges(x.set.map((g) => g.week)) : "None", cells: cells[i] })),
    changes: changes(table, rows), warnings: rows.flatMap((x) => fewGames(x.label, x.set.length)), notes, context: context(db, used.map((g) => [team, g.week])), log: dstLog(db, used),
  };
}
const fewGames = (label, n) => (!n ? [`No games found for "${label}".`] : n < FEW_GAMES ? [`Small sample: ${label} is only ${plural(n, "game")}. One big play can swing it.`] : []);
function shared(games) {
  const weeks = games.filter((g) => g.others.length);
  if (!weeks.length) return ["Each game counts for the quarterback who played the most snaps."];
  return [`Each game counts for the quarterback who played the most snaps. Also played: ${weeks.map((g) => `${g.others.map((o) => `${o.p.name}${o.r.snapPct == null ? "" : ` ${o.r.snapPct}% of snaps`}`).join(", ")} in Week ${g.week}`).join("; ")}.`];
}
function dstLog(db, games, offense = false) {
  return { columns: ["Week", ...(offense ? ["Offense"] : []), "Defense", "Main QB", "Sacks", "INT", "Fum", "TD", "Pts allowed", "D/ST points", "Offense was missing"],
    rows: games.map((g) => [`${g.week}`, ...(offense ? [g.opp] : []), g.def, g.qb?.name ?? "–", `${g.sk}`, `${g.int}`, `${g.fr}`, `${g.td}`, `${g.pa}`, `${g.pts}`, awayCell(db, g.opp, g.week)]) };
}
// Which of these defenses has the better next matchup? Looks at how defenses did against the offense each one faces.
function compareDefenses(db, names, s, scored) {
  const rows = [], games = [], soon = [], health = [];
  for (const n of names) {
    const d = teamOf(n);
    if (!d) return noTeam(n);
    if (rows.some((x) => x.d === d)) continue;
    const g = db.next.find((x) => x[2] === d || x[3] === d);
    if (!g) return fail("no_next", `The ${teamName(d)} have no regular-season games left on the schedule.`);
    const [week, date, visitor, home] = g, off = visitor === d ? home : visitor, all = against(db, off, s);
    if (!all.length) return fail("no_games", `The ${teamName(off)} haven't played yet this season.`);
    const qb = all.at(-1).qb, set = qb ? all.filter((x) => x.qb?.id === qb.id) : all;
    const own = db.dst.filter((x) => x.def === d).map((x) => ({ pts: dstPoints(x, s) }));
    rows.push({ d, label: `${teamName(d)} defense, facing the ${teamName(off)}`, set, cells: [qb?.name ?? "–", `${set.length}`, avg(set), avg(set, "sk"), takeaways(set), avg(all.slice(-3)), avg(all), avg(own)] });
    games.push(...set);
    const now = away(db, off, week), then = away(db, off, all.at(-1).week);
    if (now.length) health.push(`${teamName(off)} going into Week ${week}: ${now.map(gone).join("; ")}.`);
    else if (then.length) health.push(`${teamName(off)} missing in their last game: ${then.map(gone).join("; ")}.`);
    soon.push(`Week ${week}, ${day(date)}: ${teamName(d)} ${home === d ? `host the ${teamName(off)}` : `at the ${teamName(off)}`}.`);
  }
  const columns = ["Opponent's QB", "Games with him", "D/ST points/game vs. him", "Sacks/game vs. him", "Takeaways/game vs. him", "Vs. team, last 3 games", "Vs. team, all season", "Defense's own points/game"];
  const table = { columns, cells: rows.map((x) => x.cells), counts: rows.map((x) => ({ games: x.set.length })) };
  const best = [...rows].sort((a, b) => parseFloat(b.cells[2]) - parseFloat(a.cells[2])), tie = best.length > 1 && best[0].cells[2] === best[1].cells[2];
  return {
    ok: true, kind: "compare", title: "Defense matchups", subtitle: `D/ST points, ${s.label} scoring`,
    weeks: wk(games.map((g) => g.week)), through: through(db), columns,
    rows: rows.map((x) => ({ label: x.label, weeks: ranges(x.set.map((g) => g.week)), cells: x.cells })),
    changes: [...(best.length > 1 ? [tie ? "The matchups are even on D/ST points against the current quarterback." : `Better matchup on D/ST points against the current quarterback: ${best[0].label}.`] : []), ...changes(table, rows)],
    warnings: rows.flatMap((x) => (x.set.length < FEW_GAMES ? [`Small sample: only ${plural(x.set.length, "game")} with ${x.cells[0]} for the ${x.label}. One big play can swing it.`] : [])),
    notes: [...soon, ...health, "This assumes each offense starts the quarterback who played most in its last game. Check the news before kickoff.", scored],
    context: context(db, games.map((g) => [g.opp, g.week])), log: dstLog(db, games, true),
  };
}

const int = (v) => (Number.isInteger(v) && v > 0 ? v : null);
const hasTeammate = (gs) => gs.some((g) => g.with_teammate || g.without_teammate);

function gamesTable(db, p, rows) {
  const qb = p.pos === "QB", rb = p.pos === "RB" || p.pos === "FB";
  const columns = qb
    ? ["Games", "Pass yards/game", "Pass TD", "INT", "Attempts/game", "Completion %", "Rush yards/game", "Rush TD", "PPR points/game"]
    : [...["Games", "Snap %"], ...(rb ? ["Carries/game", "Rush yards/game"] : []), "Targets/game", "Target share", "Catches/game", "Rec yards/game", "TD", "PPR points/game"];
  const counts = [], cells = rows.map(({ set }) => {
    const n = set.length, s = (k) => sum(set, k);
    counts.push({ games: n, chances: qb ? s("att") + s("car") : s("tgt") + s("car") });
    const snapped = set.filter((r) => r.snapPct != null);
    if (qb) return [`${n}`, per(s("passYds"), n), `${s("passTd")}`, `${s("int")}`, per(s("att"), n), pct(s("cmp"), s("att")), per(s("rushYds"), n), `${s("rushTd")}`, per(s("ppr"), n)];
    const teamTgt = set.reduce((a, r) => a + (db.raw.team[`${r.team}-${r.week}`]?.[0] ?? 0), 0);
    return [`${n}`, snapped.length ? `${Math.round(sum(snapped, "snapPct") / snapped.length)}%` : "–", ...(rb ? [per(s("car"), n), per(s("rushYds"), n)] : []),
      per(s("tgt"), n), pct(s("tgt"), teamTgt), per(s("rec"), n), per(s("recYds"), n), `${s("recTd") + s("rushTd")}`, per(s("ppr"), n)];
  });
  return { columns, cells, counts };
}
function passerTable(db, p, rows) {
  const columns = ["Games together", "Targets", "Catches", "Rec yards", "Rec TD", "Yards/target", "Share of QB's targets"];
  const counts = [], cells = rows.map(({ set, passer }) => {
    const inSet = new Set(set.map((r) => r.week));
    const mine = (db.pairs.get(p.id) ?? []).filter((x) => inSet.has(x.week) && (!passer || x.passer === passer.id));
    const all = set.reduce((n, r) => n + (passer ? db.throws.get(`${passer.id}-${r.week}`) ?? 0 : db.raw.team[`${r.team}-${r.week}`]?.[0] ?? 0), 0);
    const t = sum(mine, "tgt");
    counts.push({ games: set.length, chances: t });
    return [`${set.length}`, `${t}`, `${sum(mine, "rec")}`, `${sum(mine, "yds")}`, `${sum(mine, "td")}`, per(sum(mine, "yds"), t), pct(t, all)];
  });
  return { columns, cells, counts };
}
function small(p, row, c) {
  if (!c.games) return [`No games found for "${row.label}".`];
  const word = p.pos === "QB" ? "passes and runs" : p.pos === "RB" || p.pos === "FB" ? "carries and targets" : "targets";
  if (row.passer && c.chances < FEW_CHANCES) return [`Small sample: ${row.label.replace(/^From/, "from")}, only ${plural(c.chances, "target")} in ${plural(c.games, "game")}. One big play can swing it.`];
  if (c.games < FEW_GAMES || c.chances < FEW_CHANCES) return [`Small sample: ${row.label} is only ${plural(c.games, "game")} and ${c.chances} ${word}. One big play can swing it.`];
  return [];
}
// Plain statements about the first row against the second, so the AI never has to compare numbers itself.
function changes(table, rows) {
  if (rows.length !== 2 || table.counts.some((c) => !c.games)) return [];
  return table.columns.map((c, i) => {
    if (/^(Games( together| with him)?|Opponent's QB)$/.test(c)) return null;
    const [a, b] = table.cells.map((x) => x[i]), x = parseFloat(a), y = parseFloat(b);
    if (Number.isNaN(x) || Number.isNaN(y)) return null;
    return `${c}: ${a} for "${rows[0].label}", ${b} for "${rows[1].label}" (${x === y ? "same" : y > x ? "second is higher" : "second is lower"})`;
  }).filter(Boolean);
}
// Weeks his team played and he didn't, between his first and last team game in range.
function missedWeeks(db, games, g) {
  const lo = int(g.from_week) ?? 1, hi = int(g.to_week) ?? 99, out = [];
  if (int(g.last_games)) return out;
  const at = new Map(games.map((r) => [r.week, r.team]));
  let team = games[0].team;
  for (let w = 1; w <= db.raw.lastWeek; w++) {
    if (at.has(w)) { team = at.get(w); continue; }
    if (w >= lo && w <= hi && db.dates.has(`${team}-${w}`)) out.push(w);
  }
  return out;
}
const OUT = "Key teammates missing";
function weekly(db, p, games, passers) {
  const qb = p.pos === "QB", rb = p.pos === "RB" || p.pos === "FB";
  const out = (r) => awayCell(db, r.team, r.week, p.name);
  if (passers.length) {
    const cell = (r, q) => { const x = (db.pairs.get(p.id) ?? []).find((y) => y.week === r.week && y.passer === q.id); return !db.throws.has(`${q.id}-${r.week}`) ? "–" : x ? `${x.rec}/${x.tgt}, ${x.yds} yd${x.td ? `, ${x.td} TD` : ""}` : "0 targets"; };
    return { columns: ["Week", "Opp", "Snap %", ...passers.map((q) => `${q.name.split(" ").slice(1).join(" ")} (rec/tgt)`), OUT], rows: games.map((r) => [`${r.week}`, r.opp, snap(r), ...passers.map((q) => cell(r, q)), out(r)]) };
  }
  return qb
    ? { columns: ["Week", "Opp", "Cmp/Att", "Pass yards", "TD", "INT", "Rush yards", "PPR", OUT], rows: games.map((r) => [`${r.week}`, r.opp, `${r.cmp}/${r.att}`, `${r.passYds}`, `${r.passTd + r.rushTd}`, `${r.int}`, `${r.rushYds}`, one(r.ppr), out(r)]) }
    : { columns: ["Week", "Opp", "Snap %", ...(rb ? ["Carries", "Rush yards"] : []), "Targets", "Catches", "Rec yards", "TD", "PPR", OUT], rows: games.map((r) => [`${r.week}`, r.opp, snap(r), ...(rb ? [`${r.car}`, `${r.rushYds}`] : []), `${r.tgt}`, `${r.rec}`, `${r.recYds}`, `${r.recTd + r.rushTd}`, one(r.ppr), out(r)]) };
}
const snap = (r) => (r.snapPct == null ? "–" : `${r.snapPct}%`);

/* ---------- checking the AI's words ---------- */
// Every number in the written answer has to match the table, and be the same kind of number:
// "6%" isn't backed up by Week 6. Anything that doesn't match gets the whole sentence replaced.
const WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const TIMES = /\b(?:twice|doubl\w+|double|tripl\w+|half|halved|halves|a third|a quarter)\b/i; // ratios are math, and the AI doesn't do math
const WEEKS = /\bweeks?\s+\d+(?:(?:\s*(?:[–—,&-]|to|through|and)\s*)+(?:weeks?\s+)?\d+(?!\d|\.\d|%))*/gi;
const DATES = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d+/gi;
const digits = (s) => (s.replace(/(\d),(?=\d{3})/g, "$1").replace(/\u2212/g, "-").replace(/\b(?:minus|negative)\s+(?=\d)/gi, "-").match(/(?:(?<=^|[\s(])-)?\d+(?:\.\d+)?%?/g) ?? []); // a defense can score below zero
function kinds(text) {
  let rest = String(text);
  const take = (re) => { const got = (rest.match(re) ?? []).flatMap(digits).map(parseFloat); rest = rest.replace(re, " "); return got; };
  const weeks = take(WEEKS), dates = take(DATES), all = digits(rest);
  return { weeks, dates, pcts: all.filter((x) => x.endsWith("%")).map(parseFloat), plain: all.filter((x) => !x.endsWith("%")).map(Number), words: (rest.toLowerCase().match(/[a-z]+/g) ?? []).filter((w) => Object.hasOwn(WORDS, w)).map((w) => WORDS[w]) };
}
export function numbersOk(text, question, results) {
  if (TIMES.test(text)) return false;
  const said = kinds(text), have = { weeks: [], dates: [], pcts: [], plain: [] };
  const add = (s) => { const k = kinds(s); for (const x of Object.keys(have)) have[x].push(...k[x]); };
  add(question);
  for (const r of results) {
    for (const row of r.rows) { add(row.label); row.cells.forEach(add); add(`Week ${row.weeks}`); }
    [`${r.weeks}`, r.through, r.title, ...r.warnings, ...r.notes, ...(r.context ?? [])].forEach(add);
    have.plain.push(r.rows.length); // "the two quarterbacks"
  }
  const within = (list, from) => list.every((n) => from.includes(n));
  return within(said.weeks, have.weeks) && within(said.dates, have.dates) && within(said.pcts, have.pcts) && within([...said.plain, ...said.words], have.plain);
}
// The answer in plain code, for when the AI's sentence fails that check or doesn't arrive.
export function plain(r) {
  if (r.kind === "compare") {
    const lead = (r.changes[0] ?? "").replace(/^Better matchup.*?: (.*)\.$/, "Going by past games, the better matchup is the $1.");
    return `${/^(Going|The matchups)/.test(lead) ? `${lead} ` : ""}Defenses averaged ${r.rows.map((x) => `${x.cells[2]} points against ${x.cells[0] === "–" ? x.label.replace(/.* facing /, "") : x.cells[0]}`).join(" and ")}.`;
  }
  if (r.kind === "defense") return r.rows.map((row) => (row.weeks === "None" ? `${row.label}: no games.` : `${row.label}: defenses averaged ${row.cells[1]} points in ${plural(Number(row.cells[0]), "game")}.`)).join(" ");
  const at = (row, c) => row.cells[r.columns.indexOf(c)];
  return r.rows.map((row) => {
    if (row.weeks === "None") return `${row.label}: no games.`;
    if (r.columns.includes("Games together")) return `${row.label}: ${at(row, "Targets")} targets, ${at(row, "Catches")} catches, ${at(row, "Rec yards")} yards, ${at(row, "Rec TD")} TD.`;
    if (r.columns.includes("Pass yards/game")) return `${row.label}: ${at(row, "Pass yards/game")} passing yards and ${at(row, "PPR points/game")} PPR points a game.`;
    return `${row.label}: ${r.columns.includes("Carries/game") ? `${at(row, "Carries/game")} carries, ` : ""}${at(row, "Targets/game")} targets and ${at(row, "PPR points/game")} PPR points a game.`;
  }).join(" ");
}
