// Turns ESPN's league data into the small shape engine.js reads. No network here.
// The server keeps a copy (supabase/functions/_shared/analyze-espn.js in fantasy-injury-tracker). Change both together.
const TEAM = { 1: 'ATL', 2: 'BUF', 3: 'CHI', 4: 'CIN', 5: 'CLE', 6: 'DAL', 7: 'DEN', 8: 'DET', 9: 'GB', 10: 'TEN', 11: 'IND', 12: 'KC', 13: 'LV', 14: 'LAR', 15: 'MIA', 16: 'MIN', 17: 'NE', 18: 'NO', 19: 'NYG', 20: 'NYJ', 21: 'PHI', 22: 'ARI', 23: 'PIT', 24: 'LAC', 25: 'SF', 26: 'SEA', 27: 'TB', 28: 'WSH', 29: 'CAR', 30: 'JAX', 33: 'BAL', 34: 'HOU' };
const POS = { 1: 'QB', 2: 'RB', 3: 'WR', 4: 'TE', 5: 'K', 16: 'D/ST' };
export const SLOT = { 0: 'QB', 1: 'QB', 2: 'RB', 3: 'RB/WR', 4: 'WR', 5: 'WR/TE', 6: 'TE', 7: 'OP', 16: 'D/ST', 17: 'K', 20: 'Bench', 21: 'IR', 23: 'FLEX' };

export const freeAgentFilter = (week) => ({ players: { filterStatus: { value: ['FREEAGENT', 'WAIVERS'] }, filterSlotIds: { value: [0, 2, 4, 6, 16, 17] }, sortPercOwned: { sortPriority: 1, sortAsc: false }, limit: 300, filterRanksForScoringPeriodIds: { value: [week] } } });
export const quarterbackFilter = () => ({ players: { filterSlotIds: { value: [0] }, sortPercOwned: { sortPriority: 1, sortAsc: false }, limit: 120 } });

function player(x, week, slot) {
  const pool = x.playerPoolEntry ?? x, p = pool.player ?? {};
  const st = (p.stats ?? []).find((s) => s.scoringPeriodId === week && s.statSourceId === 1 && s.statSplitTypeId === 1);
  return {
    id: String(p.id), name: p.fullName ?? '', pos: POS[p.defaultPositionId] ?? '', team: TEAM[p.proTeamId] ?? null, slot: slot ?? null,
    elig: p.eligibleSlots ?? [], proj: st ? Math.round((st.appliedTotal ?? 0) * 10) / 10 : 0,
    status: p.injuryStatus && p.injuryStatus !== 'ACTIVE' ? p.injuryStatus : null, own: Math.round(p.ownership?.percentOwned ?? 0),
    waivers: (x.status ?? pool.status) === 'WAIVERS',
  };
}

// d: league with mSettings, mTeam, mRoster, mMatchupScore. free and qbs: two kona_player_info answers.
export function fromEspn(d, free, qbs, teamId) {
  const week = d.scoringPeriodId, set = d.settings ?? {}, counts = set.rosterSettings?.lineupSlotCounts ?? {};
  const team = (id) => (d.teams ?? []).find((t) => t.id === id);
  const roster = (t) => (t?.roster?.entries ?? []).map((e) => player(e, week, e.lineupSlotId));
  const me = team(Number(teamId)); if (!me) throw new Error("ESPN doesn't list that team in this league.");
  const period = Object.entries(set.scheduleSettings?.matchupPeriods ?? {}).find(([, w]) => w.includes(week))?.[0];
  const m = (d.schedule ?? []).find((x) => String(x.matchupPeriodId) === String(period ?? week) && [x.home?.teamId, x.away?.teamId].includes(me.id));
  const opp = m && team(m.home?.teamId === me.id ? m.away?.teamId : m.home?.teamId);
  const starters = {};
  for (const x of (qbs.players ?? []).map((q) => player(q, week))) if (x.team && x.pos === 'QB' && x.proj > 0 && x.proj > (starters[x.team]?.proj ?? 0)) starters[x.team] = { name: x.name, proj: x.proj };
  return {
    league: set.name ?? '', week, lastWeek: d.status?.finalScoringPeriod ?? null, myTeam: me.name ?? '', oppTeam: opp?.name ?? null,
    slots: Object.entries(counts).filter(([k, n]) => n > 0 && ![20, 21].includes(Number(k))).flatMap(([k, n]) => Array(n).fill(Number(k))),
    scoring: Object.fromEntries((set.scoringSettings?.scoringItems ?? []).map((i) => [i.statId, { pts: i.points, dst: i.pointsOverrides?.[16] ?? i.points }])),
    me: roster(me), opp: roster(opp), free: (free.players ?? []).map((x) => player(x, week)).filter((p) => p.team && p.pos),
    qbs: starters, qbStatus: Object.fromEntries((qbs.players ?? []).map((q) => player(q, week)).filter((q) => q.status).map((q) => [q.name, q.status])),
  };
}
