/* Fantasy Injury Assist — app */
"use strict";
const APP_VERSION = "2.9.4"; // keep in sync with sw.js VERSION
const CFG = window.FIT_CONFIG || {};
const CONFIGURED = CFG.SUPABASE_URL && !CFG.SUPABASE_URL.includes("YOUR-") && CFG.SUPABASE_ANON_KEY && !CFG.SUPABASE_ANON_KEY.includes("YOUR-");
const sb = CONFIGURED ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, { auth: { persistSession: true, detectSessionInUrl: true } }) : null;

const STATUS = { ACT: ["Active", "A"], Q: ["Questionable", "Q"], D: ["Doubtful", "D"], O: ["Out", "O"], IR: ["Injured reserve", "IR"], SUS: ["Suspended", "SUS"] };
const MODES = { all: "Everything", impact: "Out or cleared", off: "Off" };
const LINK_KINDS = { qb: "QB link", teammate: "Ahead of him", handcuff: "Handcuff", custom: "Custom link" };
const PLANS_ENABLED = false; // off for now: unlimited teams for everyone. Turn on when Pro launches.
const FREE_TEAMS = 1; // must match free_team_limit() in 002_plans.sql once plans are enabled
const NOTIFY = { inherit: "Default", all: "Everything", impact: "Out or cleared", mute: "Muted" };
const SLOTS = [["QB", "QB"], ["RB", "RB"], ["WR", "WR"], ["TE", "TE"], ["FLEX", "FLEX"], ["SFLEX", "S-FLEX"], ["DST", "D/ST"], ["K", "K"], ["IDP", "IDP"], ["BN", "BENCH"], ["IR", "IR"]];
const SLOT_POS = { QB: ["QB"], RB: ["RB"], WR: ["WR"], TE: ["TE"], FLEX: ["RB", "WR", "TE"], SFLEX: ["QB", "RB", "WR", "TE"], DST: ["DEF"], K: ["K"], IDP: ["DL", "DE", "DT", "LB", "DB", "CB", "S"], BN: null, IR: null };
const DEFAULT_ROWS = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "DST", "K", "BN", "BN", "BN", "BN", "BN", "BN"]; // 15 rows
const MIN_ROWS = DEFAULT_ROWS.length;
const WORD = { ACT: "ACTIVE", Q: "QUESTIONABLE", D: "DOUBTFUL", O: "OUT", IR: "IR", SUS: "SUSPENDED" };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const stLabel = (s) => STATUS[s]?.[0] || s;
const badge = (s, sm) => `<span class="st ${s}${sm ? " sm" : ""}" title="${esc(stLabel(s))}">${esc(STATUS[s]?.[1] || s)}</span>`;
const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[.'’`]/g, "").replace(/-/g, " ").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

const S = {
  session: null, settings: null, teams: [], roster: [], links: [], rules: [], emptySlots: JSON.parse(localStorage.getItem("fit-empty") || "{}"), extraRows: JSON.parse(localStorage.getItem("fit-extra") || "{}"), players: new Map(), statuses: new Map(), alerts: [],
  plan: "free", activeTeam: localStorage.getItem("fit-team"), leagueMeta: {}, pendingJoin: null, view: (location.hash || "#teams").slice(1), pushState: "unknown", loaded: false,
};

/* ---------------- boot ---------------- */
$("ver").textContent = "v" + APP_VERSION;
registerSW();
if (!CONFIGURED) {
  $("view").innerHTML = `<div class="panel empty"><h2>Almost there</h2><p>Fill in config.js with your Supabase URL, key, and VAPID public key, then push to GitHub. The README walks through it.</p></div>`;
} else {
  sb.auth.onAuthStateChange((_e, session) => {
    const was = S.session?.user?.id;
    S.session = session;
    document.documentElement.classList.toggle("in", !!session);
    if (!session) { S.loaded = false; renderSignIn(); }
    else if (session.user.id !== was) loadAll();
  });
  sb.auth.getSession().then(({ data }) => { S.session = data.session; document.documentElement.classList.toggle("in", !!data.session); if (!data.session) renderSignIn(); else loadAll(); });
}
function readHash() {
  const h = (location.hash || "#teams").slice(1);
  const m = h.match(/^join=([A-Za-z0-9]+)/);
  const y = h.match(/^yahoo=(ok|err:(.*))$/);
  const e = h.match(/^espn=([A-Za-z0-9_-]+)$/);
  if (e) {
    // sent by the ESPN bookmark or the ESPN Connect extension: league id + login cookies. Kept in memory only, and wiped from the address bar right away.
    try {
      const d = JSON.parse(atob(e[1].replace(/-/g, "+").replace(/_/g, "/")));
      S.pendingEspn = { league: `https://fantasy.espn.com/football/league?leagueId=${String(d.l).replace(/\D/g, "")}`, s2: String(d.s || ""), sw: String(d.w || "") };
    } catch { S.pendingEspn = { bad: true }; }
    history.replaceState(null, "", location.pathname + "#teams"); S.view = "teams"; return;
  }
  if (m) { S.pendingJoin = m[1]; history.replaceState(null, "", location.pathname + "#teams"); S.view = "teams"; }
  else if (y) { S.pendingYahoo = { err: y[2] ? decodeURIComponent(y[2]) : "" }; history.replaceState(null, "", location.pathname + "#teams"); S.view = "teams"; }
  else S.view = ["teams", "alerts", "report", "settings"].includes(h) ? h : "teams";
}
readHash();
window.addEventListener("hashchange", () => { readHash(); if (S.loaded) { render(); if (S.pendingJoin) joinDlg(); else if (S.pendingYahoo) yahooReturn(); else if (S.pendingEspn) espnFromBookmark(); } });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !S.loaded) return;
  if (S.yahooWaiting && dlg.open) return yahooDlg(); // back from Yahoo's sign-in page
  if (!userBusy()) refresh();
});
const userBusy = () => dlg.open || ["INPUT", "SELECT"].includes(document.activeElement?.tagName);
setInterval(() => { if (document.visibilityState === "visible" && S.loaded && !userBusy()) refresh(); }, 60000);

/* ---------------- auth ---------------- */
function renderSignIn(msg) {
  $("nav").hidden = true; $("tabs").innerHTML = "";
  const y = S.pendingYahoo;
  $("view").innerHTML = `${y ? `<div class="panel note" style="margin-top:8px">${y.err ? `Yahoo sign-in didn't finish: ${esc(y.err)}` : "<b>Yahoo is connected.</b>"} Close this window to go back to the app${y.err ? " and try again" : ", where your Yahoo leagues are ready to link"}.</div>` : ""}<div class="panel setting" id="signin" style="margin-top:8px">
    <h2>Sign in or create your account</h2><p class="sub">Free. We'll email you a 6-digit code. No password needed.</p>
    <label class="f" for="em">Email</label><input type="email" id="em" autocomplete="email" placeholder="you@example.com" value="${esc(localStorage.getItem("fit-email") || "")}">
    <div class="actions"><button class="btn" data-act="sendLink">Email me a code</button></div>
    <div id="authMsg" class="${msg ? "err" : "hint"}">${esc(msg || "")}</div></div>
    <p class="sub" style="text-align:center;margin-top:14px"><button class="linkbtn" data-act="pwMode">Test account sign-in</button></p>`;
  updateAds();
}
// Password sign-in, only for accounts created with a password in Supabase (the Google Play review account).
// Everyone else signs in with an emailed code.
function renderPasswordSignIn(msg) {
  $("view").innerHTML = `<div class="panel setting" style="margin-top:8px">
    <h2>Test account sign-in</h2><p class="sub">For review and test accounts that were given a password. Everyone else: use the emailed code.</p>
    <label class="f" for="pwem">Email</label><input type="email" id="pwem" autocomplete="username">
    <label class="f" for="pw">Password</label><input type="password" id="pw" autocomplete="current-password">
    <div class="actions"><button class="btn" data-act="pwSignIn">Sign in</button><button class="btn ghost" data-act="changeEmail">Back</button></div>
    <div id="authMsg" class="${msg ? "err" : "hint"}">${esc(msg || "")}</div></div>`;
}
async function passwordSignIn(btn) {
  const email = ($("pwem")?.value || "").trim(), password = $("pw")?.value || "";
  if (!email || !password) return renderPasswordSignIn("Enter the email and password.");
  btn.disabled = true; btn.textContent = "Signing in…";
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) renderPasswordSignIn(/invalid/i.test(error.message) ? "That email and password don't match a test account." : error.message);
  // on success, onAuthStateChange loads the app
}
let resendTimer = null;
async function sendLink(email) {
  email = (email || $("em")?.value || "").trim();
  if (!email) return $("em")?.focus();
  const btn = document.querySelector('[data-act="sendLink"],[data-act="resendLink"]');
  if (btn) { btn.disabled = true; btn.textContent = "Sending…"; }
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
  if (error) {
    renderSignIn(/rate|seconds|security/i.test(error.message) ? "Too many sign-in emails in a short time. Wait a minute and try again." : error.message);
    if ($("em")) $("em").value = email;
    return;
  }
  localStorage.setItem("fit-email", email);
  renderLinkSent(email);
}
async function verifyCode(btn) {
  const email = btn.dataset.email, token = ($("otp")?.value || "").replace(/\D/g, "");
  if (token.length < 6) { $("otpErr").textContent = "Enter the code from the email."; return; }
  btn.disabled = true; btn.textContent = "Signing in…";
  const { error } = await sb.auth.verifyOtp({ email, token, type: "email" });
  if (error) {
    btn.disabled = false; btn.textContent = "Sign in";
    $("otpErr").textContent = /expired|invalid/i.test(error.message) ? "That code didn't work or has expired. Check you used the newest email, or tap Resend." : error.message;
  }
  // on success, onAuthStateChange loads the app
}
function renderLinkSent(email) {
  $("view").innerHTML = `<div class="panel setting sent" style="margin-top:8px">
    <div class="check" aria-hidden="true">✓</div>
    <h2>Check your email</h2>
    <p>We sent a sign-in code to <b>${esc(email)}</b>.</p>
    <label class="f" for="otp">Enter the code from the email</label>
    <input type="text" id="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="123456" class="otp">
    <div class="actions"><button class="btn" data-act="verifyCode" data-email="${esc(email)}">Sign in</button></div>
    <div id="otpErr" class="err"></div>
    <div class="spam" role="note"><b>Don't see it? Check your Spam or Junk folder.</b>If it's there, mark it <b>Not spam</b> so your injury alerts and future codes land in your inbox.</div>
    <p class="sub">It can take a minute to arrive. The email also has a sign-in link, but on iPhone use the code: links open in Safari instead of the app.</p>
    <div class="actions"><button class="btn ghost" data-act="resendLink" data-email="${esc(email)}" disabled>Resend in 60s</button><button class="btn ghost" data-act="changeEmail">Use a different email</button></div></div>`;
  setTimeout(() => $("otp")?.focus(), 50);
  let left = 60;
  clearInterval(resendTimer);
  resendTimer = setInterval(() => {
    const b = document.querySelector('[data-act="resendLink"]');
    if (!b) return clearInterval(resendTimer);
    left--;
    if (left <= 0) { clearInterval(resendTimer); b.disabled = false; b.textContent = "Resend link"; }
    else b.textContent = `Resend in ${left}s`;
  }, 1000);
}

/* ---------------- data ---------------- */
async function loadAll() {
  $("nav").hidden = false;
  try {
    await ensureSettings();
    await refresh(true);
    S.loaded = true;
    await checkPush();
    render();
    if (S.pendingJoin) joinDlg();
    else if (S.pendingYahoo) yahooReturn();
    else if (S.pendingEspn) espnFromBookmark();
  } catch (e) { showError(e); }
}
async function ensureSettings() {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "America/Phoenix";
  let { data, error } = await sb.from("user_settings").select("*").maybeSingle();
  if (error) throw error;
  if (!data) ({ data, error } = await sb.from("user_settings").insert({ timezone: tz }).select().single());
  else if (data.timezone !== tz) ({ data, error } = await sb.from("user_settings").update({ timezone: tz }).eq("user_id", data.user_id).select().single());
  if (error) throw error;
  S.settings = data;
}
async function refresh(silent) {
  const [t, r, l, a, acct, ru] = await Promise.all([
    sb.from("user_teams").select("*").order("sort").order("created_at"),
    sb.from("roster").select("*").order("created_at"),
    sb.from("links").select("*").order("created_at"),
    sb.from("alerts").select("*").order("created_at", { ascending: false }).limit(150),
    sb.from("accounts").select("plan,pro_until").maybeSingle(),
    sb.from("rules").select("*").gt("expires_at", new Date().toISOString()).order("created_at"),
  ]);
  S.rules = ru.data || [];
  const ac = acct.data;
  S.plan = ac && ac.plan === "pro" && (!ac.pro_until || new Date(ac.pro_until) > new Date()) ? "pro" : "free";
  for (const x of [t, r, l, a]) if (x.error) throw x.error;
  S.teams = t.data; S.roster = r.data; S.links = l.data; S.alerts = a.data;
  const ids = [...new Set([...S.roster.map((x) => x.player_id), ...S.links.map((x) => x.player_id), ...S.rules.flatMap((x) => [x.trigger_player_id, x.start_player_id, x.over_player_id])])];
  const players = [], statuses = [];
  for (let i = 0; i < ids.length; i += 150) {
    const chunk = ids.slice(i, i + 150);
    const [p, s] = await Promise.all([
      sb.from("nfl_players").select("id,full_name,pos,team,depth_order").in("id", chunk),
      sb.from("player_status").select("player_id,status,detail,updated_at").in("player_id", chunk),
    ]);
    players.push(...(p.data || [])); statuses.push(...(s.data || []));
  }
  const since = new Date(Date.now() - 7 * 86400e3).toISOString().slice(0, 10);
  const practice = [];
  for (let i = 0; i < ids.length; i += 150) {
    const { data } = await sb.from("practice_reports").select("player_id,report_date,participation").in("player_id", ids.slice(i, i + 150)).gte("report_date", since).order("report_date");
    practice.push(...(data || []));
  }
  S.practice = new Map();
  for (const r of practice) { const a = S.practice.get(r.player_id) || []; a.push(r); S.practice.set(r.player_id, a); }
  S.players = new Map(players.map((p) => [p.id, p]));
  S.statuses = new Map(statuses.map((s) => [s.player_id, s]));
  if (!S.teams.find((x) => x.id === S.activeTeam)) S.activeTeam = S.teams[0]?.id || null;
  if (!silent) render();
}
const team = () => S.teams.find((t) => t.id === S.activeTeam);
const statusOf = (pid) => S.statuses.get(pid)?.status || "ACT";
const P = (pid) => S.players.get(pid) || { id: pid, full_name: "Unknown player", pos: "?", team: null };

/** Run a database write without waiting on it. The screen already shows the change;
 *  if the write fails, show the error and reload the real data. */
function bg(q) {
  Promise.resolve(q).then((res) => { if (res && res.error) throw res.error; })
    .catch((e) => { showError(e); refresh().catch(() => {}); });
}
async function ensurePlayers(ids) {
  const need = ids.filter((id) => id && !S.players.has(id));
  const [p, st] = await Promise.all([
    need.length ? sb.from("nfl_players").select("id,full_name,pos,team,depth_order").in("id", need) : { data: [] },
    ids.length ? sb.from("player_status").select("player_id,status,detail,updated_at").in("player_id", ids) : { data: [] },
  ]);
  (p.data || []).forEach((x) => S.players.set(x.id, x));
  (st.data || []).forEach((x) => S.statuses.set(x.player_id, x));
}

/* ---------------- api (edge function) ---------------- */
async function api(action, payload = {}) {
  const { data, error } = await sb.functions.invoke("api", { body: { action, ...payload } });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); msg = j.error || msg; } catch { /* keep message */ }
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

/* ---------------- render ---------------- */
function render() {
  if (!S.loaded) return;
  const tabs = $("tabs");
  tabs.innerHTML = S.view === "teams"
    ? S.teams.map((t) => `<button class="tab" role="tab" aria-selected="${t.id === S.activeTeam}" data-team="${t.id}">${esc(t.name)}</button>`).join("") + `<button class="tab add" data-act="newTeam">+ Team${canAddTeam() ? "" : " (Pro)"}</button>`
    : "";
  document.querySelectorAll("nav.bottom button").forEach((b) => {
    if (b.dataset.nav === S.view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  renderBanner();
  const v = $("view");
  if (S.view === "report") viewReport(v);
  else v.innerHTML = S.view === "alerts" ? viewAlerts() : S.view === "settings" ? viewSettings() : viewTeams();
  updateAds();
}

/* ---------------- Injuries tab (2.8.2) ----------------
   The full NFL injury report (injuries.js, same as the public injuries.html page), with the user's own
   players tagged YOURS and a "My players" filter. Built once and re-attached, so the app's 60-second
   refresh and tab switches don't reset the search, filters or sort. The report refreshes itself every 2 minutes. */
let report = null;
function myPlayers() {
  const names = new Map(S.teams.map((t) => [t.id, t.name]));
  const add = (m, id, label) => { const have = m.get(id); if (!have) m.set(id, label); else if (!have.split(" / ").includes(label)) m.set(id, have + " / " + label); };
  const mine = new Map(), linked = new Map();
  for (const r of S.roster) { const n = names.get(r.team_id); if (n) add(mine, r.player_id, n); }
  // linked players: "Burrow's QB · Main League" (a receiver's QB, a back's handcuff, or a custom link)
  const KIND = { qb: "QB", handcuff: "backup" };
  for (const l of S.links) {
    const r = S.roster.find((x) => x.id === l.roster_id), n = names.get(l.team_id);
    if (!r || !n || mine.has(l.player_id)) continue;
    const who = (P(r.player_id).full_name || "").split(" ").slice(-1)[0];
    add(linked, l.player_id, `${KIND[l.kind] ? `${who}'s ${KIND[l.kind]}` : `linked to ${who}`} · ${n}`);
  }
  return { mine, linked };
}
function viewReport(v) {
  if (!window.InjuryReport) { v.innerHTML = `<p class="sub">The injury report didn't load. Close and reopen the app to try again.</p>`; return; }
  if (!report) report = InjuryReport.create({ urlState: false, loadNews: (playerId) => api("playerNews", { playerId }) });
  const { mine, linked } = myPlayers();
  report.setMine(mine, linked);
  // keep the report's node; only rebuild the header around it
  if (!v.querySelector(".irep")) {
    v.innerHTML = `<h2>NFL injury report</h2><p class="sub">Every QB, RB, WR, TE and K who is questionable, doubtful, out, on IR or suspended. Your players are tagged <b>YOURS</b>, and the players they depend on <b>LINKED</b>. Tap anyone for the latest news.</p><div id="repMount"></div>
      <p class="reportlinks sub"><a href="injuries.html#howTitle" target="_blank" rel="noopener">How to read the report</a> (designations and practice codes)</p>`;
  }
  report.attach($("repMount"));
}

/* ---------------- ads (website only) ----------------
   One responsive AdSense unit in #adbox (index.html), below everything else on the page. It's created the first
   time it's visible and never re-created, because re-rendering ads on a timer breaks AdSense rules.
   Off when config.js has no ADSENSE_CLIENT / ADSENSE_SLOT, always off inside the Google Play app
   (the Play listing says no ads), and hidden on the Settings screen. */
const inPlayApp = () => { try { return sessionStorage.getItem("fit-play") === "1"; } catch { return false; } };
let adLoaded = false;
function updateAds() {
  const box = $("adbox");
  const ok = !!(CFG.ADSENSE_CLIENT && CFG.ADSENSE_SLOT) && !inPlayApp() && !(S.session && S.view === "settings");
  box.hidden = !ok;
  if (!ok || adLoaded) return;
  adLoaded = true;
  box.innerHTML = `<div class="adlabel">Advertisement</div><ins class="adsbygoogle" style="display:block" data-ad-client="${esc(CFG.ADSENSE_CLIENT)}" data-ad-slot="${esc(CFG.ADSENSE_SLOT)}" data-ad-format="auto" data-full-width-responsive="true"></ins>`;
  const js = document.createElement("script");
  js.async = true; js.crossOrigin = "anonymous";
  js.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(CFG.ADSENSE_CLIENT)}`;
  document.head.appendChild(js);
  try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch { /* ad blocker */ }
}
function renderBanner() {
  const b = $("banner");
  if (S.waitingSW) { b.innerHTML = `<div class="bannerbox"><span>A new version is ready.</span><button class="btn small" data-act="applyUpdate">Update now</button></div>`; return; }
  if (S.pushState === "off" && S.view !== "settings") { b.innerHTML = `<div class="bannerbox"><span>Turn on notifications to get alerts on this device.</span><button class="btn small" data-act="enablePush">Turn on</button></div>`; return; }
  // iPhone in Safari (not the home-screen app): alerts can't work here. Remind on every visit until they add it.
  let iosOff = false;
  try { iosOff = sessionStorage.getItem("fit-ios-banner") === "off"; } catch { /* ignore */ }
  if (!iosOff && iosBrowser()) {
    b.innerHTML = `<div class="bannerbox"><span><b>On iPhone?</b> Add this to your Home Screen to get alerts. They don't work in Safari.</span>
      <span style="display:flex;gap:6px;flex-shrink:0"><button class="btn small" data-act="iosHow">Show me how</button><button class="btn ghost small" data-act="iosDismiss" aria-label="Hide this">✕</button></span></div>`;
    return;
  }
  // Android in Chrome (not the Play app): invite them into the Play closed test.
  // ✕ hides it only until the next visit (session), so it comes back every time they open the site.
  let androidOff = false;
  try { androidOff = sessionStorage.getItem("fit-android-banner") === "off"; } catch { /* ignore */ }
  if (S.view === "teams" && !androidOff && androidBrowser()) {
    b.innerHTML = `<div class="bannerbox"><span><b>On Android?</b> Get the app from Google Play. It's in testing, and joining helps get it into the store.</span>
      <span style="display:flex;gap:6px;flex-shrink:0"><a class="btn small" style="text-decoration:none;display:inline-block" href="${ANDROID_GROUP_URL}" target="_blank" rel="noopener">Get the app</a><button class="btn ghost small" data-act="androidDismiss" aria-label="Hide this">✕</button></span></div>`;
    return;
  }
  b.innerHTML = "";
}

const synced = (t) => !!t?.league_team_id;
const PLATFORM = { espn: "ESPN", sleeper: "Sleeper", yahoo: "Yahoo" };
async function loadLeagueMeta(t, force) {
  if (!synced(t) || (S.leagueMeta[t.id] && !force)) return;
  S.leagueMeta[t.id] = { loading: true };
  try { S.leagueMeta[t.id] = await api("leagueInfo", { teamId: t.id }) || { missing: true }; }
  catch (e) { S.leagueMeta[t.id] = { error: e.message }; }
  if (team()?.id === t.id && S.view === "teams" && !userBusy()) render();
}
function syncBar(t) {
  const m = S.leagueMeta[t.id];
  if (!m || m.loading) { loadLeagueMeta(t); return `<div class="syncbar">Synced from your league…</div>`; }
  if (m.error || m.missing) return `<div class="syncbar warn">Couldn't load league info. <button class="linkbtn" data-act="syncNow">Try again</button></div>`;
  if (m.status === "reconnect") return `<div class="syncbar warn">${m.isLinker ? `${esc(PLATFORM[m.platform])} needs you to reconnect.` : `Sync paused: the league's ${esc(PLATFORM[m.platform])} login expired.`} <button class="linkbtn" data-act="teamSettings">${m.isLinker ? "Reconnect" : "Details"}</button></div>`;
  return `<div class="syncbar">Synced from ${esc(PLATFORM[m.platform])} · ${esc(m.leagueName)} · ${m.syncedAt ? esc(ago(m.syncedAt)) : "just now"} <button class="linkbtn" data-act="syncNow">Sync now</button>${m.isLinker ? ` <button class="linkbtn" data-act="shareInvite" data-code="${esc(m.inviteCode)}">Invite league</button>` : ""}${m.unmatched?.length ? `<br><span class="warn">${m.unmatched.length} player${m.unmatched.length === 1 ? "" : "s"} couldn't be matched: ${esc(m.unmatched.join(", "))}</span>` : ""}</div>`;
}
function ago(ts) {
  const m = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
  return m < 2 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} hr ago` : `${Math.round(m / 1440)} day${Math.round(m / 1440) === 1 ? "" : "s"} ago`;
}
function lineupRows(t) {
  const filled = S.roster.filter((r) => r.team_id === t.id).sort((x, y) => (x.sort ?? 0) - (y.sort ?? 0) || String(x.created_at || "").localeCompare(String(y.created_at || "")));
  const used = new Set(), rows = [];
  for (const r of filled) { let i = r.sort; while (used.has(i) || i < 0) i++; used.add(i); rows[i] = r; }
  const n = synced(t) ? rows.length : Math.max(MIN_ROWS, rows.length) + (S.extraRows[t.id] || 0);
  const empty = S.emptySlots[t.id] || {};
  return Array.from({ length: n }, (_, i) => rows[i] ? { i, r: rows[i], slot: rows[i].lineup_slot } : { i, r: null, slot: empty[i] || DEFAULT_ROWS[i] || "BN" });
}
function viewTeams() {
  const t = team();
  if (!t) return `<div class="panel empty"><h2>Add your first team</h2><p>Name it after your league, then fill in your lineup and bench.</p>
    <div class="actions" style="justify-content:center"><button class="btn" data-act="newTeam">Add a team</button></div></div>`;
  const rules = S.rules.filter((x) => x.team_id === t.id);
  const snoozed = t.bench_snooze_until && new Date(t.bench_snooze_until) > new Date();
  const benchNote = snoozed ? `<div class="syncbar">Bench alerts ${new Date(t.bench_snooze_until).getFullYear() > 2100 ? "are off" : `snoozed until ${esc(new Date(t.bench_snooze_until).toLocaleDateString([], { weekday: "short" }))}`}. <button class="linkbtn" data-act="benchOn">Turn back on</button></div>` : "";
  const rulesSec = rules.length ? `<h2>If/then rules this week</h2><div class="panel">${rules.map(rowRule).join("")}</div>` : "";
  const rows = lineupRows(t).filter((x) => !synced(t) || x.r);
  return (synced(t) ? syncBar(t) : "") + benchNote + `<div class="panel lineup${synced(t) ? " locked" : ""}">${rows.map(rowLineup).join("") || `<div class="note">No players yet. Tap Sync now after your league drafts.</div>`}
      ${synced(t) ? "" : `<button class="row addrow" data-act="addRow">+ Add another player</button>`}</div>
    <div class="actions"><button class="btn ghost" data-act="addRule">Add if/then rule</button><button class="btn ghost" data-act="teamSettings">Team settings</button></div>` + rulesSec;
}
/** The most useful line of news for this row: his own if he's dinged,
 *  otherwise the linked player everyone's waiting on (Bigsby -> Barkley). */
function rowNote(r, p, st) {
  if (st && st.status !== "ACT" && st.detail) return `<span class="rnote">${esc(trim(st.detail))}</span>`;
  const hurt = S.links.filter((l) => l.roster_id === r.id).map((l) => [l, S.statuses.get(l.player_id)])
    .filter(([, s]) => s && s.status !== "ACT" && s.detail)
    .sort(([, a], [, b]) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
  if (!hurt) return "";
  const lp = P(hurt[0].player_id), name = short(lp), d = hurt[1].detail;
  // news notes usually start with the player's name already ("Williams (hamstring) was..."): don't repeat it
  const text = new RegExp(`^\\W*(${reEsc(lp.full_name)}|${reEsc(name)})\\b`, "i").test(d) ? d : `${name}: ${d}`;
  return `<span class="rnote">${esc(trim(text))}</span>`;
}
const reEsc = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const trim = (t) => (t.length > 110 ? t.slice(0, 107).replace(/[\s,;:]+$/, "") + "…" : t);
function rowLineup({ i, r, slot }) {
  const sel = `<select class="slotsel" data-slotrow="${i}" data-rid="${r ? r.id : ""}" aria-label="Lineup slot"${synced(team()) ? " disabled" : ""}>${SLOTS.map(([v, l]) => `<option value="${v}"${v === slot ? " selected" : ""}>${l}</option>`).join("")}</select>`;
  if (!r) return `<div class="lrow">${sel}<div class="lname"><input type="search" class="gq" data-row="${i}" placeholder="Add player" autocomplete="off" aria-label="Player name"><div class="gres panel" id="gres${i}" hidden></div></div><span class="lst"></span><span></span></div>`;
  const p = P(r.player_id), st = statusOf(p.id), full = S.statuses.get(p.id);
  const links = S.links.filter((l) => l.roster_id === r.id);
  const snz = snoozedRow(r), muted = !snz && r.notify === "mute";
  const quietTag = snz ? `<span class="tag">Snoozed to ${esc(new Date(r.snooze_until).toLocaleDateString([], { weekday: "short" }))}</span>` : muted ? `<span class="tag">Muted</span>` : "";
  return `<div class="lrow${snz || muted ? " quiet" : ""}">${sel}<div class="lname"><button class="pbtn" data-roster="${r.id}"><span class="name">${esc(p.full_name)}</span> <span class="meta">${esc(p.pos)}, ${esc(p.team || "FA")}</span> ${quietTag}
      ${links.length ? `<span class="lk">${links.map((l) => { const lp = P(l.player_id); return `↳ ${esc(short(lp))} ${statusOf(lp.id) !== "ACT" ? `(${esc(WORD[statusOf(lp.id)])})` : ""}`; }).join(" · ")}</span>` : ""}
      ${rowNote(r, p, full)}</button></div>
    <span class="lst">${badge(st)}</span>
    <button class="bell${snz || muted ? " off" : ""}" data-snooze="${r.id}" aria-pressed="${snz || muted}" aria-label="${snz || muted ? `Turn alerts back on for ${esc(p.full_name)}` : `Snooze alerts for ${esc(p.full_name)} and his linked players until Tuesday`}">${snz || muted ? BELL_OFF : BELL}</button></div>`;
}
/* ---------------- bell: snooze one player + his linked players until Tuesday ---------------- */
const BELL = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>`;
const BELL_OFF = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.7 3A6 6 0 0 1 18 8c0 2.4.4 4.2.9 5.5"/><path d="M17 17H3s3-2 3-9c0-.6.1-1.2.3-1.8"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/><path d="M2 2l20 20"/></svg>`;
const snoozedRow = (r) => !!r.snooze_until && new Date(r.snooze_until) > new Date();
function toggleSnooze(id) {
  const r = S.roster.find((x) => x.id === id); if (!r) return;
  const p = P(r.player_id), hasLinks = S.links.some((l) => l.roster_id === r.id);
  if (snoozedRow(r) || r.notify === "mute") {
    const patch = { snooze_until: null, ...(r.notify === "mute" ? { notify: "inherit" } : {}) };
    Object.assign(r, patch); render();
    toast(`Alerts back on for ${short(p)}`);
    bg(sb.from("roster").update(patch).eq("id", r.id));
  } else {
    const until = nextTuesday();
    r.snooze_until = until.toISOString(); render();
    toast(`${short(p)}${hasLinks ? " and his linked players" : ""} snoozed until ${until.toLocaleDateString([], { weekday: "long" })}`);
    bg(sb.from("roster").update({ snooze_until: r.snooze_until }).eq("id", r.id));
  }
}
async function runGridSearch(i, q, slot) {
  const box = $("gres" + i); if (!box) return;
  const n = norm(q);
  if (n.length < 2) { box.hidden = true; box.innerHTML = ""; return; }
  let query = sb.from("nfl_players").select("id,full_name,pos,team,depth_order").ilike("search_name", `%${n}%`).not("team", "is", null);
  if (SLOT_POS[slot]) query = query.in("pos", SLOT_POS[slot]);
  const { data, error } = await query.order("depth_order", { nullsFirst: false }).limit(10);
  const input = document.querySelector(`.gq[data-row="${i}"]`);
  if (!input || input.value !== q) return;
  const taken = new Set(S.roster.filter((r) => r.team_id === S.activeTeam).map((r) => r.player_id));
  const list = (data || []).filter((p) => !taken.has(p.id));
  box.hidden = false;
  box.innerHTML = error ? `<div class="note">${esc(error.message)}</div>` : list.length
    ? list.map((p) => `<button class="row" data-gpick="${esc(p.id)}" data-gname="${esc(p.full_name)}" data-gpos="${esc(p.pos)}" data-gteam="${esc(p.team || "")}" data-row="${i}">${badge(S.statuses.get(p.id)?.status || "ACT", 1)}<span class="who"><span class="name">${esc(p.full_name)}</span> <span class="meta">${esc(p.pos)}, ${esc(p.team)}</span></span></button>`).join("")
    : `<div class="note">No ${SLOT_POS[slot] ? esc(SLOTS.find((x) => x[0] === slot)[1]) + " " : ""}players match.</div>`;
}
const short = (p) => { if (p.pos === "DEF") return p.full_name; const t = p.full_name.split(/\s+/).filter((x) => !/^(jr|sr|ii|iii|iv|v)\.?$/i.test(x)); return t.length > 1 ? t[t.length - 1] : p.full_name; };
const PRAC = { DNP: "DNP", LP: "Limited", FP: "Full" };
function practiceLine(pid) {
  const rows = S.practice?.get(pid);
  if (!rows?.length) return "";
  return `<span class="prac">Practice: ${rows.map((r) => `${new Date(r.report_date + "T12:00:00").toLocaleDateString([], { weekday: "short" })} <b class="p-${r.participation}">${PRAC[r.participation]}</b>`).join(" · ")}</span>`;
}
function noteBlock(pid) {
  const st = S.statuses.get(pid);
  const prac = practiceLine(pid);
  if (!st?.detail) return prac ? `<div class="pnote">${prac}</div>` : "";
  return `<div class="pnote">${esc(st.detail)}${prac}<span class="when">Updated ${esc(when(st.updated_at))}</span></div>`;
}
function ruleText(rule) {
  const tp = P(rule.trigger_player_id), a = P(rule.start_player_id), b = P(rule.over_player_id);
  return `If <b>${esc(short(tp))}</b> is ${rule.on_status === "active" ? "ACTIVE" : "OUT"} → start <b>${esc(short(a))}</b> over <b>${esc(short(b))}</b>`;
}
function rowRule(rule) {
  const st = statusOf(rule.trigger_player_id);
  return `<div class="row">${badge(st, 1)}<span class="who">${ruleText(rule)}<br><span class="meta">${rule.fired_at ? "Sent " + esc(when(rule.fired_at)) : "Waiting · clears " + esc(new Date(rule.expires_at).toLocaleDateString([], { weekday: "short" }))}</span></span>
    <button class="btn ghost small" data-delrule="${rule.id}" aria-label="Delete rule">Delete</button></div>`;
}
function rowPlayer(r) {
  const p = P(r.player_id), st = statusOf(p.id);
  const links = S.links.filter((l) => l.roster_id === r.id);
  const detail = S.statuses.get(p.id)?.detail;
  return `<button class="row player" data-roster="${r.id}">${badge(st)}
    <span class="who"><span class="name">${esc(p.full_name)}</span> ${r.notify !== "inherit" ? `<span class="tag">${esc(NOTIFY[r.notify])}</span>` : ""}<br>
    <span class="meta">${esc(p.pos)}, ${esc(p.team || "FA")}${detail && st !== "ACT" ? `. ${esc(detail)}` : ""}</span>
    ${links.length ? `<span class="links">${links.map((l) => { const lp = P(l.player_id); return `<span class="link"><span class="arrow">↳</span>${badge(statusOf(lp.id), 1)}<span><b>${esc(lp.full_name)}</b> ${esc(lp.pos)}, ${esc(LINK_KINDS[l.kind].toLowerCase())}${l.notify === "mute" ? " (muted)" : ""}</span></span>`; }).join("")}</span>` : ""}
    </span></button>`;
}

function viewAlerts() {
  const tracked = trackedPlayers();
  const tools = `<h2>Test your setup</h2><p class="sub">Test alerts only go to you and don't change anyone's real statuses.</p>
    <div class="panel setting">
      <div class="actions" style="margin-top:0"><button class="btn ghost small" data-act="testPush">Send test notification</button><button class="btn ghost small" data-act="pregameNow">Run pre-game check now</button></div>
      ${tracked.length ? `<label class="f" for="simP">Simulate a status change</label><select id="simP">${tracked.map((p) => `<option value="${esc(p.id)}">${esc(p.full_name)} (${esc(p.pos)}, ${esc(p.team || "FA")}), now ${esc(stLabel(statusOf(p.id)))}</option>`).join("")}</select>
      <div class="grid2" style="margin-top:8px"><select id="simS" aria-label="New status">${Object.keys(STATUS).map((k) => `<option value="${k}"${k === "O" ? " selected" : ""}>${STATUS[k][0]}</option>`).join("")}</select><button class="btn small" data-act="simulate">Simulate</button></div>` : ""}
    </div>`;
  const shown = S.showOlder ? S.alerts : S.alerts.slice(0, ALERTS_SHOWN);
  const older = S.alerts.length - ALERTS_SHOWN;
  let lastDay = "";
  const list = S.alerts.length
    ? `<div class="panel">${shown.map((a) => {
        const day = dayLabel(a.created_at), head = day !== lastDay ? `<div class="dayhead">${esc(day)}</div>` : "";
        lastDay = day;
        return `${head}<div class="alert"><div class="head">${a.status ? badge(a.status, 1) : `<span class="st T sm">${esc(KIND_TAG[a.kind] || "TEST")}</span>`}<span class="ttl">${esc(a.title)}</span><span class="time">${esc(timeOnly(a.created_at))}</span></div>
        <ul>${(a.lines || []).map((l) => `<li>${l.team ? `<span class="tm">${esc(l.team)}:</span> ` : ""}${esc(l.text)}</li>`).join("")}</ul>
        ${a.monday_hold ? `<div class="held">Held for Tuesday's report (he already played this week)</div>` : a.held_until && !a.pushed_at ? `<div class="held">Held until ${esc(new Date(a.held_until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))} for quiet hours</div>` : ""}</div>`;
      }).join("")}${older > 0 ? `<button class="older" data-act="toggleOlder" aria-expanded="${!!S.showOlder}">${S.showOlder ? "Hide older alerts" : `Show older alerts (${older})`}</button>` : ""}</div>
       <p class="sub" style="margin-top:8px">History clears itself every Tuesday morning after the waiver report.</p>
       <div class="actions"><button class="btn ghost small" data-act="clearAlerts">Clear alert history</button></div>`
    : `<p class="sub">No alerts yet. They'll show up here as well as on your phone.</p>`;
  return `<h2>Alert history</h2>${list}${tools}`;
}
const ALERTS_SHOWN = 15;
const KIND_TAG = { pregame: "T-", bye: "BYE", roster: "SYNC", practice: "PRAC", news: "NEWS", report: "WK", test: "TEST" };
function dayLabel(ts) {
  const d = new Date(ts), today = new Date(), y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
}
const timeOnly = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function trackedPlayers() {
  const ids = new Set([...S.roster.map((r) => r.player_id), ...S.links.map((l) => l.player_id)]);
  return [...ids].map(P).sort((a, b) => a.full_name.localeCompare(b.full_name));
}

const seg = (key, val, opts) => `<div class="seg" role="group">${Object.entries(opts).map(([k, v]) => `<button data-seg="${key}" data-val="${k}" aria-pressed="${val === k}">${v}</button>`).join("")}</div>`;
function viewSettings() {
  const s = S.settings;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const pushLine = {
    on: "On for this device.",
    off: "Off for this device.",
    denied: ios ? "Blocked. Turn them on in iPhone Settings > Notifications > Injury Assist, then reopen the app." : "Blocked. Allow notifications for this site in Chrome's site settings, then reload.",
    unsupported: iosBrowser() ? "Alerts don't work in Safari. Add this to your Home Screen (Share > Add to Home Screen), open it from there, and turn notifications on. Needs iOS 16.4 or newer." : "This browser can't receive push notifications. On Android, use Chrome or the Play Store app.",
    unknown: "Checking…",
  }[S.pushState];
  return `<h2>This device</h2>
  <div class="panel"><div class="setting"><div class="top"><span class="t">Push notifications</span>
    ${S.pushState === "off" ? `<button class="btn small" data-act="enablePush">Turn on</button>` : S.pushState === "on" ? `<button class="btn ghost small" data-act="testPush">Test</button>` : iosBrowser() ? `<button class="btn small" data-act="iosHow">Show me how</button>` : ""}</div>
    <div class="hint">${esc(pushLine)}</div></div></div>
  <h2>Alerts</h2><p class="sub">The default for every team. Teams, players, and links can override it.</p>
  <div class="panel">
    <div class="setting">${seg("mode", s.mode, MODES)}
      <div class="hint">${s.mode === "impact" ? "Alerts when a player is ruled out (Out, IR, suspended) or cleared to play. Skips new Questionable and Doubtful tags." : s.mode === "all" ? "Every status change, including Questionable and Doubtful. Turn down to Out or cleared for fewer alerts." : "No status alerts. Pre-game and bye checks still follow their own switches."}</div></div>
    <div class="setting"><div class="top"><span class="t">Pre-game check</span><input type="checkbox" class="switch" data-toggle="tx_on" aria-label="Pre-game check" ${s.tx_on ? "checked" : ""}></div>
      <div class="tx"><output id="txOut">T-${s.tx_minutes}</output><input type="range" min="5" max="120" step="5" value="${s.tx_minutes}" data-range="tx_minutes" aria-label="Minutes before kickoff" ${s.tx_on ? "" : "disabled"}></div>
      <div class="hint">One summary this many minutes before each kickoff window, covering starters playing in it. Inactive lists come out about 90 minutes before.</div></div>
    <div class="setting"><div class="top"><span class="t">Upside alerts</span><input type="checkbox" class="switch" data-toggle="upside" aria-label="Upside alerts" ${s.upside ? "checked" : ""}></div>
      <div class="hint">Handcuff and bench opportunities, like "starter out, start your backup."</div></div>
    <div class="setting"><div class="top"><span class="t">Injury news</span><input type="checkbox" class="switch" data-toggle="news" aria-label="Injury news" ${s.news !== false ? "checked" : ""}></div>
      <div class="hint">An alert whenever the injury report changes for a hurt player you have or are watching, even if his status didn't change.</div></div>
    <div class="setting"><div class="top"><span class="t">Practice reports</span><input type="checkbox" class="switch" data-toggle="practice" aria-label="Practice reports" ${s.practice !== false ? "checked" : ""}></div>
      <div class="hint">One evening summary on practice days: who didn't practice, was limited, or went full, for your players and the players they depend on.</div></div>
    <div class="setting"><div class="top"><span class="t">Hold Monday news until Tuesday</span><input type="checkbox" class="switch" data-toggle="hold_monday" aria-label="Hold Monday news until Tuesday" ${s.hold_monday !== false ? "checked" : ""}></div>
      <div class="hint">On Mondays, updates for players who already played that week wait for Tuesday morning, then arrive once with each player's latest status. Monday night players still alert live.</div></div>
    <div class="setting"><div class="top"><span class="t">Weekly waiver report</span><input type="checkbox" class="switch" data-toggle="waiver" aria-label="Weekly waiver report" ${s.waiver !== false ? "checked" : ""}></div>
      <div class="hint">Tuesday at 8am: your Out, Doubtful, IR, and suspended players plus next week's byes, each with a suggested backup. Linked leagues show whether the backup is available or taken.</div></div>
    <div class="setting"><div class="top"><span class="t">Bye-week warning</span><input type="checkbox" class="switch" data-toggle="bye" aria-label="Bye-week warning" ${s.bye ? "checked" : ""}></div>
      <div class="hint">Thursday at 9am when a starter's team is on bye.</div></div>
    <div class="setting"><div class="top"><span class="t">Quiet hours</span><input type="checkbox" class="switch" data-toggle="quiet_on" aria-label="Quiet hours" ${s.quiet_on ? "checked" : ""}></div>
      <div class="grid2" style="margin-top:10px"><div><label class="f" for="qs">From</label><input type="time" id="qs" data-time="quiet_start" value="${s.quiet_start.slice(0, 5)}"></div><div><label class="f" for="qe">Until</label><input type="time" id="qe" data-time="quiet_end" value="${s.quiet_end.slice(0, 5)}"></div></div>
      <div class="hint">Ruled-out alerts and pre-game checks still come through. Everything else waits until quiet hours end. Time zone: ${esc(s.timezone)}.</div></div>
  </div>
  <h2>Account</h2>
  <div class="panel"><div class="setting"><div class="top"><span>${esc(S.session?.user?.email || "")}</span><button class="btn ghost small" data-act="signOut">Sign out</button></div></div>
    <div class="setting"><div class="top"><span class="t">Delete account</span><button class="btn danger small" data-act="deleteAccount">Delete</button></div>
      <div class="hint">Permanently deletes your account, teams, settings, alert history, and any saved league logins.</div></div>
    ${PLANS_ENABLED ? `<div class="setting"><div class="top"><span class="t">Plan: ${S.plan === "pro" ? "Pro" : "Free"}</span>${S.plan === "pro" ? `<span class="tag">Unlimited teams</span>` : `<button class="btn ghost small" data-act="upgrade">About Pro</button>`}</div>
      <div class="hint">${S.plan === "pro" ? "Thanks for supporting the app." : `Free includes ${FREE_TEAMS} team with every alert type.`}</div></div>` : ""}</div>
  <p class="sub" style="margin-top:16px">Version ${APP_VERSION}. <a href="privacy.html" target="_blank" rel="noopener">Privacy policy</a>. ${CFG.BMC_URL ? `Enjoying it? <a href="${esc(CFG.BMC_URL)}" target="_blank" rel="noopener">Buy me a coffee</a>.` : ""}</p>`;
}

/* ---------------- dialogs ---------------- */
const dlg = $("dlg"), dlgBody = $("dlgBody");
function openDlg(html) { dlgBody.innerHTML = `<button class="close" data-act="closeDlg" aria-label="Close">×</button>` + html; if (!dlg.open) dlg.showModal(); }
function closeDlg() { if (dlg.open) dlg.close(); }
const notifySelect = (id, val, keys, defaultLabel) => `<select id="${id}">${keys.map((k) => `<option value="${k}"${val === k ? " selected" : ""}>${k === "inherit" ? defaultLabel : k === "off" ? "Off" : NOTIFY[k]}</option>`).join("")}</select>`;

function canAddTeam() { return !PLANS_ENABLED || S.plan === "pro" || S.teams.length < FREE_TEAMS; }
function upgradeDlg() {
  openDlg(`<h3>More teams with Pro</h3><p class="sub">Free accounts include ${FREE_TEAMS} team with every alert type. Pro adds unlimited teams, so you can cover every league you're in.</p>
    <div class="panel note">Pro is coming soon. For now you can rename your current team or delete it to start a different one in Team settings.</div>
    <div class="actions"><button class="btn" data-act="closeDlg">Got it</button></div>`);
}
function newTeamDlg() {
  if (!canAddTeam()) return upgradeDlg();
  openDlg(`<h3>Add a team</h3><p class="sub">Linked teams stay in sync automatically: trades, pickups, and lineup moves.</p>
    <div class="actions" style="flex-direction:column;align-items:stretch">
      <button class="btn" data-act="linkEspn">Link an ESPN league</button>
      <button class="btn" data-act="linkSleeper">Link a Sleeper league</button>
      <button class="btn ghost" data-act="yahooSoon">Yahoo leagues (coming soon)</button>
      <button class="btn ghost" data-act="joinManual">Join with an invite link</button>
      <button class="btn ghost" data-act="manualTeam">Enter a team by hand</button>
    </div>`);
}
function manualTeamDlg() {
  openDlg(`<h3>New team</h3><p class="sub">Name it after the league so alerts are easy to tell apart.</p>
    <label class="f" for="tn">Team name</label><input type="text" id="tn" placeholder="Work league" maxlength="40">
    <div class="actions"><button class="btn" data-act="saveTeam">Create team</button></div><div id="dlgErr" class="err"></div>`);
  setTimeout(() => $("tn")?.focus(), 50);
}
function benchSelect(t) {
  const until = t.bench_snooze_until ? new Date(t.bench_snooze_until) : null;
  const state = !until || until < new Date() ? "on" : until.getFullYear() > 2100 ? "off" : "snooze";
  return `<select id="tbench">
    <option value="on"${state === "on" ? " selected" : ""}>On</option>
    <option value="snooze"${state === "snooze" ? " selected" : ""}>${state === "snooze" ? `Snoozed until ${esc(until.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }))}` : "Snooze until Tuesday"}</option>
    <option value="off"${state === "off" ? " selected" : ""}>Off</option></select>
    <div class="hint">Snooze quiets injury, news, and practice alerts for bench players through this week's games. Starters and your if/then rules still alert.</div>`;
}
function benchValue(v, current) {
  if (v === "on") return null;
  if (v === "off") return "2999-12-31T00:00:00Z";
  const cur = current ? new Date(current) : null;
  if (cur && cur > new Date() && cur.getFullYear() < 2100) return current; // keep an existing snooze
  return nextTuesday().toISOString();
}
function teamSettingsDlg() {
  const t = team();
  if (synced(t)) return syncedSettingsDlg(t);
  openDlg(`<h3>Team settings</h3>
    <label class="f" for="tn">Team name</label><input type="text" id="tn" value="${esc(t.name)}" maxlength="40">
    <label class="f" for="tnot">Alerts for this team</label>${notifySelect("tnot", t.notify, ["inherit", "all", "impact", "off"], `Use default (${MODES[S.settings.mode]})`)}
    <label class="f" for="tbench">Bench player alerts</label>${benchSelect(t)}
    <div class="actions"><button class="btn" data-act="saveTeamSettings">Save changes</button><button class="btn danger" data-act="deleteTeam">Delete team</button></div><div id="dlgErr" class="err"></div>`);
}

async function syncedSettingsDlg(t) {
  openDlg(`<h3>Team settings</h3><p class="sub">Loading league…</p>`);
  await loadLeagueMeta(t, true);
  const m = S.leagueMeta[t.id] || {};
  openDlg(`<h3>Team settings</h3>
    <label class="f" for="tn">Team name in this app</label><input type="text" id="tn" value="${esc(t.name)}" maxlength="40">
    <label class="f" for="tnot">Alerts for this team</label>${notifySelect("tnot", t.notify, ["inherit", "all", "impact", "off"], `Use default (${MODES[S.settings.mode]})`)}
    <label class="f" for="tbench">Bench player alerts</label>${benchSelect(t)}
    <div class="actions"><button class="btn" data-act="saveTeamSettings">Save changes</button></div>
    <h2>League sync</h2>
    <div class="panel note">${esc(PLATFORM[m.platform] || "")} · ${esc(m.leagueName || "")} · your team: ${esc(m.teamName || "")}<br>
      ${m.status === "reconnect" ? `<span class="warn">${esc(m.lastError || "Needs reconnecting.")}</span>` : m.status === "error" ? `<span class="warn">Last sync failed: ${esc(m.lastError || "")}</span>` : `Last synced ${m.syncedAt ? esc(ago(m.syncedAt)) : "never"}.`}</div>
    <div class="actions"><button class="btn ghost small" data-act="syncNow">Sync now</button>
      ${m.isLinker && m.platform === "espn" ? `<button class="btn ghost small" data-act="reconnectEspn" data-ext="${esc(m.externalId)}">Update ESPN cookies</button>` : ""}
      ${m.isLinker && m.platform === "yahoo" ? `<button class="btn ghost small" data-act="yahooSignIn">Reconnect Yahoo</button>` : ""}</div>
    ${m.isLinker ? `<h2>Invite your league</h2><p class="sub">Anyone in ${esc(m.leagueName)} can open this link, sign in, and claim their team. ${m.platform === "sleeper" ? "" : `No ${esc(PLATFORM[m.platform])} login needed on their end.`}</p>
      <div class="actions"><button class="btn small" data-act="shareInvite" data-code="${esc(m.inviteCode)}">Share invite link</button><button class="btn ghost small" data-act="copyInvite" data-code="${esc(m.inviteCode)}">Copy</button></div>
      <div class="panel">${(m.claims || []).map((c) => `<div class="row"><span class="who"><span class="name">${esc(c.name)}</span><br><span class="meta">${esc(c.manager || "")}</span></span>${c.mine ? `<span class="tag">You</span>` : c.claimed ? `<button class="btn ghost small" data-act="release" data-lt="${esc(c.id)}">Release</button>` : `<span class="tag">Open</span>`}</div>`).join("")}</div>` : ""}
    <div class="actions"><button class="btn ghost small" data-act="unlinkTeam">Stop syncing (keep as manual team)</button><button class="btn danger small" data-act="deleteTeam">Delete team</button></div>
    <div id="dlgErr" class="err"></div>`);
}

/* ---------- league linking ---------- */
const COMMISH_MSG = "Can you make our ESPN fantasy league viewable to the public? I want to link it to an injury-alert app. On ESPN's website (not the app): open our league, click LM Tools, then Basic Settings, then Edit. Set \"Make League Viewable to Public\" to Yes and click Save. It only lets people with the league link see rosters. Nothing else changes.";
// The ESPN bookmark: runs on fantasy.espn.com, reads the league id + login cookies, and opens this app
// with them in the #fragment (never sent to any server; the app wipes it from the address bar on arrival).
function espnBookmarklet() {
  const app = location.origin + location.pathname;
  return "javascript:(()=>{if(!/(^|\\.)espn\\.com$/.test(location.hostname)){alert('Open your ESPN fantasy league at fantasy.espn.com first, then click this bookmark.');return}"
    + "const g=n=>(document.cookie.match('(?:^|; )'+n+'=([^;]*)')||[])[1];const l=new URLSearchParams(location.search).get('leagueId');const s=g('espn_s2'),w=g('SWID');"
    + "if(!l){alert('Open your league first (the address should contain leagueId=), then click again.');return}"
    + "if(!s||!w){alert('Sign in to ESPN first, then click again.');return}"
    + "const d=btoa(JSON.stringify({l:l,s:s,w:w})).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');"
    + `window.open('${app}#espn='+d,'_blank')})()`;
}
function espnFromBookmark() {
  const p = S.pendingEspn; S.pendingEspn = null;
  if (!p) return;
  if (p.bad || !p.s2 || !p.sw) return openDlg(`<h3>Link an ESPN league</h3><p class="err">ESPN didn't send a complete login. Open your league on fantasy.espn.com while signed in, then click the bookmark or extension again.</p>`);
  // linking again also refreshes the saved login for a league that's already linked
  espnDlg({ league: p.league, s2: p.s2, sw: p.sw, private: true, fromBookmark: true });
}
function espnDlg(prefill = {}) {
  const priv = !!prefill.reconnect || !!prefill.private;
  openDlg(`<h3>${prefill.reconnect ? "Reconnect ESPN" : "Link an ESPN league"}</h3>
    ${prefill.reconnect ? `<p class="sub">ESPN stopped accepting the saved login. Copy fresh cookies (steps below) and tap Reconnect.</p>` :
    `<div class="tipbox">Someone in your league already linked it? Ask them for the <b>invite link</b> instead. You won't need any of this.</div>
    <p class="sub">Most leagues take one step: paste the league's address and tap <b>Link league</b>. If your league is private, the app will say so and show two ways to finish.</p>`}

    ${prefill.fromBookmark ? `<p class="tipbox"><b>Filled in from ESPN.</b> Your league and ESPN login came straight from ESPN. Tap <b>${prefill.reconnect ? "Reconnect" : "Link league"}</b> to finish.</p>` : ""}
    <div class="stepnum">Step 1 · Your league's address</div>
    <label class="f" for="elg">League URL</label>
    <input type="text" id="elg" placeholder="https://fantasy.espn.com/football/league?leagueId=…" value="${esc(prefill.league || "")}" ${prefill.reconnect ? "readonly" : ""} autocomplete="off" autocapitalize="off" spellcheck="false">
    ${prefill.reconnect ? "" : `<details class="howto"><summary>Where do I find it?</summary>
      <p><b>On a phone</b> (the ESPN app doesn't show it):</p><ol>
      <li>Open <b>Safari</b> or <b>Chrome</b> and go to <b>fantasy.espn.com</b>. If it offers to open the ESPN app, stay in the browser.</li>
      <li>Sign in and tap your league so you see your team or the standings.</li>
      <li>Tap the address bar and copy the whole address. It contains <b>leagueId=</b> followed by numbers.</li>
      <li>Come back here and paste it above.</li></ol>
      <p><b>On a computer:</b> open your league at <b>fantasy.espn.com</b>, copy the address bar, and paste it (texting it to yourself works).</p>
      <p class="sub">Just the leagueId number works too.</p></details>`}

    <div id="privBox" ${priv ? "" : "hidden"}>
      <div class="stepnum">Step 2 · ${prefill.reconnect ? "Fresh ESPN cookies" : "Private league: pick one"}</div>
      ${prefill.private ? `<p class="warnbox">This league is private, so ESPN won't show its rosters without permission.</p>` : ""}
      ${prefill.reconnect ? "" : `<details class="howto" open><summary><b>Option A (easiest):</b> ask your commissioner to make the league public</summary>
        <p>It takes them about 30 seconds on ESPN's website: <b>LM Tools → Basic Settings → Edit → Make League Viewable to Public → Yes → Save</b>. Rosters become viewable to anyone with the league link. Nothing else about the league changes.</p>
        <div class="actions"><button class="btn small" data-act="askCommish">Send your commissioner the steps</button></div>
        <p class="sub">Once they've done it, come back and tap <b>Link league</b> with just the address. No cookies needed.</p></details>`}
      ${prefill.fromBookmark || !CFG.ESPN_EXTENSION_URL ? "" : `<details class="howto" open><summary><b>${prefill.reconnect ? "Easiest:" : "Option B (easiest on a computer):"}</b> the ESPN Connect Chrome extension</summary>
        <ol>
          <li>On a computer, in Chrome or Edge, add <a href="${esc(CFG.ESPN_EXTENSION_URL)}" target="_blank" rel="noopener"><b>Fantasy Assist: ESPN Connect</b></a> from the Chrome Web Store.</li>
          <li>Click the puzzle-piece icon in the toolbar and pin it so it's one click away.</li>
          <li>Go to <b>fantasy.espn.com</b> and sign in.</li>
          <li>Click the extension's icon, pick your league, then pick <b>Fantasy Injury Assist</b>. This app opens with everything filled in. Tap <b>${prefill.reconnect ? "Reconnect" : "Link league"}</b>.</li>
        </ol>
        <p class="sub">The extension only reads your two ESPN login cookies when you click it, and only hands them to the app you pick.</p></details>`}
      ${prefill.fromBookmark ? "" : `<details class="howto" ${CFG.ESPN_EXTENSION_URL ? "" : "open"}><summary><b>${CFG.ESPN_EXTENSION_URL ? "No extension? Use" : prefill.reconnect ? "Easiest:" : "Option B (easiest on a computer):"}</b> the one-click ESPN bookmark</summary>
        <ol>
          <li>On a computer, in Chrome or Edge, press <b>Ctrl + Shift + B</b> (Mac: <b>Cmd + Shift + B</b>) to show the bookmarks bar.</li>
          <li>Drag this button onto the bookmarks bar: <a class="btn small" style="text-decoration:none;display:inline-block;cursor:grab" href="${esc(espnBookmarklet())}" data-act="bmHelp">Link to Injury Assist</a></li>
          <li>Go to <b>fantasy.espn.com</b>, sign in, and open your league.</li>
          <li>Click <b>Link to Injury Assist</b> on the bookmarks bar. This app opens with everything filled in. Tap <b>${prefill.reconnect ? "Reconnect" : "Link league"}</b>.</li>
        </ol>
        <p class="sub">Can't drag it? Right-click the bookmarks bar, choose <b>Add page</b>, name it <b>Link to Injury Assist</b>, and paste this as the URL: <button class="linkbtn" data-act="bmCopy">copy bookmark code</button></p></details>`}
      <details class="howto" ${prefill.reconnect && prefill.fromBookmark ? "open" : ""}><summary><b>${prefill.reconnect ? "Or copy them by hand" : "Option C:"}</b>${prefill.reconnect ? "" : " copy two ESPN cookies yourself (about 2 minutes, needs a computer)"}</summary><ol>
        <li>On a computer, open <b>Chrome</b>, go to <b>fantasy.espn.com</b>, and make sure you're signed in.</li>
        <li>Press <b>F12</b> (Mac: <b>Cmd + Option + I</b>). A developer panel opens.</li>
        <li>At the top of that panel, click <b>Application</b>. If you don't see it, click the <b>»</b> arrows first.</li>
        <li>In its left sidebar under <b>Storage</b>, expand <b>Cookies</b> and click <b>https://fantasy.espn.com</b>.</li>
        <li>In the <b>Filter</b> box type <b>espn_s2</b>. Click that row; its full value appears at the bottom. Copy all of it into <b>espn_s2</b> below.</li>
        <li>Change the filter to <b>SWID</b> and copy that value, curly braces included, into <b>SWID</b> below.</li></ol>
        <p class="sub">To get them onto your phone, email or text them to yourself. They work like a login to your ESPN fantasy account, so don't post them in screenshots. The app stores them encrypted and only uses them to read rosters.</p></details>
      <label class="f" for="es2">espn_s2</label><input type="text" id="es2" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="AEB…  (long)" value="${esc(prefill.s2 || "")}">
      <label class="f" for="esw">SWID</label><input type="text" id="esw" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}" value="${esc(prefill.sw || "")}">
    </div>

    <div class="actions"><button class="btn" data-act="espnGo">${prefill.reconnect ? "Reconnect" : "Link league"}</button>
      ${priv ? "" : `<button class="btn ghost small" data-act="espnPrivate">My league is private</button>`}</div>
    <div id="dlgErr" class="err"></div>`);
}
function sleeperDlg() {
  openDlg(`<h3>Link a Sleeper league</h3>
    <label class="f" for="su">Sleeper username</label><input type="text" id="su" autocomplete="off" autocapitalize="off">
    <div class="actions"><button class="btn" data-act="sleeperFind">Find my leagues</button></div><div id="sleeperOut"></div><div id="dlgErr" class="err"></div>`);
  setTimeout(() => $("su")?.focus(), 50);
}
function yahooDlg(msg) {
  S.yahooWaiting = false;
  openDlg(`<h3>Link a Yahoo league <span class="tag">Beta</span></h3><p class="sub">Loading…</p>`);
  api("yahooLeagues").then((r) => {
    if (!r.connected) {
      openDlg(`<h3>Link a Yahoo league <span class="tag">Beta</span></h3>
        <p class="sub">Sign in on Yahoo's page and tap <b>Agree</b> to let this app read your fantasy rosters. It can't change anything, and your Yahoo password never reaches this app.</p>
        ${msg || r.note ? `<p class="warnbox">${esc(msg || r.note)}</p>` : ""}
        <div class="actions"><button class="btn" data-act="yahooSignIn">Sign in with Yahoo</button></div>
        <p class="sub">On iPhone, Yahoo may open over the app. When it says you're done, close it and you'll land back here.</p>
        <div id="dlgErr" class="err"></div>`);
      return;
    }
    openDlg(`<h3>Link a Yahoo league <span class="tag">Beta</span></h3>
      ${msg ? `<p class="warnbox">${esc(msg)}</p>` : ""}
      ${r.leagues.length ? `<h2>Your ${esc(r.season)} leagues</h2><div class="panel">${r.leagues.map((l) => `<div class="row"><span class="who"><span class="name">${esc(l.name)}</span><br><span class="meta">${esc(l.teams)} teams${r.alreadyLinked.includes(l.id) ? " · already linked by someone" : ""}</span></span><button class="btn small" data-act="yahooLink" data-id="${esc(l.id)}" data-name="${esc(l.name)}">Link</button></div>`).join("")}</div>`
        : `<p class="sub">No ${esc(r.season)} Yahoo football leagues on this Yahoo account.</p>`}
      <div class="actions"><button class="btn ghost small" data-act="yahooSignIn">Use a different Yahoo account</button></div>
      <div id="dlgErr" class="err"></div>`);
  }).catch((e) => openDlg(`<h3>Link a Yahoo league <span class="tag">Beta</span></h3><p class="err">${esc(e.message)}</p>`));
}
function yahooReturn() {
  const p = S.pendingYahoo; S.pendingYahoo = null;
  if (!p) return;
  if (p.err) { yahooDlg(p.err); return; }
  // a synced Yahoo team that needed reconnecting resumes on the next sync; otherwise pick a league
  S.leagueMeta = {};
  yahooDlg();
}
async function yahooSignIn(a) {
  a.disabled = true; a.textContent = "Opening Yahoo…";
  const r = await api("yahooStart", { returnTo: location.origin + location.pathname });
  S.yahooWaiting = true;
  location.href = r.url;
}
// iPhone/iPad in Safari (not the home-screen app): push only works from the home-screen app,
// and that app has its own sign-in, so people need a heads-up after joining in Safari.
const iosBrowser = () => {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
  return ios && !standalone;
};
function iosNextStepsDlg(title) {
  openDlg(`<h3>${esc(title)}</h3>
    <p class="sub">One more step on iPhone: alerts only work from the home-screen app.</p>
    <ol style="padding-left:20px;margin:10px 0;line-height:1.5">
      <li>Tap the <b>Share</b> button at the bottom of Safari (the square with an arrow).</li>
      <li>Scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>
      <li>Open <b>Injury Assist</b> from your home screen and <b>sign in again</b> with the same email. The home-screen app keeps its own sign-in, so you'll get a new code.</li>
      <li>Your team will already be there. Go to <b>Settings</b> and turn on notifications.</li>
    </ol>
    <div class="actions"><button class="btn" data-act="closeDlg">Got it</button></div>`);
}
// Android in a browser (not the Play app): alerts already work here, but point people to the Play test.
const ANDROID_GROUP_URL = "https://groups.google.com/g/fantasy-injury-assist-trackers";
const ANDROID_OPTIN_URL = "https://play.google.com/apps/testing/com.fantasyinjuryassist.app";
const ANDROID_STORE_URL = "https://play.google.com/store/apps/details?id=com.fantasyinjuryassist.app";
try { if (document.referrer.startsWith("android-app://")) sessionStorage.setItem("fit-play", "1"); } catch { /* ignore */ }
const androidBrowser = () => {
  if (!/Android/i.test(navigator.userAgent)) return false;
  let fromPlay = false;
  try { fromPlay = sessionStorage.getItem("fit-play") === "1"; } catch { /* ignore */ }
  return !fromPlay && !matchMedia("(display-mode: standalone)").matches && !matchMedia("(display-mode: fullscreen)").matches;
};
function androidNextStepsDlg(title) {
  openDlg(`<h3>${esc(title)}</h3>
    <p class="sub">You're all set. Turn on notifications in <b>Settings</b> and alerts will come to this phone.</p>
    <div class="tipbox"><b>Want the Android app?</b> It's in testing on Google Play, and joining helps get it into the store:</div>
    <ol style="padding-left:20px;margin:10px 0;line-height:1.5">
      <li><a href="${ANDROID_GROUP_URL}" target="_blank" rel="noopener">Join the tester group</a> (one tap, with the Google account on this phone).</li>
      <li><a href="${ANDROID_OPTIN_URL}" target="_blank" rel="noopener">Opt in to testing</a> and tap <b>Become a tester</b>.</li>
      <li><a href="${ANDROID_STORE_URL}" target="_blank" rel="noopener">Install Fantasy Injury Assist</a> and sign in with the same email. Your team will be there.</li>
    </ol>
    <p class="sub">Please keep the app for at least 2 weeks. Google requires that before it can go public.</p>
    <div class="actions"><a class="btn" style="text-decoration:none;display:inline-block" href="${ANDROID_GROUP_URL}" target="_blank" rel="noopener">Get the Android app</a><button class="btn ghost" data-act="closeDlg">Stay on the website</button></div>`);
}
async function afterLink(r, label) {
  await refresh(true);
  if (r.teamId) {
    S.activeTeam = r.teamId; localStorage.setItem("fit-team", r.teamId);
    closeDlg(); location.hash = "teams"; render();
    if (iosBrowser()) return iosNextStepsDlg(`${label === "Team" ? "Team claimed" : `${label} linked`}`);
    if (androidBrowser()) return androidNextStepsDlg(`${label === "Team" ? "Team claimed" : `${label} linked`}`);
    toast(`${label} linked`, "Your roster is in, with QB and teammate links added. It stays in sync automatically.");
  } else {
    S.pendingJoin = r.inviteCode; joinDlg("We couldn't tell which team is yours. Pick it below.");
  }
}
async function joinDlg(msg) {
  const code = S.pendingJoin;
  if (!code) return;
  openDlg(`<h3>Join a league</h3><p class="sub">Loading…</p>`);
  try {
    const r = await api("leagueForInvite", { code });
    openDlg(`<h3>${esc(r.league.name)}</h3><p class="sub">${esc(msg || `Tap your team to add it. It stays in sync with ${PLATFORM[r.league.platform]} automatically.`)}</p>
      <div class="panel">${r.teams.map((t) => `<div class="row"><span class="who"><span class="name">${esc(t.name)}</span><br><span class="meta">${esc(t.manager || "")}</span></span>
        ${t.mine ? `<span class="tag">Yours</span>` : t.claimed ? `<span class="tag">Claimed</span>` : `<button class="btn small" data-act="claim" data-lt="${esc(t.id)}">This is me</button>`}</div>`).join("")}</div>
      <div id="dlgErr" class="err"></div>`);
  } catch (e) { openDlg(`<h3>Join a league</h3><p class="err">${esc(e.message)}</p>`); S.pendingJoin = null; }
}
function joinManualDlg() {
  openDlg(`<h3>Join with an invite</h3><p class="sub">Paste the invite link someone in your league sent you.</p>
    <label class="f" for="inv">Invite link or code</label><input type="text" id="inv" autocomplete="off" autocapitalize="off">
    <div class="actions"><button class="btn" data-act="joinGo">Continue</button></div><div id="dlgErr" class="err"></div>`);
  setTimeout(() => $("inv")?.focus(), 50);
}
function inviteUrl(code) { return `${location.origin}${location.pathname}#join=${code}`; }

/* player search used by add-player and add-link */
let searchTimer = null, searchPick = null;
function searchBox(placeholder, onPick) {
  searchPick = onPick;
  return `<input type="search" id="q" placeholder="${esc(placeholder)}" autocomplete="off" aria-label="Search players"><div class="results panel" id="qres" hidden></div>`;
}
async function runSearch(q) {
  const box = $("qres"); if (!box) return;
  const n = norm(q);
  if (n.length < 2) { box.hidden = true; box.innerHTML = ""; return; }
  const { data, error } = await sb.from("nfl_players").select("id,full_name,pos,team,depth_order").ilike("search_name", `%${n}%`).not("team", "is", null).order("depth_order", { nullsFirst: false }).limit(15);
  if ($("q")?.value !== q) return;
  box.hidden = false;
  if (error) { box.innerHTML = `<div class="note">${esc(error.message)}</div>`; return; }
  box.innerHTML = data.length ? data.map((p) => `<button class="row" data-pick="${esc(p.id)}" data-name="${esc(p.full_name)}" data-pos="${esc(p.pos)}" data-nflteam="${esc(p.team || "")}">${badge(S.statuses.get(p.id)?.status || "ACT", 1)}<span class="who"><span class="name">${esc(p.full_name)}</span><br><span class="meta">${esc(p.pos)}, ${esc(p.team || "FA")}</span></span></button>`).join("")
    : `<div class="note">No players found. If the player database is empty, the backend hasn't run its first sync yet.</div>`;
}

function addPlayerDlg() {
  openDlg(`<h3>Add player</h3><p class="sub">Search by name. QB and handcuff links are added automatically, and you can change them after.</p>
    ${searchBox("Tee Higgins")}<div id="pickArea"></div><div id="dlgErr" class="err"></div>`);
  searchPick = (p) => {
    $("qres").hidden = true;
    $("pickArea").innerHTML = `<div class="panel setting" style="margin-top:10px"><div class="name">${esc(p.name)}</div><div class="meta">${esc(p.pos)}, ${esc(p.team)}</div>
      <div class="actions"><button class="btn" data-act="addAs" data-slot="start" data-pid="${esc(p.id)}">Add as starter</button><button class="btn ghost" data-act="addAs" data-slot="bench" data-pid="${esc(p.id)}">Add to bench</button></div></div>`;
  };
  setTimeout(() => $("q")?.focus(), 50);
}

/* ---------------- latest news in the player dialog (2.9.2) ----------------
   One snippet (the newest) from the same feed as the injury report's details card.
   Kept for 10 minutes per player so reopening the dialog doesn't refetch. */
const newsCache = new Map();
function newsHtml(n) {
  if (!n) return `<span class="muted">Loading latest news…</span>`;
  const it = n.items?.[0];
  if (!it) return `<span class="muted">${n.error ? esc(n.error) : n.note ? "No news feed for this player yet." : "No recent news."}</span>`;
  return `<div class="nmeta">Latest news${it.at ? ` · ${esc(ago(it.at))}` : ""} · ${esc(it.source || "ESPN")}</div>
    <p class="nhead">${esc(it.headline)}</p>${it.story ? `<p class="nstory">${esc(it.story)}</p>` : ""}`;
}
function newsSlot(pid) { return `<div class="pnews" id="pnews" data-pid="${esc(pid)}" aria-live="polite">${newsHtml(newsCache.get(pid))}</div>`; }
async function loadNews(pid) {
  const hit = newsCache.get(pid);
  if (!hit || Date.now() - hit.t > 10 * 60000) {
    try { newsCache.set(pid, { ...(await api("playerNews", { playerId: pid })), t: Date.now() }); }
    catch { if (!hit) { const el = $("pnews"); if (el?.dataset.pid === pid) el.innerHTML = newsHtml({ items: [], error: "Couldn't load news right now." }); return; } }
  }
  const el = $("pnews"); if (el?.dataset.pid === pid) el.innerHTML = newsHtml(newsCache.get(pid));
}

function playerDlg(rosterId) {
  const r = S.roster.find((x) => x.id === rosterId); if (!r) return closeDlg();
  const p = P(r.player_id), st = S.statuses.get(p.id);
  const links = S.links.filter((l) => l.roster_id === r.id);
  openDlg(`<h3>${esc(p.full_name)}</h3><p class="sub">${esc(p.pos)}, ${esc(p.team || "FA")} · ${badge(st?.status || "ACT", 1)} ${esc(stLabel(st?.status || "ACT"))}</p>
    ${newsSlot(p.id)}
    ${noteBlock(p.id)}
    <div><div><label class="f" for="pnot">Alerts for him</label>${notifySelect("pnot", r.notify, ["inherit", "all", "impact", "mute"], "Use team setting")}
      <div class="hint">${snoozedRow(r) ? `Snoozed until ${esc(new Date(r.snooze_until).toLocaleDateString([], { weekday: "long" }))} with the bell on your roster. Tap the bell again to turn alerts back on.` : "Need a short break? The bell on your roster snoozes him and his linked players until Tuesday."}</div></div></div>
    ${r.slot === "bench" && ["Q", "D"].includes(st?.status) ? `<div class="bannerbox" style="margin-top:12px"><span>He's ${esc(stLabel(st.status))} on your bench. Get told who to swap if he's cleared?</span><button class="btn small" data-act="addRule" data-trigger="${esc(p.id)}">Set rule</button></div>`
      : `<div class="actions"><button class="btn ghost small" data-act="addRule" data-trigger="${esc(p.id)}">Add if/then rule</button></div>`}
    <h2>Why you're watching</h2>
    ${links.length ? `<div class="panel">${links.map((l) => { const lp = P(l.player_id); const note = noteBlock(lp.id); return `<div class="row linkrow" style="flex-wrap:wrap"><span class="who"><span class="name">${badge(statusOf(lp.id), 1)} ${esc(lp.full_name)}</span><br><span class="meta">${esc(lp.pos)}, ${esc(lp.team || "FA")}, ${esc(LINK_KINDS[l.kind].toLowerCase())}</span>
      </span><select data-linknotify="${l.id}" aria-label="Alerts for ${esc(lp.full_name)}" style="width:auto">${["inherit", "all", "impact", "mute"].map((v) => `<option value="${v}"${l.notify === v ? " selected" : ""}>${v === "inherit" ? "Default" : v === "impact" ? "Out/cleared" : NOTIFY[v]}</option>`).join("")}</select>
      <button class="btn ghost small" data-unlink="${l.id}" data-roster="${r.id}" aria-label="Remove link to ${esc(lp.full_name)}">Remove</button>${note ? `<div style="flex-basis:100%;min-width:0">${note}</div>` : ""}</div>`; }).join("")}</div>` : `<p class="sub">No linked players yet. Add the QB, the back ahead of him, or anyone whose status changes his value.</p>`}
    <label class="f">Add a link</label>
    <select id="lk" aria-label="Link type" style="margin-bottom:8px">${Object.entries(LINK_KINDS).map(([k, v]) => `<option value="${k}"${(p.pos === "RB" ? "teammate" : "qb") === k ? " selected" : ""}>${v}</option>`).join("")}</select>
    <div class="hint" style="margin-top:-4px">"Ahead of him" = if that player is out, yours gets more work. "Handcuff" = the player behind yours.</div>
    ${searchBox("Search a player to link")}
    <div class="actions"><button class="btn" data-act="savePlayer" data-roster="${r.id}">Save changes</button><button class="btn danger" data-act="dropPlayer" data-roster="${r.id}">Drop player</button></div><div id="dlgErr" class="err"></div>`);
  loadNews(p.id);
  searchPick = async (lp) => {
    if (!S.players.has(lp.id)) S.players.set(lp.id, { id: lp.id, full_name: lp.name, pos: lp.pos, team: lp.team || null, depth_order: null });
    const [ins] = await Promise.all([sb.from("links").insert({ team_id: r.team_id, roster_id: r.id, player_id: lp.id, kind: $("lk").value }).select().single(), ensurePlayers([lp.id])]);
    if (ins.error && !String(ins.error.message).includes("duplicate")) return setErr(ins.error.message);
    if (ins.data) S.links.push(ins.data);
    render(); playerDlg(r.id);
  };
}

async function pickIntoRow(i, pick) {
  const t = team();
  const slot = document.querySelector(`.slotsel[data-slotrow="${i}"]`)?.value || "BN";
  if (!S.players.has(pick.id)) S.players.set(pick.id, { id: pick.id, full_name: pick.name, pos: pick.pos, team: pick.team || null, depth_order: null });
  const temp = { id: "tmp-" + Date.now(), team_id: t.id, player_id: pick.id, lineup_slot: slot, slot: slot === "BN" ? "bench" : "start", sort: i, notify: "inherit", created_at: new Date().toISOString() };
  S.roster.push(temp);
  if (S.emptySlots[t.id]) { delete S.emptySlots[t.id][i]; localStorage.setItem("fit-empty", JSON.stringify(S.emptySlots)); }
  render();
  const [ins] = await Promise.all([
    sb.from("roster").insert({ team_id: t.id, player_id: pick.id, lineup_slot: slot, sort: i }).select().single(),
    ensurePlayers([pick.id]),
  ]);
  if (ins.error) { S.roster = S.roster.filter((x) => x !== temp); render(); return showError(ins.error); }
  Object.assign(temp, ins.data);
  render();
  autoLink(ins.data, S.players.get(pick.id)).catch((e) => console.warn("auto-link", e));
}
/** Auto-links: WR/TE get their QB, and RB/WR/TE get the same-position player directly
 *  ahead of them on the depth chart (or their handcuff, if yours is the starter). */
async function autoLink(r, p) {
  if (!p?.team || !["WR", "TE", "RB"].includes(p.pos)) return;
  const positions = p.pos === "RB" ? ["RB"] : ["QB", p.pos];
  const { data: depth } = await sb.from("nfl_players").select("id,full_name,pos,team,depth_order")
    .eq("team", p.team).in("pos", positions).not("depth_order", "is", null).order("depth_order").limit(12);
  if (!depth?.length) return;
  const targets = [];
  if (p.pos !== "RB") { const qb = depth.find((d) => d.pos === "QB"); if (qb) targets.push([qb, "qb"]); }
  const mates = depth.filter((d) => d.pos === p.pos && d.id !== p.id);
  const mine = depth.find((d) => d.id === p.id)?.depth_order ?? p.depth_order ?? 99;
  const ahead = mates.filter((d) => d.depth_order < mine).pop();
  const behind = mates.find((d) => d.depth_order > mine);
  if (ahead) targets.push([ahead, "teammate"]);
  else if (behind) targets.push([behind, "handcuff"]);
  for (const [target, kind] of targets) {
    S.players.set(target.id, target);
    const [ins] = await Promise.all([
      sb.from("links").insert({ team_id: r.team_id, roster_id: r.id, player_id: target.id, kind }).select().single(),
      ensurePlayers([target.id]),
    ]);
    if (!ins.error) { S.links.push(ins.data); render(); }
  }
}

/* if/then rules */
let ruleOn = "active";
function nextTuesday() {
  const d = new Date(); d.setHours(12, 0, 0, 0);
  do d.setDate(d.getDate() + 1); while (d.getDay() !== 2);
  return d;
}
function ruleDlg(triggerId) {
  const t = team();
  const mine = S.roster.filter((r) => r.team_id === t.id);
  if (mine.length < 2) return openDlg(`<h3>Add rule</h3><p class="sub">Add at least two players to this team first.</p>`);
  const tracked = [...new Set([...mine.map((r) => r.player_id), ...S.links.filter((l) => l.team_id === t.id).map((l) => l.player_id)])].map(P).sort((a, b) => a.full_name.localeCompare(b.full_name));
  const trig = triggerId ? P(triggerId) : (mine.map((r) => P(r.player_id)).find((p) => ["Q", "D"].includes(statusOf(p.id))) || P(mine[0].player_id));
  const trigRow = mine.find((r) => r.player_id === trig.id);
  const onStatus = trigRow && trigRow.slot === "start" ? "out" : "active";
  const starters = mine.filter((r) => r.slot === "start").map((r) => P(r.player_id));
  const bench = mine.filter((r) => r.slot === "bench").map((r) => P(r.player_id));
  const samePos = (list) => list.find((p) => p.pos === trig.pos && p.id !== trig.id) || list.find((p) => p.id !== trig.id) || list[0];
  const start = onStatus === "active" ? trig : samePos(bench.length ? bench : mine.map((r) => P(r.player_id)));
  const over = onStatus === "active" ? samePos(starters.length ? starters : mine.map((r) => P(r.player_id))) : trig;
  const opt = (list, sel) => list.map((p) => `<option value="${esc(p.id)}"${sel && p.id === sel.id ? " selected" : ""}>${esc(p.full_name)} (${esc(p.pos)}${S.statuses.get(p.id) ? ", " + esc(WORD[statusOf(p.id)]) : ""})</option>`).join("");
  const rosterP = mine.map((r) => P(r.player_id));
  openDlg(`<h3>If/then rule</h3><p class="sub">Get told exactly what to swap. Rules last through this week's games and send once.</p>
    <label class="f" for="ruT">If</label><select id="ruT">${opt(tracked, trig)}</select>
    <label class="f">is ruled</label><div class="seg" role="group"><button data-ruon="active" aria-pressed="${onStatus === "active"}">Active</button><button data-ruon="out" aria-pressed="${onStatus === "out"}">Out</button></div>
    <label class="f" for="ruA">then start</label><select id="ruA">${opt(rosterP, start)}</select>
    <label class="f" for="ruB">over</label><select id="ruB">${opt(rosterP, over)}</select>
    <div class="hint" id="ruPrev"></div>
    <div class="actions"><button class="btn" data-act="saveRule">Save rule</button></div><div id="dlgErr" class="err"></div>`);
  ruleOn = onStatus;
  rulePreview();
}
function rulePreview() {
  const el = $("ruPrev"); if (!el) return;
  const t = P($("ruT").value), a = P($("ruA").value), b = P($("ruB").value);
  el.textContent = `You'll get: "${short(t)} ${ruleOn === "active" ? "ACTIVE" : "OUT"} · RULE → start ${short(a)} over ${short(b)}"`;
}

/* ---------------- push ---------------- */
async function registerSW() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register("sw.js");
    const watch = (w) => w && w.addEventListener("statechange", () => { if (w.state === "installed" && navigator.serviceWorker.controller) { S.waitingSW = w; renderBanner(); } });
    if (reg.waiting && navigator.serviceWorker.controller) { S.waitingSW = reg.waiting; renderBanner(); }
    reg.addEventListener("updatefound", () => watch(reg.installing));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => { if (!reloading) { reloading = true; location.reload(); } });
  } catch (e) { console.warn("service worker", e); }
}
async function checkPush() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) { S.pushState = "unsupported"; return; }
  if (Notification.permission === "denied") { S.pushState = "denied"; return; }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  S.pushState = sub && Notification.permission === "granted" ? "on" : "off";
  if (sub && S.pushState === "on") await saveSub(sub); // keeps the server copy fresh
}
function urlB64(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
async function saveSub(sub) {
  const j = sub.toJSON();
  await sb.from("push_subscriptions").upsert({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, user_agent: navigator.userAgent.slice(0, 200) }, { onConflict: "endpoint" });
}
async function enablePush() {
  try {
    if (!CFG.VAPID_PUBLIC_KEY || CFG.VAPID_PUBLIC_KEY.includes("YOUR-")) throw new Error("Add your VAPID public key to config.js first.");
    const perm = await Notification.requestPermission();
    if (perm !== "granted") { S.pushState = perm === "denied" ? "denied" : "off"; render(); return; }
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64(CFG.VAPID_PUBLIC_KEY) });
    await saveSub(sub);
    S.pushState = "on"; render();
    toast("Notifications are on", "Tap Send test notification on the Alerts tab to check.");
  } catch (e) { showError(e); }
}

/* ---------------- events ---------------- */
document.addEventListener("click", async (e) => {
  const sc = e.target.closest("[data-scroll]"); if (sc) { e.preventDefault(); const el = $(sc.dataset.scroll); el?.scrollIntoView({ behavior: "smooth", block: "center" }); if (sc.dataset.scroll === "signin") setTimeout(() => $("em")?.focus({ preventScroll: true }), 400); return; }
  const nav = e.target.closest("[data-nav]"); if (nav) { location.hash = nav.dataset.nav; window.scrollTo(0, 0); return; }
  const tb = e.target.closest("[data-team]"); if (tb) { S.activeTeam = tb.dataset.team; localStorage.setItem("fit-team", S.activeTeam); render(); return; }
  const pick = e.target.closest("[data-pick]"); if (pick && searchPick) { searchPick({ id: pick.dataset.pick, name: pick.dataset.name, pos: pick.dataset.pos, team: pick.dataset.nflteam }); return; }
  const ro = e.target.closest("button[data-ruon]"); if (ro) { ruleOn = ro.dataset.ruon; dlgBody.querySelectorAll("button[data-ruon]").forEach((b) => b.setAttribute("aria-pressed", b === ro)); rulePreview(); return; }
  const dr = e.target.closest("[data-delrule]"); if (dr) { S.rules = S.rules.filter((x) => x.id !== dr.dataset.delrule); render(); bg(sb.from("rules").delete().eq("id", dr.dataset.delrule)); return; }
  const gp = e.target.closest("[data-gpick]"); if (gp) { pickIntoRow(+gp.dataset.row, { id: gp.dataset.gpick, name: gp.dataset.gname, pos: gp.dataset.gpos, team: gp.dataset.gteam }); return; }
  const sg = e.target.closest("[data-seg]"); if (sg) { saveSetting({ [sg.dataset.seg]: sg.dataset.val }); return; }
  const ul = e.target.closest("[data-unlink]"); if (ul) { S.links = S.links.filter((x) => x.id !== ul.dataset.unlink); render(); playerDlg(ul.dataset.roster); bg(sb.from("links").delete().eq("id", ul.dataset.unlink)); return; }
  const bell = e.target.closest("[data-snooze]"); if (bell) { toggleSnooze(bell.dataset.snooze); return; }
  const pr = e.target.closest("button[data-roster]:not([data-act])"); if (pr) { playerDlg(pr.dataset.roster); return; }
  const a = e.target.closest("[data-act]"); if (!a) return;
  const t = team();
  const busyTimer = setTimeout(() => a.classList.add("busy"), 120); // only show a spinner if it's actually slow
  try {
    switch (a.dataset.act) {
      case "sendLink": return sendLink();
      case "resendLink": return sendLink(a.dataset.email);
      case "verifyCode": return verifyCode(a);
      case "changeEmail": return renderSignIn();
      case "pwMode": return renderPasswordSignIn();
      case "pwSignIn": return passwordSignIn(a);
      case "closeDlg": return closeDlg();
      case "applyUpdate": S.waitingSW?.postMessage("skipWaiting"); return;
      case "enablePush": return enablePush();
      case "newTeam": return newTeamDlg();
      case "manualTeam": return manualTeamDlg();
      case "benchOn": { t.bench_snooze_until = null; render(); bg(sb.from("user_teams").update({ bench_snooze_until: null }).eq("id", t.id)); return; }
      case "linkEspn": return espnDlg();
      case "linkSleeper": return sleeperDlg();
      case "linkYahoo": return yahooDlg();
      // Yahoo now requires approval for its Fantasy API; switch the button back to linkYahoo once approved
      case "iosHow": return iosNextStepsDlg("Get alerts on iPhone");
      case "iosDismiss": try { sessionStorage.setItem("fit-ios-banner", "off"); } catch { /* ignore */ } return renderBanner();
      case "androidDismiss": try { sessionStorage.setItem("fit-android-banner", "off"); } catch { /* ignore */ } return renderBanner();
      case "yahooSoon": return toast("Yahoo is coming soon", "Yahoo is reviewing our access request. Until then, add your Yahoo team by hand with Enter a team by hand.");
      case "yahooSignIn": return yahooSignIn(a);
      case "yahooLink": {
        a.disabled = true; a.textContent = "Linking…";
        try {
          const r = await api("linkLeague", { platform: "yahoo", league: a.dataset.id });
          S.leagueMeta = {}; return afterLink(r, a.dataset.name);
        } finally { if (document.contains(a)) { a.disabled = false; a.textContent = "Link"; } }
      }
      case "joinManual": return joinManualDlg();
      case "joinGo": {
        const v = $("inv").value.trim(), code = (v.match(/join=([A-Za-z0-9]+)/) || [])[1] || (/^[A-Za-z0-9]{6,20}$/.test(v) ? v : "");
        if (!code) return setErr("Paste the full invite link.");
        S.pendingJoin = code; return joinDlg();
      }
      case "espnGo": {
        const league = $("elg").value.trim(), s2 = $("es2")?.value.trim() || "", sw = $("esw")?.value.trim() || "";
        if (!/leagueId=\d+|^\d{3,12}$/i.test(league)) return setErr("Paste your league's web address. It should contain leagueId= and a number.");
        if (!!s2 !== !!sw) return setErr("Add both cookies (espn_s2 and SWID), or leave both blank.");
        a.disabled = true; a.textContent = "Linking…";
        try {
          const r = await api("linkLeague", { platform: "espn", league, espn_s2: s2, swid: sw });
          S.leagueMeta = {}; return afterLink(r, "ESPN league");
        } catch (err) {
          if (/private/i.test(err.message) && !s2) { espnDlg({ league, private: true }); return; }
          throw err;
        } finally { if ($("elg")) { a.disabled = false; a.textContent = "Link league"; } }
      }
      case "bmHelp": { e.preventDefault(); return toast("Drag it, don't click it", "Drag the button onto your bookmarks bar, then click it while your ESPN league is open."); }
      case "bmCopy": {
        await navigator.clipboard?.writeText(espnBookmarklet());
        return toast("Bookmark code copied", "Paste it as the URL of a new bookmark.");
      }
      case "askCommish": {
        if (navigator.share) { try { await navigator.share({ text: COMMISH_MSG }); } catch { /* cancelled */ } return; }
        await navigator.clipboard?.writeText(COMMISH_MSG);
        return toast("Message copied", "Paste it into a text or the league chat.");
      }
      case "espnPrivate": { $("privBox").hidden = false; a.remove(); return; }
      case "reconnectEspn": return espnDlg({ reconnect: true, league: a.dataset.ext });
      case "sleeperFind": {
        a.disabled = true;
        try {
          const r = await api("sleeperLeagues", { username: $("su").value.trim() });
          S.sleeperCtx = r;
          $("sleeperOut").innerHTML = r.leagues.length ? `<h2>Your ${r.season} leagues</h2><div class="panel">${r.leagues.map((l) => `<div class="row"><span class="who"><span class="name">${esc(l.name)}</span><br><span class="meta">${esc(l.teams)} teams${r.alreadyLinked.includes(l.id) ? " · already linked by someone" : ""}</span></span><button class="btn small" data-act="sleeperLink" data-id="${esc(l.id)}" data-name="${esc(l.name)}">Link</button></div>`).join("")}</div>` : `<p class="sub">No ${r.season} leagues found for that username.</p>`;
        } finally { a.disabled = false; }
        return;
      }
      case "sleeperLink": {
        a.disabled = true; a.textContent = "Linking…";
        const r = await api("linkLeague", { platform: "sleeper", league: a.dataset.id, sleeperUserId: S.sleeperCtx?.sleeperUserId });
        return afterLink(r, a.dataset.name);
      }
      case "claim": {
        a.disabled = true;
        const r = await api("claimTeam", { leagueTeamId: a.dataset.lt, code: S.pendingJoin });
        S.pendingJoin = null; return afterLink({ teamId: r.teamId }, "Team");
      }
      case "syncNow": {
        a.disabled = true;
        await api("syncLeagueNow", { teamId: t.id });
        S.leagueMeta[t.id] = null; await refresh(true); closeDlg(); render();
        return toast("Synced", "Your roster matches the league.");
      }
      case "shareInvite": {
        const url = inviteUrl(a.dataset.code);
        if (navigator.share) { try { await navigator.share({ title: "Join my league on Fantasy Injury Assist", text: "Tap to claim your team:", url }); } catch { /* cancelled */ } return; }
        await navigator.clipboard?.writeText(url); return toast("Invite link copied", url);
      }
      case "copyInvite": { const url = inviteUrl(a.dataset.code); await navigator.clipboard?.writeText(url); return toast("Invite link copied", url); }
      case "release": {
        if (!confirm("Release this team so someone else can claim it?")) return;
        await api("releaseClaim", { leagueTeamId: a.dataset.lt }); return syncedSettingsDlg(t);
      }
      case "unlinkTeam": {
        if (!confirm("Stop syncing this team? It stays in the app as a manual team, and someone else can claim it in the league.")) return;
        await api("unlinkTeam", { teamId: t.id }); t.league_team_id = null; closeDlg(); render(); return;
      }
      case "upgrade": return upgradeDlg();
      case "saveTeam": {
        const name = $("tn").value.trim(); if (!name) return $("tn").focus();
        const { data, error } = await sb.from("user_teams").insert({ name, sort: S.teams.length }).select().single();
        if (error) { if (String(error.message).includes("FREE_TEAM_LIMIT")) { await refresh(true); return upgradeDlg(); } return setErr(error.message); }
        S.teams.push(data); S.activeTeam = data.id; localStorage.setItem("fit-team", data.id);
        closeDlg(); location.hash = "teams"; render(); return;
      }
      case "teamSettings": return teamSettingsDlg();
      case "saveTeamSettings": {
        const name = $("tn").value.trim() || t.name;
        const notify = $("tnot").value, bench_snooze_until = $("tbench") ? benchValue($("tbench").value, t.bench_snooze_until) : t.bench_snooze_until;
        Object.assign(t, { name, notify, bench_snooze_until }); closeDlg(); render();
        bg(sb.from("user_teams").update({ name, notify, bench_snooze_until }).eq("id", t.id)); return;
      }
      case "deleteTeam":
        if (!confirm(`Delete ${t.name}? Its players and links will be removed.`)) return;
        S.teams = S.teams.filter((x) => x.id !== t.id); S.roster = S.roster.filter((x) => x.team_id !== t.id);
        S.links = S.links.filter((x) => x.team_id !== t.id); S.rules = S.rules.filter((x) => x.team_id !== t.id);
        S.activeTeam = S.teams[0]?.id || null; closeDlg(); render();
        bg(sb.from("user_teams").delete().eq("id", t.id)); return;
      case "addPlayer": return addPlayerDlg();
      case "addRule": return ruleDlg(a.dataset.trigger);
      case "addRow": { S.extraRows[t.id] = (S.extraRows[t.id] || 0) + 1; localStorage.setItem("fit-extra", JSON.stringify(S.extraRows)); render(); document.querySelector(".lrow:last-of-type .gq")?.focus(); return; }
      case "saveRule": {
        const row = { team_id: t.id, trigger_player_id: $("ruT").value, on_status: ruleOn, start_player_id: $("ruA").value, over_player_id: $("ruB").value, expires_at: nextTuesday().toISOString() };
        if (row.start_player_id === row.over_player_id) return setErr("Pick two different players.");
        const { data, error } = await sb.from("rules").insert(row).select().single();
        if (error) return setErr(error.message);
        S.rules.push(data); closeDlg(); render();
        return toast("Rule saved", "You'll get one alert when it triggers.");
      }
      case "addAs": {
        a.disabled = true;
        const r = await api("addPlayers", { teamId: t.id, players: [{ playerId: a.dataset.pid, slot: a.dataset.slot }] });
        await refresh(true); render();
        const row = r.roster?.[0] ? S.roster.find((x) => x.id === r.roster[0].id) : S.roster.find((x) => x.team_id === t.id && x.player_id === a.dataset.pid);
        return row ? playerDlg(row.id) : closeDlg();
      }
      case "savePlayer": {
        const notify = $("pnot").value, r = S.roster.find((x) => x.id === a.dataset.roster);
        if (r) r.notify = notify; closeDlg(); render();
        bg(sb.from("roster").update({ notify }).eq("id", a.dataset.roster)); return;
      }
      case "dropPlayer": {
        const r = S.roster.find((x) => x.id === a.dataset.roster);
        if (!confirm(`Drop ${P(r.player_id).full_name} from ${t.name}?`)) return;
        S.roster = S.roster.filter((x) => x.id !== r.id); S.links = S.links.filter((x) => x.roster_id !== r.id);
        closeDlg(); render(); bg(sb.from("roster").delete().eq("id", r.id)); return;
      }
      case "testPush": {
        const r = await api("testPush");
        return toast(r.devices ? "Test sent" : "No devices", r.devices ? `Sent to ${r.devices} device${r.devices === 1 ? "" : "s"}.` : "Turn on notifications on this device first.");
      }
      case "pregameNow": { const r = await api("pregameNow"); await refresh(); return r.note ? toast("Nothing to check", r.note) : toast("Pre-game check sent", ""); }
      case "simulate": {
        a.disabled = true;
        const r = await api("simulate", { playerId: $("simP").value, status: $("simS").value });
        a.disabled = false; await refresh();
        return r.note ? toast("No alert", r.note) : toast("Test alert sent", "Check your notifications.");
      }
      case "toggleOlder": S.showOlder = !S.showOlder; return render();
      case "clearAlerts":
        if (!confirm("Clear your alert history?")) return;
        await sb.from("alerts").delete().eq("user_id", S.session.user.id); await refresh(); return;
      case "signOut": await sb.auth.signOut(); return;
      case "deleteAccount": {
        if (!confirm("Delete your account? Your teams, settings, and alert history are erased for good. This can't be undone.")) return;
        if (prompt('Type DELETE to confirm.') !== "DELETE") return toast("Not deleted", "Your account is unchanged.");
        a.disabled = true;
        await api("deleteAccount");
        localStorage.removeItem("fit-team");
        await sb.auth.signOut();
        return toast("Account deleted", "Everything tied to your account has been removed.");
      }
    }
  } catch (err) { if (a) a.disabled = false; dlg.open && $("dlgErr") ? setErr(err.message) : showError(err); }
  finally { clearTimeout(busyTimer); a.classList.remove("busy"); }
});
document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.classList.contains("gq")) { clearTimeout(searchTimer); const i = +el.dataset.row, v = el.value; const slot = document.querySelector(`.slotsel[data-slotrow="${i}"]`).value; searchTimer = setTimeout(() => runGridSearch(i, v, slot), 180); return; }
  if (el.id === "q") { clearTimeout(searchTimer); const v = el.value; searchTimer = setTimeout(() => runSearch(v), 250); }
  else if (el.dataset.range) { const o = $("txOut"); if (o) o.textContent = "T-" + el.value; }
});
document.addEventListener("change", async (e) => {
  const el = e.target;
  if (el.classList.contains("slotsel")) {
    const i = +el.dataset.slotrow, t = team();
    if (el.dataset.rid) { const r = S.roster.find((x) => x.id === el.dataset.rid); if (r) { r.lineup_slot = el.value; r.slot = el.value === "BN" ? "bench" : "start"; } bg(sb.from("roster").update({ lineup_slot: el.value }).eq("id", el.dataset.rid)); }
    else { (S.emptySlots[t.id] ||= {})[i] = el.value; localStorage.setItem("fit-empty", JSON.stringify(S.emptySlots)); const q = document.querySelector(`.gq[data-row="${i}"]`); if (q?.value) runGridSearch(i, q.value, el.value); }
    return;
  }
  if (el.dataset.toggle) saveSetting({ [el.dataset.toggle]: el.checked });
  else if (el.dataset.range) saveSetting({ [el.dataset.range]: +el.value });
  else if (el.dataset.time && el.value) saveSetting({ [el.dataset.time]: el.value });
  else if (["ruT", "ruA", "ruB"].includes(el.id)) rulePreview();
  else if (el.dataset.linknotify) { const l = S.links.find((x) => x.id === el.dataset.linknotify); if (l) l.notify = el.value; render(); bg(sb.from("links").update({ notify: el.value }).eq("id", el.dataset.linknotify)); }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  if (e.target.id === "em") sendLink();
  else if (e.target.id === "otp") document.querySelector('[data-act="verifyCode"]')?.click();
  else if (e.target.id === "pw") document.querySelector('[data-act="pwSignIn"]')?.click();
  else if (e.target.id === "su") document.querySelector('[data-act="sleeperFind"]')?.click();
  else if (e.target.id === "tn") document.querySelector('[data-act="saveTeam"],[data-act="saveTeamSettings"]')?.click();
});

async function saveSetting(patch) {
  Object.assign(S.settings, patch);
  render();
  const { error } = await sb.from("user_settings").update({ ...patch, updated_at: new Date().toISOString() }).eq("user_id", S.settings.user_id);
  if (error) showError(error);
}

/* ---------------- small ui helpers ---------------- */
function setErr(msg) { const el = $("dlgErr"); if (el) el.textContent = msg || ""; }
let toastTimer;
function toast(title, body) {
  const el = $("toast");
  el.innerHTML = `<div class="ttl">${esc(title)}</div>${body ? `<div class="body">${esc(body)}</div>` : ""}`;
  el.classList.add("show"); clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 5000);
}
$("toast").addEventListener("click", () => $("toast").classList.remove("show"));
function showError(e) { console.error(e); toast("Something went wrong", e?.message || String(e)); }
function when(ts) {
  const d = new Date(ts), now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
}
