// The Analyze tab's checks. Pure functions: league data and stats in, a list of findings out. No AI and no network.
// Projections come from the league's own site (ESPN or Sleeper), in the league's scoring. Everything else is counted from this season's games.
export const norm = (s) => (s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.'’`]/g, '').replace(/-/g, ' ').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '').replace(/\s+/g, ' ').trim();
const NFLV = { LA: 'LAR', WAS: 'WSH' }, fix = (t) => NFLV[t] ?? t;
const OUT = ['OUT', 'INJURY_RESERVE', 'SUSPENSION', 'DOUBTFUL'];
const r1 = (x) => Math.round(x * 10) / 10, avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const MIN = 6e4, INACTIVES = 90 * MIN; // teams name inactive players 90 minutes before kickoff
export const isOut = (p) => OUT.includes(p.status);
export const isQ = (p) => p.status === 'QUESTIONABLE';
const usable = (p) => (isOut(p) ? 0 : p.proj);

/* ---------- best lineup ---------- */
// Fills the slots with the highest projected total. pinned: players whose game has started stay where they are.
export function bestLineup(slots, players, pinned = []) {
  const open = [...slots], fixed = [];
  for (const p of pinned) { const i = open.indexOf(p.slot); if (i >= 0) { open.splice(i, 1); fixed.push({ slot: p.slot, p }); } }
  const n = open.length, size = 1 << n;
  let best = new Array(size).fill(null); best[0] = { v: 0, picks: [] };
  for (const p of players) {
    if (!(usable(p) > 0) && p.pos !== 'D/ST') continue;
    const next = best.slice();
    for (let m = 0; m < size; m++) {
      if (!best[m]) continue;
      const tried = new Set();
      for (let i = 0; i < n; i++) {
        if (m & (1 << i) || tried.has(open[i]) || !p.elig.includes(open[i])) continue;
        tried.add(open[i]);
        const k = m | (1 << i), v = best[m].v + usable(p) + (p.slot === open[i] ? 1e-4 : p.slot != null && p.slot !== 20 ? 5e-5 : 0); // ties keep him where he is
        if (!next[k] || v > next[k].v) next[k] = { v, picks: [...best[m].picks, { slot: open[i], p }] };
      }
    }
    best = next;
  }
  const top = best.reduce((a, b) => (b && (!a || b.v > a.v) ? b : a), null), picks = [...fixed, ...top.picks];
  return { total: r1(picks.reduce((s, x) => s + usable(x.p), 0)), picks, ids: new Set(picks.map((x) => x.p.id)) };
}

/* ---------- who a defense faces ---------- */
// steps: a league's own points-allowed and yards-allowed steps (Sleeper). ESPN's are looked up by scoring item.
export function dstPoints(o, sc, steps) {
  const s = (id) => sc[id]?.dst ?? 0, pick = (v, list) => list.find(([max]) => v <= max)[1], step = (v, list) => s(pick(v, list));
  return s(99) * o.sacks + s(95) * o.ints + s(96) * o.fumLost + s(98) * o.safeties + s(97) * o.blocks + (s(103) || s(104)) * o.defTd
    + (steps ? pick(o.pa, steps.pa) + pick(o.ya, steps.ya) : step(o.pa, [[0, 89], [6, 90], [13, 91], [17, 92], [21, 121], [27, 122], [34, 123], [45, 124], [999, 125]])
    + step(o.ya, [[99, 128], [199, 129], [299, 130], [349, 131], [399, 132], [449, 133], [499, 134], [549, 135], [9999, 136]]));
}
// Each offense's main quarterback (most throws) by week: { NE: { 1: 'Drake Maye' } }
export function mainQbs(stats) {
  const by = {}, col = stats.logCols, A = col.indexOf('att'), T = col.indexOf('team'), W = col.indexOf('week');
  for (const l of stats.log) { const [name, pos] = stats.players[l[0]]; if (pos !== 'QB' || !l[A]) continue; const t = (by[fix(l[T])] ??= {}), was = t[l[W]]; if (!was || l[A] > was.n) t[l[W]] = { name, n: l[A] }; }
  return Object.fromEntries(Object.entries(by).map(([t, w]) => [t, Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v.name]))]));
}
// What defenses scored against one offense, split by its quarterback, in this league's scoring.
export function vsOffense(team, defense, qbs, scoring, steps) {
  const split = {};
  for (const r of Object.values(defense.results)) if (r.off[team] && qbs[team]?.[r.week]) (split[qbs[team][r.week]] ??= []).push({ week: r.week, pts: dstPoints(r.off[team], scoring, steps) });
  return Object.entries(split).map(([qb, g]) => ({ qb, games: g.length, avg: r1(avg(g.map((x) => x.pts))), last: Math.max(...g.map((x) => x.week)) })).sort((a, b) => b.games - a.games);
}

/* ---------- a player's season ---------- */
export function seasonLines(stats) {
  const c = Object.fromEntries(stats.logCols.map((k, i) => [k, i])), out = {};
  for (const l of stats.log) {
    const [name, pos] = stats.players[l[0]];
    (out[`${norm(name)}|${pos === 'FB' ? 'RB' : pos}`] ??= []).push({ week: l[c.week], team: fix(l[c.team]), snap: l[c.snapPct], opps: l[c.tgt] + l[c.car], tgt: l[c.tgt], raw: l, c });
  }
  return out;
}
// Points in this league's scoring, near enough for comparing players: yards count by the tenth, and no bonuses or fumbles.
function points(x, sc) {
  const { raw: l, c } = x, s = (id, d) => sc[id]?.pts ?? d;
  return l[c.rec] * s(53, 0) + (l[c.recYds] + l[c.rushYds]) / 10 + 6 * (l[c.recTd] + l[c.rushTd]) + l[c.passYds] / 25 + l[c.passTd] * s(4, 4) + l[c.int] * s(20, -2);
}

const ORDER = [0, 1, 2, 4, 6, 3, 5, 23, 7, 16, 17];
/* ---------- everything together ---------- */
// x: { stats, defense, backs, now }
export function analyze(L, x) {
  const now = x.now ?? Date.now(), finds = [], add = (kind, f) => finds.push({ kind, ...f });
  const games = Object.fromEntries(x.defense.schedule.filter((g) => g.week === L.week).flatMap((g) => [[g.home, { opp: g.away, home: true, at: Date.parse(g.date) }], [g.away, { opp: g.home, home: false, at: Date.parse(g.date) }]]));
  const dress = (p) => { const g = games[p.team]; return { ...p, at: g?.at ?? null, opp: g?.opp ?? null, home: g?.home, proj: g ? p.proj : 0, bye: !g }; };
  const me = L.me.map(dress), started = (p) => p.at != null && p.at <= now;
  const starting = me.filter((p) => ![20, 21].includes(p.slot)), bench = me.filter((p) => p.slot === 20);
  const pinned = starting.filter(started), movable = [...starting, ...bench].filter((p) => !started(p));
  const count = {}, free = L.free.map(dress).filter((p) => !p.bye && !started(p) && !isOut(p) && p.proj > 0).sort((a, b) => b.proj - a.proj).filter((p) => (count[p.pos] = (count[p.pos] ?? 0) + 1) <= 20); // the best 20 at each position
  const qbs = mainQbs(x.stats), lines = seasonLines(x.stats);
  const nowTotal = r1(starting.reduce((s, p) => s + usable(p), 0)), best = bestLineup(L.slots, movable, pinned);
  const lastCall = L.lastWeek != null && L.week >= L.lastWeek;
  const recent = (p) => { const l = lines[`${norm(p.name)}|${p.pos}`]; if (!l) return null; const r = l.filter((y) => p.pos !== 'QB' || y.snap >= 50).slice(-4); if (!r.length) return null; return { games: r.length, pts: r1(avg(r.map((y) => points(y, L.scoring)))), snap: Math.round(avg(r.filter((y) => y.snap != null).map((y) => y.snap)) ?? 0) || null, opps: r1(avg(r.map((y) => y.opps))) }; };
  const matchup = (p) => {
    if (!p.opp || p.pos !== 'D/ST') return null;
    const split = vsOffense(p.opp, x.defense, qbs, L.scoring, L.dst), qb = L.qbs[p.opp]?.name ?? null, mine = split.find((s) => norm(s.qb) === norm(qb)), other = split.filter((s) => s !== mine && s.games >= 2);
    return { qb, mine: mine ?? null, other, all: split.length ? r1(split.reduce((s, y) => s + y.avg * y.games, 0) / split.reduce((s, y) => s + y.games, 0)) : null, otherStatus: Object.fromEntries(other.map((o) => [o.qb, Object.entries(L.qbStatus).find(([n]) => norm(n) === norm(o.qb))?.[1] ?? null])) };
  };
  const show = (p) => ({ id: p.id, name: p.name, pos: p.pos, team: p.team, opp: p.opp, home: p.home, at: p.at, proj: p.proj, status: p.status, bye: p.bye, own: p.own, waivers: p.waivers, recent: recent(p), matchup: matchup(p) });

  // 1. lineup changes: pair each player coming in with the one going out
  const outgoing = starting.filter((p) => !best.ids.has(p.id) && !(p.pos === 'D/ST' && !p.bye)), incoming = best.picks.filter((k) => k.p.slot === 20 && !(k.p.pos === 'D/ST' && starting.some((p) => p.pos === 'D/ST' && !p.bye)));
  const left = [...outgoing].sort((a, b) => usable(a) - usable(b)), same = (k) => left.findIndex((p) => p.pos === k.p.pos), pairs = [];
  const queue = [...incoming].sort((a, b) => usable(b.p) - usable(a.p));
  for (const pass of [1, 2]) for (const k of queue) { // same position first, then whoever is left
    if (pairs.some((x) => x.k === k)) continue;
    const i = same(k); if (i >= 0 || pass === 2) pairs.push({ k, out: left.splice(Math.max(0, i), 1)[0] });
  }
  for (const { k, out } of pairs) {
    const gain = r1(usable(k.p) - (out ? usable(out) : 0));
    const why = !out ? 'empty' : out.bye ? 'bye' : isOut(out) ? 'out' : 'better';
    if (why === 'better' && gain < 1) continue;
    const a = recent(k.p), b = out && recent(out);
    add('swap', { by: Math.min(k.p.at, out?.at ?? Infinity), in: show(k.p), out: out ? show(out) : null, gain, why, close: why === 'better' && gain < 2, form: why === 'better' && a && b && b.pts - a.pts >= 3 });
  }
  for (const p of left) if ((isOut(p) || p.bye) && !started(p)) add('hole', { out: show(p) });

  // 2. a plan for every questionable starter
  const plan = best.picks.map((k) => k.p), doubts = plan.filter((p) => isQ(p) && !started(p)).sort((a, b) => a.at - b.at);
  const drops = () => bench.filter((p) => !best.ids.has(p.id) && !started(p)).sort((a, b) => usable(a) - usable(b));
  const cut = new Set(), keepers = new Set(), covers = [];
  doubts.forEach((q, n) => {
    const rest = movable.filter((p) => p.id !== q.id), known = q.at - INACTIVES;
    const swapFor = (pool) => { const b = bestLineup(L.slots, pool, pinned), fresh = b.picks.filter((k) => !best.ids.has(k.p.id)); return fresh.length ? fresh[0].p : null; };
    // anyone in the lineup who has kicked off by then is set, so only later games can still be swapped in
    const late = swapFor(rest.filter((p) => best.ids.has(p.id) || p.at > known)), any = swapFor(rest), early = any && any.id !== late?.id ? any : null;
    // a pickup has to hold up if the questionable starters before him sit too, so two backups never fight for one spot
    const gone = new Set(doubts.slice(0, n + 1).map((p) => p.id));
    // (whoever covered an earlier starter is already in by now, even if his game has begun)
    const worst = [...movable.filter((p) => !gone.has(p.id) && (best.ids.has(p.id) || keepers.has(p.id) || p.at > known)), ...covers], floor = bestLineup(L.slots, worst, pinned);
    const healthy = plan.filter((p) => !gone.has(p.id)).map((p) => p.id); // cover fills the open spot; it doesn't push out a healthy starter
    const top = free.filter((p) => p.at > known && !isQ(p) && !covers.includes(p)).map((p) => ({ p, b: bestLineup(L.slots, [...worst, p], pinned) })).filter((y) => y.b.ids.has(y.p.id) && healthy.every((i) => y.b.ids.has(i))).sort((a, b) => b.b.total - a.b.total)[0];
    const pickup = top && top.b.total - floor.total >= 1 ? top.p : null, drop = pickup ? drops().find((p) => !cut.has(p.id) && p.id !== early?.id && !keepers.has(p.id)) ?? null : null;
    if (pickup) { covers.push(pickup); if (drop) cut.add(drop.id); } else if (late) keepers.add(late.id);
    const weak = late && Math.max(early?.proj ?? 0, pickup?.proj ?? 0) - late.proj >= 4;
    add('plan', { q: show(q), known, late: late ? show(late) : null, weak: !!weak, early: early ? show(early) : null, pickup: pickup ? show(pickup) : null, moves: !!pickup && !pickup.elig.includes(best.picks.find((k) => k.p.id === q.id).slot), drop: drop ? show(drop) : null });
  });

  // 3. pickups that beat what you'd start
  const got = [];
  for (const p of free) {
    if (p.proj < 3) continue;
    const b = bestLineup(L.slots, [...movable, p], pinned), gain = r1(b.total - best.total);
    if (!b.ids.has(p.id) || gain < 1 || p.pos === 'D/ST') continue; // defenses have their own card
    const over = plan.find((y) => !b.ids.has(y.id)) ?? null, d = over && ['K', 'D/ST'].includes(p.pos) && over.pos === p.pos ? over : drops().find((y) => !cut.has(y.id) && !keepers.has(y.id));
    got.push({ in: show(p), over: over && show(over), drop: d ? show(d) : null, gain });
  }
  const seen = {};
  for (const g of got.sort((a, b) => b.gain - a.gain)) { seen[g.in.pos] = (seen[g.in.pos] ?? 0) + 1; if (seen[g.in.pos] <= (['RB', 'WR'].includes(g.in.pos) ? 2 : 1)) add('pickup', g); }

  // 4. defenses: projection first. When two are within 1.5 points, what teams scored against this quarterback decides.
  const mineD = me.filter((p) => p.pos === 'D/ST' && !p.bye), lockD = mineD.some((p) => started(p) && p.slot === 16);
  if (mineD.length && !lockD) {
    const vs = (d) => (d.matchup?.mine?.games >= 2 ? d.matchup.mine.avg : d.matchup?.all ?? 0), rank = (a, b) => (Math.abs(a.proj - b.proj) <= 1.5 ? vs(b) - vs(a) : b.proj - a.proj);
    const mine = mineD.filter((p) => !started(p)).map((p) => ({ ...show(p), starting: p.slot === 16 })).sort(rank), pick = mine[0];
    const others = free.filter((p) => p.pos === 'D/ST').map(show).filter((d) => d.proj >= pick.proj + 1.5 || (d.proj >= pick.proj - 0.5 && d.matchup?.mine?.games >= 3 && vs(d) >= vs(pick) + 3)).sort(rank).slice(0, 2);
    add('defense', { mine, pick: pick.id, change: !pick.starting, free: others });
  }

  // 5. pass catchers whose quarterback has changed
  for (const p of [...starting, ...bench].filter((y) => ['WR', 'TE'].includes(y.pos) && !y.bye && !isOut(y))) {
    const l = lines[`${norm(p.name)}|${p.pos}`]?.filter((y) => y.team === p.team), qb = L.qbs[p.team]?.name; if (!l || !qb) continue;
    const a = l.filter((y) => norm(qbs[p.team]?.[y.week]) === norm(qb)), b = l.filter((y) => norm(qbs[p.team]?.[y.week]) !== norm(qb));
    if (b.length < 3 || a.length > b.length + 2) continue;
    const sum = (g) => ({ games: g.length, pts: g.length ? r1(avg(g.map((y) => points(y, L.scoring)))) : null, tgt: g.length ? r1(avg(g.map((y) => y.tgt))) : null });
    add('qbchange', { p: show(p), starting: p.slot !== 20, qb, with: sum(a), without: sum(b) });
  }

  // 6. stashes: the next back behind yours, or behind a hurt starter. Pointless in the league's last week.
  if (!lastCall) {
    const mine = new Set(me.filter((p) => p.pos === 'RB').map((p) => norm(p.name))), open = new Map(L.free.filter((p) => p.pos === 'RB' && !isOut(p)).map((p) => [norm(p.name), p]));
    for (const t of x.backs?.teams ?? []) {
      const [lead, next] = [...t.backs].filter((b) => !['O', 'IR'].includes(b.status)).sort((a, b) => b.l2 - a.l2);
      if (lead && next && open.has(norm(next.name)) && next.l2 >= 15 && (mine.has(norm(lead.name)) || lead.l2 >= 69)) add('stash', { p: show(dress(open.get(norm(next.name)))), behind: lead.name, yours: mine.has(norm(lead.name)), leadShare: Math.round(lead.l2), share: Math.round(next.l2) });
    }
    finds.push(...finds.filter((f) => f.kind === 'stash').sort((a, b) => b.yours - a.yours || b.share - a.share).slice(0, 5).map((f) => ({ ...f, kind: 'stash!' })));
  }
  const keep = finds.filter((f) => f.kind !== 'stash').map((f) => (f.kind === 'stash!' ? { ...f, kind: 'stash' } : f));
  const opp = L.opp.map(dress).filter((p) => ![20, 21].includes(p.slot));
  return { platform: L.platform ?? 'espn', league: L.league, week: L.week, myTeam: L.myTeam, oppTeam: L.oppTeam, lastCall, total: nowTotal, best: best.total, oppTotal: opp.length ? r1(opp.reduce((s, p) => s + usable(p), 0)) : null,
    started: pinned.length, finds: keep, lineup: best.picks.map((k) => ({ slot: k.slot, ...show(k.p) })).sort((a, b) => ORDER.indexOf(a.slot) - ORDER.indexOf(b.slot)) };
}
