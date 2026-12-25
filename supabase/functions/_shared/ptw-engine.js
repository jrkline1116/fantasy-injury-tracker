// Points to Win: scoring and alert rules. No page or network code in here.
// The server uses a copy of this file (supabase/functions/_shared/ptw-engine.js), so change both together.

export const DEFAULT_RULES = { rec: 1, passTd: 4, int: -2 };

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
  return { state, detail: t.shortDetail ?? '', players };
}

/* ---------- scoring ---------- */

export function points(p, rules = DEFAULT_RULES) {
  if (!p) return 0;
  const r = { ...DEFAULT_RULES, ...rules };
  const fgKnown = p.fgs.slice(0, p.fgMade || p.fgs.length);
  const fg = fgKnown.reduce((s, d) => s + (d >= 50 ? 5 : d >= 40 ? 4 : 3), 0) + Math.max(0, p.fgMade - fgKnown.length) * 3;
  return round(p.passYds * 0.04 + p.passTd * r.passTd + p.int * r.int + p.rushYds * 0.1 + p.rushTd * 6
    + p.rec * r.rec + p.recYds * 0.1 + p.recTd * 6 - p.fumLost * 2 + p.retTd * 6 + p.two * 2 + fg + p.xp);
}

/* ---------- where a target stands ---------- */

// target: { side: 'mine' | 'theirs', need, rules, players: [{ id, name, game }] }
// games: Map of game id -> readGame() result. A missing game counts as "not loaded".
export function evaluate(target, games) {
  const rows = target.players.map((pl) => {
    const g = games.get(String(pl.game));
    return { ...pl, points: g ? points(g.players.get(String(pl.id)), target.rules) : 0, state: g?.state ?? 'unknown', detail: g?.detail ?? '' };
  });
  const total = round(rows.reduce((s, r) => s + r.points, 0));
  const need = round(Number(target.need));
  const known = rows.every((r) => r.state !== 'unknown');
  const over = known && rows.every((r) => r.state === 'post');
  const status = total > need ? 'ahead' : total === need ? 'tied' : 'behind';
  return { rows, total, need, left: round(need - total), status, known, over, live: rows.some((r) => r.state === 'in'), started: rows.some((r) => r.state === 'in' || r.state === 'post') };
}

/* ---------- alerts ---------- */

const last = (name) => { const p = String(name).replace(/\s+(Jr\.?|Sr\.?|II|III|IV|V)$/i, '').split(' '); return p.slice(1).join(' ') || p[0]; };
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
