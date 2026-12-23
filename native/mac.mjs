// The Mac app "K ROOM.app", one for Apple chips and Intel, macOS 12.0 or later: checks it, signs it, has Apple notarize it and packs the disk image and
// the archive for updates. Only on a Mac; what release.mjs takes from here (inArchive, wrongIn) runs everywhere.
//   unpack <zip> <folder>     the archive is the one named in native/release-mac.json → <folder>/K ROOM.app, with nothing unexpected in it
//   keychain                  the certificate ($CSC_LINK, $CSC_KEY_PASSWORD) into a keychain of its own ($KEYCHAIN), which "close" deletes
//   close
//   sign <app or dmg>         with that certificate, for team $APPLE_TEAM_ID
//   notarize <app or dmg>     $APPLE_ID, $APPLE_APP_SPECIFIC_PASSWORD, $APPLE_TEAM_ID; then the ticket is stapled on
//   dmg <app> <dmg>           the disk image, not signed yet
//   archive <app> <tar.gz>    what installed apps update from: the app as it is now, so after "notarize"
//   accepted <app> <dmg> <tar.gz>   Gatekeeper would open all of them, also without a network; the archive is unpacked as an installed app does it. $V
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

export const BUNDLE_ID = 'xyz.kroom.native', APP = 'K ROOM.app', MIN_MACOS = '12.0', ARCHS = ['arm64', 'x86_64'];
const PROGRAM = 'Contents/MacOS/kroom', LIBRARY = 'Contents/Frameworks/libonnxruntime.dylib', PLIST = 'Contents/Info.plist';
/** the newest system a part may ask for. The library alone may ask for more: where it does not load, the app goes on without face tracking */
const NEEDS = { [PROGRAM]: MIN_MACOS, [LIBRARY]: '13.4' };
/** what signing and stapling add */
const SEAL = 'Contents/_CodeSignature/CodeResources', TICKET = 'Contents/CodeResources';
export const ENTITLEMENTS = path.join(import.meta.dirname, 'mac-entitlements.plist');
/** every file the app may hold; anything else stops the release */
export const FILES = [
  /^Contents\/(Info\.plist|PkgInfo)$/,
  /^Contents\/MacOS\/kroom$/,
  /^Contents\/Frameworks\/libonnxruntime\.dylib$/,
  /^Contents\/Resources\/icon\.icns$/,
  /^Contents\/Resources\/(zh-Hant|en|ja|ko)\.lproj\/InfoPlist\.strings$/,
  /^Contents\/Resources\/public\/venue-previews\/[^/]+\.jpg$/,
  /^Contents\/Resources\/licenses\/[^/]+\.txt$/,
];

// (full paths: another lipo or codesign that comes first in PATH, e.g. Anaconda's, must not be used)
const sys = (tool, args, opt = {}) => execFileSync(tool, args, { stdio: 'inherit', ...opt });
const read = (tool, args) => execFileSync(tool, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const drop = (dir) => rmSync(dir, { recursive: true, force: true });
/** codesign tells about a file on stderr */
const signature = (f) => execFileSync('/bin/sh', ['-c', '/usr/bin/codesign -dvv "$1" 2>&1', 'sh', f], { encoding: 'utf8' });
const plist = (f, key) => read('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', f]).trim();

/** every file below dir; a link could point out of the app, so there may be none */
export function filesOf(dir, at = '') {
  return readdirSync(path.join(dir, at)).sort().flatMap((n) => {
    const rel = at ? `${at}/${n}` : n, s = lstatSync(path.join(dir, rel));
    if (s.isSymbolicLink()) throw new Error(`${rel}: a link`);
    return s.isDirectory() ? filesOf(dir, rel) : [rel];
  });
}

// (read here and not with lipo and otool: the lists that installed apps read are written and checked on Linux)
const CPUS = { '16777228.0': 'arm64', '16777223.3': 'x86_64' };
/** the parts of a program or library, one for each kind of Mac → [{ arch, min: [12, 0, 0], code }] */
export function codeIn(b) {
  const cpu = (type, sub) => CPUS[`${type}.${sub & 0xffffff}`] ?? `cpu ${type}.${sub & 0xffffff}`;
  const part = (code) => {
    if (code.length < 32 || code.readUInt32LE(0) !== 0xfeedfacf) throw new Error('not a program for the Mac');
    const mins = [];
    for (let i = 0, p = 32; i < code.readUInt32LE(16); i++) {
      const kind = code.readUInt32LE(p), size = code.readUInt32LE(p + 4), at = kind === 0x32 ? p + 12 : kind === 0x24 ? p + 8 : 0; // LC_BUILD_VERSION, LC_VERSION_MIN_MACOSX
      if (size < 8) throw new Error('damaged');
      if (kind === 0x32 && code.readUInt32LE(p + 8) !== 1) throw new Error('not for macOS');
      if (at) mins.push([code.readUInt16LE(at + 2), code[at + 1], code[at]]);
      p += size;
    }
    if (mins.length !== 1) throw new Error('does not say which macOS it needs');
    return { arch: cpu(code.readUInt32LE(4), code.readUInt32LE(8)), min: mins[0], code };
  };
  if (b.length < 8 || b.readUInt32BE(0) !== 0xcafebabe) return [part(b)];
  return Array.from({ length: b.readUInt32BE(4) }, (_, i) => {
    const p = 8 + 20 * i, from = b.readUInt32BE(p + 8), one = part(b.subarray(from, from + b.readUInt32BE(p + 12)));
    if (cpu(b.readUInt32BE(p), b.readUInt32BE(p + 4)) !== one.arch) throw new Error('damaged: its table names another processor');
    return one;
  });
}
const above = (min, most) => { const m = most.split('.').map(Number), i = min.findIndex((n, k) => n !== (m[k] ?? 0)); return i >= 0 && min[i] > (m[i] ?? 0); };

/** What is wrong with an app: files is a Map of its path → content. Nothing that fails here may be named in a list that installed apps read */
export function wrongIn(files, version, signed = false) {
  const extra = signed ? [SEAL, TICKET] : [], wrong = [...files.keys()].filter((f) => !extra.includes(f) && !FILES.some((r) => r.test(f))).map((f) => `${f}: must not be in the app`);
  const missing = [PLIST, PROGRAM, LIBRARY, ...extra].filter((f) => !files.has(f));
  if (missing.length) return [...wrong, ...missing.map((f) => `missing: ${f}`)];
  const info = files.get(PLIST).toString('utf8'), says = { CFBundleIdentifier: BUNDLE_ID, CFBundleExecutable: 'kroom', KRoomVersion: version, CFBundleShortVersionString: version.split('-')[0], LSMinimumSystemVersion: MIN_MACOS };
  for (const [k, want] of Object.entries(says)) { const got = [...info.matchAll(new RegExp(`<key>${k}</key>\\s*<string>([^<]*)</string>`, 'g'))].map((m) => m[1]).join(' and ') || 'nothing'; if (got !== want) wrong.push(`Info.plist: ${k} is ${got}, not ${want}`); }
  if (/LSMinimumSystemVersionByArchitecture/.test(info)) wrong.push('Info.plist: a minimum of its own for one processor');
  for (const [f, most] of Object.entries(NEEDS)) {
    let parts; try { parts = codeIn(files.get(f)); } catch (e) { wrong.push(`${f}: ${e.message}`); continue; }
    const archs = parts.map((p) => p.arch).sort().join(' ');
    if (archs !== ARCHS.join(' ')) wrong.push(`${f}: made for ${archs}, not for ${ARCHS.join(' and ')}`);
    for (const { arch, min, code } of parts) {
      if (above(min, most)) wrong.push(`${f}: needs macOS ${min.join('.')} (${arch}), ${most} is the most it may`);
      if (f === PROGRAM && !code.includes(version)) wrong.push(`the program is not version ${version} (${arch})`);
    }
  }
  return wrong;
}

const contentOf = (app) => new Map(filesOf(app).map((f) => [f, readFileSync(path.join(app, f))]));
/** what is wrong with an app in a folder; signed: after "notarize" */
export function inspect(app, version, signed = false) {
  const wrong = wrongIn(contentOf(app), version, signed);
  if (wrong.some((w) => w.startsWith('missing'))) return wrong;
  try { read('/usr/bin/plutil', ['-lint', '-s', path.join(app, PLIST)]); } catch { wrong.push('Info.plist: macOS cannot read it'); }
  for (const f of [PROGRAM, LIBRARY]) {
    // (-arch all: without it only the part for this Mac)
    const needs = read('/usr/bin/otool', ['-arch', 'all', '-L', path.join(app, f)]).split('\n').filter((l) => /^\s/.test(l)).map((l) => l.trim().split(' (')[0]).filter((l) => l && !/^\/(System\/Library|usr\/lib)\//.test(l) && !/^@rpath\/libonnxruntime\.[\d.]*dylib$/.test(l)); // (the library names itself)
    if (needs.length) wrong.push(`${f}: not in the app and not part of macOS: ${[...new Set(needs)].join(', ')}`);
  }
  return wrong;
}

// ---- the archive for updates ----
// Installed apps drop the first folder of every path and put the rest in the place of their own bundle, without looking whether an app comes out.
// So: every path starts with "K ROOM.app/" (a "./" before it would count as that folder), and only plain files and folders are in it: no links, and
// none of the "._" files and extra headers that tar on a Mac would add
export function updateArchive(app, out) {
  const list = [], entry = (name, mode, time, data) => {
    const h = Buffer.alloc(512), n = (v, at, len) => h.write(`${v.toString(8).padStart(len, '0')}\0`, at), folder = !data;
    if (Buffer.byteLength(name) > 100) throw new Error(`${name}: too long for the archive`);
    h.write(name); n(mode, 100, 7); n(0, 108, 7); n(0, 116, 7); n(folder ? 0 : data.length, 124, 11); n(time, 136, 11); h.write('        ', 148); h.write(folder ? '5' : '0', 156); h.write('ustar\x0000', 257);
    h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
    list.push(h, ...(folder ? [] : [data, Buffer.alloc((512 - (data.length % 512)) % 512)]));
  };
  const walk = (at) => {
    const s = lstatSync(path.join(app, at)), name = at ? `${APP}/${at}` : APP, time = Math.floor(s.mtimeMs / 1000);
    if (s.isDirectory()) { entry(`${name}/`, 0o755, time); for (const f of readdirSync(path.join(app, at)).sort()) walk(at ? `${at}/${f}` : f); } else if (s.isFile()) entry(name, s.mode & 0o100 ? 0o755 : 0o644, time, readFileSync(path.join(app, at)));
    else throw new Error(`${at}: neither a file nor a folder`);
  };
  walk('');
  writeFileSync(out, gzipSync(Buffer.concat([...list, Buffer.alloc(1024)]), { level: 9 }));
}
/** → a Map of path in the app → content; anything an installed app could trip over is an error */
export function inArchive(gz) {
  const t = gunzipSync(gz, { maxOutputLength: 1 << 30 }), files = new Map(), text = (at, len) => t.toString('utf8', at, at + len).replace(/\0[\s\S]*$/, ''), num = (at, len) => parseInt(text(at, len), 8);
  let p = 0;
  for (; p + 512 <= t.length && t[p]; ) {
    const name = text(p, 100), kind = String.fromCharCode(t[p + 156]), size = num(p + 124, 12), mode = num(p + 100, 8), sum = t.subarray(p, p + 512).reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
    if (text(p + 257, 6) !== 'ustar' || t[p + 345] || num(p + 148, 8) !== sum || !(size >= 0)) throw new Error(`the archive is damaged at ${name}`);
    if (!'05'.includes(kind)) throw new Error(`${name}: neither a file nor a folder`);
    const rel = name.slice(APP.length + 1), steps = (kind === '5' ? rel.replace(/\/$/, '') : rel).split('/');
    if (!name.startsWith(`${APP}/`) || (rel && steps.some((s) => !s || s === '.' || s === '..' || s.startsWith('._'))) || (!rel && kind !== '5')) throw new Error(`${name}: not in ${APP}`);
    if (kind === '5' ? mode !== 0o755 || size : ![0o644, 0o755].includes(mode) || (rel === PROGRAM && mode !== 0o755)) throw new Error(`${name}: mode ${mode.toString(8)}`);
    p += 512;
    if (p + size > t.length) throw new Error(`the archive ends in ${name}`);
    if (kind === '0') { if (files.has(rel)) throw new Error(`${name}: twice`); files.set(rel, t.subarray(p, p + size)); p += Math.ceil(size / 512) * 512; }
  }
  if (t.length - p < 1024 || t.subarray(p).some((b) => b)) throw new Error('the archive has no end');
  return files;
}
/** Unpacks it with another program than the one that made it, into the place of the app → what is not the signed app. work gets that app */
export function updateWrong(app, gz, version, work = () => {}) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'kroom-update-')), got = path.join(tmp, APP);
  try {
    const wrong = wrongIn(inArchive(readFileSync(gz)), version, true);
    mkdirSync(got);
    sys('/usr/bin/tar', ['-xzf', gz, '-C', got, '--strip-components', '1']);
    const want = contentOf(app), have = contentOf(got), names = new Set([...want.keys(), ...have.keys()]), runs = (d, f) => lstatSync(path.join(d, f)).mode & 0o111;
    for (const f of names) if (!want.has(f) || !have.has(f) || !want.get(f).equals(have.get(f)) || !runs(app, f) !== !runs(got, f)) wrong.push(`${f}: not as in the signed app`);
    if (wrong.length) return wrong;
    wrong.push(...inspect(got, version, true));
    sys('/usr/bin/codesign', ['--verify', '--deep', '--strict', got]);
    work(got);
    return wrong;
  } finally { drop(tmp); }
}

/** The library first, then the app; never --deep: that would give the library the app's rights.
 *  Library validation stays on, so both parts need the same team. An ad-hoc signature ("-") has no team: only for this Mac, with other entitlements. */
export function sign(file, { identity, entitlements = ENTITLEMENTS, keychain }) {
  const how = ['--force', '--sign', identity, ...(identity === '-' ? [] : ['--timestamp']), ...(keychain ? ['--keychain', keychain] : [])];
  if (file.endsWith('.dmg')) return sys('/usr/bin/codesign', [...how, file]);
  sys('/usr/bin/xattr', ['-cr', file]);
  sys('/usr/bin/codesign', [...how, '--options', 'runtime', path.join(file, LIBRARY)]);
  sys('/usr/bin/codesign', [...how, '--options', 'runtime', '--entitlements', entitlements, file]);
  sys('/usr/bin/codesign', ['--verify', '--deep', '--strict', file]);
}

/** what a player's Mac would refuse, or what must not go out (after signing) */
export function signedWrong(app, team) {
  const wrong = [];
  for (const f of [app, path.join(app, LIBRARY)]) {
    const s = signature(f), of = /^TeamIdentifier=(.*)$/m.exec(s)?.[1];
    if (of !== team) wrong.push(`${path.basename(f)}: signed by team ${of}, not ${team}`);
    if (!/flags=0x[0-9a-f]*\([^)]*runtime/.test(s)) wrong.push(`${path.basename(f)}: no hardened runtime`);
    if (!/^Timestamp=/m.test(s)) wrong.push(`${path.basename(f)}: no time stamp`);
  }
  const rights = [...read('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', app]).matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]).sort();
  const mine = [...readFileSync(ENTITLEMENTS, 'utf8').matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]).sort();
  if (rights.join() !== mine.join()) wrong.push(`entitlements: ${rights.join(', ')}`);
  return wrong;
}

/** The app and a link to Applications, to drag it there */
export function diskImage(app, dmg) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'kroom-dmg-'));
  try {
    sys('/usr/bin/ditto', [app, path.join(tmp, APP)]); // (keeps the signature and the ticket)
    symlinkSync('/Applications', path.join(tmp, 'Applications'));
    mkdirSync(path.dirname(path.resolve(dmg)), { recursive: true });
    // (now and then "Resource busy", when Spotlight looks into the new image)
    for (let left = 3; ; left--) try { sys('/usr/bin/hdiutil', ['create', '-quiet', '-ov', '-volname', 'K ROOM', '-srcfolder', tmp, '-fs', 'HFS+', '-format', 'ULFO', dmg]); break; } catch (e) { if (left <= 1) throw e; }
  } finally { drop(tmp); }
  sys('/usr/bin/hdiutil', ['verify', '-quiet', dmg]);
}

/** Apple looks at it; the ticket goes onto the file, so that the first start needs no network */
export function notarize(file, env = process.env) {
  const who = ['--apple-id', env.APPLE_ID, '--password', env.APPLE_APP_SPECIFIC_PASSWORD, '--team-id', env.APPLE_TEAM_ID];
  if (who.some((w) => !w)) throw new Error('APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID have to be set');
  const tmp = mkdtempSync(path.join(tmpdir(), 'kroom-notary-'));
  try {
    let send = file;
    if (!file.endsWith('.dmg')) { send = path.join(tmp, 'app.zip'); sys('/usr/bin/ditto', ['-c', '-k', '--keepParent', file, send]); }
    // (an error of this command would print its arguments, and with them the password)
    const ask = (args) => { try { return read('/usr/bin/xcrun', ['notarytool', ...args, ...who]); } catch (e) { throw new Error(`notarytool ${args[0]}: ${[e.stdout, e.stderr].join('\n').trim()}`); } };
    const got = JSON.parse(ask(['submit', send, '--wait', '--timeout', '60m', '--output-format', 'json']));
    if (got.status !== 'Accepted') throw new Error(`Apple refused ${path.basename(file)}: ${got.status}\n${got.id ? ask(['log', got.id]) : ''}`);
    console.log(`notarized: ${path.basename(file)} (${got.id})`);
  } finally { drop(tmp); }
  // (the ticket is sometimes a moment late)
  for (let left = 5; ; left--) try { sys('/usr/bin/xcrun', ['stapler', 'staple', '-q', file]); break; } catch (e) { if (left <= 1) throw e; sys('/bin/sleep', ['15']); }
}

export function accepted(app, dmg, gz, version, team) {
  for (const f of [app, dmg]) sys('/usr/bin/xcrun', ['stapler', 'validate', '-q', f]);
  sys('/usr/sbin/spctl', ['--assess', '--type', 'execute', '-vv', app]);
  sys('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-vv', dmg]);
  const wrong = updateWrong(app, gz, version, (got) => {
    sys('/usr/bin/xcrun', ['stapler', 'validate', '-q', got]);
    sys('/usr/sbin/spctl', ['--assess', '--type', 'execute', '-vv', got]);
    const bad = signedWrong(got, team);
    if (bad.length) throw new Error(bad.join('\n'));
  });
  if (wrong.length) throw new Error(`${path.basename(gz)}\n${wrong.join('\n')}`);
}

/** the identity in a keychain, by its hash: a name could be there twice */
export function identityIn(list, team) {
  const all = [...list.matchAll(/^\s*\d+\) ([0-9A-F]{40}) "(Developer ID Application: .* \(([A-Z0-9]+)\))"/gm)].filter((m) => !team || m[3] === team), hashes = [...new Set(all.map((m) => m[1]))];
  if (hashes.length !== 1) throw new Error(`${hashes.length} "Developer ID Application" certificates${team ? ` of team ${team}` : ''}: there must be one`);
  return hashes[0];
}

const lists = () => read('/usr/bin/security', ['list-keychains', '-d', 'user']).split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean);
/** (on the runner only: it changes the list of keychains until "close") */
function keychain(file, env) {
  if (!env.CSC_LINK || !env.CSC_KEY_PASSWORD) throw new Error('CSC_LINK and CSC_KEY_PASSWORD have to be set');
  const p12 = `${file}.p12`, pass = randomBytes(24).toString('hex'), sec = (...args) => { try { return read('/usr/bin/security', args); } catch (e) { throw new Error(`security ${args[0]}: ${e.stderr}`); } };
  try {
    writeFileSync(p12, Buffer.from(env.CSC_LINK.replace(/^data:[^,]*,/, ''), 'base64'), { mode: 0o600 });
    sec('create-keychain', '-p', pass, file);
    sec('set-keychain-settings', '-lut', '7200', file);
    sec('unlock-keychain', '-p', pass, file);
    sec('import', p12, '-f', 'pkcs12', '-k', file, '-P', env.CSC_KEY_PASSWORD, '-T', '/usr/bin/codesign');
    sec('set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', pass, file);
    sec('list-keychains', '-d', 'user', '-s', file, ...lists());
  } finally { rmSync(p12, { force: true }); }
}
function close(file) {
  sys('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...lists().filter((k) => path.basename(k) !== path.basename(file))]);
  if (existsSync(file)) sys('/usr/bin/security', ['delete-keychain', file]);
}

/** → { version, sha256, size } of the archive this commit is about */
export function named(file = 'native/release-mac.json') {
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  if (!/^\d+\.\d+\.\d+(-rust\.\d+)?$/.test(cfg.version)) throw new Error(`${file}: odd version ${cfg.version}`);
  if (!/^[0-9a-f]{64}$/.test(cfg.sha256)) throw new Error(`${file}: sha256 is not 64 lower-case hex digits`);
  return cfg;
}
export function unpack(zip, dir, cfg = named()) {
  const b = readFileSync(zip), sha = createHash('sha256').update(b).digest('hex');
  if (b.length !== cfg.size || sha !== cfg.sha256) throw new Error(`${zip}: ${b.length} bytes, sha256 ${sha}; the commit says ${cfg.size}, ${cfg.sha256}`);
  const app = path.join(dir, APP);
  drop(app);
  mkdirSync(dir, { recursive: true });
  sys('/usr/bin/ditto', ['-x', '-k', zip, dir]);
  const more = readdirSync(dir).filter((n) => n !== APP), wrong = [...more.map((n) => `${n}: not the app`), ...inspect(app, cfg.version)];
  if (wrong.length) throw new Error(wrong.join('\n'));
  console.log(`the app is ok: ${cfg.version}, ${filesOf(app).length} files, archive ${sha}`);
  return app;
}

/** the whole way, for an app that is not signed: → the disk image for players and the archive for updates */
export function finish(unsigned, dmg, gz, { version, identity, keychain: k, team = process.env.APPLE_TEAM_ID }) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'kroom-sign-')), app = path.join(tmp, APP);
  try {
    cpSync(unsigned, app, { recursive: true });
    sign(app, { identity, keychain: k });
    const wrong = signedWrong(app, team);
    if (wrong.length) throw new Error(wrong.join('\n'));
    notarize(app);
    updateArchive(app, gz);
    diskImage(app, dmg);
    sign(dmg, { identity, keychain: k });
    notarize(dmg);
    accepted(app, dmg, gz, version, team);
  } finally { drop(tmp); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, a, b, c] = process.argv.slice(2), { KEYCHAIN, APPLE_TEAM_ID, V } = process.env;
  const commands = {
    unpack: () => unpack(a, b), keychain: () => keychain(KEYCHAIN, process.env), close: () => close(KEYCHAIN), dmg: () => diskImage(a, b), notarize: () => notarize(a), archive: () => updateArchive(a, b),
    accepted: () => { if (!V || !APPLE_TEAM_ID) throw new Error('V and APPLE_TEAM_ID have to be set'); accepted(a, b, c, V, APPLE_TEAM_ID); },
    sign: () => {
      sign(a, { identity: identityIn(read('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', KEYCHAIN]), APPLE_TEAM_ID), keychain: KEYCHAIN });
      const wrong = a.endsWith('.dmg') ? [] : signedWrong(a, APPLE_TEAM_ID);
      if (wrong.length) throw new Error(wrong.join('\n'));
    },
  };
  try {
    if (!commands[cmd]) throw new Error(`usage: mac.mjs ${Object.keys(commands).join('|')}`);
    if (['keychain', 'close', 'sign'].includes(cmd) && !KEYCHAIN) throw new Error('KEYCHAIN is not set');
    commands[cmd]();
  } catch (e) { console.error(`::error::${e.message.replaceAll('%', '%25').replaceAll('\n', '%0A')}`); process.exitCode = 1; }
}
