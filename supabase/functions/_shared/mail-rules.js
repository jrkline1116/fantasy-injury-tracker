// Decides when the watcher should tell the site owner about sign-in emails. No network code, so it can be tested.
// Resend's free plan allows 100 emails a day, and its day starts at midnight UTC (5pm in Arizona). Change LIMIT if the plan changes.
import { asleep } from "./watch-rules.js";

export const LIMIT = 100, WARN = 80; // 80 is also in migration 024
const DAY = 24 * 3600e3, REMIND = 6 * 3600e3, LAG = 30e3;
const t = (s) => (s ? Date.parse(s) : 0), midnight = (ms) => Math.floor(ms / DAY) * DAY;

/** The stretch of time to count next: from the last look (or the start of Resend's day) to 30 seconds ago, so an email being sent right now isn't missed. */
export const span = (mail, now) => {
  const to = now.getTime() - LAG;
  return { from: new Date(Math.max(t(mail?.upto), midnight(to))).toISOString(), to: new Date(to).toISOString() };
};

/**
 * mail: what was saved last time. sent: emails counted in span(). failed: { failed_at, capped }, the sign-in form's last reported failure.
 * Returns what to save, today's total, and the message to send, if any. Save "told" only when the message reached a device.
 */
export function decideMail(mail, { to }, sent, failed, now) {
  const today = midnight(t(to)), total = (t(mail?.upto) >= today ? mail.total ?? 0 : 0) + sent;
  const next = { ...mail, upto: to, total }, failedAt = t(failed?.failed_at);
  const fail = failedAt > t(mail?.failed_told) && failedAt > now.getTime() - DAY && now.getTime() - t(mail?.failed_told) >= REMIND;
  const high = total >= WARN && t(mail?.high_told) < today;
  if (asleep(now) || !(fail || high)) return { mail: next, total, send: null, told: next };
  const at = now.toISOString();
  return fail
    ? { mail: next, total, told: { ...next, failed_told: at, ...(high ? { high_told: at } : {}) }, send: { title: "A sign-in email failed to send",
        body: failed.capped ? `You've probably hit Resend's limit of ${LIMIT} a day. New people can't sign in until it resets at 5:00 PM Arizona time.`
          : "It's probably not the daily limit. Check the Emails page at resend.com." } }
    : { mail: next, total, told: { ...next, high_told: at }, send: { title: `Sign-in emails: about ${total} of ${LIMIT} today`, body: "You're close to Resend's daily limit. Past it, new people can't sign in until it resets at 5:00 PM Arizona time." } };
}
