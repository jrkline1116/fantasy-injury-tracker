// Turns Sleeper's data into the same shape espn.js makes, so engine.js can read either. No network here.
// The server keeps a copy (supabase/functions/_shared/analyze-sleeper.js in fantasy-injury-tracker). Change both together.
const SLOT = { QB: 0, RB: 2, WRRB_FLEX: 3, WRRB_WRT: 23, WR: 4, REC_FLEX: 5, TE: 6, SUPER_FLEX: 7, DEF: 16, K: 17, FLEX: 23 };
const ELIG = { QB: [0, 7], RB: [2, 3, 23, 7], WR: [4, 3, 5, 23, 7], TE: [6, 5, 23, 7], K: [17], DEF: [16] };
const STATUS = { Questionable: 'QUESTIONABLE', Doubtful: 'DOUBTFUL', Out: 'OUT', IR: 'INJURY_RESERVE', PUP: 'INJURY_RESERVE', NFI: 'INJURY_RESERVE', Sus: 'SUSPENSION', NA: 'OUT', DNR: 'OUT', COV: 'OUT' };
const site = (t) => ({ WAS: 'WSH', LA: 'LAR', JAC: 'JAX' }[t] ?? t ?? null);

// league, rosters, users, matchups: Sleeper's own answers. proj: its projections list for the week.
export function fromSleeper({ league, rosters, users, matchups, proj, week }, rosterId) {
  const rules = league.scoring_settings ?? {}, set = league.settings ?? {};
  if (set.best_ball) throw new Error('Best ball leagues set your lineup for you, so there\'s nothing to analyze.');
  const score = (s) => Math.round(Object.entries(rules).reduce((n, [k, v]) => n + (typeof s?.[k] === 'number' ? s[k] * v : 0), 0) * 10) / 10;
  const pool = new Map();
  for (const x of proj ?? []) {
    const p = x.player ?? {}, pos = (p.fantasy_positions ?? [p.position]).filter((y) => ELIG[y]);
    if (!pos.length) continue;
    const dst = pos[0] === 'DEF';
    pool.set(String(x.player_id), {
      id: String(x.player_id), name: dst ? `${p.last_name} D/ST` : `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim(), pos: dst ? 'D/ST' : ELIG[p.position] ? p.position : pos[0], team: site(p.team ?? x.team), slot: null,
      elig: [...new Set(pos.flatMap((y) => ELIG[y]))].concat(20), proj: score(x.stats), status: STATUS[p.injury_status] ?? null, own: null, waivers: false,
    });
  }
  const mine = rosters.find((r) => String(r.roster_id) === String(rosterId)); if (!mine) throw new Error("Sleeper doesn't list that team in this league.");
  const spots = (league.roster_positions ?? []).filter((p) => !['BN', 'IR', 'TAXI'].includes(p));
  const roster = (r) => {
    if (!r) return [];
    const at = new Map((r.starters ?? []).map((id, i) => [String(id), SLOT[spots[i]]])), away = new Set([...(r.reserve ?? []), ...(r.taxi ?? [])].map(String));
    return (r.players ?? []).map(String).map((id) => { const p = pool.get(id); return p && !(at.has(id) && at.get(id) == null) ? { ...p, slot: at.has(id) ? at.get(id) : away.has(id) ? 21 : 20 } : null; }).filter(Boolean); // defensive players aren't covered
  };
  const name = (r) => { const u = users.find((y) => y.user_id === r?.owner_id); return u?.metadata?.team_name || u?.display_name || (r ? `Team ${r.roster_id}` : null); };
  const game = matchups.find((m) => m.roster_id === mine.roster_id), other = game?.matchup_id != null && matchups.find((m) => m.matchup_id === game.matchup_id && m.roster_id !== mine.roster_id);
  const opp = other ? rosters.find((r) => r.roster_id === other.roster_id) : null;
  const taken = new Set(rosters.flatMap((r) => (r.players ?? []).map(String))), all = [...pool.values()], qbs = {};
  for (const q of all) if (q.pos === 'QB' && q.team && q.proj > (qbs[q.team]?.proj ?? 0)) qbs[q.team] = { name: q.name, proj: q.proj };
  const rounds = Math.ceil(Math.log2(set.playoff_teams || 4)), start = set.playoff_week_start || 15;
  const v = (k) => rules[k] ?? 0, both = (n) => ({ pts: n, dst: n });
  return {
    platform: 'sleeper', league: league.name ?? '', week, lastWeek: Math.min(18, start + (set.playoff_round_type === 2 ? rounds * 2 : rounds + (set.playoff_round_type === 1 ? 1 : 0)) - 1),
    myTeam: name(mine), oppTeam: name(opp), slots: spots.map((s) => SLOT[s]).filter((s) => s != null),
    scoring: { 53: both(v('rec')), 4: both(v('pass_td')), 20: both(v('pass_int')), 99: both(v('sack')), 95: both(v('int')), 96: both(v('fum_rec')), 98: both(v('safe')), 97: both(v('blk_kick')), 103: both(v('def_td')) },
    dst: { pa: [[0, v('pts_allow_0')], [6, v('pts_allow_1_6')], [13, v('pts_allow_7_13')], [20, v('pts_allow_14_20')], [27, v('pts_allow_21_27')], [34, v('pts_allow_28_34')], [999, v('pts_allow_35p')]],
      ya: [[99, v('yds_allow_0_100')], [199, v('yds_allow_100_199')], [299, v('yds_allow_200_299')], [349, v('yds_allow_300_349')], [399, v('yds_allow_350_399')], [449, v('yds_allow_400_449')], [499, v('yds_allow_450_499')], [549, v('yds_allow_500_549')], [9999, v('yds_allow_550p')]] },
    me: roster(mine), opp: roster(opp), free: all.filter((p) => !taken.has(p.id) && p.team && (p.proj > 0 || p.pos === 'RB')).sort((a, b) => b.proj - a.proj).slice(0, 350),
    qbs, qbStatus: Object.fromEntries(all.filter((p) => p.pos === 'QB' && p.status).map((p) => [p.name, p.status])),
  };
}
