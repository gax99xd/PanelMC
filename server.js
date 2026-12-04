// PanelMC: panel local para alojar servidores de Minecraft (Java Edition)
// Sin dependencias: solo necesita Node.js 18 o superior.
// Uso: node server.js   y abre http://localhost:8080

'use strict';
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const crypto = require('crypto');
const ZIP = require('./zip.js');

const PANEL_PORT = Number(process.env.PANEL_PORT) || 8080;
const ROOT = __dirname;
const DATA = path.join(ROOT, 'datos');
const SERVERS_DIR = path.join(DATA, 'servidores');
const JAVA_DIR = path.join(DATA, 'java');
const TOOLS_DIR = path.join(DATA, 'herramientas');
const CONFIG_FILE = path.join(DATA, 'config.json');
const BACKUPS_DIR = path.join(DATA, 'copias');
// PaperMC pide un User-Agent que identifique el programa.
const USER_AGENT = 'PanelMC/1.0 (panel personal autoalojado)';
const IS_WIN = process.platform === 'win32';

for (const d of [DATA, SERVERS_DIR, JAVA_DIR, TOOLS_DIR, BACKUPS_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------------------------------------------------------------- utilidades
function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
const config = loadJSON(CONFIG_FILE, { playitPath: '' });
// config.json guarda el hash de la contraseña y la clave de CurseForge: solo legible por tu usuario
function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
  if (!IS_WIN) { try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* ignorar */ } }
}
const I18N = require('./public/i18n.js');
// Mensajes en el idioma elegido en el panel
const T = (key, vars) => I18N.t(config.lang || 'es', key, vars);

// ---------------------------------------------------------------- contraseña del panel
// La contraseña se guarda como hash scrypt con sal; nunca en texto plano.
const sessions = new Map(); // token -> caduca (ms)
const SESSION_SHORT = 12 * 3600 * 1000;
const SESSION_LONG = 30 * 24 * 3600 * 1000;
const loginGuard = { fails: 0, until: 0 };
const MIN_PASSWORD = 8;

function hasPassword() { return !!(config.auth && config.auth.hash && config.auth.salt); }
function hashPassword(pw, salt) {
  return crypto.scryptSync(String(pw), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
}
function setPassword(pw) {
  if (String(pw || '').length < MIN_PASSWORD) throw new Error(T('e.pwShort', { n: MIN_PASSWORD }));
  const salt = crypto.randomBytes(16).toString('hex');
  config.auth = { salt, hash: hashPassword(pw, salt) };
  saveConfig();
}
function checkPassword(pw) {
  if (!hasPassword()) return false;
  const a = Buffer.from(hashPassword(pw, config.auth.salt), 'hex');
  const b = Buffer.from(config.auth.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function startSession(res, remember) {
  const token = crypto.randomBytes(32).toString('base64url');
  const ms = remember ? SESSION_LONG : SESSION_SHORT;
  sessions.set(token, Date.now() + ms);
  res.setHeader('Set-Cookie', `panelmc_sid=${token}; HttpOnly; SameSite=Strict; Path=/${remember ? `; Max-Age=${ms / 1000}` : ''}`);
}
function isAuthed(req) {
  const tok = cookies(req).panelmc_sid;
  const exp = tok && sessions.get(tok);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(tok); return false; }
  return true;
}
function endSession(req, res) {
  sessions.delete(cookies(req).panelmc_sid);
  res.setHeader('Set-Cookie', 'panelmc_sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
}
// Tras 5 fallos seguidos, espera creciente (30 s, 60 s, ... hasta 15 min) para frenar a quien adivine
function loginAllowed() {
  if (Date.now() < loginGuard.until) throw new Error(T('e.pwLocked', { s: Math.ceil((loginGuard.until - Date.now()) / 1000) }));
}
function loginFailed() {
  loginGuard.fails++;
  if (loginGuard.fails >= 5) loginGuard.until = Date.now() + Math.min(30000 * 2 ** (loginGuard.fails - 5), 15 * 60000);
}

// node server.js --reset-password : borra la contraseña si la olvidaste (hay que tener acceso a este ordenador)
if (process.argv.includes('--reset-password')) {
  delete config.auth;
  saveConfig();
  console.log(T('cli.pwReset'));
  process.exit(0);
}

async function fetchUA(url) {
  try {
    return await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  } catch {
    throw new Error(T('e.connect', { host: new URL(url).host }));
  }
}

async function getJSON(url) {
  const r = await fetchUA(url);
  if (!r.ok) throw new Error(T('e.http', { code: r.status, host: new URL(url).host }));
  return r.json();
}

// Descarga solo por HTTPS y, si se conoce, comprueba el hash del archivo (expect = { algo: 'sha256', value })
async function download(url, dest, onProgress, expect) {
  if (!/^https:\/\//i.test(url) && !process.env.PANELMC_TEST) throw new Error(T('e.insecureUrl'));
  const r = await fetchUA(url);
  if (!r.ok || !r.body) throw new Error(T('e.http', { code: r.status, host: new URL(url).host }));
  const total = Number(r.headers.get('content-length')) || 0;
  let done = 0;
  const tmp = dest + '.part';
  const hash = expect && expect.value ? crypto.createHash(expect.algo) : null;
  const body = Readable.fromWeb(r.body);
  body.on('data', (c) => {
    done += c.length;
    if (hash) hash.update(c);
    if (onProgress && total) onProgress(Math.round((done / total) * 100));
  });
  await pipeline(body, fs.createWriteStream(tmp));
  if (hash && hash.digest('hex').toLowerCase() !== String(expect.value).toLowerCase()) {
    await fsp.rm(tmp, { force: true });
    throw new Error(T('e.hash', { file: path.basename(dest) }));
  }
  await fsp.rename(tmp, dest);
}

// Lee un .sha1 publicado junto al archivo en un repositorio Maven (si existe)
async function mavenSha1(url) {
  try {
    const r = await fetchUA(url + '.sha1');
    if (!r.ok) return null;
    const v = (await r.text()).trim().split(/\s+/)[0];
    return /^[a-f0-9]{40}$/i.test(v) ? { algo: 'sha1', value: v } : null;
  } catch { return null; }
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...opts, windowsHide: true }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve(stdout));
  });
}

function slugify(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'servidor';
}

function cmpVersion(a, b) {
  const pa = a.split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d) return d;
  }
  return 0;
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '0.0.0.0');
  });
}

// ---------------------------------------------------------------- eventos (SSE)
const clients = new Set();
function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------------------------------------------------------------- versiones
const versionCache = {};
async function listVersions(type) {
  if (versionCache[type] && Date.now() - versionCache[type].t < 10 * 60 * 1000) return versionCache[type].v;
  let versions;
  if (type === 'paper') {
    const j = await getJSON('https://fill.papermc.io/v3/projects/paper');
    versions = Object.values(j.versions || {}).flat()
      .filter((v) => !/pre|rc|snapshot/i.test(v)).sort(cmpVersion);
  } else if (type === 'fabric') {
    const j = await getJSON('https://meta.fabricmc.net/v2/versions/game');
    versions = j.filter((v) => v.stable).map((v) => v.version);
  } else if (type === 'forge') {
    const j = await getJSON(FORGE_PROMOS);
    versions = [...new Set(Object.keys(j.promos).map((k) => k.replace(/-(latest|recommended)$/, '')))]
      .filter((v) => !/pre|rc|snapshot/i.test(v)).sort(cmpVersion);
  } else if (type === 'neoforge') {
    const list = await neoforgeVersions();
    versions = [...new Set(list.map(neoToMc).filter(Boolean))].sort(cmpVersion);
  } else {
    const j = await getJSON('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
    versions = j.versions.filter((v) => v.type === 'release').map((v) => v.id);
  }
  versionCache[type] = { t: Date.now(), v: versions };
  return versions;
}

const FORGE_PROMOS = 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json';
async function neoforgeVersions() {
  const j = await getJSON('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge');
  return (j.versions || []).filter((v) => !/craftmine|w\d\d/i.test(v));
}
// NeoForge 21.1.x = Minecraft 1.21.1; 20.4.x = 1.20.4; desde 26.x usa la misma numeración que Minecraft (26.1.0.x = 26.1)
function neoToMc(v) {
  const [a, b, c] = v.split('-')[0].split('.');
  if (+a < 26) return `1.${a}${+b ? '.' + b : ''}`;
  return `${a}.${b}${+c ? '.' + c : ''}`;
}
async function neoforgeFor(mc) {
  const list = (await neoforgeVersions()).filter((v) => neoToMc(v) === mc);
  const stable = list.filter((v) => !/beta|alpha/i.test(v));
  const pick = (stable.length ? stable : list).sort(cmpVersion)[0];
  if (!pick) throw new Error(T('e.noLoader', { loader: 'NeoForge', version: mc }));
  return pick;
}
async function forgeFor(mc) {
  const j = await getJSON(FORGE_PROMOS);
  const v = j.promos[`${mc}-recommended`] || j.promos[`${mc}-latest`];
  if (!v) throw new Error(T('e.noLoader', { loader: 'Forge', version: mc }));
  return v;
}

async function mojangVersionInfo(version) {
  const m = await getJSON('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
  const entry = m.versions.find((v) => v.id === version);
  if (!entry) throw new Error(T('e.unknownVersion', { version }));
  return getJSON(entry.url);
}

async function serverJarUrl(type, version) {
  if (type === 'paper') {
    const builds = await getJSON(`https://fill.papermc.io/v3/projects/paper/versions/${encodeURIComponent(version)}/builds`);
    const list = Array.isArray(builds) ? builds : builds.builds || [];
    const b = list.find((x) => x.channel === 'STABLE') || list[0];
    const d = b && b.downloads && b.downloads['server:default'];
    if (!d || !d.url) throw new Error(T('e.noLoader', { loader: 'Paper', version }));
    const sha = d.checksums && d.checksums.sha256;
    return { url: d.url, expect: sha ? { algo: 'sha256', value: sha } : null };
  }
  const info = await mojangVersionInfo(version);
  if (!info.downloads || !info.downloads.server) throw new Error(T('e.noServerJar', { version }));
  return { url: info.downloads.server.url, expect: { algo: 'sha1', value: info.downloads.server.sha1 } };
}

const SERVER_TYPES = ['paper', 'vanilla', 'fabric', 'forge', 'neoforge'];
const TYPE_NAMES = { paper: 'Paper', vanilla: 'Vanilla', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge' };

function runLogged(s, cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, windowsHide: true });
    let buf = '';
    const onData = (c) => {
      buf += c.toString('utf8');
      const lines = buf.split(/\r?\n/); buf = lines.pop();
      lines.forEach((l) => pushLog(s, l));
    };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(T('e.installerCode', { code })))));
  });
}

function findArgsFile(dir, family) {
  const base = path.join(dir, 'libraries', 'net', family === 'neoforge' ? 'neoforged' : 'minecraftforge', family === 'neoforge' ? 'neoforge' : 'forge');
  if (!fs.existsSync(base)) return null;
  const want = IS_WIN ? 'win_args.txt' : 'unix_args.txt';
  const found = fs.readdirSync(base).sort(cmpVersion).map((v) => path.join(base, v, want)).filter((f) => fs.existsSync(f));
  return found.length ? path.relative(dir, found[0]) : null;
}

// Descarga e instala los archivos del servidor. Devuelve { java, launch, loader }.
async function installServerFiles(s, type, version) {
  const dir = path.join(SERVERS_DIR, s.meta.id);
  const status = (t) => setStatus(s, 'instalando', t);
  status(T('task.checking'));
  const info = await mojangVersionInfo(version).catch(() => null);
  const java = (info && info.javaVersion && info.javaVersion.majorVersion) || 21;
  const javaBin = await ensureJava(java, status);
  const jar = path.join(dir, 'server.jar');
  const backup = async () => {
    if (fs.existsSync(jar) && s.meta.installed) await fsp.copyFile(jar, path.join(dir, `server-${s.meta.type}-${s.meta.version}.jar.bak`));
  };

  if (type === 'paper' || type === 'vanilla' || type === 'fabric') {
    let url, loader = '', expect = null;
    if (type === 'fabric') {
      const loaders = await getJSON(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(version)}`);
      const l = (loaders.find((x) => x.loader.stable) || loaders[0]);
      if (!l) throw new Error(T('e.noLoader', { loader: 'Fabric', version }));
      const inst = (await getJSON('https://meta.fabricmc.net/v2/versions/installer')).find((x) => x.stable);
      loader = l.loader.version;
      url = `https://meta.fabricmc.net/v2/versions/loader/${version}/${loader}/${inst.version}/server/jar`;
    } else ({ url, expect } = await serverJarUrl(type, version));
    await download(url, jar + '.nuevo', (p) => status(T('task.dlServer', { p })), expect);
    await backup();
    await fsp.rename(jar + '.nuevo', jar);
    return { java, launch: { jar: 'server.jar' }, loader };
  }

  // Forge y NeoForge: se descarga el instalador oficial y se ejecuta en modo servidor
  const loader = type === 'forge' ? await forgeFor(version) : await neoforgeFor(version);
  const url = type === 'forge'
    ? `https://maven.minecraftforge.net/net/minecraftforge/forge/${version}-${loader}/forge-${version}-${loader}-installer.jar`
    : `https://maven.neoforged.net/releases/net/neoforged/neoforge/${loader}/neoforge-${loader}-installer.jar`;
  const installer = path.join(dir, 'instalador.jar');
  await download(url, installer, (p) => status(T('task.dlInstaller', { type: TYPE_NAMES[type], p })), await mavenSha1(url));
  status(T('task.installing', { type: TYPE_NAMES[type], loader }));
  pushLog(s, T('log.runInstaller', { type: TYPE_NAMES[type], loader }));
  await runLogged(s, javaBin, ['-jar', 'instalador.jar', '--installServer'], dir);
  await fsp.rm(installer, { force: true });
  await fsp.rm(installer + '.log', { force: true });
  const argsFile = findArgsFile(dir, type);
  if (argsFile) return { java, launch: { argsFile }, loader };
  // Forge antiguo (antes de 1.17): genera un jar ejecutable
  const old = fs.readdirSync(dir).find((f) => /^forge-.*\.jar$/.test(f) && !/installer/.test(f));
  if (!old) throw new Error(T('e.noLaunch'));
  return { java, launch: { jar: old }, loader };
}

// ---------------------------------------------------------------- Java
function javaPlatform() {
  const osName = IS_WIN ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x64';
  return { osName, arch };
}

function findJavaBin(dir, depth = 0) {
  if (depth > 5 || !fs.existsSync(dir)) return null;
  const exe = IS_WIN ? 'java.exe' : 'java';
  const cand = path.join(dir, 'bin', exe);
  if (fs.existsSync(cand)) return cand;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      const f = findJavaBin(path.join(dir, e.name), depth + 1);
      if (f) return f;
    }
  }
  return null;
}

const javaInstalls = {}; // major -> Promise<path>
function ensureJava(major, onStatus) {
  const dir = path.join(JAVA_DIR, String(major));
  const existing = findJavaBin(dir);
  if (existing) return Promise.resolve(existing);
  if (javaInstalls[major]) return javaInstalls[major];
  javaInstalls[major] = (async () => {
    const { osName, arch } = javaPlatform();
    fs.mkdirSync(dir, { recursive: true });
    const archive = path.join(JAVA_DIR, `java${major}${IS_WIN ? '.zip' : '.tar.gz'}`);
    let ok = false;
    let lastErr = null;
    for (const imageType of ['jre', 'jdk']) {
      try {
        const q = new URLSearchParams({ os: osName, architecture: arch, image_type: imageType, vendor: 'eclipse' });
        const list = await getJSON(`https://api.adoptium.net/v3/assets/latest/${major}/hotspot?${q}`);
        const pkg = list[0] && list[0].binary && list[0].binary.package;
        if (!pkg || !pkg.link) continue;
        await download(pkg.link, archive, (p) => onStatus && onStatus(T('task.dlJava', { major, p })),
          pkg.checksum ? { algo: 'sha256', value: pkg.checksum } : null);
        ok = true;
        break;
      } catch (e) { lastErr = e; /* probar con jdk */ }
    }
    if (!ok && lastErr && /hash|SHA/i.test(lastErr.message)) throw lastErr;
    if (!ok) throw new Error(T('e.javaDownload', { major }));
    onStatus && onStatus(T('task.unzipJava', { major }));
    try {
      await run('tar', ['-xf', archive, '-C', dir]);
    } catch (e) {
      if (!IS_WIN) throw e;
      await run('powershell', ['-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`]);
    }
    await fsp.rm(archive, { force: true });
    const bin = findJavaBin(dir);
    if (!bin) throw new Error(T('e.javaMissing', { major }));
    if (!IS_WIN) await fsp.chmod(bin, 0o755).catch(() => {});
    return bin;
  })().finally(() => { delete javaInstalls[major]; });
  return javaInstalls[major];
}

// ---------------------------------------------------------------- server.properties
function readProps(dir) {
  const file = path.join(dir, 'server.properties');
  const props = {};
  if (!fs.existsSync(file)) return props;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i > 0) props[line.slice(0, i)] = line.slice(i + 1);
  }
  return props;
}
function writeProps(dir, changes) {
  const file = path.join(dir, 'server.properties');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const left = { ...changes };
  const out = lines.map((line) => {
    const i = line.indexOf('=');
    if (line.startsWith('#') || i <= 0) return line;
    const k = line.slice(0, i);
    if (k in left) { const v = left[k]; delete left[k]; return `${k}=${v}`; }
    return line;
  }).filter((l, idx, arr) => !(idx === arr.length - 1 && l === ''));
  for (const [k, v] of Object.entries(left)) out.push(`${k}=${v}`);
  fs.writeFileSync(file, out.join('\n') + '\n');
}

// ---------------------------------------------------------------- servidores
const servers = new Map(); // id -> { meta, proc, status, log[], players:Set, task }
const LOG_LIMIT = 1000;

function metaFile(id) { return path.join(SERVERS_DIR, id, 'panelmc.json'); }
function loadServers() {
  for (const id of fs.readdirSync(SERVERS_DIR)) {
    const meta = loadJSON(metaFile(id), null);
    if (meta) servers.set(id, { meta, proc: null, status: meta.installed ? 'apagado' : 'error', log: [], players: new Set(), task: meta.installed ? '' : T('e.installIncomplete') });
  }
}
function saveMeta(s) { saveJSON(metaFile(s.meta.id), s.meta); }

// Versiones vanilla anteriores a 1.18.1 traen Log4j vulnerable (Log4Shell)
function isVulnerable(meta) {
  return meta.type === 'vanilla' && /^1\.\d+/.test(meta.version) && cmpVersion(meta.version, '1.18.1') > 0;
}
function publicView(s) {
  const props = readProps(path.join(SERVERS_DIR, s.meta.id));
  const { mods, tasks, onlineUuids, ...meta } = s.meta;
  return {
    ...meta,
    status: s.status,
    task: s.task,
    players: [...s.players],
    backingUp: !!s.backingUp,
    whitelist: props['white-list'] === 'true',
    onlineMode: props['online-mode'] !== 'false',
    cracked: props['online-mode'] === 'false',
    protectedNames: (s.meta.protectedNames || []).map((x) => x.name),
    reservedNames: (s.meta.reservedNames || []).map((x) => ({ name: x.name, by: x.by })),
    pendingProtect: (s.pendingProtect || []).map((x) => x.name),
    unprotectedOps: props['online-mode'] === 'false' ? opNames(s).filter((n) => !(s.meta.protectedNames || []).some((x) => x.name.toLowerCase() === n.toLowerCase())) : [],
    crackedAuth: props['online-mode'] === 'false' && s.meta.crackedAuth && (authMod(s) || {}).enabled ? s.meta.crackedAuth.title : '',
    vulnerable: isVulnerable(s.meta),
  };
}
function emitServer(s) { broadcast('server', publicView(s)); }

function pushLog(s, line) {
  s.log.push(line);
  if (s.log.length > LOG_LIMIT) s.log.splice(0, s.log.length - LOG_LIMIT);
  broadcast('log', { id: s.meta.id, line });
}

function setStatus(s, status, task = '') {
  s.status = status;
  s.task = task;
  emitServer(s);
}

async function createServer(body) {
  const name = String(body.name || '').trim() || 'Mi servidor';
  const type = SERVER_TYPES.includes(body.type) ? body.type : 'paper';
  const version = String(body.version || '');
  const ram = Math.min(Math.max(parseInt(body.ram, 10) || 2048, 512), 32768);
  const port = parseInt(body.port, 10) || 25565;
  if (!body.eula) throw new Error(T('e.eula'));
  if (!version) throw new Error(T('e.pickVersion'));
  for (const o of servers.values()) if (o.meta.port === port) throw new Error(T('e.portUsed', { port, name: o.meta.name }));

  let id = slugify(name);
  let n = 2;
  while (servers.has(id) || fs.existsSync(path.join(SERVERS_DIR, id))) id = `${slugify(name)}-${n++}`;
  const dir = path.join(SERVERS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });

  const meta = { id, name, type, version, ram, port, java: 0, installed: false, created: new Date().toISOString() };
  const s = { meta, proc: null, status: 'instalando', log: [], players: new Set(), task: T('task.preparing') };
  servers.set(id, s);
  saveMeta(s);
  emitServer(s);

  (async () => {
    try {
      const r = await installServerFiles(s, type, version);
      Object.assign(meta, { java: r.java, launch: r.launch, loader: r.loader });
      fs.writeFileSync(path.join(dir, 'eula.txt'),
        `# Aceptado desde PanelMC el ${new Date().toISOString()} (https://aka.ms/MinecraftEULA)\neula=true\n`);
      writeProps(dir, {
        'server-port': port,
        'query.port': port,
        motd: String(body.motd || name).replace(/\n/g, ' '),
        'max-players': parseInt(body.maxPlayers, 10) || 10,
        gamemode: body.gamemode || 'survival',
        difficulty: body.difficulty || 'normal',
        'online-mode': body.onlineMode === false ? 'false' : 'true',
        'white-list': body.whitelist ? 'true' : 'false',
        pvp: body.pvp === false ? 'false' : 'true',
      });
      meta.installed = true;
      saveMeta(s);
      setStatus(s, 'apagado');
      pushLog(s, T('log.installed', { type: TYPE_NAMES[type], version, loader: meta.loader ? T('log.loader', { v: meta.loader }) : '', java: meta.java }));
    } catch (e) {
      setStatus(s, 'error', e.message);
      pushLog(s, T('log.installError', { e: e.message }));
    }
  })();
  return publicView(s);
}

const AIKAR = (big) => [
  '-XX:+IgnoreUnrecognizedVMOptions', '-XX:+UseG1GC', '-XX:+ParallelRefProcEnabled', '-XX:MaxGCPauseMillis=200', '-XX:+UnlockExperimentalVMOptions',
  '-XX:+DisableExplicitGC', '-XX:+AlwaysPreTouch', `-XX:G1NewSizePercent=${big ? 40 : 30}`, `-XX:G1MaxNewSizePercent=${big ? 50 : 40}`,
  `-XX:G1HeapRegionSize=${big ? '16M' : '8M'}`, `-XX:G1ReservePercent=${big ? 15 : 20}`, '-XX:G1HeapWastePercent=5',
  '-XX:G1MixedGCCountTarget=4', `-XX:InitiatingHeapOccupancyPercent=${big ? 20 : 15}`, '-XX:G1MixedGCLiveThresholdPercent=90',
  '-XX:G1RSetUpdatingPauseTimePercent=5', '-XX:SurvivorRatio=32', '-XX:+PerfDisableSharedMem', '-XX:MaxTenuringThreshold=1',
  '-Dusing.aikars.flags=https://mcflags.emc.gs', '-Daikars.new.flags=true',
];

function javaArgs(meta) {
  const max = meta.ram;
  const min = Math.min(meta.minRam || Math.min(1024, max), max);
  // Mitigación de Log4Shell (inofensiva en versiones ya parcheadas)
  const args = [`-Xms${min}M`, `-Xmx${max}M`, '-Dlog4j2.formatMsgNoLookups=true'];
  if ((meta.jvmPreset || 'aikar') === 'aikar') args.push(...AIKAR(max >= 12288));
  const extra = String(meta.jvmArgs || '').split(/\s+/).filter((a) => a && !/^-Xm[sx]/i.test(a) && a !== '-jar');
  const launch = meta.launch || { jar: 'server.jar' };
  if (launch.argsFile) args.push(...extra, '@' + launch.argsFile, 'nogui');
  else args.push(...extra, '-jar', launch.jar, 'nogui');
  return args;
}

async function startServer(s) {
  if (s.proc) throw new Error(T('e.running'));
  if (!s.meta.installed) throw new Error(T('e.notInstalled'));
  if (!(await portFree(s.meta.port))) throw new Error(T('e.portBusy', { port: s.meta.port }));
  setStatus(s, 'iniciando', T('task.prepJava'));
  const java = await ensureJava(s.meta.java || 21, (t) => setStatus(s, 'iniciando', t));
  const dir = path.join(SERVERS_DIR, s.meta.id);
  const args = javaArgs(s.meta);
  pushLog(s, T('log.starting', { ram: s.meta.ram, java: s.meta.java || 21 }));
  s.startedAt = Date.now();
  s.meta.dirty = true;
  if (isVulnerable(s.meta)) pushLog(s, T('log.vulnerable'));
  if (authKind(s)) { try { hardenAuth(s); } catch (e) { pushLog(s, T('log.warning', { w: e.message })); } }
  const proc = spawn(java, args, { cwd: dir, windowsHide: true });
  s.proc = proc;
  s.players.clear();
  setStatus(s, 'iniciando', T('task.world'));

  let buf = '';
  const onData = (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) handleLine(s, line);
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', (e) => pushLog(s, T('log.javaFail', { e: e.message })));
  proc.on('exit', (code) => {
    if (buf) handleLine(s, buf);
    s.proc = null;
    s.players.clear();
    pushLog(s, T('log.stopped', { code }));
    const crashed = !(code === 0 || s.stopping);
    notify(s, crashed ? 'crash' : 'stop', T(crashed ? 'dc.crash' : 'dc.stop', { name: s.meta.name, code }));
    setStatus(s, crashed ? 'error' : 'apagado', crashed ? T('e.crashed') : '');
    s.stopping = false;
    // Reinicio automático si se cae (no si se cae nada más arrancar, para evitar bucles)
    if (crashed && s.meta.autoRestart && Date.now() - s.startedAt > 60000) {
      pushLog(s, T('log.autoRestart'));
      setTimeout(() => { if (!s.proc && servers.has(s.meta.id)) startServer(s).catch((e) => pushLog(s, `[PanelMC] ${e.message}`)); }, 10000);
    }
  });
}

function waitForLine(s, re, ms) {
  return new Promise((resolve) => {
    const w = { re, resolve };
    (s.waiters = s.waiters || []).push(w);
    setTimeout(() => { s.waiters = s.waiters.filter((x) => x !== w); resolve(false); }, ms);
  });
}
function handleLine(s, line) {
  // Respuestas a la consulta automática de TPS: se leen pero no se muestran en la consola
  if (s.tpsQuietUntil > Date.now() && TPS_QUIET.test(line)) { parseTps(s, line); return; }
  if (s.secrets && s.secrets.size) for (const sec of s.secrets) line = line.split(sec).join('••••••');
  pushLog(s, line);
  if (s.waiters && s.waiters.length) {
    s.waiters = s.waiters.filter((w) => { if (w.re.test(line)) { w.resolve(true); return false; } return true; });
  }
  if (/Done \([\d.,]+s\)!/.test(line)) {
    setStatus(s, 'encendido');
    notify(s, 'start', T('dc.start', { name: s.meta.name }));
    if (authKind(s)) {
      // la primera vez el plugin crea su configuración al arrancar: se endurece y se recarga en caliente
      try { if (hardenAuth(s)) s.proc.stdin.write(AUTH_CMDS[authKind(s)].reload + '\n'); } catch (e) { pushLog(s, T('log.warning', { w: e.message })); }
      setTimeout(() => flushProtect(s), 1500);
    }
  }
  let m = line.match(/: (\w{2,16}) joined the game/);
  if (m && s.meta.cracked && s.proc) {
    // nombres reservados y nombres que imitan a otro cambiando mayúsculas ("vic" en vez de "Vic")
    const why = nameBlockReason(s, m[1]);
    if (why) kickPlayer(s, m[1], why);
  }
  // Comandos de chat para cualquier jugador: solo se aceptan con el plugin de registro activo,
  // porque el plugin no deja escribir en el chat hasta hacer /login (así nadie lo hace en nombre de otro).
  const chat = line.match(/\]: (?:\[Not Secure\] )?<(\w{3,16})> !(reservar|reserve|reservar-nome|reserver|reservieren|liberar|release|liberer|freigeben)\s*$/i);
  if (chat && authKind(s) && s.players.has(chat[1])) {
    const who = chat[1];
    if (/^(liberar|release|liberer|freigeben)$/i.test(chat[2])) {
      const mine = reservedList(s).find((x) => x.name === who && x.by === 'player');
      if (mine) { releaseName(s, who); tellPlayer(s, who, T('rs.tellReleased')); pushLog(s, T('log.reservedOff', { player: who })); }
    } else {
      const taken = reservedList(s).find((x) => x.name.toLowerCase() === who.toLowerCase());
      if (!taken || taken.by === 'player') {
        reserveName(s, who, 'player');
        tellPlayer(s, who, T('rs.tellReserved'));
        pushLog(s, T('log.reservedOn', { player: who }));
      }
    }
  }
  if (m) { s.players.add(m[1]); emitServer(s); notify(s, 'join', T('dc.join', { player: m[1], name: s.meta.name, n: s.players.size })); }
  m = line.match(/: (\w{2,16}) left the game/);
  if (m) { s.players.delete(m[1]); emitServer(s); notify(s, 'leave', T('dc.leave', { player: m[1], name: s.meta.name, n: s.players.size })); }
  if (/Failed to start the minecraft server|FAILED TO BIND TO PORT/i.test(line)) s.task = T('e.startFailed');
}

function sendCommand(s, cmd) {
  if (!s.proc) throw new Error(T('e.stopped'));
  pushLog(s, `> ${cmd}`);
  s.proc.stdin.write(cmd + '\n');
}

function stopServer(s, force = false) {
  return new Promise((resolve) => {
    if (!s.proc) return resolve();
    const proc = s.proc;
    s.stopping = true;
    setStatus(s, 'deteniendo');
    proc.once('exit', () => resolve());
    if (force) { proc.kill('SIGKILL'); return; }
    try { proc.stdin.write('stop\n'); } catch { /* ignore */ }
    setTimeout(() => { if (s.proc === proc) proc.kill('SIGKILL'); }, 45000);
  });
}

async function changeVersion(s, type, version) {
  if (s.proc) throw new Error(T('e.stopFirst'));
  if (s.status === 'instalando') throw new Error(T('e.installing'));
  type = SERVER_TYPES.includes(type) ? type : 'paper';
  if (!version) throw new Error(T('e.pickVersion'));
  const prev = { type: s.meta.type, version: s.meta.version };
  pushLog(s, T('log.changing', { from: `${TYPE_NAMES[prev.type]} ${prev.version}`, to: `${TYPE_NAMES[type]} ${version}` }));
  try {
    if (s.meta.installed) await createBackup(s, 'safety');
    const r = await installServerFiles(s, type, version);
    Object.assign(s.meta, { type, version, java: r.java, launch: r.launch, loader: r.loader, installed: true });
    saveMeta(s);
    setStatus(s, 'apagado');
    pushLog(s, T('log.changed', { to: `${TYPE_NAMES[type]} ${version}`, java: r.java }));
  } catch (e) {
    await fsp.rm(path.join(SERVERS_DIR, s.meta.id, 'server.jar.nuevo'), { force: true });
    setStatus(s, s.meta.installed ? 'apagado' : 'error', T('e.changeVersion', { e: e.message }));
    pushLog(s, T('log.changeError', { e: e.message }));
  }
}

// ---------------------------------------------------------------- avisos por Discord
// Se configura un webhook de Discord (Ajustes del canal > Integraciones > Webhooks).
const DISCORD_RE = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const DC_EVENTS = ['start', 'stop', 'crash', 'join', 'leave', 'backupFail'];
const dcQueue = [];
let dcBusy = false;
function discordCfg() {
  config.discord = config.discord || { url: '', events: { start: true, stop: true, crash: true, join: true, leave: false, backupFail: true } };
  return config.discord;
}
function notify(s, event, text) {
  const d = discordCfg();
  if (!d.url || !d.events[event] || (s && s.meta.discord === false)) return;
  const colors = { start: 0x5bbf4a, stop: 0x93a39a, crash: 0xe0584f, join: 0x5aa9e6, leave: 0x93a39a, backupFail: 0xe5a93b, test: 0x5bbf4a };
  dcQueue.push({ url: d.url, body: { username: 'PanelMC', embeds: [{ description: text, color: colors[event] || 0x5bbf4a, timestamp: new Date().toISOString() }] } });
  pumpDiscord();
}
async function pumpDiscord() {
  if (dcBusy) return;
  dcBusy = true;
  while (dcQueue.length) {
    const job = dcQueue[0];
    try {
      const r = await fetch(job.url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT }, body: JSON.stringify(job.body) });
      if (r.status === 429) { // Discord pide esperar
        const j = await r.json().catch(() => ({}));
        await new Promise((ok) => setTimeout(ok, Math.min(30000, (j.retry_after || 2) * 1000)));
        continue;
      }
      job.result = r.ok ? 'ok' : `HTTP ${r.status}`;
    } catch (e) { job.result = e.message; }
    dcQueue.shift();
    if (job.done) job.done(job.result);
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  dcBusy = false;
}
function testDiscord(url) {
  return new Promise((resolve) => {
    dcQueue.push({ url, body: { username: 'PanelMC', embeds: [{ description: T('dc.test'), color: 0x5bbf4a }] }, done: resolve });
    pumpDiscord();
  });
}

// ---------------------------------------------------------------- tareas programadas
// Cada tarea: { id, action: restart|backup|command|say|start|stop, when: daily|interval, time 'HH:MM', days [0..6], every (min), text, enabled }
const TASK_ACTIONS = ['restart', 'backup', 'command', 'say', 'start', 'stop'];
function cleanTask(t) {
  const action = TASK_ACTIONS.includes(t.action) ? t.action : 'say';
  const when = t.when === 'interval' ? 'interval' : 'daily';
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(t.time) ? t.time : '04:00';
  const days = Array.isArray(t.days) ? [...new Set(t.days.map(Number).filter((d) => d >= 0 && d <= 6))] : [0, 1, 2, 3, 4, 5, 6];
  const every = Math.min(Math.max(parseInt(t.every, 10) || 60, 5), 10080);
  const text = String(t.text || '').replace(/[\r\n]+/g, ' ').slice(0, 256);
  if ((action === 'command' || action === 'say') && !text.trim()) throw new Error(T('e.taskText'));
  return { id: t.id && /^[\w-]{1,40}$/.test(t.id) ? t.id : crypto.randomBytes(6).toString('hex'), action, when, time, days: days.length ? days : [0, 1, 2, 3, 4, 5, 6], every, text, enabled: t.enabled !== false, lastRun: t.lastRun || 0 };
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function runTask(s, task) {
  task.lastRun = Date.now();
  saveMeta(s);
  pushLog(s, T('log.task', { task: T('task.' + task.action) + (task.text ? `: ${task.text}` : '') }));
  const say = (msg) => { if (s.proc) s.proc.stdin.write(`say ${msg}\n`); };
  switch (task.action) {
    case 'say': say(task.text); break;
    case 'command': if (s.proc) { pushLog(s, `> ${task.text}`); s.proc.stdin.write(task.text.replace(/^\//, '') + '\n'); } break;
    case 'backup': await createBackup(s, 'auto'); break;
    case 'start': if (!s.proc) await startServer(s); break;
    case 'stop':
      if (s.proc) { say(T('sayStop', { s: 60 })); await sleep(50000); say(T('sayStop', { s: 10 })); await sleep(10000); await stopServer(s); }
      break;
    case 'restart':
      if (s.proc) {
        say(T('sayRestart', { s: 60 })); await sleep(50000);
        say(T('sayRestart', { s: 10 })); await sleep(10000);
        await stopServer(s);
        await startServer(s);
      }
      break;
  }
}
function taskDue(task, now) {
  if (!task.enabled) return false;
  if (task.when === 'interval') return now - (task.lastRun || 0) >= task.every * 60000 && now - (task.created || 0) >= task.every * 60000;
  const d = new Date(now);
  const [hh, mm] = task.time.split(':').map(Number);
  if (!task.days.includes(d.getDay()) || d.getHours() !== hh || d.getMinutes() !== mm) return false;
  return now - (task.lastRun || 0) > 90 * 1000;
}
setInterval(() => {
  const now = Date.now();
  for (const s of servers.values()) {
    if (!s.meta.installed) continue;
    for (const task of s.meta.tasks || []) {
      if (s.taskRunning || !taskDue(task, now)) continue;
      s.taskRunning = true;
      runTask(s, task).catch((e) => pushLog(s, T('log.taskFail', { e: e.message }))).finally(() => { s.taskRunning = false; });
    }
  }
}, 15000).unref();

// ---------------------------------------------------------------- administrador de archivos
// Solo dentro de la carpeta del servidor; los enlaces simbólicos que salen de ella se bloquean.
const TEXT_EXT = /\.(properties|json|json5|ya?ml|toml|txt|cfg|conf|ini|md|log|mcmeta|snbt|js|csv|xml|sk|lang|env|sh|bat|cmd)$/i;
function resolveInServer(s, rel) {
  const root = fs.realpathSync(path.join(SERVERS_DIR, s.meta.id));
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(root, clean);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(T('e.pathOutside'));
  if (fs.existsSync(target)) {
    const real = fs.realpathSync(target);
    if (real !== root && !real.startsWith(root + path.sep)) throw new Error(T('e.pathOutside'));
  }
  const r = path.relative(root, target).split(path.sep).join('/');
  // panelmc.json lo gestiona el panel (RAM, argumentos de Java...): no se edita a mano
  if (r.toLowerCase() === 'panelmc.json') throw new Error(T('e.pathOutside'));
  return { root, target, rel: r };
}
function safeName(n) {
  const name = String(n || '').trim();
  if (!name || name === '.' || name === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(name)) throw new Error(T('e.badName'));
  return name;
}
async function listDir(s, rel) {
  const { target, rel: r } = resolveInServer(s, rel);
  const entries = [];
  for (const e of await fsp.readdir(target, { withFileTypes: true })) {
    if (e.name === '.restaurando' || (!r && e.name.toLowerCase() === 'panelmc.json')) continue;
    const st = await fsp.lstat(path.join(target, e.name)).catch(() => null);
    if (!st) continue;
    entries.push({ name: e.name, dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs, text: !st.isDirectory() && TEXT_EXT.test(e.name) && st.size < 2 * 1048576 });
  }
  entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  return { path: r, entries };
}

// ---------------------------------------------------------------- modpack para amigos (.mrpack)
// Formato de Modrinth: lo importan Modrinth App, Prism Launcher, ATLauncher y otros con un clic.
const MRPACK_HOSTS = /^https:\/\/(cdn\.modrinth\.com|github\.com|raw\.githubusercontent\.com|gitlab\.com)\//;
async function hashFile(file) {
  const data = await fsp.readFile(file);
  return { sha1: crypto.createHash('sha1').update(data).digest('hex'), sha512: crypto.createHash('sha512').update(data).digest('hex'), size: data.length };
}
async function buildModpack(s) {
  if (modsKind(s) !== 'mods') throw new Error(T('e.modpackOnlyMods'));
  const dir = modsDir(s);
  const info = s.meta.mods || {};
  const files = [];
  const overrides = [];
  for (const file of fs.readdirSync(dir).filter((f) => /\.jar$/i.test(f))) {
    const rec = info[file] || {};
    if (rec.clientSide === 'unsupported') continue; // mods solo de servidor: el cliente no los necesita
    const full = path.join(dir, file);
    const h = await hashFile(full);
    if (rec.url && MRPACK_HOSTS.test(rec.url)) {
      files.push({ path: `mods/${file}`, hashes: { sha1: h.sha1, sha512: h.sha512 },
        env: { client: rec.clientSide === 'optional' ? 'optional' : 'required', server: 'required' }, downloads: [rec.url], fileSize: h.size });
    } else {
      overrides.push({ name: `overrides/mods/${file}`, file: full }); // CurseForge o subido a mano: va dentro del paquete
    }
  }
  const loaderKey = { fabric: 'fabric-loader', forge: 'forge', neoforge: 'neoforge' }[s.meta.type];
  const dependencies = { minecraft: s.meta.version };
  if (s.meta.loader) dependencies[loaderKey] = s.meta.loader;
  const index = { formatVersion: 1, game: 'minecraft', versionId: stamp(), name: s.meta.name,
    summary: `${TYPE_NAMES[s.meta.type]} ${s.meta.version} · PanelMC`, files, dependencies };
  const out = path.join(os.tmpdir(), `panelmc-${s.meta.id}-${Date.now()}.mrpack`);
  await ZIP.writeZip(out, [{ name: 'modrinth.index.json', data: Buffer.from(JSON.stringify(index, null, 2)) }, ...overrides]);
  return out;
}

// ---------------------------------------------------------------- estadísticas de uso
// Cada 5 s: CPU y RAM del proceso de cada servidor, TPS y jugadores. Se guarda 1 h (720 puntos).
const STATS_EVERY = 5000;
const STATS_KEEP = 720;
const TPS_QUIET = /TPS from last|Mean TPS|Mean tick time|Overall:|The game is running|Target tick rate|Average time per tick|Percentiles|^\s*(\[[^\]]*\]\s*)*:?\s*P\d\d|Tick rate|sprinting|frozen/i;
const system = { lastCpu: null, cpu: 0 };

function tpsCommand(meta) {
  if (meta.type === 'paper') return 'tps';
  if (meta.type === 'forge') return 'forge tps';
  if (meta.type === 'neoforge') return 'neoforge tps';
  // /tick query existe desde 1.20.3
  if (cmpVersion(meta.version, '1.20.3') <= 0) return 'tick query';
  return null;
}
function parseTps(s, line) {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, '').replace(/§./g, '');
  let m = clean.match(/TPS from last 1m, 5m, 15m:\D*?(\d+(?:\.\d+)?)/);
  if (m) return (s.tps = Math.min(20, parseFloat(m[1])));
  m = clean.match(/Overall:.*?Mean TPS:\s*([\d.]+)/i) || clean.match(/Overall:\s*([\d.]+)\s*TPS/i);
  if (m) return (s.tps = Math.min(20, parseFloat(m[1])));
  m = clean.match(/Average time per tick:\s*([\d.]+)\s*ms/i);
  if (m) { s.mspt = parseFloat(m[1]); return (s.tps = Math.min(20, 1000 / Math.max(s.mspt, 0.001))); }
}

// Tiempo de CPU acumulado (ms) y memoria (bytes) de varios procesos a la vez
async function processUsage(pids) {
  const out = {};
  if (!pids.length) return out;
  if (process.platform === 'linux') {
    const tick = 100; // USER_HZ casi siempre es 100
    for (const pid of pids) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const cpuMs = ((+f[11]) + (+f[12])) * (1000 / tick);
        const rss = (+f[21]) * 4096;
        out[pid] = { cpuMs, rss };
      } catch { /* el proceso terminó */ }
    }
    return out;
  }
  if (IS_WIN) {
    const script = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $([int64]$_.TotalProcessorTime.TotalMilliseconds) $($_.WorkingSet64)" }`;
    const txt = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]).catch(() => '');
    for (const l of txt.split(/\r?\n/)) {
      const [pid, cpuMs, rss] = l.trim().split(' ');
      if (pid) out[pid] = { cpuMs: +cpuMs, rss: +rss };
    }
    return out;
  }
  // macOS: ps da el tiempo de CPU como [[dd-]hh:]mm:ss.cc
  const txt = await run('ps', ['-o', 'pid=,time=,rss=', '-p', pids.join(',')]).catch(() => '');
  for (const l of txt.split('\n')) {
    const [pid, time, rss] = l.trim().split(/\s+/);
    if (!pid) continue;
    const parts = time.replace('-', ':').split(':').map(parseFloat).reverse();
    const sec = (parts[0] || 0) + (parts[1] || 0) * 60 + (parts[2] || 0) * 3600 + (parts[3] || 0) * 86400;
    out[pid] = { cpuMs: sec * 1000, rss: (+rss) * 1024 };
  }
  return out;
}

function systemCpu() {
  const t = os.cpus().reduce((a, c) => {
    const tot = Object.values(c.times).reduce((x, y) => x + y, 0);
    return { idle: a.idle + c.times.idle, total: a.total + tot };
  }, { idle: 0, total: 0 });
  if (system.lastCpu) {
    const dt = t.total - system.lastCpu.total;
    system.cpu = dt > 0 ? Math.round((1 - (t.idle - system.lastCpu.idle) / dt) * 1000) / 10 : 0;
  }
  system.lastCpu = t;
  return system.cpu;
}

async function sampleStats() {
  const now = Date.now();
  const cores = os.cpus().length || 1;
  const sysCpu = systemCpu();
  const running = [...servers.values()].filter((s) => s.proc && s.proc.pid);
  const usage = await processUsage(running.map((s) => s.proc.pid));
  for (const s of servers.values()) {
    s.stats = s.stats || [];
    let point;
    const u = s.proc && usage[s.proc.pid];
    if (u) {
      const prev = s.lastUsage && s.lastUsage.pid === s.proc.pid ? s.lastUsage : null;
      const cpu = prev ? Math.max(0, Math.min(100, ((u.cpuMs - prev.cpuMs) / ((now - prev.t) * cores)) * 100)) : null;
      s.lastUsage = { pid: s.proc.pid, cpuMs: u.cpuMs, t: now };
      point = { t: now, cpu: cpu == null ? null : Math.round(cpu * 10) / 10, ram: Math.round(u.rss / 1048576),
        tps: s.status === 'encendido' && s.tps != null ? Math.round(s.tps * 10) / 10 : null, players: s.players.size };
    } else {
      s.lastUsage = null;
      s.tps = null;
      if (!s.stats.length || s.stats[s.stats.length - 1].cpu == null && s.stats[s.stats.length - 1].ram == null && now - s.stats[s.stats.length - 1].t < 60000) continue;
      point = { t: now, cpu: null, ram: null, tps: null, players: 0 };
    }
    s.stats.push(point);
    if (s.stats.length > STATS_KEEP) s.stats.splice(0, s.stats.length - STATS_KEEP);
    broadcast('stats', { id: s.meta.id, point, system: { cpu: sysCpu, memUsed: Math.round((os.totalmem() - os.freemem()) / 1048576) } });
  }
}
let sampling = false;
setInterval(() => {
  if (sampling) return;
  sampling = true;
  sampleStats().catch(() => {}).finally(() => { sampling = false; });
}, STATS_EVERY).unref();

// Pide el TPS al servidor cada 10 s (la respuesta no aparece en la consola)
setInterval(() => {
  for (const s of servers.values()) {
    if (!s.proc || s.status !== 'encendido' || s.backingUp) continue;
    const cmd = tpsCommand(s.meta);
    if (!cmd) continue;
    s.tpsQuietUntil = Date.now() + 3000;
    try { s.proc.stdin.write(cmd + '\n'); } catch { /* ignorar */ }
  }
}, 10000).unref();

// ---------------------------------------------------------------- copias de seguridad
// Se guardan en datos/copias/<servidor>/ como .tar.gz (tar viene con Windows 10+, macOS y Linux).
// Se excluye lo que se puede volver a descargar (jar del servidor, librerías, logs).
const BACKUP_SKIP = new Set(['libraries', 'logs', 'cache', 'versions', 'crash-reports', '.fabric', '.restaurando', 'panelmc.json', 'debug']);
const BACKUP_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_(manual|auto|safety)\.tar\.gz$/;

function backupDir(s) { const d = path.join(BACKUPS_DIR, s.meta.id); fs.mkdirSync(d, { recursive: true }); return d; }
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}
function listBackups(s) {
  const d = backupDir(s);
  return fs.readdirSync(d).filter((f) => BACKUP_RE.test(f)).map((file) => {
    const st = fs.statSync(path.join(d, file));
    return { file, kind: file.match(BACKUP_RE)[1], date: st.mtimeMs, sizeMb: +(st.size / 1048576).toFixed(1) };
  }).sort((a, b) => b.date - a.date);
}
function safeBackupFile(s, file) {
  const f = path.basename(String(file || ''));
  if (!BACKUP_RE.test(f) || !fs.existsSync(path.join(backupDir(s), f))) throw new Error(T('e.backupNotFound'));
  return path.join(backupDir(s), f);
}
// tar devuelve 1 si un archivo cambió mientras se leía: la copia sigue siendo válida
function runTar(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('tar', args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, _o, stderr) => {
      if (!err || err.code === 1) return resolve();
      reject(new Error(T('e.tar', { e: (stderr || err.message).trim().split('\n').pop() })));
    });
  });
}

async function createBackup(s, kind = 'manual') {
  if (s.backingUp) throw new Error(T('e.backupBusy'));
  const dir = path.join(SERVERS_DIR, s.meta.id);
  const entries = fs.readdirSync(dir).filter((f) => !BACKUP_SKIP.has(f) && !/\.(jar|jar\.bak|jar\.nuevo|part|log)$/i.test(f) && !/^instalador/.test(f));
  if (!entries.length) return null;
  s.backingUp = true;
  emitServer(s);
  const live = !!s.proc && s.status === 'encendido';
  try {
    if (live) {
      // Pausar el guardado automático y forzar que el mundo se escriba en disco
      s.proc.stdin.write('save-off\n');
      s.proc.stdin.write('save-all flush\n');
      await waitForLine(s, /Saved the game|Saved the world|ThreadedAnvilChunkStorage.*All dimensions are saved/i, 60000);
    }
    const name = `${stamp()}_${kind}.tar.gz`;
    const out = path.join(backupDir(s), name);
    await runTar(['-czf', out + '.part', ...entries], dir);
    await fsp.rename(out + '.part', out);
    s.meta.lastBackup = Date.now();
    s.meta.dirty = !!s.proc;
    saveMeta(s);
    pruneBackups(s);
    pushLog(s, T('log.backupDone', { name, mb: (fs.statSync(out).size / 1048576).toFixed(1) }));
    return name;
  } catch (e) {
    pushLog(s, T('log.backupFail', { e: e.message }));
    notify(s, 'backupFail', T('dc.backupFail', { name: s.meta.name, e: e.message }));
    throw e;
  } finally {
    if (live && s.proc) s.proc.stdin.write('save-on\n');
    s.backingUp = false;
    emitServer(s);
  }
}

function pruneBackups(s) {
  const keep = { auto: Math.max(1, s.meta.backupKeep || 10), safety: 5 };
  for (const kind of Object.keys(keep)) {
    listBackups(s).filter((b) => b.kind === kind).slice(keep[kind])
      .forEach((b) => fs.rmSync(path.join(backupDir(s), b.file), { force: true }));
  }
}

async function restoreBackup(s, file) {
  if (s.proc) throw new Error(T('e.stopFirstRestore'));
  if (s.status === 'instalando' || s.backingUp) throw new Error(T('e.installing'));
  const archive = safeBackupFile(s, file);
  const dir = path.join(SERVERS_DIR, s.meta.id);
  setStatus(s, 'instalando', T('task.restoring'));
  try {
    await createBackup(s, 'safety');
    const tmp = path.join(dir, '.restaurando');
    await fsp.rm(tmp, { recursive: true, force: true });
    await fsp.mkdir(tmp);
    await runTar(['-xzf', archive], tmp);
    for (const entry of await fsp.readdir(tmp)) {
      await fsp.rm(path.join(dir, entry), { recursive: true, force: true });
      await fsp.rename(path.join(tmp, entry), path.join(dir, entry));
    }
    await fsp.rm(tmp, { recursive: true, force: true });
    const port = parseInt(readProps(dir)['server-port'], 10);
    if (port) s.meta.port = port;
    saveMeta(s);
    setStatus(s, 'apagado');
    pushLog(s, T('log.restored', { name: path.basename(archive) }));
  } catch (e) {
    setStatus(s, 'apagado', T('e.restore', { e: e.message }));
    throw e;
  }
}

// Revisa cada minuto si toca una copia automática (solo si el servidor se usó desde la última)
setInterval(() => {
  for (const s of servers.values()) {
    const hours = s.meta.backupHours ?? 12;
    if (!hours || !s.meta.installed || s.backingUp || s.status === 'instalando') continue;
    if (!s.proc && !s.meta.dirty) continue;
    if (Date.now() - (s.meta.lastBackup || 0) < hours * 3600 * 1000) continue;
    createBackup(s, 'auto').catch(() => {});
  }
}, 60 * 1000).unref();

// ---------------------------------------------------------------- mods y plugins
// Modrinth funciona sin clave. CurseForge pide una clave de API gratuita (console.curseforge.com).
const MODRINTH = process.env.MODRINTH_API || 'https://api.modrinth.com/v2';
const CURSEFORGE = process.env.CURSEFORGE_API || 'https://api.curseforge.com/v1';
const CF_LOADER = { forge: 1, fabric: 4, neoforge: 6 };
const MR_LOADERS = { paper: ['paper', 'spigot', 'bukkit'], fabric: ['fabric'], forge: ['forge'], neoforge: ['neoforge'] };

function modsKind(s) {
  if (s.meta.type === 'paper') return 'plugins';
  if (['fabric', 'forge', 'neoforge'].includes(s.meta.type)) return 'mods';
  return null;
}
function modsDir(s) {
  const kind = modsKind(s);
  if (!kind) throw new Error(T('e.vanillaMods'));
  const d = path.join(SERVERS_DIR, s.meta.id, kind);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function safeJarName(name) {
  const f = path.basename(String(name || ''));
  if (!/^[^\\/:*?"<>|]+\.jar(\.disabled)?$/i.test(f)) throw new Error(T('e.notJar'));
  return f;
}
function modKey(file) { return file.replace(/\.disabled$/, ''); }

function listMods(s) {
  const kind = modsKind(s);
  if (!kind) return { kind: null, mods: [] };
  const dir = modsDir(s);
  const info = s.meta.mods || {};
  const mods = fs.readdirSync(dir).filter((f) => /\.jar(\.disabled)?$/i.test(f)).map((file) => {
    const i = info[modKey(file)] || {};
    return { file, enabled: !file.endsWith('.disabled'), title: i.title || modKey(file).replace(/\.jar$/i, ''), version: i.version || '',
      source: i.source || 'manual', projectId: i.projectId || '', pageUrl: i.pageUrl || '', iconUrl: i.iconUrl || '',
      sizeKb: Math.round(fs.statSync(path.join(dir, file)).size / 1024) };
  }).sort((a, b) => a.title.localeCompare(b.title));
  return { kind, mods };
}

function installedIds(s) {
  const ids = new Set();
  for (const m of listMods(s).mods) if (m.projectId) ids.add(`${m.source}:${m.projectId}`);
  return ids;
}

async function getJSONH(url, headers) {
  let r;
  try { r = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...headers } }); } catch {
    throw new Error(T('e.connect', { host: new URL(url).host }));
  }
  if (r.status === 403 && url.startsWith(CURSEFORGE)) throw new Error(T('e.cfKeyBad'));
  if (!r.ok) throw new Error(T('e.http', { code: r.status, host: new URL(url).host }));
  return r.json();
}
function cf(pathAndQuery) {
  if (!config.curseforgeKey) throw new Error(T('e.cfKeyMissing'));
  return getJSONH(CURSEFORGE + pathAndQuery, { 'x-api-key': config.curseforgeKey, Accept: 'application/json' });
}

async function searchMods(s, source, query, offset = 0) {
  const kind = modsKind(s);
  if (!kind) throw new Error(T('e.vanillaMods'));
  const v = s.meta.version;
  const have = installedIds(s);
  if (source === 'curseforge') {
    const q = new URLSearchParams({ gameId: '432', classId: kind === 'plugins' ? '5' : '6', searchFilter: query || '',
      sortField: query ? '1' : '2', sortOrder: 'desc', pageSize: '20', index: String(offset) });
    if (kind === 'mods') { q.set('gameVersion', v); q.set('modLoaderType', String(CF_LOADER[s.meta.type])); }
    const j = await cf('/mods/search?' + q);
    return j.data.map((m) => ({ source: 'curseforge', id: String(m.id), title: m.name, description: m.summary, author: (m.authors[0] || {}).name || '',
      downloads: m.downloadCount, iconUrl: m.logo ? safeUrl(m.logo.thumbnailUrl) : '', pageUrl: safeUrl(m.links && m.links.websiteUrl), installed: have.has(`curseforge:${m.id}`) }));
  }
  const loaders = MR_LOADERS[s.meta.type];
  const facets = [loaders.map((l) => `categories:${l}`), [`versions:${v}`], [`project_type:${kind === 'plugins' ? 'plugin' : 'mod'}`]];
  if (kind === 'mods') facets.push(['server_side:required', 'server_side:optional']);
  const q = new URLSearchParams({ query: query || '', facets: JSON.stringify(facets), limit: '20', offset: String(offset), index: query ? 'relevance' : 'downloads' });
  const j = await getJSONH(`${MODRINTH}/search?${q}`);
  return j.hits.map((h) => ({ source: 'modrinth', id: h.project_id, title: h.title, description: h.description, author: h.author,
    downloads: h.downloads, iconUrl: safeUrl(h.icon_url), pageUrl: `https://modrinth.com/${h.project_type}/${h.slug}`,
    clientOnly: h.server_side === 'unsupported', installed: have.has(`modrinth:${h.project_id}`) }));
}

function safeUrl(u) { return /^https:\/\//i.test(String(u || '')) ? String(u) : ''; }

async function saveModFile(s, url, file, record, expect) {
  const dir = modsDir(s);
  // quitar versiones anteriores del mismo mod (así "instalar" también sirve para actualizar)
  for (const m of listMods(s).mods) {
    if (m.projectId && m.projectId === record.projectId && m.source === record.source && m.file !== file) {
      await fsp.rm(path.join(dir, m.file), { force: true });
      delete s.meta.mods[modKey(m.file)];
    }
  }
  await download(url, path.join(dir, file), null, expect);
  s.meta.mods = s.meta.mods || {};
  s.meta.mods[modKey(file)] = record;
  saveMeta(s);
}

async function installMod(s, source, id, seen = new Set(), depth = 0, warnings = []) {
  if (seen.has(`${source}:${id}`) || depth > 6) return [];
  seen.add(`${source}:${id}`);
  const v = s.meta.version;
  const installed = [];
  if (source === 'curseforge') {
    const kind = modsKind(s);
    const mod = (await cf(`/mods/${id}`)).data;
    const q = new URLSearchParams({ pageSize: '50' });
    if (kind === 'mods') { q.set('gameVersion', v); q.set('modLoaderType', String(CF_LOADER[s.meta.type])); }
    let files = (await cf(`/mods/${id}/files?${q}`)).data || [];
    if (kind === 'plugins') files = files.filter((f) => (f.gameVersions || []).some((g) => v.startsWith(g) || g === v));
    files.sort((a, b) => (a.releaseType - b.releaseType) || (new Date(b.fileDate) - new Date(a.fileDate)));
    const f = files[0];
    if (!f) throw new Error(T('e.noModFile', { name: mod.name, type: TYPE_NAMES[s.meta.type], version: v }));
    if (!f.downloadUrl) throw new Error(T('e.cfBlocked', { name: mod.name, url: mod.links.websiteUrl }));
    const sha1 = (f.hashes || []).find((h) => h.algo === 1);
    await saveModFile(s, f.downloadUrl, safeJarName(f.fileName), { source, projectId: String(id), title: mod.name, version: f.displayName,
      pageUrl: safeUrl(mod.links.websiteUrl), iconUrl: mod.logo ? safeUrl(mod.logo.thumbnailUrl) : '' }, sha1 ? { algo: 'sha1', value: sha1.value } : null);
    installed.push(mod.name);
    const have = installedIds(s);
    for (const d of f.dependencies || []) {
      if (d.relationType === 3 && !have.has(`curseforge:${d.modId}`)) {
        try { installed.push(...await installMod(s, source, String(d.modId), seen, depth + 1, warnings)); } catch (e) { warnings.push(T('e.dependency', { e: e.message })); }
      }
    }
    return installed;
  }
  const project = await getJSONH(`${MODRINTH}/project/${encodeURIComponent(id)}`);
  const q = new URLSearchParams({ loaders: JSON.stringify(MR_LOADERS[s.meta.type] || []), game_versions: JSON.stringify([v]) });
  const versions = await getJSONH(`${MODRINTH}/project/${encodeURIComponent(id)}/version?${q}`);
  const ver = versions.find((x) => x.version_type === 'release') || versions[0];
  if (!ver) throw new Error(T('e.noModFile', { name: project.title, type: TYPE_NAMES[s.meta.type], version: v }));
  const file = ver.files.find((f) => f.primary) || ver.files[0];
  const h = file.hashes || {};
  await saveModFile(s, file.url, safeJarName(file.filename), { source, projectId: project.id, title: project.title, version: ver.version_number,
    pageUrl: `https://modrinth.com/${project.project_type}/${project.slug}`, iconUrl: safeUrl(project.icon_url),
    url: file.url, sha1: h.sha1 || '', sha512: h.sha512 || '', clientSide: project.client_side || '', serverSide: project.server_side || '' },
  h.sha512 ? { algo: 'sha512', value: h.sha512 } : h.sha1 ? { algo: 'sha1', value: h.sha1 } : null);
  installed.push(project.title);
  const have = installedIds(s);
  for (const d of ver.dependencies || []) {
    if (d.dependency_type === 'required' && d.project_id && !have.has(`modrinth:${d.project_id}`)) {
      try { installed.push(...await installMod(s, source, d.project_id, seen, depth + 1, warnings)); } catch (e) { warnings.push(T('e.dependency', { e: e.message })); }
    }
  }
  return installed;
}

// ---------------------------------------------------------------- modo "Cracked" (cuentas no oficiales)
// Sin verificación de Mojang cualquiera puede entrar con cualquier nombre, así que se instala a la vez
// un plugin de registro con contraseña (/register y /login) para que nadie use el nombre de otro.
const AUTH_PLUGINS = { paper: 'authmereloaded', fabric: 'easyauth', neoforge: 'easyauth' };

function offlineUuid(name) {
  const h = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  h[6] = (h[6] & 0x0f) | 0x30;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
// La lista blanca y los op se guardan por UUID, y el UUID de un jugador cambia al pasar a modo cracked:
// se convierten para que nadie se quede fuera, y se guardan los originales para volver atrás.
function convertPlayerLists(s, toOffline) {
  const dir = path.join(SERVERS_DIR, s.meta.id);
  const backup = s.meta.onlineUuids || {};
  for (const f of ['whitelist.json', 'ops.json']) {
    const file = path.join(dir, f);
    let list;
    try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      if (!e || typeof e.name !== 'string') continue;
      const key = e.name.toLowerCase();
      if (toOffline) {
        if (e.uuid && e.uuid !== offlineUuid(e.name)) backup[key] = e.uuid;
        e.uuid = offlineUuid(e.name);
      } else if (backup[key]) e.uuid = backup[key];
    }
    fs.writeFileSync(file, JSON.stringify(list, null, 2));
  }
  s.meta.onlineUuids = backup;
}
function authMod(s) {
  const a = s.meta.crackedAuth;
  return a ? listMods(s).mods.find((m) => m.source === 'modrinth' && m.projectId === a.projectId) : null;
}
async function setCracked(s, on, force) {
  if (s.proc || s.status === 'instalando') throw new Error(T('e.stopFirstCracked'));
  const dir = path.join(SERVERS_DIR, s.meta.id);
  const warnings = [];
  if (on) {
    const slug = AUTH_PLUGINS[s.meta.type];
    if (!slug && !force) return { needForce: true };
    if (slug) {
      const have = authMod(s);
      if (have && !have.enabled) await fsp.rename(path.join(modsDir(s), have.file), path.join(modsDir(s), modKey(have.file)));
      if (!have) {
        // si falla la descarga no se cambia nada: mejor seguir cerrado que abierto sin protección
        const project = await getJSONH(`${MODRINTH}/project/${slug}`);
        const names = await installMod(s, 'modrinth', project.id, new Set(), 0, warnings);
        s.meta.crackedAuth = { projectId: project.id, title: project.title };
        pushLog(s, T('log.modsInstalled', { names: names.join(', ') }));
      }
    }
    writeProps(dir, { 'online-mode': 'false', 'enforce-secure-profile': 'false' });
    convertPlayerLists(s, true);
    s.meta.cracked = true;
    try { hardenAuth(s); } catch { /* se reintenta al arrancar */ }
    pushLog(s, T(slug ? 'log.crackedOn' : 'log.crackedOnNoAuth', { name: (s.meta.crackedAuth || {}).title || '' }));
  } else {
    const have = authMod(s);
    if (have && have.enabled) await fsp.rename(path.join(modsDir(s), have.file), path.join(modsDir(s), have.file + '.disabled'));
    writeProps(dir, { 'online-mode': 'true', 'enforce-secure-profile': 'true' });
    convertPlayerLists(s, false);
    s.meta.cracked = false;
    pushLog(s, T('log.crackedOff'));
  }
  saveMeta(s);
  emitServer(s);
  return { ok: true, warnings, auth: on ? (s.meta.crackedAuth && authMod(s) ? s.meta.crackedAuth.title : '') : '' };
}

// --- Blindaje del modo Cracked
// Con el túnel de playit todos los jugadores llegan desde la misma IP local, así que cualquier
// "recordar sesión por IP" dejaría entrar a otro con tu nombre sin contraseña: se desactiva siempre.
const AUTH_CMDS = {
  authmereloaded: { register: (n, p) => [`authme register ${n} ${p}`, `authme password ${n} ${p}`], reload: 'authme reload' },
  easyauth: { register: (n, p) => [`auth register ${n} ${p}`, `auth update ${n} ${p}`], reload: 'auth reload' },
};
function authKind(s) { return s.meta.cracked && (authMod(s) || {}).enabled ? AUTH_PLUGINS[s.meta.type] : null; }

function setYamlKey(text, parent, leaf, value) {
  const stack = [];
  let changed = false;
  const out = text.split('\n').map((line) => {
    const m = line.match(/^(\s*)([\w.-]+):(\s*)([^#\n]*?)(\s+#.*)?\r?$/);
    if (!m || /^\s*#/.test(line)) return line;
    const indent = m[1].length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const par = stack.length ? stack[stack.length - 1].key : '';
    stack.push({ indent, key: m[2] });
    if (m[2] === leaf && (!parent || par === parent) && m[4] !== '' && m[4] !== value) {
      changed = true;
      return `${m[1]}${m[2]}: ${value}${m[5] || ''}`;
    }
    return line;
  });
  return { text: out.join('\n'), changed };
}
function hardenAuth(s) {
  const dir = path.join(SERVERS_DIR, s.meta.id);
  const kind = authKind(s);
  let changed = false;
  if (kind === 'authmereloaded') {
    const file = path.join(dir, 'plugins', 'AuthMe', 'config.yml');
    if (!fs.existsSync(file)) return false;
    let text = fs.readFileSync(file, 'utf8');
    for (const [parent, leaf, value] of [
      ['sessions', 'enabled', 'false'],          // nada de entrar sin contraseña por "misma IP"
      ['', 'maxRegPerIp', '0'],                  // con el túnel todos comparten IP: si no, solo se registraría uno
      ['', 'preventOtherCase', 'true'],          // "vic" no puede entrar si "Vic" ya está registrado
    ]) { const r = setYamlKey(text, parent, leaf, value); text = r.text; changed = changed || r.changed; }
    if (changed) fs.writeFileSync(file, text);
  } else if (kind === 'easyauth') {
    const cdir = path.join(dir, 'config', 'EasyAuth');
    if (!fs.existsSync(cdir)) return false;
    for (const f of fs.readdirSync(cdir).filter((x) => /\.(conf|json)$/.test(x))) {
      const file = path.join(cdir, f);
      const text = fs.readFileSync(file, 'utf8');
      const next = text.replace(/("?sessionTimeoutTime"?\s*[=:]\s*)(-?\d+)/g, (m0, k, v) => (v === '-1' ? m0 : k + '-1'));
      if (next !== text) { fs.writeFileSync(file, next); changed = true; }
    }
  }
  if (changed) pushLog(s, T('log.authHardened'));
  return changed;
}
function writeSecret(s, cmd, secret) {
  s.secrets = s.secrets || new Set();
  s.secrets.add(secret);
  setTimeout(() => s.secrets.delete(secret), 120000);
  s.proc.stdin.write(cmd + '\n'); // sin pasar por sendCommand: la contraseña no se muestra en la consola
}
function flushProtect(s) {
  const kind = authKind(s);
  if (!kind || !s.proc || !s.pendingProtect || !s.pendingProtect.length) return;
  const list = s.meta.protectedNames || [];
  for (const { name, password } of s.pendingProtect.splice(0)) {
    for (const cmd of AUTH_CMDS[kind].register(name, password)) writeSecret(s, cmd, password);
    const i = list.findIndex((x) => x.name.toLowerCase() === name.toLowerCase());
    if (i >= 0) list.splice(i, 1);
    list.push({ name, at: Date.now() });
    pushLog(s, T('log.protected', { name }));
  }
  s.meta.protectedNames = list;
  saveMeta(s);
  emitServer(s);
}
// Nombres reservados: 'panel' = bloqueado para todos (nadie entra con él); 'player' = el propio jugador,
// ya identificado con /login, pidió que nadie use variantes de su nombre. En ambos casos se bloquean las mayúsculas cambiadas.
function reservedList(s) { return s.meta.reservedNames || []; }
function reserveName(s, name, by) {
  const list = reservedList(s).filter((x) => x.name.toLowerCase() !== name.toLowerCase());
  list.push({ name, by, at: Date.now() });
  s.meta.reservedNames = list;
  saveMeta(s);
  emitServer(s);
}
function releaseName(s, name) {
  s.meta.reservedNames = reservedList(s).filter((x) => x.name.toLowerCase() !== name.toLowerCase());
  saveMeta(s);
  emitServer(s);
}
// ¿Debe expulsarse a este jugador al entrar? Devuelve la clave del motivo o null.
function nameBlockReason(s, player) {
  const low = player.toLowerCase();
  if (reservedList(s).some((x) => x.by === 'panel' && x.name.toLowerCase() === low)) return 'kick.reserved';
  const owners = [...(s.meta.protectedNames || []).map((x) => x.name), ...reservedList(s).map((x) => x.name), ...opNames(s)];
  if (owners.some((p) => p !== player && p.toLowerCase() === low)) return 'kick.lookalike';
  return null;
}
function kickPlayer(s, player, reasonKey) {
  if (!s.proc) return;
  s.proc.stdin.write(`kick ${player} ${T(reasonKey)}\n`);
  pushLog(s, T(reasonKey === 'kick.reserved' ? 'log.reservedKick' : 'log.lookalike', { player }));
}
function tellPlayer(s, player, text) { if (s.proc) s.proc.stdin.write(`tell ${player} ${text}\n`); }
function opNames(s) {
  try { return JSON.parse(fs.readFileSync(path.join(SERVERS_DIR, s.meta.id, 'ops.json'), 'utf8')).map((o) => o.name).filter(Boolean); } catch { return []; }
}

// ---------------------------------------------------------------- túnel playit.gg
const tunnel = { proc: null, status: 'apagado', log: [], claimUrl: '', addresses: [], error: '' };

function playitAsset() {
  const a = process.arch;
  if (IS_WIN) return ['playit-windows-x86_64-signed.exe', 'playit-windows-x86_64.exe'];
  if (process.platform === 'linux') return [a === 'arm64' ? 'playit-linux-aarch64' : a === 'arm' ? 'playit-linux-armv7' : 'playit-linux-amd64'];
  return []; // macOS: no hay binario oficial, se usa uno instalado por el usuario
}

async function whichPlayit() {
  if (config.playitPath && fs.existsSync(config.playitPath)) return config.playitPath;
  const local = path.join(TOOLS_DIR, IS_WIN ? 'playit.exe' : 'playit');
  if (fs.existsSync(local)) return local;
  try {
    const out = await run(IS_WIN ? 'where' : 'which', ['playit']);
    const p = out.split(/\r?\n/)[0].trim();
    if (p) return p;
  } catch { /* no está en el PATH */ }
  return null;
}

function tunnelView() {
  const { proc, ...rest } = tunnel;
  return { ...rest, log: tunnel.log.slice(-200) };
}
function emitTunnel() { broadcast('tunnel', tunnelView()); }
function tunnelLog(line) {
  // quitar códigos de color de la terminal
  const clean = line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
  if (!clean) return;
  tunnel.log.push(clean);
  if (tunnel.log.length > 500) tunnel.log.splice(0, tunnel.log.length - 500);
  const claim = clean.match(/https:\/\/playit\.gg\/(?:claim|mc)\/[\w\-/]+/i);
  if (claim) tunnel.claimUrl = claim[0];
  const addrs = clean.match(/[a-z0-9.\-]+\.(?:joinmc\.link|ply\.gg|playit\.gg|at\.ply\.gg)(?::\d+)?/gi) || [];
  for (const ad of addrs) if (!/^(www\.)?playit\.gg$/i.test(ad) && !tunnel.addresses.includes(ad)) tunnel.addresses.push(ad);
  if (/tunnel running|tunnels? (?:are )?(?:active|running)|agent registered/i.test(clean)) tunnel.status = 'encendido';
  emitTunnel();
}

async function startTunnel() {
  if (tunnel.proc) return;
  tunnel.error = '';
  tunnel.status = 'iniciando';
  emitTunnel();
  let bin = await whichPlayit();
  if (!bin) {
    const assets = playitAsset();
    if (!assets.length) {
      tunnel.status = 'apagado';
      tunnel.error = T('e.playitMac');
      emitTunnel();
      return;
    }
    const dest = path.join(TOOLS_DIR, IS_WIN ? 'playit.exe' : 'playit');
    let ok = false;
    for (const asset of assets) {
      try {
        await download(`https://github.com/playit-cloud/playit-agent/releases/latest/download/${asset}`, dest,
          (p) => { tunnel.status = 'descargando'; tunnel.progress = p; emitTunnel(); });
        ok = true; break;
      } catch { /* probar el siguiente */ }
    }
    if (!ok) {
      tunnel.status = 'apagado';
      tunnel.error = T('e.playitDownload');
      emitTunnel();
      return;
    }
    if (!IS_WIN) await fsp.chmod(dest, 0o755);
    bin = dest;
  }
  tunnel.progress = 0;
  tunnelLog(T('log.playitStart', { bin }));
  const proc = spawn(bin, [], { cwd: TOOLS_DIR, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } });
  tunnel.proc = proc;
  tunnel.status = 'conectando';
  emitTunnel();
  let buf = '';
  const onData = (c) => {
    buf += c.toString('utf8');
    const lines = buf.split(/\r?\n|\r/);
    buf = lines.pop();
    lines.forEach(tunnelLog);
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', (e) => { tunnel.error = T('e.playitOpen', { e: e.message }); emitTunnel(); });
  proc.on('exit', (code) => {
    tunnel.proc = null;
    tunnel.status = 'apagado';
    tunnelLog(T('log.playitExit', { code }));
  });
}

function stopTunnel() {
  if (tunnel.proc) tunnel.proc.kill();
}

// ---------------------------------------------------------------- red
let publicIpCache = { t: 0, ip: '' };
async function networkInfo() {
  const lan = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) lan.push(i.address);
  }
  if (Date.now() - publicIpCache.t > 5 * 60 * 1000) {
    try {
      const r = await fetch('https://api.ipify.org?format=json', { headers: { 'User-Agent': USER_AGENT } });
      publicIpCache = { t: Date.now(), ip: (await r.json()).ip };
    } catch { publicIpCache = { t: Date.now(), ip: '' }; }
  }
  return { lan, publicIp: publicIpCache.ip, totalRamMb: Math.round(os.totalmem() / 1048576) };
}

// ---------------------------------------------------------------- HTTP
const PUBLIC_DIR = path.join(ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}

const EDITABLE_PROPS = [
  // general / jugadores
  'motd', 'max-players', 'gamemode', 'force-gamemode', 'difficulty', 'hardcore', 'pvp', 'online-mode', 'white-list', 'enforce-whitelist',
  'allow-flight', 'player-idle-timeout', 'op-permission-level', 'hide-online-players', 'enable-command-block', 'spawn-protection',
  // mundo
  'level-name', 'level-seed', 'level-type', 'generate-structures', 'allow-nether', 'spawn-monsters', 'spawn-animals', 'spawn-npcs', 'max-world-size',
  // rendimiento
  'view-distance', 'simulation-distance', 'max-tick-time', 'entity-broadcast-range-percentage', 'sync-chunk-writes', 'max-chained-neighbor-updates',
  // red
  'network-compression-threshold', 'rate-limit', 'enforce-secure-profile', 'prevent-proxy-connections', 'use-native-transport', 'enable-status', 'enable-query',
];
const PROP_DEFAULTS = {
  gamemode: 'survival', difficulty: 'easy', 'force-gamemode': 'false', 'enforce-whitelist': 'false', 'player-idle-timeout': '0', 'op-permission-level': '4', 'hide-online-players': 'false',
  'level-name': 'world', 'level-type': 'minecraft:normal', 'generate-structures': 'true', 'allow-nether': 'true', 'spawn-monsters': 'true',
  'spawn-animals': 'true', 'spawn-npcs': 'true', 'max-world-size': '29999984', 'view-distance': '10', 'simulation-distance': '10',
  'max-tick-time': '60000', 'entity-broadcast-range-percentage': '100', 'sync-chunk-writes': 'true', 'max-chained-neighbor-updates': '1000000',
  'network-compression-threshold': '256', 'rate-limit': '0', 'enforce-secure-profile': 'true', 'prevent-proxy-connections': 'false',
  'use-native-transport': 'true', 'enable-status': 'true', 'enable-query': 'false', 'spawn-protection': '16', 'hardcore': 'false',
  'allow-flight': 'false', 'enable-command-block': 'false', 'max-players': '20', 'pvp': 'true', 'online-mode': 'true', 'white-list': 'false',
};

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // sin "api"
  const method = req.method;

  // Contra CSRF: los cambios solo se aceptan desde la propia página del panel
  if (method !== 'GET') {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) return send(res, 403, { error: T('e.origin') });
    if (req.headers['x-panelmc'] !== '1') return send(res, 403, { error: T('e.origin') });
  }

  if (parts[0] === 'auth') {
    if (parts[1] === 'state') return send(res, 200, { setup: !hasPassword(), authed: hasPassword() && isAuthed(req), lang: config.lang || '' });
    if (parts[1] === 'setup' && method === 'POST') {
      if (hasPassword()) return send(res, 403, { error: T('e.pwExists') });
      const b = await readBody(req);
      setPassword(b.password);
      startSession(res, !!b.remember);
      return send(res, 200, { ok: true });
    }
    if (parts[1] === 'login' && method === 'POST') {
      loginAllowed();
      const b = await readBody(req);
      if (!checkPassword(b.password)) { loginFailed(); return send(res, 401, { error: T('e.pwWrong') }); }
      loginGuard.fails = 0; loginGuard.until = 0;
      startSession(res, !!b.remember);
      return send(res, 200, { ok: true });
    }
    if (parts[1] === 'logout' && method === 'POST') { endSession(req, res); return send(res, 200, { ok: true }); }
  }
  // Todo lo demás exige haber iniciado sesión
  if (!hasPassword() || !isAuthed(req)) return send(res, 401, { error: T('e.needLogin'), auth: true });

  if (parts[0] === 'auth' && parts[1] === 'change' && method === 'POST') {
    const b = await readBody(req);
    loginAllowed();
    if (!checkPassword(b.current)) { loginFailed(); return send(res, 401, { error: T('e.pwWrong') }); }
    setPassword(b.password);
    sessions.clear(); // cierra las demás sesiones
    startSession(res, !!b.remember);
    return send(res, 200, { ok: true });
  }

  if (parts[0] === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify({ servers: [...servers.values()].map(publicView), tunnel: tunnelView() })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clients.delete(res); clearInterval(ping); });
    return;
  }
  if (parts[0] === 'versions' && method === 'GET') return send(res, 200, await listVersions(url.searchParams.get('type')));
  if (parts[0] === 'network') return send(res, 200, await networkInfo());
  if (parts[0] === 'nextport') {
    const used = new Set([...servers.values()].map((s) => s.meta.port));
    let p = 25565;
    while (used.has(p) || !(await portFree(p))) p++;
    return send(res, 200, { port: p });
  }

  if (parts[0] === 'config') {
    if (parts[1] === 'discord-test' && method === 'POST') {
      const u = String((await readBody(req)).url || discordCfg().url).trim();
      if (!DISCORD_RE.test(u)) throw new Error(T('e.discordUrl'));
      const r = await testDiscord(u);
      if (r !== 'ok') throw new Error(T('e.discordFail', { e: r }));
      return send(res, 200, { ok: true });
    }
    if (method === 'GET') {
      const d = discordCfg();
      return send(res, 200, { hasCurseforgeKey: !!config.curseforgeKey, lang: config.lang || '', discord: { hasUrl: !!d.url, urlHint: d.url ? d.url.replace(/\/[\w-]+$/, '/••••••') : '', events: d.events } });
    }
    const b = await readBody(req);
    if (b.curseforgeKey !== undefined) config.curseforgeKey = String(b.curseforgeKey).trim();
    if (b.lang) config.lang = I18N.pick(b.lang);
    if (b.discord) {
      const d = discordCfg();
      const u = String(b.discord.url || '').trim();
      if (u && !DISCORD_RE.test(u)) throw new Error(T('e.discordUrl'));
      if ('url' in b.discord) d.url = u;
      for (const ev of DC_EVENTS) if (b.discord.events && ev in b.discord.events) d.events[ev] = !!b.discord.events[ev];
    }
    saveConfig();
    return send(res, 200, { hasCurseforgeKey: !!config.curseforgeKey, lang: config.lang || '' });
  }

  if (parts[0] === 'tunnel') {
    if (method === 'GET') return send(res, 200, tunnelView());
    if (parts[1] === 'start') { await startTunnel(); return send(res, 200, tunnelView()); }
    if (parts[1] === 'stop') { stopTunnel(); return send(res, 200, tunnelView()); }
    if (parts[1] === 'path') {
      const b = await readBody(req);
      const pp = String(b.path || '').trim();
      if (pp && !(fs.existsSync(pp) && fs.statSync(pp).isFile())) throw new Error(T('e.pathInvalid'));
      config.playitPath = pp;
      saveConfig();
      return send(res, 200, { ok: true });
    }
  }

  if (parts[0] === 'servers') {
    if (!parts[1]) {
      if (method === 'GET') return send(res, 200, [...servers.values()].map(publicView));
      if (method === 'POST') return send(res, 200, await createServer(await readBody(req)));
    }
    const s = servers.get(parts[1]);
    if (!s) return send(res, 404, { error: T('e.serverNotFound') });
    const dir = path.join(SERVERS_DIR, s.meta.id);
    const action = parts[2];
    if (!action && method === 'GET') return send(res, 200, publicView(s));
    if (!action && method === 'DELETE') {
      await stopServer(s, true);
      servers.delete(s.meta.id);
      await fsp.rm(dir, { recursive: true, force: true });
      await fsp.rm(path.join(BACKUPS_DIR, s.meta.id), { recursive: true, force: true });
      broadcast('deleted', { id: s.meta.id });
      return send(res, 200, { ok: true });
    }
    if (action === 'log') return send(res, 200, s.log);
    if (action === 'modpack' && method === 'GET') {
      const file = await buildModpack(s);
      res.writeHead(200, { 'Content-Type': 'application/x-modrinth-modpack+zip', 'Content-Length': fs.statSync(file).size,
        'Content-Disposition': `attachment; filename="${s.meta.id}-${s.meta.version}.mrpack"` });
      const st = fs.createReadStream(file);
      st.on('close', () => fs.rm(file, { force: true }, () => {}));
      return st.pipe(res);
    }
    if (action === 'tasks') {
      if (method === 'GET') return send(res, 200, s.meta.tasks || []);
      if (method === 'PUT') {
        const list = (await readBody(req)).tasks;
        if (!Array.isArray(list) || list.length > 50) throw new Error(T('e.badRequest'));
        const old = Object.fromEntries((s.meta.tasks || []).map((t) => [t.id, t]));
        s.meta.tasks = list.map((t) => {
          const c = cleanTask({ ...t, lastRun: old[t.id] ? old[t.id].lastRun : 0 });
          c.created = old[c.id] ? old[c.id].created || 0 : Date.now();
          return c;
        });
        saveMeta(s);
        return send(res, 200, s.meta.tasks);
      }
      if (method === 'POST' && parts[3] === 'run') {
        const task = (s.meta.tasks || []).find((t) => t.id === (url.searchParams.get('id') || ''));
        if (!task) throw new Error(T('e.badRequest'));
        if (s.taskRunning) throw new Error(T('e.taskBusy'));
        s.taskRunning = true;
        runTask(s, task).catch((e) => pushLog(s, T('log.taskFail', { e: e.message }))).finally(() => { s.taskRunning = false; });
        return send(res, 200, { ok: true });
      }
    }
    if (action === 'files') {
      const sub = parts[3];
      const rel = url.searchParams.get('path') || '';
      if (!sub && method === 'GET') return send(res, 200, await listDir(s, rel));
      if (sub === 'read' && method === 'GET') {
        const { target } = resolveInServer(s, rel);
        const st = fs.statSync(target);
        if (st.isDirectory() || st.size > 2 * 1048576) throw new Error(T('e.notEditable'));
        return send(res, 200, { text: fs.readFileSync(target, 'utf8') });
      }
      if (sub === 'write' && method === 'PUT') {
        const { target } = resolveInServer(s, rel);
        const b = await readBody(req);
        if (typeof b.text !== 'string' || b.text.length > 2 * 1048576) throw new Error(T('e.notEditable'));
        await fsp.writeFile(target, b.text);
        if (path.basename(target) === 'server.properties') {
          const port = parseInt(readProps(path.join(SERVERS_DIR, s.meta.id))['server-port'], 10);
          if (port && port !== s.meta.port) { s.meta.port = port; saveMeta(s); emitServer(s); }
        }
        return send(res, 200, { ok: true });
      }
      if (sub === 'download' && method === 'GET') {
        const { target } = resolveInServer(s, rel);
        const st = fs.statSync(target);
        if (st.isDirectory()) {
          const out = path.join(os.tmpdir(), `panelmc-${Date.now()}.zip`);
          await ZIP.writeZip(out, await ZIP.walk(target, path.basename(target)));
          res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': fs.statSync(out).size,
            'Content-Disposition': `attachment; filename="${encodeURIComponent(path.basename(target) || s.meta.id)}.zip"` });
          const rs = fs.createReadStream(out);
          rs.on('close', () => fs.rm(out, { force: true }, () => {}));
          return rs.pipe(res);
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size,
          'Content-Disposition': `attachment; filename="${encodeURIComponent(path.basename(target))}"` });
        return fs.createReadStream(target).pipe(res);
      }
      if (sub === 'upload' && method === 'POST') {
        const { target: folder } = resolveInServer(s, rel);
        const name = safeName(url.searchParams.get('name'));
        const dest = path.join(folder, name);
        resolveInServer(s, path.relative(path.join(SERVERS_DIR, s.meta.id), dest));
        let size = 0;
        req.on('data', (c) => { size += c.length; if (size > 2048 * 1048576) req.destroy(new Error(T('e.tooBig'))); });
        try { await pipeline(req, fs.createWriteStream(dest)); } catch (e) { await fsp.rm(dest, { force: true }); throw e; }
        // "Subir y descomprimir": para mundos o carpetas de configuración en .zip
        if (url.searchParams.get('extract') === '1' && /\.zip$/i.test(name)) {
          if (s.proc) { await fsp.rm(dest, { force: true }); throw new Error(T('e.stopFirstFiles')); }
          try { await ZIP.extractZip(dest, folder); } finally { await fsp.rm(dest, { force: true }); saveMeta(s); }
        }
        return send(res, 200, { ok: true });
      }
      if (sub === 'mkdir' && method === 'POST') {
        const { target } = resolveInServer(s, rel);
        await fsp.mkdir(path.join(target, safeName((await readBody(req)).name)));
        return send(res, 200, { ok: true });
      }
      if (sub === 'rename' && method === 'POST') {
        const { target, root } = resolveInServer(s, rel);
        if (target === root) throw new Error(T('e.badName'));
        const dest = path.join(path.dirname(target), safeName((await readBody(req)).name));
        resolveInServer(s, path.relative(root, dest));
        await fsp.rename(target, dest);
        return send(res, 200, { ok: true });
      }
      if (!sub && method === 'DELETE') {
        const { target, root } = resolveInServer(s, rel);
        if (target === root) throw new Error(T('e.badName'));
        const top = path.relative(root, target).split(path.sep)[0];
        if (s.proc && /^(world|.*_nether|.*_the_end)$/.test(top)) throw new Error(T('e.stopFirstFiles'));
        await fsp.rm(target, { recursive: true, force: true });
        return send(res, 200, { ok: true });
      }
    }
    if (action === 'stats') {
      return send(res, 200, { points: s.stats || [], ramMax: s.meta.ram, cores: os.cpus().length, totalMemMb: Math.round(os.totalmem() / 1048576),
        tpsSupported: !!tpsCommand(s.meta), every: STATS_EVERY });
    }
    if (action === 'backups') {
      const sub = parts[3];
      if (!sub && method === 'GET') {
        return send(res, 200, { backups: listBackups(s), hours: s.meta.backupHours ?? 12, keep: s.meta.backupKeep || 10, lastBackup: s.meta.lastBackup || 0 });
      }
      if (!sub && method === 'POST') return send(res, 200, { file: await createBackup(s, 'manual') });
      if (!sub && method === 'DELETE') { await fsp.rm(safeBackupFile(s, url.searchParams.get('file')), { force: true }); return send(res, 200, { ok: true }); }
      if (sub === 'restore' && method === 'POST') { await restoreBackup(s, (await readBody(req)).file); return send(res, 200, { ok: true }); }
      if (sub === 'settings' && method === 'PUT') {
        const b = await readBody(req);
        s.meta.backupHours = Math.min(Math.max(Number(b.hours) || 0, 0), 168);
        s.meta.backupKeep = Math.min(Math.max(parseInt(b.keep, 10) || 10, 1), 100);
        saveMeta(s);
        pruneBackups(s);
        return send(res, 200, { ok: true });
      }
      if (sub === 'download' && method === 'GET') {
        const file = safeBackupFile(s, url.searchParams.get('file'));
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': fs.statSync(file).size,
          'Content-Disposition': `attachment; filename="${s.meta.id}_${path.basename(file)}"` });
        return fs.createReadStream(file).pipe(res);
      }
    }
    if (action === 'start') { await startServer(s); return send(res, 200, publicView(s)); }
    if (action === 'stop') { stopServer(s); return send(res, 200, publicView(s)); }
    if (action === 'kill') { stopServer(s, true); return send(res, 200, publicView(s)); }
    if (action === 'restart') { await stopServer(s); await startServer(s); return send(res, 200, publicView(s)); }
    if (action === 'command') { sendCommand(s, String((await readBody(req)).command || '')); return send(res, 200, { ok: true }); }
    if (action === 'reserved' && method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      if (!/^\w{3,16}$/.test(name)) throw new Error(T('e.protectName'));
      if (b.remove) { releaseName(s, name); return send(res, 200, { ok: true }); }
      reserveName(s, name, 'panel');
      // si alguien está dentro con ese nombre (o una variante), fuera
      for (const p of [...s.players]) { const why = s.meta.cracked && nameBlockReason(s, p); if (why) kickPlayer(s, p, why); }
      return send(res, 200, { ok: true });
    }
    if (action === 'protect' && method === 'POST') {
      const b = await readBody(req);
      if (!authKind(s)) throw new Error(T('e.protectNoAuth'));
      const name = String(b.name || '').trim();
      const password = String(b.password || '');
      if (!/^\w{3,16}$/.test(name)) throw new Error(T('e.protectName'));
      if (password.length < 8 || password.length > 64 || /\s/.test(password)) throw new Error(T('e.protectPw'));
      s.pendingProtect = (s.pendingProtect || []).filter((x) => x.name.toLowerCase() !== name.toLowerCase());
      s.pendingProtect.push({ name, password });
      const now = s.status === 'encendido';
      if (now) flushProtect(s); else emitServer(s);
      return send(res, 200, { ok: true, pending: !now });
    }
    if (action === 'cracked' && method === 'POST') {
      const b = await readBody(req);
      return send(res, 200, await setCracked(s, !!b.enabled, !!b.force));
    }
    if (action === 'settings') {
      if (method === 'GET') {
        const props = readProps(dir);
        const out = {};
        for (const k of EDITABLE_PROPS) out[k] = props[k] ?? PROP_DEFAULTS[k] ?? '';
        const m = s.meta;
        return send(res, 200, {
          name: m.name, ram: m.ram, minRam: m.minRam || Math.min(1024, m.ram), port: m.port, type: m.type, version: m.version, java: m.java,
          jvmPreset: m.jvmPreset || 'aikar', jvmArgs: m.jvmArgs || '', autoRestart: !!m.autoRestart, autoStart: !!m.autoStart, discord: m.discord !== false,
          totalRamMb: Math.round(os.totalmem() / 1048576), props: out,
        });
      }
      const b = await readBody(req);
      const m = s.meta;
      if (b.port !== undefined) {
        const port = parseInt(b.port, 10);
        if (!(port >= 1024 && port <= 65535)) throw new Error(T('e.portRange'));
        for (const o of servers.values()) if (o !== s && o.meta.port === port) throw new Error(T('e.portUsed', { port, name: o.meta.name }));
        if (port !== m.port) { m.port = port; writeProps(dir, { 'server-port': port, 'query.port': port }); }
      }
      if (b.name) m.name = String(b.name).slice(0, 60);
      if (b.ram) m.ram = Math.min(Math.max(parseInt(b.ram, 10) || m.ram, 512), 65536);
      if (b.minRam) m.minRam = Math.min(Math.max(parseInt(b.minRam, 10) || 512, 512), m.ram);
      if (b.jvmPreset) m.jvmPreset = b.jvmPreset === 'none' ? 'none' : 'aikar';
      if (b.jvmArgs !== undefined) m.jvmArgs = String(b.jvmArgs).replace(/[\r\n]+/g, ' ').slice(0, 2000);
      if (b.autoRestart !== undefined) m.autoRestart = !!b.autoRestart;
      if (b.autoStart !== undefined) m.autoStart = !!b.autoStart;
      if (b.discord !== undefined) m.discord = !!b.discord;
      saveMeta(s);
      const changes = {};
      for (const k of EDITABLE_PROPS) if (b.props && k in b.props) changes[k] = String(b.props[k]).replace(/\n/g, ' ');
      writeProps(dir, changes);
      emitServer(s);
      return send(res, 200, { ok: true, restartNeeded: !!s.proc });
    }
    if (action === 'mods') {
      const sub = parts[3];
      if (!sub && method === 'GET') return send(res, 200, listMods(s));
      if (sub === 'search') {
        return send(res, 200, await searchMods(s, url.searchParams.get('source'), url.searchParams.get('q'), parseInt(url.searchParams.get('offset'), 10) || 0));
      }
      if (sub === 'install' && method === 'POST') {
        const b = await readBody(req);
        const warnings = [];
        const names = await installMod(s, b.source === 'curseforge' ? 'curseforge' : 'modrinth', String(b.id), new Set(), 0, warnings);
        pushLog(s, T('log.modsInstalled', { names: names.join(', ') }) + (s.proc ? T('log.restartToLoad') : ''));
        warnings.forEach((w) => pushLog(s, T('log.warning', { w })));
        return send(res, 200, { installed: names, warnings, restartNeeded: !!s.proc });
      }
      if (sub === 'toggle' && method === 'POST') {
        const file = safeJarName((await readBody(req)).file);
        const dir = modsDir(s);
        const to = file.endsWith('.disabled') ? file.replace(/\.disabled$/, '') : file + '.disabled';
        await fsp.rename(path.join(dir, file), path.join(dir, to));
        return send(res, 200, { ok: true, restartNeeded: !!s.proc });
      }
      if (sub === 'upload' && method === 'POST') {
        const file = safeJarName(url.searchParams.get('name'));
        const dest = path.join(modsDir(s), file);
        let size = 0;
        req.on('data', (c) => { size += c.length; if (size > 512 * 1048576) req.destroy(new Error(T('e.tooBig'))); });
        try { await pipeline(req, fs.createWriteStream(dest)); } catch (e) { await fsp.rm(dest, { force: true }); throw e; }
        s.meta.mods = s.meta.mods || {};
        s.meta.mods[modKey(file)] = { source: 'manual', title: file.replace(/\.jar$/i, '') };
        saveMeta(s);
        return send(res, 200, { ok: true, restartNeeded: !!s.proc });
      }
      if (method === 'DELETE') {
        const file = safeJarName(url.searchParams.get('file'));
        await fsp.rm(path.join(modsDir(s), file), { force: true });
        if (s.meta.mods) delete s.meta.mods[modKey(file)];
        saveMeta(s);
        return send(res, 200, { ok: true, restartNeeded: !!s.proc });
      }
      if (sub === 'folder') {
        const opener = IS_WIN ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
        spawn(opener, [modsDir(s)], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
        return send(res, 200, { ok: true });
      }
    }
    if (action === 'version' && method === 'POST') {
      const b = await readBody(req);
      if (s.proc) throw new Error(T('e.stopFirst'));
      changeVersion(s, b.type, String(b.version || ''));
      return send(res, 200, { ok: true });
    }
    if (action === 'properties') {
      const file = path.join(dir, 'server.properties');
      if (method === 'GET') return send(res, 200, { text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' });
      const b = await readBody(req);
      const text = String(b.text || '');
      fs.writeFileSync(file, text.endsWith('\n') ? text : text + '\n');
      const port = parseInt(readProps(dir)['server-port'], 10);
      if (port && port !== s.meta.port) { s.meta.port = port; saveMeta(s); emitServer(s); }
      return send(res, 200, { ok: true, restartNeeded: !!s.proc });
    }
    if (action === 'folder') {
      const opener = IS_WIN ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      spawn(opener, [dir], { detached: true, stdio: 'ignore' }).unref();
      return send(res, 200, { ok: true });
    }
  }
  send(res, 404, { error: T('e.unknownRoute') });
}

const ALLOWED_HOSTS = new Set([`localhost:${PANEL_PORT}`, `127.0.0.1:${PANEL_PORT}`, `[::1]:${PANEL_PORT}`]);
const PUBLIC_FILES = new Set(['login.html', 'login.js', 'i18n.js', 'style.css']);

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // Contra "DNS rebinding": una web externa no puede hacerse pasar por localhost
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) { res.writeHead(403); return res.end('Forbidden'); }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!PUBLIC_FILES.has(rel) && (!hasPassword() || !isAuthed(req))) {
      res.writeHead(302, { Location: '/login.html' });
      return res.end();
    }
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: e.message });
  }
});

async function shutdown() {
  console.log('\n' + T('cli.shutdown'));
  stopTunnel();
  await Promise.all([...servers.values()].map((s) => stopServer(s)));
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

loadServers();
for (const s of servers.values()) {
  if (s.meta.autoStart && s.meta.installed) startServer(s).catch((e) => pushLog(s, T('log.autoStartFail', { e: e.message })));
}
// Solo escucha en este ordenador: nadie de fuera puede abrir el panel.
httpServer.listen(PANEL_PORT, '127.0.0.1', () => {
  const link = `http://localhost:${PANEL_PORT}`;
  console.log(`\n  ${T('cli.running', { link })}\n  ${T('cli.keepOpen')}\n`);
  if (!process.env.PANELMC_NO_OPEN) {
    const opener = IS_WIN ? ['cmd', ['/c', 'start', '', link]] : process.platform === 'darwin' ? ['open', [link]] : ['xdg-open', [link]];
    try { spawn(opener[0], opener[1], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch { /* sin navegador */ }
  }
});
