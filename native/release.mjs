// The checks of .github/workflows/release-native.yml, release-native-assets.yml, build-native-mac.yml and sign-native-mac.yml. Run in the repository's root.
//   electron <out>                  the update files of the newest Electron release → <out>: they come along with every release
//   target [again]                  the draft that native/release.json and native/release-mac.json are for, as lines for $GITHUB_ENV; its version is
//                                   free. again: it may be public already (DRAFT=0), when a run is repeated that broke after publishing
//   tag                             a commit of its own for this release, and the tag $TAG on it → its sha. Refuses when installed apps would not find the release
//   untag                           takes the tag away again, if the release is still a draft
//   take <release> <name> <out> [sha256]   a file of a release (its id), also of a draft; with a sha256 it has to be that very file
//   setup <setup.exe>               the setup program is the one named in native/release.json
//   latest <setup.exe> <out>        its .sig is good for the key installed apps have → <out>, the Windows half of latest.json
//   latest-both <that> <tar.gz> <latest-native-mac.json> <out>   the same with the Mac app → <out> (latest.json). The same files give the same text
//   assets                          native/assets-manifest.json is one that apps of version $V accept, and its seq is the highest one ever
//   objects                         every package it names can be downloaded and holds exactly the files it says
//   assets-json <out>               native/assets-manifest.json.sig is good → <out> (assets.json)
//   contents                        the release holds exactly the files it should, Windows and Mac, and they are the ones in native/release.json and out/
//   replace <assets.json>           takes the place of assets.json in the release $ID
//   (a version X.Y.Z is a production release, for everybody; X.Y.Z-rust.N is a test version. Each has branches of its own: release-native.yml)
//   public <latest.json> <assets.json> <latest-native-mac.json>   what installed apps find now. Exit 3: clearly wrong; a question GitHub did not answer is only a warning
//   public-assets <assets.json>     the same for an asset-only update (never exit 3: there is nothing to take back)
//   mac-target check|draft          the release the Mac app goes into, as lines for $GITHUB_ENV
//   latest-mac <dmg> <tar.gz> <out>   their .sig are good, and the app runs on every Mac it is for → <out> (latest-native-mac.json)
// $TAG and $ID: the release; $V: its version; $DRAFT=1: it is not public yet; $GH_TOKEN.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';
import { inArchive, wrongIn } from './mac.mjs';

const [cmd, ...args] = process.argv.slice(2), { GH_TOKEN, TAG, ID, V, DRAFT, GITHUB_REPOSITORY: REPO } = process.env;
const API = `${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/${REPO}`, DOWNLOAD = `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${REPO}/releases/download`;
// (packages of older releases keep the address of the time before the repository moved. GitHub forwards it, and "objects" loads every one of them and compares it)
const HOMES = [DOWNLOAD, 'https://github.com/AllForWife/kroomapp/releases/download'], home = (url) => HOMES.find((h) => String(url).startsWith(`${h}/`));
const MANIFEST = 'native/assets-manifest.json', PAUSE = Number(process.env.TEST_PAUSE ?? 30_000); // ($TEST_PAUSE: the tests do not wait)
const die = (m) => { console.error(`::error::${m}`); process.exit(1); };
const sha256 = (b) => createHash('sha256').update(b).digest('hex'), sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- GitHub ----
/** { status, body }; status 0: no answer. Asked again when GitHub is busy. signed: with the token of the workflow */
async function ask(url, { signed = true, tries = 5, ...opts } = {}) {
  let r;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(Math.min(PAUSE, 2000 * 2 ** i));
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(300_000), headers: { 'user-agent': 'kroom-desktop', ...(signed ? { authorization: `Bearer ${GH_TOKEN}` } : {}), ...opts.headers } });
      r = { status: res.status, length: Number(res.headers.get('content-length')), body: Buffer.from(await res.arrayBuffer()) };
      if (r.status < 400 || ![403, 429].includes(r.status) && r.status < 500) return r;
    } catch (e) { r = { status: 0, body: Buffer.from(String(e)) }; }
  }
  return r;
}
async function api(path, opts) {
  const r = await ask(path.startsWith('http') ? path : `${API}${path}`, opts);
  if (r.status < 200 || r.status > 299) die(`GitHub: ${opts?.method ?? 'GET'} ${path}: ${r.status} ${r.body.toString('utf8', 0, 300)}`);
  return r.body.length ? JSON.parse(r.body) : null;
}
async function all(path) {
  const out = [];
  for (let page = 1; ; page++) { const l = await api(`${path}?per_page=100&page=${page}`); out.push(...l); if (l.length < 100) return out; }
}
const asset = async (a) => { const r = await ask(`${API}/releases/assets/${a.id}`, { headers: { accept: 'application/octet-stream' } }); if (r.status !== 200) die(`${a.name}: ${r.status}`); return r.body; };

// ---- signatures ----
/** minisign, prehashed: algorithm "ED", key id, then Ed25519 over the file's BLAKE2b-512; the trusted comment is signed together with that. → that comment */
function signedBy(data, signature) {
  const text = (b64) => Buffer.from(b64, 'base64').toString('utf8').split('\n');
  const pub = Buffer.from(text(JSON.parse(readFileSync('rust/tauri.conf.json', 'utf8')).plugins.updater.pubkey)[1], 'base64');
  const [, line = '', trusted = '', global = ''] = text(signature), sig = Buffer.from(line, 'base64'), comment = trusted.replace(/^trusted comment: /, '').replace(/\r$/, '');
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub.subarray(10)]), format: 'der', type: 'spki' });
  if (sig.subarray(0, 2).toString() !== 'ED' || !sig.subarray(2, 10).equals(pub.subarray(2, 10))) die('signed with another key than the one in rust/tauri.conf.json: installed apps would refuse it');
  if (!verify(null, createHash('blake2b512').update(data).digest(), key, sig.subarray(10))) die('the signature does not fit the file');
  if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment)]), key, Buffer.from(global, 'base64'))) die('the signature\'s comment is not signed');
  return comment;
}

// ---- the release ----
const VERSION = /^\d+\.\d+\.\d+(-rust\.\d+)?$/, production = (v) => !v.includes('-');
/** Two locks, not one: the number in the commit and the branch it was pushed to have to say the same. Neither a wrong branch nor a forgotten "-rust.N" is enough */
function rightBranch(version) {
  const ref = process.env.GITHUB_REF_NAME ?? '', own = /^native-production(-check)?$/.test(ref);
  if (own !== production(version)) die(`${version} is a ${production(version) ? 'production' : 'test'} version and does not go out from the branch ${ref}: ${production(version) ? 'native-production(-check)' : 'native-check, native-publish'}`);
}
/** An Electron release that becomes the "latest" one takes latest.json away from every installed Rust app. release.yml has to know that before the first
 *  production release is out: the same words are in it (desktop/.github/workflows/release.yml in the main project) */
function electronKnows() {
  const f = '.github/workflows/release.yml', text = existsSync(f) ? readFileSync(f, 'utf8') : '';
  if (!text.includes('KEEP_RUST_LATEST') || !text.includes('--latest=false')) die(`${f} here would make the next Electron release the latest one and cut the Rust apps off from their updates: bring the new one from desktop/.github/workflows first`);
}
/** The Rust apps up to 2.0.0-rust.7 take the FIRST release of GitHub's list with a latest.json, whatever its version. That list is not in the order of
 *  publishing. As all releases until December 2026 show: by the day (UTC) of the tagged commit; on the same day by version, and there "rust.9" comes before
 *  "rust.10" (compared as text). So releases tagged on the same old commit of main would stay behind the older one for ever.
 *  → does a come before b? */
function listedBefore(a, b) {
  const key = (r) => { const [, v, pre] = /^v?([\d.]+)(?:-(.+))?$/.exec(r.tag_name) ?? die(`odd version ${r.tag_name}`); return [String(r.created_at).slice(0, 10), ...v.split('.').map((n) => n.padStart(9, '0')), pre ? '0' : '1', pre ?? '']; };
  const x = key(a), y = key(b), i = x.findIndex((k, n) => k !== y[n]); return i >= 0 && x[i] > y[i];
}
/** what would hide a release made at that time */
const hiding = (every, tag, date) => every.filter((r) => !r.draft && r.tag_name !== tag && r.assets.some((a) => a.name === 'latest.json') && !listedBefore({ tag_name: tag, created_at: date }, r)).map((r) => r.tag_name);
const hidden = (tag, by) => `older Rust apps would go on finding ${by.join(', ')} and not ${tag}: GitHub lists those first when both are from the same day. Publish it tomorrow (UTC), or take a number that comes later as text`;
/** The commit has the files of main and only a new date. (Not the commit of this branch: it brings workflow files, and the token of a run may not put a tag on
 *  such a commit.) A tag that is made with this token starts no workflow */
async function tag() {
  const { default_branch: main } = await api(''), { object: { sha: parent } } = await api(`/git/ref/heads/${main}`), { tree } = await api(`/git/commits/${parent}`);
  const made = await api('/git/commits', { method: 'POST', body: JSON.stringify({ message: `K ROOM ${V}`, tree: tree.sha, parents: [parent] }) });
  const by = hiding(await all('/releases'), TAG, made.committer.date); if (by.length) die(hidden(TAG, by));
  const r = await ask(`${API}/git/refs`, { method: 'POST', body: JSON.stringify({ ref: `refs/tags/${TAG}`, sha: made.sha }) });
  // (asked twice, because the first answer got lost: then it is there, on this commit. Or a run ended right after it, and nothing was published: then the tag
  // moves here, as the day of its commit counts)
  const at = async () => (await api(`/git/ref/tags/${TAG}`)).object?.sha === made.sha;
  if (r.status !== 201 && !(await at()) && unseen(await api(`/releases/${ID}`)) && (await ownTag(TAG, V))) await api(`/git/refs/tags/${TAG}`, { method: 'PATCH', body: JSON.stringify({ sha: made.sha, force: true }) });
  if (r.status !== 201 && !(await at())) die(`the tag ${TAG} could not be made: ${r.status} ${r.body.toString('utf8', 0, 300)}`);
  console.log(made.sha);
}
/** "tag" made it: the message is the one from there, and it is on the files of main as they are or were */
async function ownTag(tag, version) {
  const { object } = await api(`/git/ref/tags/${tag}`); if (object?.type !== 'commit') return false;
  return (await api(`/git/commits/${object.sha}`)).message === `K ROOM ${version}`;
}
async function untag() {
  if (!(await api(`/releases/${ID}`)).draft) return console.log(`${TAG} is public: the tag stays`);
  await api(`/git/refs/tags/${TAG}`, { method: 'DELETE' }); console.log(`the tag ${TAG} is gone again`);
}
/** the runs of release-native.yml from a branch, newest first */
const runs = async (branch) => (await api(`/actions/runs?branch=${branch}&per_page=100`)).workflow_runs.filter((r) => String(r.path).startsWith('.github/workflows/release-native.yml') && r.head_branch === branch);
/** Everybody gets it, and an app that has a version never takes the same number again: what was public once, even for minutes, needs a new one */
async function onlyOnce(rel, version) {
  const again = `${version} was public before and was taken back: some players have it already. Use the next number`;
  if (!unseen(rel)) die(again);
  // (the draft may have been deleted and made again since: the runs remember)
  for (const r of await runs('native-production')) {
    if (r.head_commit?.message?.split('\n')[0] !== `K ROOM ${version}`) continue;
    const { jobs } = await api(`/actions/runs/${r.id}/jobs?filter=all&per_page=100`);
    if (jobs.some((j) => j.steps?.some((s) => s.name === 'Publish' && s.conclusion === 'success'))) die(again);
  }
}
/** A production release needs a rehearsal that went well, for this version and made from the same source */
async function rehearsed({ version, source }) {
  if (!/^[0-9a-f]{64}$/.test(source ?? '')) die('native/release.json does not say which source this was made from');
  for (const r of (await runs('native-production-check')).filter((x) => x.conclusion === 'success')) {
    const c = await api(`/contents/native/release.json?ref=${r.head_sha}`), then = JSON.parse(Buffer.from(c.content, 'base64'));
    if (then.version === version && then.source === source) return console.error(`rehearsed: ${r.html_url}`);
  }
  die(`no successful rehearsal of ${version} from the same source: push it to native-production-check first`);
}
async function target(again) {
  const [win, mac] = ['release', 'release-mac'].map((n) => JSON.parse(readFileSync(`native/${n}.json`, 'utf8')).version), tag = `v${win}`;
  if (!VERSION.test(win)) die(`native/release.json: odd version ${win}`);
  rightBranch(win); if (production(win)) electronKnows();
  if (mac !== win) die(`the commit names Windows ${win} and Mac ${mac}: a release holds one version`);
  const every = await all('/releases'), mine = every.filter((r) => r.tag_name === tag), there = await tagThere(tag), left = there && mine.length === 1 && unseen(mine[0]) && (await ownTag(tag, win)), out = there && !left, from = every.filter((r) => r.draft && r.tag_name === `native-mac-${tag}`);
  if (left) console.error(`the tag ${tag} is there, but the release was never public: a run ended between the two. "tag" puts it on a new commit`);
  if (there && !left && mine.length === 1 && unseen(mine[0])) die(`the tag ${tag} is there, but the release was never public and the tag is not from here: somebody pushed it. Look at it, and delete it by hand if nothing needs it`);
  if (out && !(again === 'again' && mine.length === 1 && !mine[0].draft && mine[0].prerelease === !production(win))) die(`the tag ${tag} exists already: that version is out (or was). Use the next number`);
  if (!out && (mine.length !== 1 || !mine[0].draft)) die(`there must be exactly one draft release ${tag}`);
  // (older than what is out: nobody would ever be offered it)
  const ahead = every.find((r) => !r.draft && r.assets.some((a) => a.name === 'assets.json') && newer(r.tag_name, tag));
  if (!out && ahead) die(`${ahead.tag_name} is out and newer than ${tag}`);
  const publishes = /^native-(publish|production)$/.test(process.env.GITHUB_REF_NAME ?? ''), by = out ? [] : hiding(every, tag, new Date().toISOString());
  if (by.length) { if (publishes) die(hidden(tag, by)); console.error(`::warning::if it were published today: ${hidden(tag, by)}`); }
  if (!out && production(win)) { await onlyOnce(mine[0], win); if (publishes) await rehearsed(JSON.parse(readFileSync('native/release.json', 'utf8'))); }
  // (it is out already: the draft with the archive may be gone)
  if (from.length > 1 || (!out && !from.length)) die(`there must be exactly one draft native-mac-${tag}`);
  console.log(`V=${win}\nTAG=${tag}\nID=${mine[0].id}\nDRAFT=${out ? 0 : 1}\nFROM=${from[0]?.id ?? ''}`);
}
async function tagThere(tag) {
  const r = await ask(`${API}/git/ref/tags/${tag}`);
  if (r.status !== 200 && r.status !== 404) die(`GitHub did not say whether the tag ${tag} exists: ${r.status || r.body}`);
  return r.status === 200;
}
async function take(id, name, out, ...sha) {
  if (sha.length && !/^[0-9a-f]{64}$/.test(sha[0])) die(`${name}: no sha256 to compare with`);
  const a = (await all(`/releases/${id}/assets`)).find((x) => x.name === name && x.state === 'uploaded');
  if (!a) die(`the release ${id} has no ${name}`);
  const b = await asset(a);
  if (sha.length && sha256(b) !== sha[0]) die(`${name}: sha256 ${sha256(b)}, this run made ${sha[0]}`);
  writeFileSync(out, b);
}

// ---- the setup program ----
function setup(file) {
  const cfg = JSON.parse(readFileSync('native/release.json', 'utf8'));
  if (!VERSION.test(cfg.version)) die(`native/release.json: odd version ${cfg.version}`);
  if (!/^[0-9a-f]{64}$/.test(cfg.sha256)) die('native/release.json: sha256 is not 64 lower-case hex digits');
  const exe = readFileSync(file), sha = sha256(exe);
  if (exe.length !== cfg.size) die(`${file}: ${exe.length} bytes, the commit says ${cfg.size}`);
  if (sha !== cfg.sha256) die(`${file}: sha256 ${sha}, the commit says ${cfg.sha256}`);
  if (exe.subarray(0, 2).toString('latin1') !== 'MZ') die(`${file} is not a Windows program`);
  // ProductVersion in the setup program's version block (UTF-16). An older setup program under a newer number would be installed again and again
  if (!exe.includes(Buffer.from(`${cfg.version}\0`, 'utf16le'))) die(`${file} does not name version ${cfg.version} in its version block`);
  console.log(`setup program ok: ${cfg.version}, ${exe.length} bytes, ${sha}`);
  return { exe, version: cfg.version };
}
const SETUP = 'KRoom-rust-Setup.exe', WINDOWS = 'windows-x86_64';
const signedFor = (name, data, signature, version) => { const comment = signedBy(data, signature); if (!comment.split('\t').includes(`version:${version}`)) die(`${name}: signed for another version: ${comment}`); };
const list = (version, date, platforms) => JSON.stringify({ version, notes: `K ROOM ${version}`, pub_date: date, platforms }, null, 2);
const at = (name, version, signature) => ({ signature, url: `${DOWNLOAD}/v${version}/${name}` });
function latest(file, out) {
  const { exe, version } = setup(file), signature = readFileSync(`${file}.sig`, 'utf8').trim();
  signedFor(SETUP, exe, signature, version);
  writeFileSync(out, list(version, new Date().toISOString(), { [WINDOWS]: at(SETUP, version, signature) }));
  console.log(readFileSync(out, 'utf8'));
}

// ---- the Mac app ----
// Two lists. latest.json is read by the older Mac apps (up to 2.0.0-rust.7, built with Tauri, for macOS 12 and later, Apple chips and Intel): they take
// "darwin-aarch64" or "darwin-x86_64" and put what is in that archive in their own place, without looking whether it can start. So an entry for the
// Mac is only written, and only accepted, after macUpdate() has looked into the archive itself.
// latest-native-mac.json is read by this app: the first ones take the disk image, later ones the archive.
const MAC_DMG = 'KRoom-native-mac.dmg', MAC_UPDATE = 'KRoom-native-mac.app.tar.gz', MAC_LIST = 'latest-native-mac.json';
const MAC_SYSTEM = 'darwin-aarch64-native', MAC_ALL = 'darwin-universal-native', MAC_OLDER = ['darwin-aarch64', 'darwin-x86_64'];
function macSigned(dmg, signature, version) {
  if (dmg.length < 1 << 20 || dmg.subarray(-512, -508).toString('latin1') !== 'koly') die(`${MAC_DMG} is not a disk image`);
  signedFor(MAC_DMG, dmg, signature, version);
}
/** the archive is signed for this version and holds the app, signed and stapled, for both kinds of Mac and for macOS 12.0 */
function macUpdate(gz, signature, version) {
  signedFor(MAC_UPDATE, gz, signature, version);
  let wrong; try { wrong = wrongIn(inArchive(gz), version, true); } catch (e) { wrong = [e.message]; }
  if (wrong.length) die(`${MAC_UPDATE}: installed apps must not get this. ${wrong.join('; ')}`);
}
/** a list with exactly these entries, each for this version and its file → { system: signature } */
function entries(name, text, version, want) {
  const l = JSON.parse(text), has = Object.keys(l.platforms ?? {}).sort().join();
  if (l.version !== version || has !== Object.keys(want).sort().join()) die(`${name} is not for ${version} and ${Object.keys(want).join(', ')}: it is for ${l.version} and ${has}`);
  for (const [system, file] of Object.entries(want)) if (l.platforms[system].url !== at(file, version).url || !l.platforms[system].signature) die(`${name} is not for ${version}: ${system} is ${l.platforms[system].url}`);
  return Object.fromEntries(Object.keys(want).map((k) => [k, l.platforms[k].signature]));
}
const IN_LATEST = { [WINDOWS]: SETUP, ...Object.fromEntries(MAC_OLDER.map((s) => [s, MAC_UPDATE])) }, IN_MAC = { [MAC_SYSTEM]: MAC_DMG, [MAC_ALL]: MAC_UPDATE };
/** what is in the two lists fits the three programs */
function lists(latestText, macText, exe, dmg, gz, version) {
  const all = entries('latest.json', latestText, version, IN_LATEST), mac = entries(MAC_LIST, macText, version, IN_MAC);
  signedFor(SETUP, exe, all[WINDOWS], version);
  macSigned(dmg, mac[MAC_SYSTEM], version);
  for (const sig of new Set([mac[MAC_ALL], ...MAC_OLDER.map((s) => all[s])])) macUpdate(gz, sig, version);
}
function latestMac(dmg, gz, out) {
  const [image, update] = [dmg, gz].map((f) => readFileSync(`${f}.sig`, 'utf8').trim());
  macSigned(readFileSync(dmg), image, V); macUpdate(readFileSync(gz), update, V);
  writeFileSync(out, list(V, new Date().toISOString(), { [MAC_SYSTEM]: at(MAC_DMG, V, image), [MAC_ALL]: at(MAC_UPDATE, V, update) }));
  console.log(readFileSync(out, 'utf8'));
}
/** (the day comes from the Windows half: a run that is repeated has to write the very same file) */
function latestBoth(windows, gz, mac, out) {
  const half = readFileSync(windows, 'utf8'), signature = entries(MAC_LIST, readFileSync(mac, 'utf8'), V, IN_MAC)[MAC_ALL], exe = entries('the Windows half of latest.json', half, V, { [WINDOWS]: SETUP })[WINDOWS];
  macUpdate(readFileSync(gz), signature, V);
  writeFileSync(out, list(V, JSON.parse(half).pub_date, { [WINDOWS]: at(SETUP, V, exe), ...Object.fromEntries(MAC_OLDER.map((s) => [s, at(MAC_UPDATE, V, signature)])) }));
  console.log(readFileSync(out, 'utf8'));
}
async function macTarget(mode) {
  const { version, sha256: sha } = JSON.parse(readFileSync('native/release-mac.json', 'utf8')), tag = `v${version}`, lines = [`V=${version}`, `TAG=${tag}`, `MODE=${mode}`];
  if (!VERSION.test(version)) die(`native/release-mac.json: odd version ${version}`);
  if (mode === 'draft') rightBranch(version);
  if (!['check', 'draft'].includes(mode)) die(`mac-target: ${mode}?`);
  const every = await all('/releases'), from = every.filter((r) => r.draft && r.tag_name === `native-mac-${tag}`), archive = from.length === 1 && from[0].assets.find((a) => a.name === `KRoom-native-mac-unsigned-${sha}.zip` && a.state === 'uploaded');
  if (!archive) die(`there must be exactly one draft native-mac-${tag}, with the archive ${sha} in it`);
  lines.push(`FROM=${from[0].id}`, `ARCHIVE=${archive.id}`);
  if (mode === 'draft') {
    const to = every.filter((r) => r.tag_name === tag && r.draft);
    if (to.length !== 1) die(`there must be exactly one draft ${tag}`);
    lines.push(`ID=${to[0].id}`);
  }
  console.log(lines.join('\n'));
}

// ---- the assets ----
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$|clock\$) *(\..*)?$/i;
const goodPath = (p) => typeof p === 'string' && p.length <= 200 && p.split('/').every((s) => /^[A-Za-z0-9 ._()+-]+$/.test(s) && !/^[. ]|[. ]$/.test(s) && !RESERVED.test(s));
const own = (o) => o.urls[0].startsWith(`${home(o.urls[0])}/${TAG}/`);
/** what the program refuses is refused here first */
function manifest(text = readFileSync(MANIFEST, 'utf8')) {
  const m = JSON.parse(text), hex = (s) => /^[0-9a-f]{64}$/.test(s), size = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1 << 30, seen = new Set();
  const once = (k) => (seen.has(k) ? false : seen.add(k));
  if (m.format !== 1 || !Number.isSafeInteger(m.seq) || m.seq < 1 || !m.objects?.length) die(`${MANIFEST}: format, seq or objects`);
  for (const o of m.objects) {
    if (!/^[A-Za-z0-9._-]+$/.test(o.id) || !once(`id ${o.id}`) || !['core', 'venues', 'sound', 'facetrack'].includes(o.group) || !hex(o.sha256) || !size(o.size) || !o.size || !o.files?.length) die(`${MANIFEST}: ${o.id}`);
    if (o.urls?.length !== 1 || !new RegExp(`^/v[0-9a-z.-]+/${o.sha256}\\.zip$`).test(o.urls[0].slice(home(o.urls[0])?.length ?? 0))) die(`${MANIFEST}: ${o.id}: not an address of this repository's releases`);
    for (const f of o.files) if (!goodPath(f.path) || !once(f.path.toLowerCase()) || !hex(f.sha256) || !size(f.size)) die(`${MANIFEST}: ${o.id}: ${f.path}`);
  }
  return m;
}
const order = (v) => { const [, a, b, c, n] = /^v?(\d+)\.(\d+)\.(\d+)(?:-[a-z]+\.(\d+))?$/.exec(v) ?? die(`odd version ${v}`); return [a, b, c, n ?? 1e9].map(Number); };
const newer = (a, b) => { const x = order(a), y = order(b), i = x.findIndex((n, k) => n !== y[k]); return i >= 0 && x[i] > y[i]; };

/** Surely never public (as far as the release tells): "publish" gives a release its longer name in the same moment, and the tag. A release that was taken back keeps that name */
const unseen = (rel) => rel.draft && rel.name === `K ROOM ${rel.tag_name}` && !rel.published_at;
const neverOut = async (rel) => unseen(rel) && !(await tagThere(rel.tag_name));

async function assets() {
  const text = readFileSync(MANIFEST, 'utf8'), m = manifest(text);
  if (m.app !== V) die(`${MANIFEST} is for ${m.app}, this release is ${V}: apps would refuse it`);
  let top = 0, live = null;
  for (const rel of await all('/releases')) {
    // (a stopped "replace" leaves the new file under its other name)
    const a = rel.assets.find((x) => x.name === 'assets.json') ?? (String(rel.id) === ID && rel.assets.find((x) => x.name === 'assets.json.new'));
    if (!a) continue;
    const file = JSON.parse(await asset(a)); signedBy(Buffer.from(file.manifest), file.sig);
    const { seq } = JSON.parse(file.manifest);
    if (String(rel.id) === ID) { live = file.manifest; if (DRAFT !== '1' && live !== text) top = Math.max(top, seq); continue; }
    // (a release that was taken back counts too: somebody has seen it. A draft that never was public does not: nobody has)
    if (await neverOut(rel)) { console.log(`seq ${seq} of the draft ${rel.tag_name} does not count: it was never public`); continue; }
    top = Math.max(top, seq);
    // Who updates the program comes from the older version's seq: that one must stay below the newest version's
    if (DRAFT !== '1' && !rel.draft && newer(rel.tag_name, TAG)) die(`${rel.tag_name} is out: new assets go there, not into ${TAG}`);
  }
  if (DRAFT !== '1' && live === null) die(`${TAG} has no assets.json: an asset-only update is for a release that was made with one`);
  if (m.seq <= top) die(`seq ${m.seq}, but ${top} was used already: apps that have seen it refuse a lower one. Make the manifest again with seq ${top + 1}`);
  console.log(live === text && DRAFT !== '1' ? `seq ${m.seq} is live already` : `assets ok: ${m.objects.length} packages, ${m.objects.filter(own).length} of them new in ${TAG}, seq ${m.seq} (highest before: ${top})`);
}

/** the files of a zip → Map(name → Buffer) */
function unzip(b) {
  const out = new Map(), end = b.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0) throw new Error('not a zip');
  for (let i = 0, p = b.readUInt32LE(end + 16); i < b.readUInt16LE(end + 10); i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged zip');
    const len = b.readUInt16LE(p + 28), at = b.readUInt32LE(p + 42), name = b.toString('utf8', p + 46, p + 46 + len), from = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
    if (b.readUInt16LE(p + 10) !== 8 || out.has(name) || b.toString('utf8', at + 30, at + 30 + len) !== name) throw new Error(`${name}: not a plain package`);
    const data = inflateRawSync(b.subarray(from, from + b.readUInt32LE(p + 20)));
    if (crc32(data) !== b.readUInt32LE(p + 16)) throw new Error(`${name}: checksum`);
    out.set(name, data); p += 46 + len + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return out;
}
async function objects() {
  const m = manifest(), draft = DRAFT === '1' ? new Map((await all(`/releases/${ID}/assets`)).map((a) => [a.name, a])) : null;
  let bytes = 0;
  for (const o of m.objects) {
    let b;
    if (draft && own(o)) { const a = draft.get(`${o.sha256}.zip`); if (!a) die(`${o.id}: ${o.sha256}.zip is not in the draft: upload it first`); b = await asset(a); }
    // the rest exactly as a player gets it. (A release that is deleted or hidden again takes its packages along)
    else { const r = await ask(o.urls[0], { signed: false }); if (r.status !== 200) die(`${o.id}: ${o.urls[0]}: ${r.status || r.body}`); b = r.body; }
    if (b.length !== o.size || sha256(b) !== o.sha256) die(`${o.id}: ${b.length} bytes, sha256 ${sha256(b)}: not the package the manifest names`);
    let files; try { files = unzip(b); } catch (e) { die(`${o.id}: ${e.message}`); }
    if (files.size !== o.files.length) die(`${o.id}: ${files.size} files, the manifest says ${o.files.length}`);
    for (const f of o.files) { const d = files.get(f.path); if (!d || d.length !== f.size || sha256(d) !== f.sha256) die(`${o.id}: ${f.path} is not the file the manifest names`); }
    bytes += b.length; console.log(`ok ${o.id} (${b.length} bytes, ${files.size} files)`);
  }
  console.log(`${m.objects.length} packages, ${bytes} bytes`);
}
function assetsJson(out) {
  const text = readFileSync(MANIFEST, 'utf8'), sig = readFileSync(`${MANIFEST}.sig`, 'utf8').trim();
  signedBy(Buffer.from(text), sig); writeFileSync(out, JSON.stringify({ manifest: text, sig }));
  console.log(`${out}: seq ${JSON.parse(text).seq}`);
}

// ---- the Electron app ----
// Its installed copies read latest.yml in the newest release, whichever it is, and the website and the README link to files of the "latest" one.
const ELECTRON = ['latest.yml', 'latest-mac.yml', 'KRoom-Setup.exe', 'KRoom-Setup.exe.blockmap', 'KRoom-mac.zip', 'KRoom-mac.zip.blockmap'], LINKED = ['KRoom-mac.dmg', 'KRoom-win-x64.zip'];
const electronFiles = (v) => [...ELECTRON, ...(production(v) ? LINKED : [])];
async function electron(out) {
  // (a Rust release carries these files too: it is not where they come from. For everybody only a version that is for everybody)
  const from = (await all('/releases')).filter((r) => !r.draft && !(production(V) && r.prerelease) && !/-rust\./.test(r.tag_name) && !r.assets.some((a) => ['latest.json', 'assets.json'].includes(a.name)) && r.assets.some((a) => a.name === 'latest.yml'));
  const best = from.reduce((a, b) => (a && !newer(b.tag_name, a.tag_name) ? a : b), null);
  if (!best) die('no Electron release with latest.yml found');
  console.log(`Electron update files from ${best.tag_name}`);
  if (production(V)) {
    // The way to here leads through that version: an older one does not know the Rust app and would stay where it is
    const r = await ask(`${API}/contents/rustapp.js?ref=${best.tag_name}`);
    if (r.status !== 200) die(`Electron ${best.tag_name} does not move to the Rust app by itself (${r.status === 404 ? 'no rustapp.js in it' : r.status}): release the Electron version that does, then this one`);
  }
  mkdirSync(out, { recursive: true });
  for (const n of electronFiles(V)) {
    const a = best.assets.find((x) => x.name === n && x.state === 'uploaded'); if (!a) die(`Electron ${best.tag_name} has no ${n}`);
    const b = await asset(a); if (b.length !== a.size) die(`${n}: ${b.length} bytes, not ${a.size}`);
    writeFileSync(`${out}/${n}`, b);
  }
}

async function contents() {
  const mine = [SETUP, `${SETUP}.sig`, 'latest.json', 'assets.json', MAC_DMG, MAC_UPDATE, MAC_LIST];
  const want = [...mine, ...electronFiles(V), ...manifest().objects.filter(own).map((o) => `${o.sha256}.zip`)];
  const have = await all(`/releases/${ID}/assets`), names = have.map((a) => a.name);
  const wrong = [...want.filter((n) => !names.includes(n)).map((n) => `missing: ${n}`), ...names.filter((n) => !want.includes(n)).map((n) => `not needed: ${n}`), ...have.filter((a) => a.state !== 'uploaded').map((a) => `not finished: ${a.name}`)];
  if (wrong.length) die(`${TAG} is not right. ${wrong.join('; ')}`);
  // Read again here: what is in the draft counts, not what was put there
  const got = {};
  for (const n of mine) got[n] = await asset(have.find((a) => a.name === n));
  lists(got['latest.json'], got[MAC_LIST], got[SETUP], got[MAC_DMG], got[MAC_UPDATE], V);
  // Somebody may have put another build there since this run looked at it: what goes out is what was checked and signed here
  const { sha256: named } = JSON.parse(readFileSync('native/release.json', 'utf8'));
  for (const n of mine) { const sha = n === SETUP ? named : sha256(readFileSync(`out/${n}`)); if (sha256(got[n]) !== sha) die(`${n} in ${TAG} is not the one of this run: sha256 ${sha256(got[n])}, not ${sha}`); }
  console.log(`${names.length} files:\n${names.join('\n')}`);
}

/** The new file is uploaded under another name first: without assets.json nobody new gets in, and like this it is away for a second, not for an upload */
async function replace(file) {
  const mine = readFileSync(file), rel = await api(`/releases/${ID}`), live = rel.assets.find((a) => a.name === 'assets.json');
  if (rel.immutable) die(`${TAG} is an immutable release: its files cannot be replaced. Publish a new version`);
  if (live && (await asset(live)).equals(mine)) return console.log('it is there already');
  for (const a of rel.assets) if (a.name === 'assets.json.new') await api(`/releases/assets/${a.id}`, { method: 'DELETE' });
  const up = await api(`${rel.upload_url.replace(/\{.*$/, '')}?name=assets.json.new`, { method: 'POST', body: mine, headers: { 'content-type': 'application/json' }, tries: 1 });
  if (up.state !== 'uploaded' || !(await asset(up)).equals(mine)) die('assets.json.new did not arrive whole; the live file is unchanged. Run it again');
  if (live) await api(`/releases/assets/${live.id}`, { method: 'DELETE' });
  await api(`/releases/assets/${up.id}`, { method: 'PATCH', body: JSON.stringify({ name: 'assets.json' }), tries: 8 }); // (fails: run the workflow again, at once)
  console.log(`assets.json replaced in ${TAG}`);
}

// ---- after publishing ----
/** One look, as installed apps look. → { wrong: [clearly not right], unknown: [GitHub did not answer that], late: [it is there, but GitHub lists another one first] } */
async function look(files, list) {
  const wrong = [], unknown = [], late = [];
  const answered = (r, what) => { if (r.status === 200) return true; (r.status === 404 ? wrong : unknown).push(`${what}: ${r.status || r.body}`); return false; };
  const pub = (path, opts) => ask(`${DOWNLOAD}/${TAG}/${path}`, { signed: false, tries: 1, ...opts });
  if (list) {
    // With the token: GitHub counts unsigned questions per address, and the runner shares its address with strangers. Drafts are only in the
    // signed answer; without them it is the list that everybody gets
    const r = await ask(`${API}/releases?per_page=30`, { tries: 2 }), l = answered(r, 'the list of releases') ? JSON.parse(r.body).filter((x) => !x.draft) : null;
    if (l) {
      const first = (name, want = () => true) => l.find((x) => want(x.tag_name) && x.assets.some((a) => a.name === name))?.tag_name ?? '';
      const rust = first('latest.json'), win = first('KRoom-rust-Setup.exe', (t) => /-rust\./.test(t)), mac = first('KRoom-rust-mac.app.tar.gz', (t) => /-rust\./.test(t)), native = first(MAC_LIST);
      // (the Mac switch of Electron apps up to 1.0.18 wants the last Tauri app, 2.0.0-rust.7. Newer ones do not, and one day it is no longer among the
      // newest 30: that says nothing about this release)
      console.log(`Rust apps, and older Mac apps: ${rust}; Windows switch: ${win}; Mac switch of older Electron apps: ${mac || 'nothing any more'}; Mac apps: ${native}`);
      // Behind another one in the list: those apps stay as they are for now, nobody gets anything wrong. "tag" has made sure that it comes first, so the list
      // is only late, and taking a good release back would help nobody. Not in it at all: that is wrong
      const listed = (name) => l.some((x) => x.tag_name === TAG && x.assets.some((a) => a.name === name)), not = (name, what) => (listed(name) ? late : wrong).push(what);
      if (rust !== TAG) not('latest.json', `Rust apps find ${rust || 'nothing'}`);
      if (native !== TAG) not(MAC_LIST, `Mac apps find ${native || 'nothing'}`);
      // (they would put this app in place without looking at it)
      if (mac === TAG) wrong.push(`the Electron app's switch on a Mac finds ${mac}`);
      // (older Electron apps only take a test version there)
      if (!production(V) && win !== TAG) not('KRoom-rust-Setup.exe', `the Electron app's switch finds ${win || 'nothing'}`);
    }
    const n = await ask(`${API}/releases/latest`, { tries: 2 });
    const normal = n.status === 404 ? '' : answered(n, 'releases/latest') ? JSON.parse(n.body).tag_name : null;
    if (production(V)) {
      if (normal !== null && normal !== TAG) wrong.push(`the latest release is ${normal || 'none'}: installed Rust apps on Windows do not find it`);
      // exactly as they ask: the Rust app, then the Electron app on Windows and on a Mac
      for (const [name, file] of [['latest.json', files[0][1]], ...['latest.yml', 'latest-mac.yml'].map((f) => [f, `electron/${f}`])]) {
        const r = await ask(`${DOWNLOAD.replace(/download$/, 'latest/download')}/${name}`, { signed: false, tries: 1 });
        if (answered(r, `latest/${name}`) && existsSync(file) && !r.body.equals(readFileSync(file))) wrong.push(`latest/${name} is another file`);
      }
    } else if (normal === TAG) wrong.push('it counts as the normal release: every Electron app would take it');
  }
  for (const [name, file] of files) { const r = await pub(name); if (answered(r, name) && !r.body.equals(readFileSync(file))) wrong.push(`${name} is another file`); }
  for (const o of manifest().objects.filter(own)) { const r = await pub(`${o.sha256}.zip`, { method: 'HEAD' }); if (answered(r, o.id) && r.length !== o.size) wrong.push(`${o.id}: ${r.length} bytes`); }
  return { wrong, unknown, late };
}
async function watch(files, list) {
  let last;
  for (let i = 0; i < 10; i++) {
    if (i) await sleep(PAUSE);
    last = await look(files, list);
    if (!last.wrong.length && !last.unknown.length && !last.late.length) return console.log('installed apps find it');
    console.log([...last.wrong.map((w) => `wrong: ${w}`), ...last.late.map((w) => `not yet: ${w}`), ...last.unknown.map((w) => `no answer: ${w}`)].join('\n'));
  }
  if (last.wrong.length) { console.error(`::error::${last.wrong.join('; ')}`); process.exit(list ? 3 : 1); }
  if (last.late.length) console.log(`::warning::published, and everything in it is right, but GitHub lists another release before it (${last.late.join('; ')}). Look at the list again later: older Mac apps wait for that`);
  if (last.unknown.length) console.log(`::warning::published, but GitHub did not answer everything (${last.unknown.join('; ')}). Look at it by hand`);
}

const commands = {
  electron: ([out]) => electron(out),
  target: ([a]) => target(a), tag, untag, take: (a) => take(...a), setup: ([f]) => setup(f), latest: ([f, out]) => latest(f, out), 'latest-both': (a) => latestBoth(...a), assets, objects, 'assets-json': ([out]) => assetsJson(out), contents, replace: ([f]) => replace(f),
  public: ([l, a, m]) => watch([['latest.json', l], ['assets.json', a], [MAC_LIST, m], [SETUP, `out/${SETUP}`], [MAC_DMG, `out/${MAC_DMG}`], [MAC_UPDATE, `out/${MAC_UPDATE}`]], true), 'public-assets': ([a]) => watch([['assets.json', a]], false),
  'mac-target': ([m]) => macTarget(m), 'latest-mac': (a) => latestMac(...a),
};
if (!commands[cmd]) die(`usage: release.mjs ${Object.keys(commands).join('|')}`);
await commands[cmd](args);
