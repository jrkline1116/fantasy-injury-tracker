# Chrome Web Store listing: Fantasy Assist: ESPN Connect

One extension serves both Fantasy Injury Assist and Fantasy League History Assist. This folder is its only copy;
League History's config.js points to the same store page.

Upload: `fantasy-assist-espn-connect-1.0.0.zip` (rebuild with the command at the bottom after any change, and bump `version` in manifest.json).

## Store listing tab
- **Name:** Fantasy Assist: ESPN Connect
- **Summary (132 chars max):** Link your ESPN fantasy football league to Fantasy Injury Assist or Fantasy League History Assist in one click.
- **Category:** Tools (or Sports, if offered)
- **Language:** English
- **Icon:** icons/icon-128.png
- **Screenshot (1280x800 required):** the popup open over fantasy.espn.com, showing the league list
- **Homepage / support URL:** https://fantasyinjuryassist.com/
- **Description:**

  Connect a private ESPN fantasy football league to either of these free sites without copying cookies by hand:
  - Fantasy Injury Assist (fantasyinjuryassist.com): push alerts when your players, or the players they depend on, are ruled out, limited at practice, or cleared.
  - Fantasy League History Assist (fantasyleaguehistoryassist.com): your league's all-time standings, records, and head-to-head history.

  How it works:
  1. Sign in at fantasy.espn.com.
  2. Click the extension's icon and pick your league.
  3. Pick which site to send it to. The site opens with everything filled in.

  The extension only runs when you click it, reads only your two ESPN login cookies (espn_s2 and SWID), and hands them only to the site you pick. It remembers only which site you picked last, and has no analytics and no ads. Not affiliated with ESPN.

## Privacy practices tab
- **Single purpose:** Link the user's ESPN fantasy football league to the developer's Fantasy Assist web apps (Fantasy Injury Assist or Fantasy League History Assist, the user's choice) by passing the league id and the user's ESPN login cookies to the chosen app when the user clicks the extension.
- **Permission justification, `cookies`:** Reads the espn_s2 and SWID cookies on espn.com, which ESPN requires to read a private league's rosters. Only these two cookies are read, only when the user clicks the icon.
- **Host permission justification, `https://*.espn.com/*`:** Needed to read those two ESPN cookies, to read the league id from the address of the user's open ESPN league tab, and to ask ESPN for the list of the user's leagues. No other sites are accessed.
- **Remote code:** No, I am not using remote code.
- **Data usage:** check **Authentication information** (the ESPN cookies). Certify all three statements (not sold, not used for unrelated purposes, not used for creditworthiness).
- **Privacy policy URL:** https://fantasyinjuryassist.com/privacy.html#extension

## Rebuild the zip
From this folder: `zip -r fantasy-assist-espn-connect-1.0.0.zip manifest.json popup.html popup.js icons`
