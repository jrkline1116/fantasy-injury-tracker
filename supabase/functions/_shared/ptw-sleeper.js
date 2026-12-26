// Points to Win: Sleeper's live player stats, used next to ESPN's box score because they usually update sooner.
// No network code in here. Team defenses are not covered: they stay on ESPN.
import { evaluate, points } from "./ptw-engine.js";

const n = (v) => Number(v) || 0;
const round = (x) => Math.round((x + Number.EPSILON) * 100) / 100;

// One player's Sleeper stats in the shape readGame() uses for ESPN, so both are scored by the same rules.
export function fromSleeper(s) {
  const fgs = [];
  const add = (count, yards) => { for (let i = 0; i < n(count); i++) fgs.push(yards); };
  add(s.fgm_50p ?? n(s.fgm_50_59) + n(s.fgm_60p), 50); add(s.fgm_40_49, 40);
  return {
    name: "", passYds: n(s.pass_yd), passTd: n(s.pass_td), int: n(s.pass_int), rushYds: n(s.rush_yd), rushTd: n(s.rush_td),
    rec: n(s.rec), recYds: n(s.rec_yd), recTd: n(s.rec_td), fumLost: n(s.fum_lost), retTd: n(s.kr_td) + n(s.pr_td),
    fgMade: n(s.fgm), fgs, xp: n(s.xpm), two: n(s.pass_2pt) + n(s.rush_2pt) + n(s.rec_2pt),
  };
}

const isDst = (id) => String(id).startsWith("dst:");

/**
 * Where a target stands, using both sources.
 * sleeper: Map of ESPN player id -> fromSleeper() result, or null when Sleeper didn't answer this minute.
 * While games are on, each player gets whichever source has more points: the one behind is usually just late.
 * So a lead only counts as lost once both agree. After the games, ESPN's box score decides.
 * agree: both sources match for every player Sleeper covers. sure: false when Sleeper was expected but is missing.
 */
export function evaluateBoth(target, games, sleeper) {
  const ev = evaluate(target, games);
  if (!sleeper) {
    const expected = ev.rows.some((r) => !isDst(r.id) && (r.state === "in" || r.state === "post"));
    return { ...ev, agree: !expected, sure: !expected };
  }
  let agree = true;
  const rows = ev.rows.map((r) => {
    const s = !isDst(r.id) && (r.state === "in" || r.state === "post") ? sleeper.get(String(r.id)) : null;
    if (!s) return r;
    const pts = points(s, target.rules);
    if (Math.abs(pts - r.points) > 0.005) agree = false;
    return pts > r.points ? { ...r, points: pts } : r;
  });
  const total = round(rows.reduce((sum, r) => sum + r.points, 0));
  return { ...ev, rows, total, left: round(ev.need - total), status: total > ev.need ? "ahead" : total === ev.need ? "tied" : "behind", agree, sure: true };
}
