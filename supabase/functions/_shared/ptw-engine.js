// Points to Win: scoring and alert rules. No page or network code in here.
// The server uses a copy of this file (supabase/functions/_shared/ptw-engine.js), so change both together.

export const DEFAULT_RULES = { rec: 1, passTd: 4, int: -2, dst: 'espn' };

// Default team defense scoring, same tables as defense/app.js. [highest value, points]
const DST = {
  espn: { pa: [[0, 5], [6, 4], [13, 3], [17, 1], [27, 0], [34, -1], [45, -3], [Infinity, -5]],
    ya: [[99, 5], [199, 3], [299, 2], [349, 0], [399, -1], [449, -3], [499, -5], [549, -6], [Infinity, -7]] },
  yahoo: { pa: [[0, 10], [6, 7], [13, 4], [20, 1], [27, 0], [34, -1], [Infinity, -4]], ya: [] }, // Sleeper uses the same defaults
};
const tier = (table, v) => table.find(([max]) => v <= max)?.[1] ?? 0;

const n = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
const round = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
export const fmt = (x) => String(round(x));
const simple = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[.'’]/g, '').replace(/\s+(jr|sr|ii|iii|iv|v)$/, '').replace(/\s+/g, ' ').trim();

/* ---------- reading ESPN ---------- */

export function readGame(summary) {
  const comp = summary?.header?.competitions?.[0] ?? {};
  const t = comp.status?.type ?? {};
  const state = t.state === 'in' ? 'in' : t.state === 'post' && t.completed ? 'post' : 'pre';
  const players = new Map();
  const get = (a) => {
    const id = String(a.id);
    if (!players.has(id)) players.set(id, { name: a.displayName ?? '', passYds: 0, passTd: 0, int: 0, rushYds: 0, rushTd: 0, rec: 0, recYds: 0, recTd: 0, fumLost: 0, retTd: 0, fgMade: 0, fgs: [], xp: 0, two: 0 });
    return players.get(id);
  };
  for (const team of summary?.boxscore?.players ?? []) for (const cat of team.statistics ?? []) {
    const labels = cat.labels ?? [];
    for (const a of cat.athletes ?? []) {
      if (!a.athlete?.id || !a.stats?.length) continue;
      const s = (label) => a.stats[labels.indexOf(label)];
      const p = get(a.athlete);
      if (cat.name === 'passing') { p.passYds = n(s('YDS')); p.passTd = n(s('TD')); p.int = n(s('INT')); }
      else if (cat.name === 'rushing') { p.rushYds = n(s('YDS')); p.rushTd = n(s('TD')); }
      else if (cat.name === 'receiving') { p.rec = n(s('REC')); p.recYds = n(s('YDS')); p.recTd = n(s('TD')); }
      else if (cat.name === 'fumbles') p.fumLost = n(s('LOST'));
      else if (cat.name === 'kickReturns' || cat.name === 'puntReturns') p.retTd += n(s('TD'));
      else if (cat.name === 'kicking') { p.fgMade = n(s('FG')); p.xp = n(s('XP')); }
    }
  }
  // Field goal distances and two-point conversions only appear in the scoring plays.
  const byName = new Map([...players.values()].map((p) => [simple(p.name), p]));
  for (const play of summary?.scoringPlays ?? []) {
    const text = String(play.text ?? '');
    const fg = text.match(/^(.+?) (\d+) Yd Field Goal/i);
    if (fg) byName.get(simple(fg[1]))?.fgs.push(Number(fg[2]));
    const two = text.match(/\((.+?) (?:(pass) to (.+?)|run) for two-point conversion\)/i);
    if (two) for (const who of [two[1], two[3]]) { const p = who && byName.get(simple(who)); if (p) p.two += 1; }
  }
  readDefenses(summary, comp, players);
  return { state, detail: t.shortDetail ?? '', players };
}

// ESPN's type.text is the PLAY type ("Sack", "Pass Interception Return"...), not the
// scoring type, so whether it was a touchdown comes from scoringType (or the score jump).
const DST_WORDS = /(interception|intercepted|fumble|punt|kickoff|kick off|kicks|blocked|missed field goal|return)/i;
function isDstTouchdown(typeText = '', playText = '', isTd = /touchdown/i.test(typeText)) {
  if (/\bown\b/i.test(typeText)) return false;
  if (/fumble recovery \(opponent\)/i.test(typeText)) return true;
  const desc = String(playText).replace(/\([^)]*\)/g, ' ');
  return isTd && (DST_WORDS.test(typeText) || DST_WORDS.test(desc));
}

// Adds each team defense as "dst:KC". Same counting rules as defense/scripts/build-data.mjs.
function readDefenses(summary, comp, players) {
  const sides = (comp.competitors ?? []).map((c) => ({ id: String(c.team?.id ?? c.id), abbr: c.team?.abbreviation, score: n(c.score), stats: {}, tds: 0, noCharge: 0, saf: 0, blk: 0 }));
  if (sides.length !== 2 || !sides[0].abbr) return;
  const find = (t) => sides.find((s) => s.id === String(t?.id) || s.abbr === t?.abbreviation), other = (s) => sides[s === sides[0] ? 1 : 0];
  let boxes = 0;
  for (const t of summary.boxscore?.teams ?? []) { const s = find(t.team); if (s && t.statistics?.length) { boxes++; for (const x of t.statistics) s.stats[x.name] = x.displayValue ?? x.value; } }
  if (boxes !== 2) return; // no team stats yet
  let was = 0;
  for (const p of summary.scoringPlays ?? []) {
    const total = Number(p.homeScore) + Number(p.awayScore), jump = Number.isFinite(total) ? total - was : null;
    if (Number.isFinite(total)) was = total;
    const s = find(p.team); if (!s) continue;
    const text = p.type?.text ?? '', desc = p.text ?? '', kind = `${p.scoringType?.name ?? ''} ${p.scoringType?.abbreviation ?? ''}`;
    const isTd = /touchdown|\bTD\b/i.test(kind) || /touchdown/i.test(text) || /touchdown/i.test(desc) || (jump != null && jump >= 6);
    if (!isTd && (/safety|\bSF\b/i.test(kind) || /safety/i.test(text) || /\bsafety\b/i.test(desc) || jump === 2)) s.saf++;
    else if (isTd && isDstTouchdown(text, desc, true)) {
      s.tds++;
      if (!/(punt|kickoff|kick off|kicks|kick return|field goal|\bfg\b|blocked)/i.test(`${text} ${desc.replace(/\([^)]*\)/g, ' ')}`)) s.noCharge++;
    }
  }
  const drives = [...(summary.drives?.previous ?? []), summary.drives?.current].filter(Boolean), seen = new Set();
  for (const d of drives) {
    const kicker = find(d.team);
    for (const pl of kicker && !seen.has(d.id ?? d) ? d.plays ?? [] : []) {
      const x = `${pl.type?.text ?? ''} ${pl.text ?? ''}`;
      if (/blocked/i.test(x) && /(punt|field goal|extra point|kick|\bfg\b|\bpat\b)/i.test(x)) other(kicker).blk++;
    }
    seen.add(d.id ?? d);
  }
  for (const s of sides) {
    const o = other(s); // what the offense they're facing did
    players.set(`dst:${s.abbr}`, { dst: true, sacks: n(o.stats.sacksYardsLost), ints: n(o.stats.interceptions), fum: n(o.stats.fumblesLost), tds: s.tds, saf: s.saf, blk: s.blk, pa: Math.max(0, o.score - 6 * o.noCharge), ya: n(o.stats.totalYards) });
  }
}

/* ---------- scoring ---------- */

export function points(p, rules = DEFAULT_RULES) {
  if (!p) return 0;
  const r = { ...DEFAULT_RULES, ...rules };
  if (p.dst) { const d = DST[r.dst] ?? DST.espn; return p.sacks + (p.ints + p.fum + p.saf + p.blk) * 2 + p.tds * 6 + tier(d.pa, p.pa) + tier(d.ya, p.ya); }
  const fgKnown = p.fgs.slice(0, p.fgMade || p.fgs.length);
  const fg = fgKnown.reduce((s, d) => s + (d >= 50 ? 5 : d >= 40 ? 4 : 3), 0) + Math.max(0, p.fgMade - fgKnown.length) * 3;
  return round(p.passYds * 0.04 + p.passTd * r.passTd + p.int * r.int + p.rushYds * 0.1 + p.rushTd * 6
    + p.rec * r.rec + p.recYds * 0.1 + p.recTd * 6 - p.fumLost * 2 + p.retTd * 6 + p.two * 2 + fg + p.xp);
}

/* ---------- where a target stands ---------- */

// Points these players add. In a 'both' target the opponent's players (opp: true) count against you.
export const sum = (rows) => round(rows.reduce((s, r) => s + (r.opp ? -r.points : r.points), 0));

// target: { side: 'mine' | 'theirs' | 'both', need, rules, players: [{ id, name, game, opp }] }
// both: need is how much your players must outscore theirs by. It's negative when you start ahead.
// games: Map of game id -> readGame() result. A missing game counts as "not loaded".
export function evaluate(target, games) {
  const rows = target.players.map((pl) => {
    const g = games.get(String(pl.game));
    return { ...pl, points: g ? points(g.players.get(String(pl.id)), target.rules) : 0, state: g?.state ?? 'unknown', detail: g?.detail ?? '' };
  });
  const total = sum(rows);
  const need = round(Number(target.need));
  const known = rows.every((r) => r.state !== 'unknown');
  const over = known && rows.every((r) => r.state === 'post');
  const status = total > need ? 'ahead' : total === need ? 'tied' : 'behind';
  return { rows, total, need, left: round(need - total), status, known, over, live: rows.some((r) => r.state === 'in'), started: rows.some((r) => r.state === 'in' || r.state === 'post') };
}

/* ---------- alerts ---------- */

const last = (name) => { if (/ D\/ST$/.test(name)) return `The ${name}`; const p = String(name).replace(/\s+(Jr\.?|Sr\.?|II|III|IV|V)$/i, '').split(' '); return p.slice(1).join(' ') || p[0]; };
function who(ev, theirs) {
  if (ev.rows.length === 1) return last(ev.rows[0].name);
  if (ev.rows.length === 2) return ev.rows.map((r) => last(r.name)).join(' and ');
  return theirs ? 'Their players' : 'Your players';
}

// sent: flags kept with the target. opts: { close, closeAt, tie }.
// Returns { alerts: [{ key, title, text }], sent }. Each kind goes out once.
export function nextAlerts(target, ev, sent = {}, opts = {}) {
  const alerts = [], s = { ...sent }, theirs = target.side === 'theirs';
  if (!ev.known || !ev.started || s.final) return { alerts, sent: s };
  if (target.side === 'both') return bothAlerts(target, ev, s, opts);
  const w = who(ev, theirs), many = ev.rows.length > 1, have = many ? 'have' : 'has';
  const where = target.name ? ` in ${target.name}` : '';
  const add = (key, title, text) => { s[key] = true; alerts.push({ key, title, text }); };
  const gap = fmt(Math.abs(ev.left));

  if (ev.over) {
    const won = theirs ? ev.status === 'behind' : ev.status === 'ahead';
    if (ev.status === 'tied') add('final', `Final: tied${where}`, `${w} finished with ${fmt(ev.total)}. Check your league's tiebreaker.`);
    else if (won) add('final', `Final: you win${where}`, theirs ? `${w} finished with ${fmt(ev.total)}, ${gap} short of passing you.` : `${w} finished with ${fmt(ev.total)}. You won by ${gap}.`);
    else add('final', `Final: you lose${where}`, theirs ? `${w} finished with ${fmt(ev.total)} and passed you by ${gap}.` : `${w} finished with ${fmt(ev.total)}. You fell ${gap} short.`);
    return { alerts, sent: s };
  }
  if (ev.status === 'ahead') {
    if (!s.hit) add('hit', theirs ? `They passed you${where}` : `You take the lead${where}`, theirs ? `${w} hit ${fmt(ev.total)}. You trail by ${gap} (unofficial).` : `${w} hit ${fmt(ev.total)}. You lead by ${gap} (unofficial).`);
  } else if (s.hit && !s.lost) {
    add('lost', theirs ? `You're back ahead${where}` : `Lead lost${where}`, `${w} now ${have} ${fmt(ev.total)} after a stat change or negative play. ${ev.status === 'tied' ? "It's tied" : theirs ? `They need ${fmt(ev.left + 0.01)} more to pass you` : `You need more than ${gap}`} (unofficial).`);
  } else if (ev.status === 'tied') {
    if (opts.tie !== false && !s.tie && !s.hit) add('tie', `Tied${where}`, `${w} ${have} ${fmt(ev.total)}. One more point decides it (unofficial).`);
  } else if (opts.close && !s.close && !s.hit && ev.left <= (opts.closeAt ?? 3)) {
    add('close', theirs ? `They're getting close${where}` : `Getting close${where}`, `${w} ${have} ${fmt(ev.total)}, ${gap} from ${theirs ? 'catching you' : 'tying it'} (unofficial).`);
  }
  return { alerts, sent: s };
}

// How far along the last games are, from ESPN's short clock text such as "4:12 - 3rd": 0 not started, 1 to 4 by quarter,
// 2.5 halftime, 5 overtime. The game furthest behind counts. Null when nobody is still playing.
export function phase(rows) {
  const left = rows.filter((r) => r.state === 'in' || r.state === 'pre');
  if (!left.length) return null;
  return Math.min(...left.map((r) => {
    if (r.state === 'pre') return 0;
    const t = String(r.detail ?? '');
    return /half/i.test(t) ? 2.5 : /\bOT\b|overtime|\dOT/i.test(t) ? 5 : Number(t.match(/\b([1-4])(?:st|nd|rd|th)\b/i)?.[1] ?? 0);
  }));
}

// opts.when: 'late' (the default) sends the halftime score, the score as the 4th quarter starts, and lead changes from
// then on. 'all' sends every lead change. 'final' sends only the result, which the other two send as well.
// Both sides still have players, so the lead can change hands more than once. sent.lead is where things stood when the
// person was last told (or when it started), and each change gets its own numbered key.
const MAX_CHANGES = 12;
function bothAlerts(target, ev, s, opts) {
  const alerts = [], where = target.name ? ` in ${target.name}` : '', gap = fmt(Math.abs(ev.left));
  const mine = ev.rows.filter((r) => !r.opp), theirs = ev.rows.filter((r) => r.opp);
  const side = (rows, many) => `${rows.length === 1 ? last(rows[0].name) : many} ${fmt(rows.reduce((t, r) => t + r.points, 0))}`;
  const score = [mine.length && side(mine, 'Your players'), theirs.length && side(theirs, mine.length ? 'their players' : 'Their players')].filter(Boolean).join(', ');
  if (ev.over) {
    s.final = true;
    alerts.push(ev.status === 'tied' ? { key: 'final', title: `Final: tied${where}`, text: `${score}. Check your league's tiebreaker.` }
      : { key: 'final', title: `Final: you ${ev.status === 'ahead' ? 'win' : 'lose'}${where}`, text: `${score}. You ${ev.status === 'ahead' ? 'won' : 'lost'} by ${gap}.` });
    return { alerts, sent: s };
  }
  const when = opts.when ?? 'late';
  if (when === 'final') return { alerts, sent: s };
  if (when !== 'all') {
    const at = phase(ev.rows);
    const update = (key, label) => {
      s[key] = true; s.lead = ev.status;
      if (key === 'q4' && ev.status === 'tied') s.tie = true;
      alerts.push({ key, title: `${label}: ${ev.status === 'tied' ? 'tied' : ev.status === 'ahead' ? 'you lead' : 'you trail'}${where}`,
        text: `${score}.${ev.status === 'tied' ? '' : ` You ${ev.status === 'ahead' ? 'lead' : 'trail'} by ${gap}`} (unofficial).`.replace('. (', ' (') });
      return { alerts, sent: s };
    };
    if (at === 2.5 && !s.half) return update('half', 'Halftime');
    if (at === null || at < 4) return { alerts, sent: s };
    if (!s.q4) return update('q4', '4th quarter');
  }
  if (!s.lead) { s.lead = ev.status; return { alerts, sent: s }; }
  if (ev.status === s.lead) return { alerts, sent: s };
  if (ev.status === 'tied') {
    if (opts.tie === false || s.tie) return { alerts, sent: s };
    s.tie = true; s.lead = 'tied';
    alerts.push({ key: 'tie', title: `Tied${where}`, text: `${score} (unofficial).` });
    return { alerts, sent: s };
  }
  const was = s.lead;
  s.lead = ev.status;
  if ((s.changes ?? 0) >= MAX_CHANGES) return { alerts, sent: s };
  s.changes = (s.changes ?? 0) + 1;
  alerts.push({ key: `lead${s.changes}`, title: ev.status === 'ahead' ? `You take the lead${where}` : was === 'ahead' ? `You lost the lead${where}` : `You're behind${where}`,
    text: `${score}. You ${ev.status === 'ahead' ? 'lead' : 'trail'} by ${gap} (unofficial).` });
  return { alerts, sent: s };
}
