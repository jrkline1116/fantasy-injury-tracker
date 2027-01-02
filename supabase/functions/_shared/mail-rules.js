// Decides when the watcher should tell the site owner about sign-in emails. No network code, so it can be tested.
// Resend's free plan allows 100 emails a day. Change LIMIT if the plan changes.
import { asleep } from "./watch-rules.js";

export const LIMIT = 100, WARN = 80;
const DAY = 24 * 3600e3, REMIND = 6 * 3600e3, LAG = 30e3;
const t = (s) => (s ? Date.parse(s) : 0);

/** The stretch of time to count next: from the last look (at most a day back) to 30 seconds ago, so an email being sent right now isn't missed. */
export const span = (mail, now) => ({ from: new Date(Math.max(t(mail?.upto), now.getTime() - DAY)).toISOString(), to: new Date(now.getTime() - LAG).toISOString() });

/**
 * mail: what was saved last time. sent: emails counted in span(). failedAt: when the sign-in form last reported a failure.
 * Returns what to save, the 24-hour total, and the message to send, if any. Save "told" only when the message reached a device.
 */
export function decideMail(mail, { to }, sent, failedAt, now) {
  const log = [...(mail?.log ?? []), ...(sent ? [[to, sent]] : [])].filter(([at]) => t(at) > now.getTime() - DAY);
  const total = log.reduce((n, [, c]) => n + c, 0);
  const next = { ...mail, upto: to, log };
  const fail = t(failedAt) > t(mail?.failed_told) && t(failedAt) > now.getTime() - DAY && now.getTime() - t(mail?.failed_told) >= REMIND;
  const high = total >= WARN && now.getTime() - t(mail?.high_told) >= DAY;
  if (asleep(now) || !(fail || high)) return { mail: next, total, send: null, told: next };
  const at = now.toISOString();
  return fail
    ? { mail: next, total, told: { ...next, failed_told: at, ...(high ? { high_told: at } : {}) }, send: { title: "A sign-in email failed to send",
        body: total >= WARN ? `About ${total} went out in the last 24 hours, so you've probably hit Resend's limit of ${LIMIT} a day. New people can't sign in until it resets.`
          : `Only about ${total} went out in the last 24 hours, so it's probably not the daily limit. Check the Emails page at resend.com.` } }
    : { mail: next, total, told: { ...next, high_told: at }, send: { title: `Sign-in emails: about ${total} of ${LIMIT} today`, body: "You're close to Resend's daily limit. Past it, new people can't sign in until it resets." } };
}
