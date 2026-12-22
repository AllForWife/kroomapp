// K ROOM for Windows and macOS: the website in its own Chromium window. What it changes against a browser tab:
//  - sound plays at once (no 「點一下開啟聲音」: the autoplay gate is off)
//  - nothing is slowed down in the background (timers, rendering, a minimised / covered window) — the song's drift correction and the voices keep time
//  - the dedicated GPU is preferred, and the GPU is not blocklisted for the site after a GPU crash (fewer 「無法啟動 3D」)
//  - the microphone is allowed for the K ROOM site only; links to other sites open in the normal browser
// The server address: env KROOM_START_URL (dev only) > --url=https://… > env KROOM_URL > <userData>/config.json {"url": "…"} > DEFAULT_URL (the main site)
//   (userData: %APPDATA%/K ROOM on Windows, ~/Library/Application Support/K ROOM on a Mac)
// On a Mac (MAC): a menu bar (⌘C ⌘V ⌘Q work), ⌘ instead of Ctrl, kroom:// links arrive by 'open-url', the system asks once for the microphone,
// and updates install themselves like on Windows — except a build not signed with the Developer ID (package.json macAdhoc), which only offers the download.
const { app, BrowserWindow, session, shell, Menu, ipcMain, dialog, powerSaveBlocker, screen, systemPreferences, protocol } = require('electron'); // (dialog: updates, and 用 App 開啟's 「用「名字」登入？」)
// electron-updater is loaded only when an update check really runs (never in the Steam build, which does not even ship the package: steam/electron-builder.steam.json files "!node_modules/**")
const autoUpdater = new Proxy({}, { get: (_t, k) => { const u = require('electron-updater').autoUpdater, v = u[k]; return typeof v === 'function' ? v.bind(u) : v; }, set: (_t, k, v) => { require('electron-updater').autoUpdater[k] = v; return true; } });
const { STEAM, withStore, flag } = require('./buildflags'); // the Steam build (docs/STEAM-BUILD.md): no self-update (Steam updates), no site switch / beta switch, the page address carries ?store=1
const steamworks = STEAM ? require('./steam-integration').init() : null; // (null: no steamworks.js installed / no Steam running — the game does not need Steam to run)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** the two K ROOM sites: players use the main one; an admin can switch the app to the testing one on the main menu (🌐 站台; config.json url) */
const SITES = { main: 'https://play.kroom.tw', test: 'https://ktv2.548754321.xyz' };
/** the main site's earlier address: a config.json url saved on it (🌐 站台) now opens the main site */
const OLD_MAIN = 'https://ktv.548712345.xyz';
const DEFAULT_URL = SITES.main;
const siteOf = (origin) => Object.keys(SITES).find((k) => SITES[k] === origin) || '';

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('force_high_performance_gpu');
app.disableDomainBlockingFor3DAPIs();
const MAC = process.platform === 'darwin';
if (!MAC) app.setAppUserModelId('xyz.548754321.kroom');

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
const writeJson = (f, o) => { try { fs.writeFileSync(f, JSON.stringify(o, null, 2)); } catch { /* read-only profile: not remembered */ } };
const configFile = () => path.join(app.getPath('userData'), 'config.json');
const stateFile = () => path.join(app.getPath('userData'), 'window.json');

/** the address may only be steered (--url= / KROOM_URL / KROOM_START_URL / config.json) by the normal desktop build, an unpackaged run (npm start, tests), or STEAM_BUILD_DEV=1;
 *  the PACKAGED Steam build always opens the main site: a shortcut, an environment variable or a config file cannot point the shipped game at another server */
const DEV_URL_OK = !STEAM || !app.isPackaged || flag(process.env.STEAM_BUILD_DEV);
function startUrl() {
  if (!DEV_URL_OK) return DEFAULT_URL;
  const arg = process.argv.find((a) => a.startsWith('--url='));
  // KROOM_START_URL: development only (an unpackaged run or STEAM_BUILD_DEV=1; tests / desktop/steam/smoke.js point the app at a private server)
  const dev = (!app.isPackaged || flag(process.env.STEAM_BUILD_DEV)) ? process.env.KROOM_START_URL : '';
  const raw = dev || (arg && arg.slice(6)) || process.env.KROOM_URL || readJson(configFile()).url || DEFAULT_URL;
  try { const u = new URL(raw); if (u.origin === OLD_MAIN) return DEFAULT_URL; if (u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1') return u.href; } catch { /* not a URL */ }
  return DEFAULT_URL;
}
// ⚙ 設定 → 解除螢幕更新率限制: frames are no longer held to the screen's refresh (vsync); read at start, so a change needs a restart
if (readJson(configFile()).unlockFps) { app.commandLine.appendSwitch('disable-frame-rate-limit'); app.commandLine.appendSwitch('disable-gpu-vsync'); }
// 🥽 VTuber 的 VR（config.json vr＝這台允許 VR，或用 --vr 開；src/vtlive/vrshell.ts）：WebXR 經 OpenXR 接 SteamVR。只有允許了才打開這些功能（一般玩家的 App 不變）；
//   不會自己進 VR——VTuber 按「🥽 VR 模式」才進
const VR_AT_LAUNCH = !!readJson(configFile()).vr || process.argv.includes('--vr');
if (VR_AT_LAUNCH) app.commandLine.appendSwitch('enable-features', 'WebXR,OpenXR');
const START = STEAM ? withStore(startUrl()) : startUrl();
const ORIGIN = new URL(START).origin;

const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
const isApp = (u) => originOf(u) === ORIGIN;
/** Google sign-in (popup or redirect mode) has to happen inside the app: its answer goes back to this window / this cookie jar */
const isGoogleAuth = (u) => { try { const h = new URL(u).hostname; return h === 'accounts.google.com' || h === 'accounts.youtube.com' || h.endsWith('.google.com'); } catch { return false; } };
// steam://（活動頁的「用 Steam App 開啟」）也交給系統：只收商店／開網址這兩種，其他 steam:// 指令（安裝、執行遊戲…）一律不碰
const STEAM_LINK = /^steam:\/\/(store\/\d{1,10}\/?|openurl\/https:\/\/store\.steampowered\.com\/[\w\/.?=&%-]*)$/i;
const openOutside = (u) => { if (/^https?:\/\//i.test(u) || STEAM_LINK.test(u)) void shell.openExternal(u); };
/** 🔐 YouTube 本站（登入流程的最後一站）：只有 Google 登入小視窗可以打開它（src/ui/ythint.ts 的「在 App 裡登入 YouTube」），主視窗照舊交給瀏覽器 */
const isYouTube = (u) => { try { const h = new URL(u).hostname; return h === 'www.youtube.com' || h === 'm.youtube.com' || h === 'youtube.com'; } catch { return false; } };

// Google refuses to sign in inside "embedded browsers" it recognises by the user agent: present the plain Chrome one (+ a marker the site can read)
app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|kroom-desktop|K ?ROOM)\/\S+/gi, '') + ` KRoomDesktop/${app.getVersion()}` + (STEAM ? ` KRoomSteam/${app.getVersion()}` : '');

const firstInstance = app.requestSingleInstanceLock(); // a second start only brings the open window forward
if (!firstInstance) app.quit();
let win = null;

/* ---- 用瀏覽器登入: the page asks (preload.js) → the normal browser opens <site>/?applogin=<state> → signed in there, one click makes a one-time code
   (server/accounts.mjs) and opens kroom://login?code=…&state=… → Windows starts this app again with that link (second-instance; a Mac: open-url) → the window opens
   <site>/api/auth/app/claim?code=…&state=… and gets its own session. Only the state this app just made is accepted, so a kroom:// link from
   anywhere else does nothing.
   The admin login (Ctrl+Shift+A) goes the same way: <site>/admin/applogin?state=… (server/admin.mjs) → kroom://admin?… → <site>/admin/appclaim. ---- */
const LOGIN_MS = 10 * 60_000;
const HANDOFF = { // kroom://<kind> → where the browser starts, where the app claims
  login: { start: (s) => `/?applogin=${s}`, claim: '/api/auth/app/claim' },
  admin: { start: (s) => `/admin/applogin?state=${s}`, claim: '/admin/appclaim' },
};
const pending = {}; // kind → { state, at }
if (app.isPackaged) app.setAsDefaultProtocolClient('kroom');
else app.setAsDefaultProtocolClient('kroom', process.execPath, [path.resolve(process.argv[1] || '.')]);
function deepLink(argv) {
  const raw = argv.find((a) => /^kroom:\/\//i.test(a)); if (!raw) return;
  let u; try { u = new URL(raw); } catch { return; }
  if (u.hostname === 'open') return void openFromBrowser(u);
  const kind = u.hostname, p = pending[kind], state = u.searchParams.get('state'), code = u.searchParams.get('code');
  if (!HANDOFF[kind] || !p || !state || !code || state !== p.state || Date.now() - p.at > LOGIN_MS) return;
  delete pending[kind];
  if (win) void win.loadURL(`${ORIGIN}${HANDOFF[kind].claim}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
}
/* ---- 🖥 用 App 開啟 on the website (src/ui/openapp.ts): kroom://open?code=…&state=…&rejoin=… — started in the browser, so there is no pending state
   here: a one-time code the signed-in browser made (2 min, once) signs the app in as that account, and the room record the browser was in (rejoin,
   base64url JSON) is handed to the page the same way as after an update restart (localStorage → preload.js → the page rejoins). ---- */
async function openFromBrowser(u) {
  if (!win) return;
  // the link came from the other K ROOM site (site=<its origin>): the app moves to that site first and handles the link there (its code only works there)
  const from = u.searchParams.get('site') || '';
  if (from && from !== ORIGIN && siteOf(from)) { switchSite(from, u.href); return; }
  if (win.isMinimized()) win.restore(); win.focus();
  const upTo = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]); // (never stuck: a page that is still busy just gets less help)
  if (win.webContents.isLoadingMainFrame()) await upTo(new Promise((r) => win.webContents.once('did-finish-load', r)), 15000); // (not isLoading(): the page's iframes — the Google button — keep that true)
  let rec = null, room = '';
  try { const j = JSON.parse(Buffer.from(u.searchParams.get('rejoin') || '', 'base64url').toString('utf8')); if (j && typeof j.room === 'string' && j.room.length <= 60) { rec = JSON.stringify({ ...j, at: Date.now() }); room = j.room; } } catch { /* no room */ }
  const code = u.searchParams.get('code'), state = u.searchParams.get('state');
  // a link like this can come from any page, so a code never signs the app in silently: whose code it is is asked first (without spending it), and
  // the player confirms — unless the app is already signed in as that very account (then it only moves rooms)
  if (code && state) {
    let name = null;
    try { const r = await fetch(`${ORIGIN}/api/auth/app/peek?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`); if (r.ok) name = String((await r.json()).name ?? ''); } catch { /* offline */ }
    if (name === null) return; // (a used, expired or made-up code: nothing happens)
    let mine = null;
    if (isApp(win.webContents.getURL())) try { mine = await upTo(win.webContents.executeJavaScript(`fetch('/api/auth/me', { cache: 'no-store' }).then((r) => r.json()).then((j) => (j.account ? j.account.name || '' : null)).catch(() => null)`), 3000); } catch { /* the page went away */ }
    if (mine !== name) {
      const who = name || '（還沒取名字的帳號）';
      const ok = process.env.KROOM_TEST_CONFIRM ? (console.log(`CONFIRM_ASKED ${who}`), process.env.KROOM_TEST_CONFIRM === 'yes') // (tests: the answer is given)
        : (await dialog.showMessageBox(win, { type: 'question', title: 'K ROOM', message: `用「${who}」登入 K ROOM App？`, detail: `這是從瀏覽器的「用 App 開啟」傳來的。${mine !== null ? `App 現在登入的是「${mine || '（還沒取名字的帳號）'}」，會換成「${who}」。` : ''}${room ? `登入後會進入房間「${room}」。` : ''}\n如果不是你剛剛在瀏覽器按的，請按「取消」。`, buttons: ['登入並開啟', '取消'], defaultId: 0, cancelId: 1, noLink: true })).response === 0;
      if (!ok) return;
    }
  }
  if (rec && isApp(win.webContents.getURL())) {
    try { await upTo(win.webContents.executeJavaScript(`try { localStorage.setItem('ktv.rejoin.update', ${JSON.stringify(JSON.stringify({ rec, saved: Date.now() }))}); } catch {} true`), 3000); session.defaultSession.flushStorageData(); } catch { /* the page went away */ }
  }
  void win.loadURL(code && state ? `${ORIGIN}/api/auth/app/claim?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}` : `${ORIGIN}/`);
}
/** open the normal browser for a hand-off (kind: 'login' | 'admin') */
function handoff(kind) {
  const state = crypto.randomBytes(24).toString('base64url'); pending[kind] = { state, at: Date.now() };
  const url = ORIGIN + HANDOFF[kind].start(state);  if (process.env.KROOM_TEST_PRINT_LOGIN) console.log(`HANDOFF_URL ${kind} ${url}`); // (tests: the browser is played by the test)
  else void shell.openExternal(url);
  return true;
}
app.on('second-instance', (_e, argv) => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } deepLink(argv); });
// a Mac hands kroom:// links to the running app ('open-url', not a second start); one that started the app comes before the window: kept until it is up
let launchLink = '';
app.on('open-url', (e, url) => { e.preventDefault(); if (!win) { launchLink = url; return; } if (win.isMinimized()) win.restore(); win.focus(); deepLink([url]); });
ipcMain.on('build-flags', (e) => { e.returnValue = { steam: STEAM, steamUser: !!steamworks }; }); // (preload.js: a Steam build does not offer the update beta / site switch)
// 🎮 the Steam build: the Steam account for sign-in (a ticket the server checks with Steam) and for in-app purchases (the Steam ID); only the K ROOM site gets an answer
ipcMain.handle('steam-ticket', async (e) => (STEAM && steamworks && originOf(e.senderFrame?.url || '') === ORIGIN ? await steamworks.ticket() : ''));
ipcMain.handle('steam-id', (e) => (STEAM && steamworks && originOf(e.senderFrame?.url || '') === ORIGIN ? steamworks.steamId() : ''));
ipcMain.handle('login-with-browser', (e) => originOf(e.senderFrame?.url || '') === ORIGIN && handoff('login'));
// the page's ⚙ 設定 (src/ui/appsettings.ts): the app-level display switch, and a restart that comes back into the same room
const fromSite = (e) => originOf(e.senderFrame?.url || '') === ORIGIN;
// 🎤 VMC 接收（vmc.js，docs/VTUBER-PERFORMER-SPEC.md §5.2）：VTuber 演出用，頁面要求才開；一個視窗一個接收器，視窗關了就停
const vmcOf = new Map();
ipcMain.handle('vmc-start', (e, port) => { if (!fromSite(e)) return { ok: false }; const wc = e.sender; vmcOf.get(wc.id)?.stop(); const p = Number.isInteger(port) && port > 1023 && port < 65536 ? port : 39539;
  try { const r = require('./vmc').startVmc({ port: p, onFrame: (f) => { if (!wc.isDestroyed()) wc.send('vmc-frame', f); }, onError: (err) => { if (!wc.isDestroyed()) wc.send('vmc-error', String(err && err.message || err)); } }); vmcOf.set(wc.id, r); wc.once('destroyed', () => { r.stop(); vmcOf.delete(wc.id); }); return { ok: true, port: p }; } catch (err) { return { ok: false, error: String(err && err.message || err) }; } });
ipcMain.handle('vmc-stop', (e) => { if (!fromSite(e)) return false; vmcOf.get(e.sender.id)?.stop(); vmcOf.delete(e.sender.id); return true; });
// 🎤 原生臉部追蹤（native/facetrack：攝影機 → GPU／CPU 辨識 → VMC 送回上面的接收器；docs/VTUBER-PERFORMER-SPEC.md §5.1）：頁面要求才開子程式，一個視窗一個
//   打包時在 resources/facetrack/<arch>/（package.json extraResources，從 facetrack-dist/ 來：facetrack.mjs）；開發時用 facetrack-dist/ 或 native/facetrack/dist/
const ftOf = new Map();
function facetrackExe() {
  const os = process.platform === 'win32' ? 'win' : 'mac', arch = process.arch === 'arm64' ? 'arm64' : 'x64', name = process.platform === 'win32' ? 'kroom-facetrack.exe' : 'kroom-facetrack';
  const dirs = [app.isPackaged && path.join(process.resourcesPath, 'facetrack', arch), path.join(__dirname, 'facetrack-dist', os, arch), path.join(__dirname, '..', 'native', 'facetrack', 'dist', os, arch)].filter(Boolean);   // (開發：npm run facetrack 放的、或 native/facetrack 自己 stage 的)
  for (const d of dirs) if (fs.existsSync(path.join(d, name))) return { dir: d, exe: path.join(d, name) };
  return null;
}
const ftStop = (id) => { const c = ftOf.get(id); if (!c) return; ftOf.delete(id); try { c.stdin.write('stop\n'); c.stdin.end(); } catch { /* 已結束 */ } setTimeout(() => { try { c.kill(); } catch { /* 已結束 */ } }, 1500); };
ipcMain.handle('facetrack-start', async (e, o = {}) => {
  if (!fromSite(e)) return { ok: false }; const wc = e.sender; ftStop(wc.id);
  const f = facetrackExe(); if (!f) return { ok: false, error: '這個版本的 App 沒有附原生臉部追蹤' };
  if (MAC && !(await systemPreferences.askForMediaAccess('camera'))) return { ok: false, error: '沒有攝影機權限（系統設定 → 隱私權與安全性 → 相機）' };
  const port = Number.isInteger(o.port) && o.port > 1023 && o.port < 65536 ? o.port : 39539, cam = Number.isInteger(o.camera) && o.camera >= 0 && o.camera < 16 ? o.camera : 0;
  const backend = ['auto', 'nvidia', 'onnx', 'coreml', 'directml', 'cpu'].includes(o.backend) ? o.backend : 'auto';
  const args = ['--port', String(port), '--camera', String(cam), '--backend', backend, ...(o.mirror ? ['--mirror'] : [])];
  const c = require('child_process').spawn(f.exe, args, { cwd: f.dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  ftOf.set(wc.id, c); let buf = '';
  const send = (m) => { if (!wc.isDestroyed()) wc.send('facetrack-status', m); };
  c.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) { try { send(JSON.parse(line)); } catch { /* 不是 JSON */ } } } });
  c.stderr.on('data', (d) => console.log('[facetrack]', String(d).trim()));
  c.on('exit', (code) => { if (ftOf.get(wc.id) === c) ftOf.delete(wc.id); send({ t: 'exit', code }); });
  c.on('error', (err) => send({ t: 'error', e: String(err && err.message || err) }));
  wc.once('destroyed', () => ftStop(wc.id));
  return { ok: true, port };
});
ipcMain.handle('facetrack-stop', (e) => { if (!fromSite(e)) return false; ftStop(e.sender.id); return true; });
ipcMain.handle('facetrack-available', (e) => fromSite(e) && !!facetrackExe());
// 🥽 VR：允許（第一次要重開 App 打開 WebXR）、進 VR（瀏覽器要「使用者按過」才給開 VR：這裡用 userGesture 代按）、
//   VR 裡的「畫面」（vrui.ts）：頁面畫好的每一幀（只在有變的時候，最多 20 fps）縮成 JPEG 給頁面貼在 VR 裡；雷射點的位置用 sendInputEvent 變成真的滑鼠動作
const vrOn = () => !!readJson(configFile()).vr;
ipcMain.handle('vr-get', (e) => fromSite(e) && vrOn());
ipcMain.handle('vr-set', (e, on) => {
  if (!fromSite(e)) return { ok: false }; writeJson(configFile(), { ...readJson(configFile()), vr: !!on });
  if (on && !VR_AT_LAUNCH) { setTimeout(() => { app.relaunch(); app.exit(0); }, 600); return { ok: true, relaunch: true }; }   // (WebXR 的開關只能在啟動時打開)
  return { ok: true };
});
ipcMain.handle('vr-enter', async (e) => { if (!fromSite(e)) return false; try { await e.sender.executeJavaScript('window.__kroomVrEnterNow && window.__kroomVrEnterNow()', true); return true; } catch { return false; } });
const vruiOf = new Map();
ipcMain.handle('vrui-start', (e) => {
  if (!fromSite(e)) return false; const wc = e.sender; if (vruiOf.has(wc.id)) return true;
  let last = 0, timer = null, latest = null;
  const push = () => { timer = null; if (!latest || wc.isDestroyed()) return; const img = latest; latest = null; last = Date.now();
    const bw = BrowserWindow.fromWebContents(wc), [w, h] = bw ? bw.getContentSize() : [img.getSize().width, img.getSize().height];
    const small = img.getSize().width > 1600 ? img.resize({ width: 1600, quality: 'good' }) : img; wc.send('vrui-frame', { img: small.toJPEG(80), type: 'image/jpeg', w, h }); };
  wc.beginFrameSubscription(false, (img) => { latest = img; if (!timer) timer = setTimeout(push, Math.max(0, 50 - (Date.now() - last))); });
  vruiOf.set(wc.id, () => { clearTimeout(timer); try { wc.endFrameSubscription(); } catch { /* 已關 */ } });
  wc.once('destroyed', () => vruiOf.delete(wc.id));
  wc.invalidate(); return true;   // (先送一張完整的)
});
ipcMain.handle('vrui-stop', (e) => { if (!fromSite(e)) return false; vruiOf.get(e.sender.id)?.(); vruiOf.delete(e.sender.id); return true; });
ipcMain.handle('vrui-input', (e, ev) => {
  if (!fromSite(e) || !ev || !vruiOf.has(e.sender.id)) return false; const x = Math.round(Number(ev.x) || 0), y = Math.round(Number(ev.y) || 0), wc = e.sender;
  if (ev.type === 'move') wc.sendInputEvent({ type: 'mouseMove', x, y });
  else if (ev.type === 'down' || ev.type === 'up') wc.sendInputEvent({ type: ev.type === 'down' ? 'mouseDown' : 'mouseUp', x, y, button: 'left', clickCount: 1 });
  else if (ev.type === 'wheel') wc.sendInputEvent({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: -Math.max(-2000, Math.min(2000, Number(ev.dy) || 0)), canScroll: true });
  return true;
});
// 😀 表情追蹤「沒有攝影機權限」：問作業系統的相機開關（Windows／Mac 都有；'granted'｜'denied'｜'restricted'｜'not-determined'｜'unknown'），和一鍵打開那一頁設定
ipcMain.handle('cam-status', (e) => { if (!fromSite(e)) return null; try { return process.platform === 'win32' || MAC ? systemPreferences.getMediaAccessStatus('camera') : 'unknown'; } catch { return 'unknown'; } });
ipcMain.handle('cam-settings', (e) => { if (!fromSite(e)) return false; const u = MAC ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera' : process.platform === 'win32' ? 'ms-settings:privacy-webcam' : ''; if (!u) return false; shell.openExternal(u).catch(() => {}); return true; });
// 🔎 點歌搜尋用玩家自己的網路（ytsearch.js）
const ytSearch = require('./ytsearch').createYtSearch();
ipcMain.handle('yt-search', (e, q) => (fromSite(e) ? ytSearch(q) : null));
ipcMain.handle('get-display', (e) => { if (!fromSite(e)) return null; const c = readJson(configFile()); return { unlockFps: !!c.unlockFps, betaUpdates: STEAM ? undefined : !!c.betaUpdates, version: app.getVersion() }; });
// 🧪 App 測試版 (shown to admins only): this install also takes betas (GitHub pre-releases); turned on, it looks for one right away
ipcMain.handle('set-beta', (e, on) => {
  if (!fromSite(e) || STEAM) return false;
  writeJson(configFile(), { ...readJson(configFile()), betaUpdates: !!on });
  if (app.isPackaged && !STEAM && !process.env.KROOM_NO_UPDATE) { autoUpdater.allowPrerelease = app.getVersion().includes('-') || !!on; if (on) checkNow(); }
  return true;
});
/* ---- 🧪 App 測試版 → which app: this Electron one or the Rust one (desktop-rs/ in the main project, rust/ in kroomapp; released on the same repo as
   vX.Y.Z-rust.N pre-releases). Switching to Rust happens without the player having to do anything, and they stay who they were:
   - signed in: the page (signed in) makes a one-time sign-in code (/api/auth/app/code, 2 min, once) that the Rust app claims on its first page;
   - the same device id, the same room, the same settings: handed over in the Rust app's own config.json (it reads them before its first page);
   - installed silently (Windows: its installer with /S, then started; a Mac: the app bundle is replaced in place, then started) — this one quits.
   (desktop-rs/src/main.rs reads the handoff, desktop-rs/src/config.rs takes this app's settings over.) ---- */
const REPO = 'AllForWife/kroomapp';
const RUST_ID = 'xyz.548754321.kroom'; // (the Rust app's identifier: its data folder name)
const RUST_ASSET = MAC ? 'KRoom-rust-mac.app.tar.gz' : 'KRoom-rust-Setup.exe';
/** the newest release whose tag passes want() and that carries this file → its download address, or '' */
async function newestRelease(asset, want) {
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=30`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'kroom-desktop' } });
    if (!r.ok) return '';
    for (const rel of await r.json()) if (!rel.draft && want(String(rel.tag_name || ''))) { const a = (rel.assets || []).find((x) => x.name === asset); if (a) return a.browser_download_url; }
  } catch { /* offline */ }
  return '';
}
/** what the Rust app needs to carry on as this one: a sign-in code (if signed in), the room, the device id — into its config.json */
const onPage = () => !!win && !win.isDestroyed() && isApp(win.webContents.getURL());
const pageValue = (js) => Promise.race([win.webContents.executeJavaScript(js), new Promise((r) => setTimeout(() => r(null), 5000))]).catch(() => null);
/** is the page signed in to an account */
const signedIn = async () => onPage() && (await pageValue(`fetch('/api/auth/me', { cache: 'no-store' }).then((r) => r.json()).then((j) => !!(j && j.account)).catch(() => false)`)) === true;
/** a one-time sign-in code (2 min, once) made by the signed-in page → { code, state } or null */
async function mintCode() {
  if (!onPage()) return null;
  const state = crypto.randomBytes(24).toString('base64url');
  const code = await pageValue(`fetch('/api/auth/app/code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: ${JSON.stringify(state)} }) }).then((r) => (r.ok ? r.json() : null)).then((j) => (j && j.code) || '').catch(() => '')`);
  return code ? { code, state } : null;
}
async function rustHandoff() {
  const dir = path.join(app.getPath('appData'), RUST_ID), file = path.join(dir, 'config.json');
  const c = readJson(file);
  if (siteOf(ORIGIN)) c.url = ORIGIN; // (the same site as here: the code only works on this one)
  if (onPage()) {
    const m = await mintCode(); // (made now, right before the Rust app starts: it lasts 2 minutes)
    if (m) c.handoff = { ...m, origin: ORIGIN, at: Date.now() }; // (not signed in: nothing to hand over)
    try { const rec = await win.webContents.executeJavaScript(`(() => { try { return sessionStorage.getItem('ktv.rejoin'); } catch { return null; } })()`); if (rec) c.rejoin = { rec, saved: Date.now() }; } catch { /* gone */ }
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(device)) c.hwId = device; // (the admin panel sees the same device)
  fs.mkdirSync(dir, { recursive: true }); writeJson(file, c);
}
const run = (cmd, args, opts = {}) => new Promise((resolve) => { const p = require('child_process').spawn(cmd, args, { stdio: 'ignore', windowsHide: true, ...opts }); p.on('error', () => resolve(-1)); p.on('exit', (code) => resolve(code)); });
/** download the Rust app, install it silently, hand over, start it and quit. { ok } / { ok: false, error } — one switch at a time */
let switching = false;
async function toRust() {
  if (switching) return { ok: false, error: 'busy' };
  switching = true;
  const r = await toRustOnce().catch(() => ({ ok: false, error: 'start' }));
  if (!r.ok) { switching = false; autoUpdater.autoInstallOnAppQuit = app.isPackaged && !STEAM && !(MAC && require('./package.json').macAdhoc); if (win && !win.isDestroyed()) win.show(); }
  return r;
}
async function toRustOnce() {
  // signed in, but no sign-in code can be made (offline, the server busy): this app stays — nobody is signed out by a switch
  if ((await signedIn()) && !(await mintCode())) return { ok: false, error: 'signin' };
  const url = await newestRelease(RUST_ASSET, (t) => /-rust\./.test(t));
  if (!url) return { ok: false, error: 'no-release' };
  let bytes;
  try { const r = await fetch(url); if (!r.ok) return { ok: false, error: 'download' }; bytes = Buffer.from(await r.arrayBuffer()); } catch { return { ok: false, error: 'download' }; }
  const tmp = fs.mkdtempSync(path.join(app.getPath('temp'), 'kroom-rust-')), file = path.join(tmp, RUST_ASSET);
  fs.writeFileSync(file, bytes);
  autoUpdater.autoInstallOnAppQuit = false; // (an Electron update installed on the way out would take the shortcut back)
  if (MAC) {
    // the bundle this app runs from (…/K ROOM.app) is replaced by the Rust one, as an update would (both are "K ROOM.app")
    const bundle = path.resolve(app.getPath('exe'), '..', '..', '..'), fresh = path.join(tmp, 'K ROOM.app'), old = `${bundle}.electron-old`;
    if (!bundle.endsWith('.app') || (await run('tar', ['-xzf', file, '-C', tmp])) !== 0 || !fs.existsSync(path.join(fresh, 'Contents', 'Info.plist'))) return { ok: false, error: 'unpack' };
    try { fs.rmSync(old, { recursive: true, force: true }); fs.renameSync(bundle, old); } catch { return { ok: false, error: 'replace' }; }
    if ((await run('ditto', [fresh, bundle])) !== 0) { try { fs.rmSync(bundle, { recursive: true, force: true }); fs.renameSync(old, bundle); } catch { /* left as it is */ } return { ok: false, error: 'replace' }; }
    await rustHandoff();
    require('child_process').spawn('/bin/sh', ['-c', `sleep 1; open -n "${bundle}"; sleep 20; rm -rf "${old}" "${tmp}"`], { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => app.quit(), 300);
    return { ok: true };
  }
  if (bytes.length < 1_000_000 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return { ok: false, error: 'download' }; // (an installer, not an error page)
  // Windows: the Rust installer runs silently (/S) into the Rust app's folder (/D= must come last, unquoted); the window goes away meanwhile
  const dest = path.join(process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'), 'K ROOM');
  if (win && !win.isDestroyed()) win.hide(); // (the page goes on running: it makes the sign-in code after the install)
  const code = await run(file, ['/S', `/D=${dest}`], { argv0: `"${file}"`, windowsVerbatimArguments: true }); // (argv0 quoted: a user name with spaces)
  const exe = path.join(dest, 'kroom.exe');
  if (code !== 0 || !fs.existsSync(exe)) return { ok: false, error: 'install' };
  await rustHandoff(); // (the Rust installer pointed the K ROOM shortcuts and kroom:// at the Rust app)
  require('child_process').spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
  setTimeout(() => app.quit(), 300);
  return { ok: true };
}
ipcMain.handle('get-engine', (e) => (fromSite(e) && !STEAM ? { current: 'electron', engines: ['electron', 'rust'] } : null));
ipcMain.handle('set-engine', async (e, which) => (fromSite(e) && !STEAM && which === 'rust' ? toRust().catch(() => ({ ok: false, error: 'start' })) : { ok: false }));
ipcMain.handle('set-unlock-fps', (e, on) => { if (!fromSite(e)) return false; writeJson(configFile(), { ...readJson(configFile()), unlockFps: !!on }); return true; });
ipcMain.handle('relaunch', async (e) => { if (!fromSite(e)) return; await keepRoom(); app.relaunch(); app.quit(); });
/** 🌐 站台: the app moves to the other K ROOM site — saved in config.json, then a restart (everything here is per site: the cookies, the allowed origin).
 *  link: a kroom:// link to handle once the app is up on that site */
function switchSite(origin, link = '') {
  if (STEAM) return; // (the Steam build stays on its site)
  writeJson(configFile(), { ...readJson(configFile()), url: origin });
  const args = process.argv.slice(1).filter((a) => !/^kroom:\/\//i.test(a) && !a.startsWith('--url=')); // (a --url= from a shortcut would win over the choice)
  app.relaunch({ args: link ? [...args, link] : args }); app.quit();
}
/* ---- the device id: the page's own (localStorage ktv.device, src/net/client.ts) was lost whenever its storage was — another site (each has its own),
   a run closed hard before it reached the disk, a reinstall — and the admin panel saw a "new device" each time. In the app it comes from the hardware:
   the motherboard's SMBIOS system UUID (kept in the firmware: it survives reinstalling Windows and changing disks), else the motherboard's serial
   number, else the BIOS serial; only without any of those Windows' MachineGuid, and last a random one kept in config.json. Placeholders makers leave
   ("To be filled by O.E.M.", all-F / all-0 UUIDs …) do not count. Never sent as it is: a one-way hash with K ROOM's own salt, shaped like the ids
   before. Read once per start (about a second, while the app starts); preload.js hands it to every page before its scripts run. ---- */
const JUNK = /^(|0+|f+|none|null|n\/a|na|default string|to be filled by o\.e\.m\.?|not applicable|not specified|system serial number|base board serial number|chassis serial number|serial number|123456789|0123456789|1234567890|[0-9a-f]{8}-?0{4}-?0{4}-?0{4}-?0{12}|0{8}-0{4}-0{4}-0{4}-0{12}|f{8}-f{4}-f{4}-f{4}-f{12}|03000200-0400-0500-0006-000700080009)$/i;
const toId = (src) => { const h = crypto.createHash('sha256').update('kroom-device:' + src).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };
// The hardware read takes 0.5–2 s and the first page waits for it: the id found last time (config.json hwId) is used at once, and the hardware is
// read again in the background — a different answer (another motherboard) is kept for the next start.
let device = '';
const hwCached = (() => { const h = readJson(configFile()).hwId; return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(h || '')) ? String(h) : ''; })();
if (hwCached) device = hwCached;
// A Mac: the IOPlatformUUID (the 硬體 UUID in 系統資訊), else the serial number.
const readHardware = (done) => {
  if (MAC) return void require('child_process').execFile('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 8000 }, (_err, out) => {
    const get = (k) => new RegExp(`"${k}"\\s*=\\s*"([^"]*)"`).exec(String(out || ''))?.[1] || '';
    done(`uuid=${get('IOPlatformUUID')}\nboard=${get('IOPlatformSerialNumber')}`);
  });
  const PS = "$ErrorActionPreference='SilentlyContinue'; 'uuid=' + (Get-CimInstance Win32_ComputerSystemProduct).UUID; 'board=' + (Get-CimInstance Win32_BaseBoard).SerialNumber; 'bios=' + (Get-CimInstance Win32_BIOS).SerialNumber";
  require('child_process').execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS], { windowsHide: true, timeout: 8000 }, (_err, out) => done(out));
};
const deviceRead = new Promise((resolve) => {
  readHardware((out) => {
    const v = {}; for (const l of String(out || '').split(/\r?\n/)) { const m = /^(uuid|board|bios)=(.*)$/.exec(l.trim()); if (m) v[m[1]] = m[2].trim(); }
    const kind = ['uuid', 'board', 'bios'].find((k) => v[k] && !JUNK.test(v[k]) && !/^(.)\1+$/.test(v[k].replace(/-/g, '')));
    let id = '';
    if (kind) id = toId(`${kind}:${v[kind].toLowerCase()}`);
    else if (!MAC) {
      try { const g = /MachineGuid\s+REG_SZ\s+([0-9a-f-]{20,})/i.exec(require('child_process').execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', windowsHide: true, timeout: 3000 }))?.[1]; if (g) id = toId(g.toLowerCase()); } catch { /* no access */ }
    }
    if (id) { if (id !== hwCached) writeJson(configFile(), { ...readJson(configFile()), hwId: id }); }
    else { const c = readJson(configFile()); id = /^[\w-]{8,64}$/.test(String(c.deviceId || '')) ? String(c.deviceId) : crypto.randomUUID(); if (id !== c.deviceId) writeJson(configFile(), { ...c, deviceId: id }); }
    if (!device) device = id; // (a cached id stays for this run: the page already has it)
    resolve(device);
  });
});
const deviceReady = hwCached ? Promise.resolve(hwCached) : deviceRead;
ipcMain.on('device-id', (e) => { e.returnValue = fromSite(e) ? device || null : null; });
/* ---- 🧪 back from the Rust app (its App 版本 switch: desktop-rs/src/engine.rs): it left in config.json a one-time sign-in code its signed-in page
   made a moment ago (2 min, once) and the room it was in. The first page claims the code — the player stays signed in without being asked (it
   came from this computer's own file, not from a link: a kroom://open link still asks) — and the room goes back to the page (preload.js). ---- */
const engineHandoff = (() => {
  const c = readJson(configFile()); if (!c.handoff && !c.rejoin) return { claim: '', rejoin: null };
  const { handoff: h, rejoin: r } = c; delete c.handoff; delete c.rejoin; writeJson(configFile(), c);
  const ok = (v) => typeof v === 'string' && /^[\w-]{20,200}$/.test(v);
  const claim = h && ok(h.code) && ok(h.state) && h.origin === ORIGIN && Date.now() - Number(h.at) < 3 * 60_000 ? `${ORIGIN}/api/auth/app/claim?code=${h.code}&state=${h.state}` : '';
  const rejoin = r && typeof r.rec === 'string' && r.rec.length <= 65536 && Date.now() - Number(r.saved) < 10 * 60_000 ? { rec: r.rec, saved: Number(r.saved) } : null;
  return { claim, rejoin };
})();
ipcMain.on('kept-room', (e) => { e.returnValue = fromSite(e) && engineHandoff.rejoin ? engineHandoff.rejoin : null; engineHandoff.rejoin = null; });
app.on('before-quit', () => { try { session.defaultSession.flushStorageData(); } catch { /* not ready */ } }); // (what the pages stored is on disk before the app goes)
/* ---- 🔊 the Bilibili player's volume: the page cannot reach into Bilibili's frame (another site), and that player has no volume command — the 伴奏音量
   slider did nothing for a Bilibili song and players were sent to set Bilibili's own slider by hand (src/ui/bilivol.ts). The app can: the page says
   the volume (src/music/stage.ts → 'embed-volume'), and every Bilibili frame gets its <video>/<audio> set to it — again every second (the player puts
   its own back) and whenever a frame (re)loads. ---- */
let embedVol = null;
const isBili = (u) => { try { return /(^|\.)bilibili\.com$/.test(new URL(u).hostname); } catch { return false; } };
const volJs = (v) => `(() => { window.__kroomVol = ${v};
  if (!window.__kroomVolT) {
    const media = (root, out) => { for (const m of root.querySelectorAll('video, audio')) out.push(m); for (const e of root.querySelectorAll('*')) if (e.shadowRoot) media(e.shadowRoot, out); return out; };
    let found = [];
    const set = () => { if (!found.length || found.some((m) => !m.isConnected)) found = media(document, []); for (const m of found) if (Math.abs(m.volume - window.__kroomVol) > 0.004) m.volume = window.__kroomVol; };
    window.__kroomVolSet = set; window.__kroomVolT = setInterval(set, 1000);
  }
  window.__kroomVolSet(); return true; })()`;
function applyEmbedVolume() {
  if (!win || embedVol === null) return;
  for (const f of win.webContents.mainFrame.framesInSubtree) if (f !== win.webContents.mainFrame && isBili(f.url)) f.executeJavaScript(volJs(embedVol)).catch(() => {});
}
ipcMain.handle('embed-volume', (e, v) => { if (!fromSite(e)) return false; const n = Number(v); if (!(n >= 0 && n <= 1)) return false; embedVol = n; applyEmbedVolume(); return true; });
/* ---- 🎵 the Bilibili player kept in step with the room: that embed has no command API either, so a Bilibili song ran on its own clock — it was never
   corrected and drifted away from the singers' voices (and from pause / seek / speed). The page drives the <video> in Bilibili's frame like its own
   direct video (src/music/stage.ts): time 4×/s, seek, pause / play, playback rate (kept: the player puts its own back). ---- */
const mediaJs = (op, arg) => `(() => {
  const all = (root, out) => { for (const m of root.querySelectorAll('video, audio')) out.push(m); for (const e of root.querySelectorAll('*')) if (e.shadowRoot) all(e.shadowRoot, out); return out; };
  const own = (x) => /\\/bfs\\/static\\//.test(x.currentSrc || x.src || ''); // (Bilibili's own clips — error.mp4 when a video cannot play here — are not the song)
  let m = window.__kroomMedia; if (!m || !m.isConnected || own(m)) { const l = all(document, []).filter((x) => !own(x)); m = window.__kroomMedia = l.find((x) => x.tagName === 'VIDEO') || l[0] || null; }
  if (!m) return null;
  const op = ${JSON.stringify(op)}, arg = ${JSON.stringify(arg)};
  if (op === 'rate') window.__kroomRate = arg; else if (op === 'seek') m.currentTime = arg; else if (op === 'pause') m.pause(); else if (op === 'play') m.play().catch(() => {});
  if (window.__kroomRate && Math.abs(m.playbackRate - window.__kroomRate) > 0.001) m.playbackRate = window.__kroomRate;
  return { t: m.currentTime, paused: m.paused, ended: m.ended, stall: m.readyState < 3 || m.seeking };
})()`;
ipcMain.handle('embed-media', async (e, op, arg) => {
  if (!fromSite(e) || !win || !['time', 'seek', 'rate', 'pause', 'play'].includes(op)) return null;
  const n = Number(arg); if ((op === 'seek' && !(n >= 0)) || (op === 'rate' && !(n >= 0.25 && n <= 4))) return null;
  const frames = win.webContents.mainFrame.framesInSubtree.filter((f) => f !== win.webContents.mainFrame && isBili(f.url));
  for (const f of frames) {
    const r = await Promise.race([f.executeJavaScript(mediaJs(op, op === 'seek' || op === 'rate' ? n : null)).catch(() => null), new Promise((res) => setTimeout(() => res(null), 1000))]);
    if (r) return r;
  }
  return null;
});
/* ---- 🎼 升降 Key: the room's key (src/music/stage.ts → 'embed-key', in semitones) is put into the YouTube / Bilibili player's frame, which takes the
   video's sound into Web Audio and shifts its pitch (keyshift.js) — the page cannot reach into those frames, only the app can. Answers how late the
   shifted sound is (the page plays ahead by that). The page asks again every few seconds while a key is set (a player that builds its <video>
   late, a new video in the same frame); a frame that (re)loads gets it at once. ---- */
const { keyJs, WORKLET } = require('./keyshift');
// the shifter runs in an AudioWorklet (the audio thread: a busy player page no longer breaks the sound up) — its module is served by the app at
// kroomfx://app/keyshift-worklet.js: the players' content security rules would refuse it from anywhere else, and this scheme bypasses them.
// Only this one file is served (it is the app's own code, nothing a page could change)
const FX_URL = 'kroomfx://app/keyshift-worklet.js';
protocol.registerSchemesAsPrivileged([{ scheme: 'kroomfx', privileges: { standard: true, secure: true, bypassCSP: true, supportFetchAPI: true, corsEnabled: true } }]);
app.whenReady().then(() => protocol.handle('kroomfx', (req) => (req.url === FX_URL
  ? new Response(WORKLET, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' } })
  : new Response('', { status: 404 }))));
let embedKey = 0;
const isYt = (u) => { try { const x = new URL(u); return /(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(x.hostname) && x.pathname.startsWith('/embed/'); } catch { return false; } };
async function applyEmbedKey() {
  if (!win) return null; let out = null;
  for (const f of win.webContents.mainFrame.framesInSubtree) {
    if (f === win.webContents.mainFrame || !(isBili(f.url) || isYt(f.url))) continue;
    const r = await Promise.race([f.executeJavaScript(keyJs(embedKey, FX_URL)).catch(() => null), new Promise((res) => setTimeout(() => res(null), 1000))]);
    if (r && (!out || (r.wired && !out.wired))) out = r;
  }
  return out;
}
ipcMain.handle('embed-key', async (e, n) => { if (!fromSite(e)) return null; const k = Math.round(Number(n)); if (!(k >= -12 && k <= 12)) return null; embedKey = k; return applyEmbedKey(); });
/* ---- 🌙 the YouTube player's quality: in the background nobody watches the TV — the page asks for 'large' (480p; 'tiny' = 144p from older pages); in front 'hd720' (held at 720p) or 'hd1080' (720p–1080p, when the window and the line allow), or 'auto' while it lags
   (src/music/stage.ts applyBgQuality). Only inside YouTube's frame can it be set (its player's setPlaybackQualityRange; the page's own API call
   for it does nothing any more). ---- */
// 'hd1080' = 720p–1080p: pulled up to 1080p first (inside the range YouTube does not climb on its own — measured), then the range opened so it can
// fall back to 720p on a slow line. Pulled up once per video (__kroomQ): asked again every 5 s, a 720p YouTube chose itself is left alone.
const qualityJs = (q) => `(() => { const m = document.getElementById('movie_player'); if (!m || typeof m.setPlaybackQualityRange !== 'function') return null; const q = ${JSON.stringify(q)};
  if (q !== 'hd1080') { m.setPlaybackQualityRange(q, q); m.__kroomQ = q; return q; }
  const k = q + ':' + ((m.getVideoData && m.getVideoData() || {}).video_id || ''); if (m.__kroomQ !== k) { m.setPlaybackQualityRange('hd1080', 'hd1080'); m.__kroomQ = k; }
  m.setPlaybackQualityRange('hd720', 'hd1080'); return q; })()`;
ipcMain.handle('embed-quality', async (e, q) => {
  if (!fromSite(e) || !win || !['tiny', 'small', 'medium', 'large', 'hd720', 'hd1080', 'auto'].includes(q)) return null;
  let out = null;
  for (const f of win.webContents.mainFrame.framesInSubtree) if (f !== win.webContents.mainFrame && isYt(f.url)) out = (await Promise.race([f.executeJavaScript(qualityJs(q)).catch(() => null), new Promise((res) => setTimeout(() => res(null), 1000))])) || out;
  return out;
});
/* ---- ▶ Twitch stuck on its play button: Twitch does not autoplay a player drawn on our 3D TV (「style visibility」), and the page's play() through
   Twitch's API does not load the stream either (the API even says it is playing). Its own ▶ pressed inside its frame does — so while the room plays,
   the page asks (src/music/stage.ts, every 2 s) and the app presses it only when Twitch's <video> is really not playing. ---- */
const isTwitch = (u) => { try { return /(^|\.)twitch\.tv$/.test(new URL(u).hostname); } catch { return false; } };
const twitchKickJs = `(() => {
  const v = document.querySelector('video'); if (v && !v.paused && v.readyState >= 2) return 'playing';
  const b = document.querySelector('button[data-a-target="player-play-pause-button"]') || [...document.querySelectorAll('button')].find((x) => /^play\\b/i.test(x.getAttribute('aria-label') || ''));
  if (!b) return 'no-button';
  if ((v && !v.paused) || b.getAttribute('data-a-player-state') === 'playing') return 'loading'; // (buffering: a press now would pause it)
  b.click(); return 'pressed';
})()`;
ipcMain.handle('embed-play', async (e) => {
  if (!fromSite(e) || !win) return null;
  const out = [];
  for (const f of win.webContents.mainFrame.framesInSubtree) if (f !== win.webContents.mainFrame && isTwitch(f.url) && /^https:\/\/player\.twitch\.tv\//.test(f.url)) out.push(await Promise.race([f.executeJavaScript(twitchKickJs).catch(() => null), new Promise((res) => setTimeout(() => res(null), 1000))]));
  return out.length ? out.join(',') : null;
});
// 🌙 while a song plays (src/main.ts): the screen does not sleep and the screensaver does not start — a listener may not touch the mouse for minutes
let awakeId = -1;
const stayAwake = (on) => { if (on && awakeId < 0) awakeId = powerSaveBlocker.start('prevent-display-sleep'); else if (!on && awakeId >= 0) { powerSaveBlocker.stop(awakeId); awakeId = -1; } else return; if (process.env.KROOM_TEST_LOG) console.log(`AWAKE ${on}`); }; // (tests: logged)
ipcMain.handle('set-awake', (e, on) => { if (!fromSite(e)) return false; stayAwake(!!on); return true; });

/* ---- 🎮 Discord 狀態 (desktop/discord.js): the page (src/ui/discord.ts) says what to show; the app builds the activity itself, so the page can
   never point a button anywhere but this site. Texts come from the admin page (⚙️ 設定 ▸ Discord 狀態), the switches from 畫面設定 ▸ Discord.
   加入方式: 'button' — a 「加入房間」 button anyone can press (the room's invite link; in 👻 隱身模式 / a private room only the site's front page);
   'invite' — Discord's own invites (party + join secret = the room; not in 👻 隱身模式; a private room's head count is left out). Discord refuses both together
   ("secrets cannot currently be sent with buttons"). Cleared when the page goes (navigation, crash, closed window): no room left on the profile. ---- */
const DISCORD_ID = '1569425359034781747'; // (the Discord application 「K ROOM」: its name is the 「正在玩」 line)
const ROOM_RE = /^[\w一-鿿-]{1,20}$/; // (the room names the entry screen allows: src/ui/hud.ts)
let discord = null, joinUrl = '';
/** a Discord invite accepted on this computer: into that room (the page's ?room= link opens 「進入房間」 with the code filled in) */
function discordJoin(secret) {
  if (!ROOM_RE.test(secret)) return;
  const url = `${ORIGIN}/?room=${encodeURIComponent(secret)}`, go = STEAM ? withStore(url) : url;
  if (!win) { joinUrl = go; return; } // (Discord started the app for it: the window opens there)
  if (win.isMinimized()) win.restore(); win.focus(); void win.loadURL(go);
}
const txt = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
function presenceActivity(p) {
  if (!p || typeof p !== 'object') return null;
  const a = { type: 0, assets: { large_image: `${ORIGIN}/icons/icon-512.png`, large_text: 'K ROOM' } };
  const details = txt(p.details, 128), state = txt(p.state, 128), room = typeof p.room === 'string' && ROOM_RE.test(p.room) ? p.room : '';
  if (details.length >= 2) a.details = details;
  if (state.length >= 2) a.state = state;
  const t = Number(p.start); if (Number.isFinite(t) && t > 1e12 && t < Date.now() + 60_000) a.timestamps = { start: Math.floor(t) };
  if (p.join === 'button') {
    const label = txt(p.label, 32);
    if (label) a.buttons = [{ label, url: room && !p.hidden ? `${ORIGIN}/?room=${encodeURIComponent(room)}` : `${ORIGIN}/` }];
  } else if (p.join === 'invite' && room && !p.ghost) {
    const n = Math.max(1, Math.floor(Number(p.people) || 1)), max = Math.max(n, Math.floor(Number(p.max) || 0));
    a.party = { id: crypto.createHash('sha256').update(`${ORIGIN} ${room}`).digest('hex').slice(0, 32), ...(max > 1 && !p.hidden ? { size: [n, max] } : {}) };
    a.secrets = { join: room };
  }
  return a;
}
/** only the main window's own page (not a same-site popup) */
const fromMain = (e) => fromSite(e) && !!win && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame;
ipcMain.handle('set-presence', (e, p) => { if (!fromMain(e) || !discord) return false; discord.set(presenceActivity(p)); return true; });
// the main menu's 🌐 站台 (src/ui/hud.ts; the page shows it to admins only)
ipcMain.handle('get-sites', (e) => (fromSite(e) && !STEAM ? { current: siteOf(ORIGIN) || 'custom', sites: SITES } : null));
ipcMain.handle('set-site', (e, key) => { if (!fromSite(e) || STEAM || !SITES[key] || SITES[key] === ORIGIN) return false; switchSite(SITES[key]); return true; });
function guard(wc) {
  const popup = () => !!win && !win.isDestroyed() && wc !== win.webContents && wc.getType?.() === 'window';
  // 🔐 YouTube 登入小視窗：Google 登入完會轉回 youtube.com（登入狀態寫進 App 的 Cookie，跟遊戲視窗同一個 session），落地之後自己關掉，遊戲那邊看到視窗關了就重試
  wc.on('did-navigate', (_e, url) => {
    if (!popup() || !isYouTube(url)) return;
    let path = ''; try { path = new URL(url).pathname; } catch { /* bad url */ }
    if (!path.startsWith('/signin')) setTimeout(() => { try { const w = BrowserWindow.fromWebContents(wc); if (w && !w.isDestroyed()) w.close(); } catch { /* gone */ } }, 1200);
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isGoogleAuth(url)) return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 680, autoHideMenuBar: true, parent: win || undefined } };
    if (isApp(url)) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
    openOutside(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (isApp(url) || isGoogleAuth(url) || url.startsWith('file:')) return;
    if (popup() && isYouTube(url)) return;   // (登入小視窗：讓它走到 youtube.com，did-navigate 再關)
    e.preventDefault(); openOutside(url);
  });
}

function permissions(ses) {
  // the K ROOM page: microphone, camera (🎤 VTuber 演出的攝影機動作捕捉：頁面只在 VTuber 打開追蹤時才要), fullscreen, pointer lock (mouse look), clipboard writes; embedded players (YouTube, Bilibili…): fullscreen only
  const ok = (perm, url, media) => {
    if (perm === 'fullscreen') return true;
    if (!isApp(url)) return false;
    if (perm === 'media') return true;
    return perm === 'pointerLock' || perm === 'clipboard-sanitized-write' || perm === 'keyboardLock' || perm === 'speaker-selection';
  };
  ses.setPermissionRequestHandler((wc, perm, cb, d) => {
    const yes = ok(perm, d.requestingUrl || wc.getURL(), d.mediaTypes);
    // a Mac also asks the player once (系統設定 → 隱私權與安全性 → 麥克風); turned off there, the page hears nothing and is told no
    if (yes && perm === 'media' && MAC) { const kinds = (d.mediaTypes || []).includes('video') ? ['camera'] : []; if ((d.mediaTypes || []).includes('audio') || !kinds.length) kinds.push('microphone'); return void Promise.all(kinds.map((k) => systemPreferences.askForMediaAccess(k))).then((r) => cb(r.every(Boolean)), () => cb(false)); }
    cb(yes);
  });
  // (the check also decides whether the page may see the microphones' names and ids — without it 使用的麥克風 listed nothing; the origin may come
  //  with a trailing slash, so it is compared as an origin)
  ses.setPermissionCheckHandler((wc, perm, origin, d) => {
    const from = (d && (d.securityOrigin || d.requestingUrl)) || origin;
    return perm === 'media' ? isApp(from) || isApp(origin) : ok(perm, from);
  });
}

const SCROLLBARS = `
::-webkit-scrollbar { width: 8px; height: 8px; background: transparent; }
::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, .16); border-radius: 8px; border: 2px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-thumb:hover { background-color: rgba(255, 255, 255, .32); }
::-webkit-scrollbar-button { display: none; }`;

function createWindow() {
  const st = readJson(stateFile());
  // the place saved last time is only used when it is still on a screen (a monitor unplugged since: the window would open where nobody sees it)
  if (st.x != null && st.y != null && !screen.getAllDisplays().some(({ workArea: a }) => st.x + 120 <= a.x + a.width && st.x + (st.width || 1280) - 120 >= a.x && st.y >= a.y - 8 && st.y + 40 <= a.y + a.height)) { delete st.x; delete st.y; }
  win = new BrowserWindow({
    width: st.width || 1280, height: st.height || 800, x: st.x, y: st.y, minWidth: 640, minHeight: 400,
    backgroundColor: '#07060d', autoHideMenuBar: true, title: 'K ROOM', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  if (st.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('close', () => { const b = win.getNormalBounds(); writeJson(stateFile(), { ...b, maximized: win.isMaximized() }); });
  win.on('closed', () => { win = null; discord?.set(null); });
  // 🎮 a new page (leaving the room, F5, an invite…) or a crashed one: the old room comes off the Discord profile until the new page says what to show
  win.webContents.on('did-start-navigation', (e, _url, inPlace, isMain) => { if ((e.isMainFrame ?? isMain) && !(e.isSameDocument ?? inPlace)) discord?.set(null); });
  win.webContents.on('render-process-gone', () => discord?.set(null));
  // 🪟 minimised / hidden, in front or not: told to the page (preload onWindowState), which draws at most 2 frames a second minimised and 24
  // behind another program — a K ROOM drawing 60+ frames nobody sees took the CPU its own voice needed on a busy PC. Its voice and network go on
  const winState = () => { try { if (win && !win.isDestroyed()) win.webContents.send('win-state', { min: win.isMinimized() || !win.isVisible(), focus: win.isFocused() }); } catch { /* closing */ } };
  for (const ev of ['minimize', 'restore', 'hide', 'show', 'blur', 'focus']) win.on(ev, winState);
  win.webContents.on('did-finish-load', winState);
  // 🥽 VR：換頁（例如排程的演唱會開始）之前在 VR 裡的話，新頁面載好接著回到 VR（頁面自己記得，src/main.ts __kroomVrResume）；不會自己開始 VR
  win.webContents.on('did-finish-load', () => { if (VR_AT_LAUNCH) setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.executeJavaScript('window.__kroomVrResume && window.__kroomVrResume()', true).catch(() => {}); }, 1200); });
  // Windows: the page (WebRTC decoding, Web Audio mixing) and Chromium's service processes (audio, network) one step above normal — on a PC with many programs open,
  // the program in front got the CPU first and K ROOM's voice broke up behind it. Checked again now and then (a new page can get a new process)
  if (process.platform === 'win32') {
    const boost = () => {
      if (!win || win.isDestroyed()) return; const os = require('os'), pids = new Set([win.webContents.getOSProcessId()]);
      // every service process, not only the audio one: the voice's packets go through the network service, and left at normal priority it was
      // starved by a heavy program in front — voices arrived about a second late, with gaps (measured: desktop-rs/tests/bg-voice.mjs, 5 talkers
      // and a song, a program keeping every core busy in front: 0.9–1.5 s of buffer → 40 ms). They are small processes: nothing is taken from the game in front
      for (const m of app.getAppMetrics()) if (m.type === 'Utility') pids.add(m.pid);
      for (const pid of pids) { if (!pid || boosted.has(pid)) continue; try { os.setPriority(pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); boosted.add(pid); } catch { /* not allowed: left as it is */ } }
    };
    const boosted = new Set(); win.webContents.on('did-finish-load', boost); const bt = setInterval(boost, 30_000); win.on('closed', () => clearInterval(bt));
  }

  // (a Mac: ⌘ for Ctrl; ⌥⌘I by i.code — with ⌥ held, i.key is another letter)
  win.webContents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown') return;
    const mod = MAC ? i.meta : i.control;
    if (i.key === 'F11') { e.preventDefault(); win.setFullScreen(!win.isFullScreen()); }
    else if (i.key === 'F5' || (mod && i.key.toLowerCase() === 'r' && (i.shift || MAC))) { e.preventDefault(); win.webContents.reloadIgnoringCache(); }
    else if (i.key === 'F12' || (MAC ? i.meta && i.alt && i.code === 'KeyI' : i.control && i.shift && i.key.toLowerCase() === 'i')) { e.preventDefault(); win.webContents.toggleDevTools(); }
    // Ctrl+Shift+A (⌘⇧A) = admin login through the normal browser (logged in there as an admin → one click there);
    // no address bar: Alt+Home (⌘⇧H) = the game, Alt+← (⌘[; not ⌘←: that is the start of the line while typing) = back
    else if (mod && i.shift && i.key.toLowerCase() === 'a') { e.preventDefault(); handoff('admin'); }
    else if (MAC ? i.meta && i.shift && i.key.toLowerCase() === 'h' : i.alt && i.key === 'Home') { e.preventDefault(); void win.loadURL(ORIGIN + '/'); }
    else if ((MAC ? i.meta && i.code === 'BracketLeft' : i.alt && i.key === 'ArrowLeft') && win.webContents.navigationHistory.canGoBack()) { e.preventDefault(); win.webContents.navigationHistory.goBack(); }
  });
  win.webContents.on('did-navigate', () => stayAwake(false)); // (a new page asks again once its song plays)
  win.webContents.on('did-frame-finish-load', (_e, isMain) => { if (!isMain) { applyEmbedVolume(); if (embedKey) void applyEmbedKey(); } }); // (a player that just (re)loaded gets the volume and the key) // (a Bilibili player that just (re)loaded gets the volume)
  // Electron draws Windows' old grey scrollbars (Chrome on Windows 11 has thin ones): thin dark ones on the K ROOM pages instead
  win.webContents.on('dom-ready', () => { if (isApp(win.webContents.getURL())) void win.webContents.insertCSS(SCROLLBARS); });
  // the server cannot be reached: a small page that retries by itself (instead of Chromium's error page)
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3 /* aborted: a navigation replaced it */ || !isApp(url)) return;
    void win.loadFile(path.join(__dirname, 'offline.html'), { query: { url: START, err: `${desc} (${code})` } });
  });
  // the page crashed (the 3D page ran out of memory, a GPU driver reset…): the window stayed blank until the app was restarted. It is loaded again —
  // back into the same room (the page's rejoin record, sessionStorage, outlives the crash); a page that keeps crashing gets a choice instead
  const crashes = [];
  win.webContents.on('render-process-gone', async (_e, d) => {
    stayAwake(false); // (the page that asked for it is gone)
    if (d.reason === 'clean-exit' || !win) return;
    console.warn('page gone', d.reason, d.exitCode);
    const now = Date.now(); crashes.push(now); while (crashes.length && now - crashes[0] > 120_000) crashes.shift();
    if (crashes.length >= 3) {
      const r = await dialog.showMessageBox(win, { type: 'error', title: 'K ROOM', message: 'K ROOM 一直當掉', detail: `畫面在兩分鐘內當掉了 ${crashes.length} 次（${d.reason}）。可以試試在點歌平板 → 🖥 畫面設定 把畫質調低。`, buttons: ['重新載入', '關閉 App'], defaultId: 0, cancelId: 1, noLink: true });
      if (r.response === 1) { app.quit(); return; }
      crashes.length = 0;
    }
    if (win && !win.isDestroyed()) win.webContents.reload();
  });
  // the page stopped answering: no "K ROOM 沒有回應" dialog (2026-11-14: a venue load / shader compile on a slow computer freezes the page for a while
  // and then recovers; the dialog only scared players). A page that really died is still handled by 'render-process-gone' above.
  void win.loadURL(engineHandoff.claim || joinUrl || START); joinUrl = ''; engineHandoff.claim = '';
  // started by a kroom:// link (the app was not running: 用 App 開啟 on the website): it is handled once the first page is up
  const argv = launchLink ? [launchLink] : process.argv; launchLink = '';
  if (argv.some((a) => /^kroom:\/\//i.test(a))) win.webContents.once('did-finish-load', () => setTimeout(() => deepLink(argv), 300));
}

/* ---- updates: the installed app (KRoom-Setup.exe) checks the GitHub releases (package.json build.publish) at start and every 4 hours, downloads a
   newer version in the background and installs it when the app closes — or right away, if the player says so. The zip version does not update.
   A Mac: the same, from latest-mac.yml (the zip) — the app is signed with the Developer ID and notarized. A build without it (release:mac:adhoc,
   package.json macAdhoc) cannot install its own update: a newer version is offered as a download instead, once per version. ---- */
/** before an update restart: the page's rejoin record (sessionStorage, gone after a restart) is kept in localStorage; preload.js puts it back */
async function keepRoom() {
  if (!win || !isApp(win.webContents.getURL())) return;
  try { await win.webContents.executeJavaScript(`try { const r = sessionStorage.getItem('ktv.rejoin'); if (r) localStorage.setItem('ktv.rejoin.update', JSON.stringify({ rec: r, saved: Date.now() })); } catch {} true`); } catch { /* the page is gone */ }
  session.defaultSession.flushStorageData(); // (written to disk now: the installer closes the app right after)
  await new Promise((r) => setTimeout(r, 300));
}
function updates() {
  if (STEAM) return; // Steam delivers the updates (depots): no GitHub check, no download, no restart prompt
  if (!app.isPackaged || process.env.KROOM_NO_UPDATE) return;
  autoUpdater.autoDownload = true; autoUpdater.autoInstallOnAppQuit = true;
  // betas (1.0.4-beta.1) are GitHub pre-releases: a normal install only ever takes the newest normal release (GitHub's releases/latest); a beta
  // install also takes newer betas (it looks for beta.yml, finds none and uses the release's latest.yml). No channel is set: that would break it
  // 🧪 an admin can switch this install to betas too (the tablet's App 測試版: config.json betaUpdates)
  autoUpdater.allowPrerelease = app.getVersion().includes('-') || !!readJson(configFile()).betaUpdates;
  autoUpdater.on('error', (e) => console.warn('update', e?.message || e)); // (offline, GitHub busy, the zip version…: try again next time)
  if (MAC && require('./package.json').macAdhoc) {
    autoUpdater.autoDownload = false; autoUpdater.autoInstallOnAppQuit = false;
    const told = new Set();
    autoUpdater.on('update-available', async (info) => {
      if (told.has(info.version)) return; told.add(info.version);
      const r = await dialog.showMessageBox(win || undefined, { type: 'info', title: 'K ROOM', message: `K ROOM ${info.version} 可以下載了`, detail: '下載新的 KRoom-mac.dmg，打開後把 K ROOM 拖到「應用程式」取代舊的。', buttons: ['下載', '稍後'], defaultId: 0, cancelId: 1 });
      if (r.response === 0) openOutside(`https://github.com/AllForWife/kroomapp/releases/tag/v${info.version}`);
    });
  }
  autoUpdater.on('update-downloaded', async (info) => {
    const r = await dialog.showMessageBox(win || undefined, { type: 'info', title: 'K ROOM', message: `新版本 ${info.version} 已經下載好了`, detail: '現在重新啟動就會更新；選「稍後」的話，下次關閉 App 時自動更新。', buttons: ['現在重新啟動', '稍後'], defaultId: 0, cancelId: 1 });
    if (r.response === 0) { await keepRoom(); autoUpdater.quitAndInstall(true, true); } // (silent install, then the new version starts by itself)
  });
  // the Rust app's releases (vX.Y.Z-rust.N pre-releases, no latest.yml) share this repo: with betas on, the GitHub provider would take the newest
  // release of all — a Rust one — and find no latest.yml there. So a beta install is pointed at the newest Electron release that has one (a normal
  // install only ever looks at releases/latest, a normal release: unaffected)
  const feed = MAC ? 'latest-mac.yml' : 'latest.yml';
  checkNow = async () => {
    if (autoUpdater.allowPrerelease) {
      const url = await newestRelease(feed, (t) => !/-rust\./.test(t));
      if (url) autoUpdater.setFeedURL({ provider: 'generic', url: url.slice(0, url.lastIndexOf('/')) });
    } else autoUpdater.setFeedURL({ provider: 'github', owner: 'AllForWife', repo: 'kroomapp' });
    void autoUpdater.checkForUpdates().catch(() => {});
  };
  checkNow(); setInterval(checkNow, 4 * 3600_000);
}
let checkNow = () => {};

app.on('web-contents-created', (_e, wc) => guard(wc));
app.whenReady().then(async () => {
  if (!firstInstance) return;
  await Promise.race([deviceReady, new Promise((r) => setTimeout(r, 9000))]); // (the device id is read while Electron starts; the first page needs it)
  // Windows: no menu bar. A Mac always has one, and without it ⌘C ⌘V ⌘Q ⌘H ⌘W do nothing
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { label: '顯示', submenu: [{ role: 'togglefullscreen', label: '全螢幕' }] }, { role: 'windowMenu' }]) : null);
  permissions(session.defaultSession);
  // 🎮 Discord: started before the window, so an invite that made Discord start the app is not missed (discordJoin keeps it for the window)
  if (DISCORD_ID) {
    const scheme = `discord-${DISCORD_ID}`; // (how Discord starts the app for an accepted invite)
    if (app.isPackaged) app.setAsDefaultProtocolClient(scheme); else app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(process.argv[1] || '.')]);
    discord = require('./discord').create(DISCORD_ID, discordJoin);
  }
  createWindow();
  updates();
});
app.on('window-all-closed', () => app.quit());
