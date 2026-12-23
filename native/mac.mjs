// The Mac app "K ROOM.app": checks it, signs it, has Apple notarize it and packs the disk image. Only on a Mac.
//   unpack <zip> <folder>     the archive is the one named in native/release-mac.json → <folder>/K ROOM.app, with nothing unexpected in it
//   keychain                  the certificate ($CSC_LINK, $CSC_KEY_PASSWORD) into a keychain of its own ($KEYCHAIN), which "close" deletes
//   close
//   sign <app or dmg>         with that certificate, for team $APPLE_TEAM_ID
//   notarize <app or dmg>     $APPLE_ID, $APPLE_APP_SPECIFIC_PASSWORD, $APPLE_TEAM_ID; then the ticket is stapled on
//   dmg <app> <dmg>           the disk image, not signed yet
//   accepted <app> <dmg>      Gatekeeper would open both, also without a network
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUNDLE_ID = 'xyz.kroom.native', APP = 'K ROOM.app', MIN_MACOS = '14.0';
const PROGRAM = 'Contents/MacOS/kroom', LIBRARY = 'Contents/Frameworks/libonnxruntime.dylib', PLIST = 'Contents/Info.plist';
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

/** what is wrong with an app that is not signed yet */
export function inspect(app, version) {
  const wrong = filesOf(app).filter((f) => !FILES.some((r) => r.test(f))).map((f) => `${f}: must not be in the app`), info = path.join(app, PLIST), code = [PROGRAM, LIBRARY];
  for (const f of [PLIST, ...code]) if (!existsSync(path.join(app, f))) return [...wrong, `missing: ${f}`];
  const says = { CFBundleIdentifier: BUNDLE_ID, CFBundleExecutable: 'kroom', KRoomVersion: version, CFBundleShortVersionString: version.split('-')[0], LSMinimumSystemVersion: MIN_MACOS };
  for (const [k, want] of Object.entries(says)) { let got; try { got = plist(info, k); } catch { got = 'nothing'; } if (got !== want) wrong.push(`Info.plist: ${k} is ${got}, not ${want}`); }
  if (!readFileSync(path.join(app, PROGRAM)).includes(version)) wrong.push(`the program is not version ${version}`);
  for (const f of code) {
    const file = path.join(app, f), arch = read('/usr/bin/lipo', ['-archs', file]).trim(), min = /minos (\d+)\.(\d+)/.exec(read('/usr/bin/otool', ['-l', file]));
    if (arch !== 'arm64') wrong.push(`${f}: made for ${arch}`);
    if (!min || Number(min[1]) > Number(MIN_MACOS.split('.')[0])) wrong.push(`${f}: needs macOS ${min?.slice(1).join('.')}, Info.plist says ${MIN_MACOS}`);
    const needs = read('/usr/bin/otool', ['-L', file]).split('\n').slice(1).map((l) => l.trim().split(' (')[0]).filter((l) => l && !/^\/(System\/Library|usr\/lib)\//.test(l) && !/^@rpath\/libonnxruntime\.[\d.]*dylib$/.test(l)); // (the library names itself)
    if (needs.length) wrong.push(`${f}: not in the app and not part of macOS: ${needs.join(', ')}`);
  }
  return wrong;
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

export function accepted(app, dmg) {
  for (const f of [app, dmg]) sys('/usr/bin/xcrun', ['stapler', 'validate', '-q', f]);
  sys('/usr/sbin/spctl', ['--assess', '--type', 'execute', '-vv', app]);
  sys('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-vv', dmg]);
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
  if (!/^\d+\.\d+\.\d+-rust\.\d+$/.test(cfg.version)) throw new Error(`${file}: odd version ${cfg.version}`);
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

/** the whole way, for an app that is not signed: → the disk image for players */
export function finish(unsigned, dmg, { identity, keychain: k, team = process.env.APPLE_TEAM_ID }) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'kroom-sign-')), app = path.join(tmp, APP);
  try {
    cpSync(unsigned, app, { recursive: true });
    sign(app, { identity, keychain: k });
    const wrong = signedWrong(app, team);
    if (wrong.length) throw new Error(wrong.join('\n'));
    notarize(app);
    diskImage(app, dmg);
    sign(dmg, { identity, keychain: k });
    notarize(dmg);
    accepted(app, dmg);
  } finally { drop(tmp); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, a, b] = process.argv.slice(2), { KEYCHAIN, APPLE_TEAM_ID } = process.env;
  const commands = {
    unpack: () => unpack(a, b), keychain: () => keychain(KEYCHAIN, process.env), close: () => close(KEYCHAIN), dmg: () => diskImage(a, b), notarize: () => notarize(a), accepted: () => accepted(a, b),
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
