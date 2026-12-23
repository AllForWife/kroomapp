// The checks of .github/workflows/release-native.yml, release-native-assets.yml and build-native-mac.yml. Run in the repository's root.
//   setup <setup.exe>               the setup program is the one named in native/release.json
//   latest <setup.exe> <out>        its .sig is good for the key installed apps have → <out> (latest.json)
//   assets                          native/assets-manifest.json is one that apps of version $V accept, and its seq is the highest one ever
//   objects                         every package it names can be downloaded and holds exactly the files it says
//   assets-json <out>               native/assets-manifest.json.sig is good → <out> (assets.json)
//   contents                        the draft holds exactly the files it should
//   replace <assets.json>           takes the place of assets.json in the release $ID
//   public <latest.json> <assets.json>   what installed apps find now. Exit 3: clearly wrong; a question GitHub did not answer is only a warning
//   public-assets <assets.json>     the same for an asset-only update (never exit 3: there is nothing to take back)
//   mac-target check|draft|publish  the release the Mac app goes into, as lines for $GITHUB_ENV
//   latest-mac <dmg> <out>          its .sig is good → <out> (latest-native-mac.json)
//   mac-there <dmg> <json>          both arrived whole in the release $ID; its text says that there is a Mac app
//   mac-away                        takes both out of the draft $ID again
// $TAG and $ID: the release; $V: its version; $DRAFT=1: it is not public yet; $GH_TOKEN.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';

const [cmd, ...args] = process.argv.slice(2), { GH_TOKEN, TAG, ID, V, DRAFT, GITHUB_REPOSITORY: REPO } = process.env;
const API = `${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/${REPO}`, DOWNLOAD = `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${REPO}/releases/download`;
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

// ---- the setup program ----
function setup(file) {
  const cfg = JSON.parse(readFileSync('native/release.json', 'utf8'));
  if (!/^\d+\.\d+\.\d+-rust\.\d+$/.test(cfg.version)) die(`native/release.json: odd version ${cfg.version}`);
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
function latest(file, out) {
  const { exe, version } = setup(file), signature = readFileSync(`${file}.sig`, 'utf8').trim(), comment = signedBy(exe, signature);
  if (!comment.split('\t').includes(`version:${version}`)) die(`signed for another version: ${comment}`);
  // Windows only, on purpose: this release has no Mac program
  writeFileSync(out, JSON.stringify({ version, notes: `K ROOM ${version}`, pub_date: new Date().toISOString(), platforms: { 'windows-x86_64': { signature, url: `${DOWNLOAD}/v${version}/KRoom-rust-Setup.exe` } } }, null, 2));
  console.log(readFileSync(out, 'utf8'));
}

// ---- the Mac app ----
// A list of its own, with a name of its own for the system: the older Mac apps read latest.json and take "darwin-aarch64" and "KRoom-rust-mac.*" from it
const MAC_DMG = 'KRoom-native-mac.dmg', MAC_LIST = 'latest-native-mac.json', MAC_SYSTEM = 'darwin-aarch64-native';
function macSigned(dmg, signature, version) {
  if (dmg.length < 1 << 20 || dmg.subarray(-512, -508).toString('latin1') !== 'koly') die(`${MAC_DMG} is not a disk image`);
  const comment = signedBy(dmg, signature);
  if (!comment.split('\t').includes(`version:${version}`)) die(`${MAC_DMG}: signed for another version: ${comment}`);
}
function latestMac(file, out) {
  const signature = readFileSync(`${file}.sig`, 'utf8').trim();
  macSigned(readFileSync(file), signature, V);
  writeFileSync(out, JSON.stringify({ version: V, notes: `K ROOM ${V}`, pub_date: new Date().toISOString(), platforms: { [MAC_SYSTEM]: { signature, url: `${DOWNLOAD}/v${V}/${MAC_DMG}` } } }, null, 2));
  console.log(readFileSync(out, 'utf8'));
}
async function macTarget(mode) {
  const { version } = JSON.parse(readFileSync('native/release-mac.json', 'utf8')), tag = `v${version}`, lines = [`V=${version}`, `TAG=${tag}`, `MODE=${mode}`];
  if (!/^\d+\.\d+\.\d+-rust\.\d+$/.test(version)) die(`native/release-mac.json: odd version ${version}`);
  if (!['check', 'draft', 'publish'].includes(mode)) die(`mac-target: ${mode}?`);
  const every = await all('/releases'), from = every.filter((r) => r.draft && r.tag_name === `native-mac-${tag}`), archive = from.length === 1 && from[0].assets.find((a) => a.name === 'KRoom-native-mac-unsigned.zip' && a.state === 'uploaded');
  if (!archive) die(`there must be exactly one draft native-mac-${tag}, with the archive in it`);
  lines.push(`FROM=${from[0].id}`, `ARCHIVE=${archive.id}`);
  if (mode !== 'check') {
    const to = every.filter((r) => r.tag_name === tag && r.draft === (mode === 'draft'));
    if (to.length !== 1) die(mode === 'draft' ? `there must be exactly one draft ${tag}` : `${tag} is not published: the Mac app needs the assets that come with it`);
    if (mode === 'publish') {
      if (!to[0].prerelease) die(`${tag} is not a pre-release`);
      if (to[0].immutable) die(`${tag} is an immutable release: nothing can be added`);
      if (!to[0].assets.some((a) => a.name === 'assets.json')) die(`${tag} has no assets.json: the app could not start with it`);
      if (to[0].assets.some((a) => a.name === MAC_LIST)) die(`${tag} has its Mac app already: use the next version`);
    }
    lines.push(`ID=${to[0].id}`);
  }
  console.log(lines.join('\n'));
}
async function macThere(dmg, list) {
  const rel = await api(`/releases/${ID}`);
  for (const [name, file] of [[MAC_DMG, dmg], [MAC_LIST, list]]) {
    const a = rel.assets.find((x) => x.name === name);
    if (a?.state !== 'uploaded' || !(await asset(a)).equals(readFileSync(file))) die(`${name} did not arrive whole in ${TAG}`);
  }
  // (the text that came with the Windows program says that there is none)
  const line = readFileSync('native/notes-mac.md', 'utf8').trim(), body = (rel.body ?? '').replaceAll('\r\n', '\n'), has = /^\*\*Mac\*\*.*$/m;
  const text = has.test(body) ? body.replace(has, () => line) : `${body}\n\n${line}\n`;
  if (text !== body) await api(`/releases/${ID}`, { method: 'PATCH', body: JSON.stringify({ body: text }) });
  console.log(`${TAG} has the Mac app`);
}
async function macAway() {
  const rel = await api(`/releases/${ID}`);
  if (!rel.draft) die(`${TAG} is public: its Mac app stays`);
  for (const a of rel.assets.filter((x) => x.name === MAC_DMG || x.name === MAC_LIST)) {
    await api(`/releases/assets/${a.id}`, { method: 'DELETE' });
    console.log(`${a.name} of an earlier draft removed`);
  }
}

// ---- the assets ----
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$|clock\$) *(\..*)?$/i;
const goodPath = (p) => typeof p === 'string' && p.length <= 200 && p.split('/').every((s) => /^[A-Za-z0-9 ._()+-]+$/.test(s) && !/^[. ]|[. ]$/.test(s) && !RESERVED.test(s));
const own = (o) => o.urls[0].startsWith(`${DOWNLOAD}/${TAG}/`);
/** what the program refuses is refused here first */
function manifest(text = readFileSync(MANIFEST, 'utf8')) {
  const m = JSON.parse(text), hex = (s) => /^[0-9a-f]{64}$/.test(s), size = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1 << 30, seen = new Set();
  const once = (k) => (seen.has(k) ? false : seen.add(k));
  if (m.format !== 1 || !Number.isSafeInteger(m.seq) || m.seq < 1 || !m.objects?.length) die(`${MANIFEST}: format, seq or objects`);
  for (const o of m.objects) {
    if (!/^[A-Za-z0-9._-]+$/.test(o.id) || !once(`id ${o.id}`) || !['core', 'venues', 'sound', 'facetrack'].includes(o.group) || !hex(o.sha256) || !size(o.size) || !o.size || !o.files?.length) die(`${MANIFEST}: ${o.id}`);
    if (o.urls?.length !== 1 || !new RegExp(`^/v[0-9a-z.-]+/${o.sha256}\\.zip$`).test(o.urls[0].slice(DOWNLOAD.length)) || !o.urls[0].startsWith(`${DOWNLOAD}/`)) die(`${MANIFEST}: ${o.id}: not an address of this repository's releases`);
    for (const f of o.files) if (!goodPath(f.path) || !once(f.path.toLowerCase()) || !hex(f.sha256) || !size(f.size)) die(`${MANIFEST}: ${o.id}: ${f.path}`);
  }
  return m;
}
const order = (v) => { const [, a, b, c, n] = /^v?(\d+)\.(\d+)\.(\d+)(?:-[a-z]+\.(\d+))?$/.exec(v) ?? die(`odd version ${v}`); return [a, b, c, n ?? 1e9].map(Number); };
const newer = (a, b) => { const x = order(a), y = order(b), i = x.findIndex((n, k) => n !== y[k]); return i >= 0 && x[i] > y[i]; };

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
    // (drafts count too: a release that was taken back has been seen by somebody)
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

async function contents() {
  const want = ['KRoom-rust-Setup.exe', 'KRoom-rust-Setup.exe.sig', 'latest.json', 'assets.json', 'latest.yml', 'latest-mac.yml', 'KRoom-Setup.exe', 'KRoom-Setup.exe.blockmap', 'KRoom-mac.zip', 'KRoom-mac.zip.blockmap', ...manifest().objects.filter(own).map((o) => `${o.sha256}.zip`)];
  const have = await all(`/releases/${ID}/assets`), names = have.map((a) => a.name);
  // The Mac app may be there already (build-native-mac.yml): both of its files or none, and only for this version
  const mac = have.filter((a) => a.name === MAC_DMG || a.name === MAC_LIST);
  if (mac.length) {
    if (mac.length !== 2) die(`only one of the two Mac files: ${mac[0].name}`);
    want.push(MAC_DMG, MAC_LIST);
    const list = JSON.parse(await asset(mac.find((a) => a.name === MAC_LIST))), entry = list.platforms?.[MAC_SYSTEM];
    if (list.version !== V || Object.keys(list.platforms).length !== 1 || entry?.url !== `${DOWNLOAD}/v${V}/${MAC_DMG}`) die(`${MAC_LIST} is not for ${V}`);
    macSigned(await asset(mac.find((a) => a.name === MAC_DMG)), entry.signature, V);
  }
  const wrong = [...want.filter((n) => !names.includes(n)).map((n) => `missing: ${n}`), ...names.filter((n) => !want.includes(n)).map((n) => `not needed: ${n}`), ...have.filter((a) => a.state !== 'uploaded').map((a) => `not finished: ${a.name}`)];
  if (wrong.length) die(`the draft is not right. ${wrong.join('; ')}`);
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
/** One look, as installed apps look. → { wrong: [clearly not right], unknown: [GitHub did not answer that] } */
async function look(files, list) {
  const wrong = [], unknown = [];
  const answered = (r, what) => { if (r.status === 200) return true; (r.status === 404 ? wrong : unknown).push(`${what}: ${r.status || r.body}`); return false; };
  const pub = (path, opts) => ask(`${DOWNLOAD}/${TAG}/${path}`, { signed: false, tries: 1, ...opts });
  if (list) {
    // With the token: GitHub counts unsigned questions per address, and the runner shares its address with strangers. Drafts are only in the
    // signed answer; without them it is the list that everybody gets
    const r = await ask(`${API}/releases?per_page=30`, { tries: 2 }), l = answered(r, 'the list of releases') ? JSON.parse(r.body).filter((x) => !x.draft) : null;
    if (l) {
      const first = (name, want = () => true) => l.find((x) => want(x.tag_name) && x.assets.some((a) => a.name === name))?.tag_name ?? '';
      const rust = first('latest.json'), win = first('KRoom-rust-Setup.exe', (t) => /-rust\./.test(t)), mac = first('KRoom-rust-mac.app.tar.gz', (t) => /-rust\./.test(t));
      console.log(`Rust apps: ${rust}; Windows switch: ${win}; Mac switch: ${mac}`);
      if (rust !== TAG) wrong.push(`Rust apps find ${rust || 'nothing'}`);
      if (win !== TAG) wrong.push(`the Electron app's switch finds ${win || 'nothing'}`);
      if (!mac || mac === TAG) wrong.push(`the Electron app's switch on a Mac finds ${mac || 'nothing'}`);
    }
    const n = await ask(`${API}/releases/latest`, { tries: 2 });
    if (n.status !== 404 && answered(n, 'releases/latest') && JSON.parse(n.body).tag_name === TAG) wrong.push('it counts as the normal release: every Electron app would take it');
  }
  for (const [name, file] of files) { const r = await pub(name); if (answered(r, name) && !r.body.equals(readFileSync(file))) wrong.push(`${name} is another file`); }
  for (const o of manifest().objects.filter(own)) { const r = await pub(`${o.sha256}.zip`, { method: 'HEAD' }); if (answered(r, o.id) && r.length !== o.size) wrong.push(`${o.id}: ${r.length} bytes`); }
  return { wrong, unknown };
}
async function watch(files, list) {
  let last;
  for (let i = 0; i < 10; i++) {
    if (i) await sleep(PAUSE);
    last = await look(files, list);
    if (!last.wrong.length && !last.unknown.length) return console.log('installed apps find it');
    console.log([...last.wrong.map((w) => `wrong: ${w}`), ...last.unknown.map((w) => `no answer: ${w}`)].join('\n'));
  }
  if (last.wrong.length) { console.error(`::error::${last.wrong.join('; ')}`); process.exit(list ? 3 : 1); }
  console.log(`::warning::published, but GitHub did not answer everything (${last.unknown.join('; ')}). Look at it by hand`);
}

const commands = {
  setup: ([f]) => setup(f), latest: ([f, out]) => latest(f, out), assets, objects, 'assets-json': ([out]) => assetsJson(out), contents, replace: ([f]) => replace(f),
  public: ([l, a]) => watch([['latest.json', l], ['assets.json', a], ['KRoom-rust-Setup.exe', 'out/KRoom-rust-Setup.exe']], true), 'public-assets': ([a]) => watch([['assets.json', a]], false),
  'mac-target': ([m]) => macTarget(m), 'latest-mac': ([f, out]) => latestMac(f, out), 'mac-there': ([d, l]) => macThere(d, l), 'mac-away': macAway,
};
if (!commands[cmd]) die(`usage: release.mjs ${Object.keys(commands).join('|')}`);
await commands[cmd](args);
