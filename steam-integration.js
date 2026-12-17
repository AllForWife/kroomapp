// Steamworks hook-up for the Steam build. `steamworks.js` is a production dependency and is packed into the app (asarUnpack).
// Steam supplies the App ID as SteamAppId when it starts the game; STEAM_APP_ID / steam_appid.txt are for development and tests.
// init() returns null (never throws) when this is not the Steam build, no App ID is known, steamworks.js is missing, or Steam is not running — the game then runs as usual.
const path = require('path');
const fs = require('fs');

/** the App ID: Steam's own environment first, then dev overrides, then steam_appid.txt (next to the exe / in desktop/); 0 = not set */
function appId() {
  for (const k of ['SteamAppId', 'SteamGameId', 'STEAM_APP_ID']) {
    const e = parseInt(process.env[k] || '', 10); if (e > 0) return e;
  }
  for (const dir of [path.dirname(process.execPath), __dirname]) {
    try { const n = parseInt(fs.readFileSync(path.join(dir, 'steam_appid.txt'), 'utf8').trim(), 10); if (n > 0) return n; } catch { /* no file there */ }
  }
  return 0;
}

function init() {
  if (!require('./buildflags').STEAM) return null;
  const id = appId(); if (!id) { console.warn('steam: no App ID (SteamAppId / STEAM_APP_ID / steam_appid.txt): Steamworks stays off'); return null; }
  let sw;
  try { sw = require('steamworks.js'); } catch (e) { console.warn('steam: steamworks.js failed to load:', e?.message || e); return null; }
  try {
    const client = sw.init(id);
    return {
      client,
      /** the Steam persona name (a hint for the sign-in screen; never used as the K ROOM account) */
      name: () => { try { return client.localplayer.getName(); } catch { return ''; } },
      /** the player's 64-bit Steam ID as a 17-digit string, or '' (the server never trusts this: login and purchases are checked with Steam itself) */
      steamId: () => { try { const id = client.localplayer.getSteamId(); return String(id?.steamId64 ?? id ?? ''); } catch { return ''; } },
      /** an auth ticket for the server's Web API check (server/steamlogin.mjs, identity 'kroom') as a hex string, or ''. steamworks.js >= 0.4: auth.getAuthTicketForWebApi; older: auth.getSessionTicket */
      ticket: async () => { try { const a = client.auth, t = a.getAuthTicketForWebApi ? await a.getAuthTicketForWebApi('kroom', 10) : await a.getSessionTicket(); const b = t?.getBytes ? t.getBytes() : t; return Buffer.from(b).toString('hex'); } catch { return ''; } },
      /** unlock an achievement by its API name (no achievements are defined yet) */
      achieve: (n) => { try { return client.achievement.activate(String(n)); } catch { return false; } },
    };
  } catch (e) { console.warn('steam: init failed (Steam not running?)', e?.message || e); return null; }
}

module.exports = { init, appId };
