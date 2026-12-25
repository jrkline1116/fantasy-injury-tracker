// Fantasy Assist: ESPN Connect
// Reads the two ESPN login cookies (espn_s2, SWID) and a league id, then opens the app the user picks with them
// in the #fragment, the same handoff each app's ESPN bookmark uses. A #fragment is never sent to any server, and
// both apps wipe it from the address bar on arrival. Nothing is sent anywhere else.
const APPS = [
  { id: "injury", name: "Fantasy Injury Assist", blurb: "Injury alerts for your team", icon: "icons/app-injury.png",
    url: "https://fantasyinjuryassist.com/", key: "espn" },
  { id: "history", name: "Fantasy League History Assist", blurb: "All-time standings, records and head-to-head", icon: "icons/app-history.png",
    url: "https://fantasyleaguehistoryassist.com/", key: "espnlink" },
];
const ESPN = "https://fantasy.espn.com/football/";
const body = document.getElementById("body");

function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) n.append(k);
  return n;
}
function show(...nodes) { body.replaceChildren(...nodes); }
function openTab(url) { chrome.tabs.create({ url }); window.close(); }

// The last app picked goes first next time (popup localStorage stays inside the extension).
function lastApp() { try { return localStorage.getItem("lastApp"); } catch { return null; } }
function appsInOrder() { const l = lastApp(); return [...APPS].sort((a, b) => (b.id === l) - (a.id === l)); }

async function cookie(name) {
  for (const url of ["https://fantasy.espn.com/", "https://www.espn.com/"]) {
    const c = await chrome.cookies.get({ url, name });
    if (c && c.value) return c.value;
  }
  return null;
}

function b64url(obj) {
  return btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function send(app, leagueId, s2, swid) {
  try { localStorage.setItem("lastApp", app.id); } catch {}
  openTab(app.url + "#" + app.key + "=" + b64url({ l: String(leagueId), s: s2, w: swid }));
}

function leagueFromTab(tab) {
  try {
    const u = new URL(tab.url);
    if (!/(^|\.)espn\.com$/.test(u.hostname)) return null;
    const id = u.searchParams.get("leagueId");
    return id && /^\d+$/.test(id) ? id : null;
  } catch { return null; }
}

// Best effort: ESPN's fan profile lists the leagues you're in, so you don't have to open one first.
async function listLeagues(swid) {
  const url = `https://fan.api.espn.com/apis/v2/fans/${encodeURIComponent(swid)}?displayHiddenPrefs=true&context=fantasy&useCookieAuth=true&featureFlags=challengeEntries`;
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error("ESPN " + res.status);
  const d = await res.json();
  const found = new Map();
  for (const p of d.preferences || []) {
    const e = p && p.metaData && p.metaData.entry;
    if (!e) continue;
    const football = String(e.abbrev || "").toUpperCase() === "FFL" || (e.gameId === 1 && !e.abbrev);
    if (!football) continue;
    for (const g of e.groups || []) {
      if (!g || !g.groupId) continue;
      const id = String(g.groupId), season = Number(e.seasonId) || 0;
      const prev = found.get(id);
      if (!prev || season > prev.season) found.set(id, { id, season, name: g.groupName || `League ${id}`, team: e.entryName || "" });
    }
  }
  const all = [...found.values()];
  const latest = Math.max(0, ...all.map((x) => x.season));
  return all.filter((x) => x.season === latest).sort((a, b) => a.name.localeCompare(b.name));
}

function pickApp(league, s2, swid, back) {
  show(
    ...(back ? [el("button", { className: "back", textContent: "‹ Pick a different league", onclick: back })] : []),
    el("p", {}, "Send ", el("b", { textContent: league.name }), " to:"),
    ...appsInOrder().map((app) => el("button", { className: "app", onclick: () => send(app, league.id, s2, swid) },
      el("img", { src: app.icon, alt: "" }),
      el("span", {}, app.name, el("span", { className: "team", textContent: app.blurb })))),
    el("p", { className: "sub", style: "margin-top:10px", textContent: "Already linked there? Sending it again refreshes the saved ESPN login." })
  );
}

function pickLeague(leagues, s2, swid) {
  const again = () => pickLeague(leagues, s2, swid);
  show(
    el("p", { textContent: leagues.length === 1 ? "Your ESPN football league:" : "Which league?" }),
    ...leagues.map((lg) => el("button", { onclick: () => pickApp(lg, s2, swid, leagues.length > 1 ? again : null) },
      lg.name, el("span", { className: "team", textContent: lg.team ? `Your team: ${lg.team}` : `League ${lg.id}` })))
  );
}

async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const s2 = await cookie("espn_s2");
  const swid = await cookie("SWID");

  if (!s2 || !swid) {
    return show(
      el("p", { textContent: "Sign in to ESPN first." }),
      el("p", { className: "sub", textContent: "Open fantasy.espn.com, sign in, then click this icon again." }),
      el("button", { textContent: "Open ESPN Fantasy", onclick: () => openTab(ESPN) })
    );
  }

  const fromTab = tab ? leagueFromTab(tab) : null;
  if (fromTab) return pickApp({ id: fromTab, name: `ESPN league ${fromTab}` }, s2, swid, null);

  show(el("p", { textContent: "Finding your ESPN football leagues…" }));
  let leagues = [];
  try { leagues = await listLeagues(swid); } catch { /* fall through to the manual hint */ }

  if (!leagues.length) {
    return show(
      el("p", { textContent: "Open your league on ESPN, then click this icon again." }),
      el("p", { className: "sub", textContent: "The address should contain leagueId= followed by numbers." }),
      el("button", { textContent: "Open ESPN Fantasy", onclick: () => openTab(ESPN) })
    );
  }
  pickLeague(leagues, s2, swid);
}

main().catch((e) => show(el("p", { className: "err", textContent: "Something went wrong: " + (e && e.message ? e.message : e) })));
