// Pickup alerts: who counts as a top running back, who takes over for him, and which news counts.
// No network or database here, so it can be tested with plain Node (supabase/tests/pickups.test.mjs).

/** Statuses that open up a backfield. Doubtful counts: waiting for Out is too late to win a pickup. */
export const OPENS = new Set(["D", "O", "IR", "SUS"]);

/** A Questionable player whose report already says he's expected to miss the game (not just a practice). */
export function expectedToMiss(note) {
  const m = /\b(?:is|was) (?:now )?(?:expected|likely) to (?:miss|be (?:out|sidelined) for)\b(.{0,40})/i.exec(note ?? "");
  return !!m && !/practice|walk-?through|preseason/i.test(m[1]);
}

/** Reads the Handcuff page's data file (window.FHA_DATA = {...};). Null if it isn't usable. */
export function parseBackfields(text) {
  try {
    const d = JSON.parse(text.slice(text.indexOf("=") + 1).trim().replace(/;$/, ""));
    return Array.isArray(d.teams) && d.teams.length >= 30 ? d.teams : null;
  } catch { return null; }
}

/** John's rule: only the top 10 running backs (half PPR, from the Handcuff data) set off an alert. */
export const TOP = 10;

/**
 * The back to pick up when `hurt` can't play, or null if he isn't a top 10 back or nobody healthy is behind him.
 * backs: this NFL team's running backs from our players table [{ id, search_name, depth_order, status }]
 * field: that team from the Handcuff data (ranked by share of work in the last 2 games)
 * norm:  the name normalizer used for search_name
 */
export function nextBack(hurt, backs, field, norm) {
  const mine = field?.backs.find((x) => norm(x.name) === hurt.search_name);
  if (!mine || (mine.rank?.half ?? 999) > TOP) return null;
  const healthy = (b) => b.id !== hurt.id && !OPENS.has(b.status);
  const share = (x) => x.l2 ?? x.l4 ?? x.share ?? 0;
  const order = field.backs.filter((x) => x !== mine && x.l2g !== 0)
    .sort((a, b) => (b.id === field.handcuff) - (a.id === field.handcuff) || share(b) - share(a));
  for (const x of order) {
    const b = backs.find((y) => y.search_name === norm(x.name));
    if (!b) break; // not sure who this is: use the depth chart instead
    if (healthy(b)) return b;
  }
  return backs.filter((b) => healthy(b) && b.depth_order != null).sort((a, b) => a.depth_order - b.depth_order)[0] ?? null;
}

/** Is this player on nobody's roster? Names the sync couldn't match count as taken, so we never guess. */
export function isFree(player, leagueTeams, norm) {
  return leagueTeams.length > 0 && !leagueTeams.some((t) =>
    (t.roster ?? []).some((e) => e.player_id === player.id) || (t.unmatched ?? []).some((n) => norm(String(n)) === player.search_name));
}
