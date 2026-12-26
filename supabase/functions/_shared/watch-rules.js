// Decides when the watcher should send the site owner a push. No network code, so it can be tested.
const REMIND = 6 * 3600e3;
const stable = (s) => s.replace(/\d+/g, "#"); // "failing for 12 minutes" is the same problem a minute later

/** Overnight in Arizona (no daylight saving) alerts wait until 7am. Games there end before 11pm. */
export const asleep = (now) => { const h = (now.getUTCHours() + 17) % 24; return h >= 23 || h < 7; };

/**
 * info: what was saved last time. problems: what's wrong right now, as plain sentences.
 * Returns the info to save and the message to send, if any. A problem has to show up twice in a row first.
 */
export function decide(info, problems, now) {
  const seen = new Set(info?.seen ?? []), told = info?.told ?? [], sentAt = info?.sent_at ? Date.parse(info.sent_at) : 0;
  const lasting = problems.filter((p) => seen.has(stable(p)));
  const next = { ...info, seen: problems.map(stable), problems };
  if (!problems.length) {
    if (!told.length || info?.seen?.length || asleep(now)) return { info: next, send: null }; // two clean looks before "fixed"
    return { info: { ...next, told: [], sent_at: null }, send: { title: "Fixed: everything is working again", body: "The problem with Fantasy Football Assist has cleared." } };
  }
  const fresh = lasting.some((p) => !told.includes(stable(p))), remind = lasting.length && now.getTime() - sentAt >= REMIND;
  if (!(fresh || remind) || asleep(now)) return { info: next, send: null };
  return {
    info: { ...next, told: [...new Set([...told, ...lasting.map(stable)])], sent_at: now.toISOString() },
    send: { title: `Fantasy Football Assist: ${lasting.length === 1 ? "a problem" : `${lasting.length} problems`}`, body: lasting.slice(0, 3).join("\n") },
  };
}
