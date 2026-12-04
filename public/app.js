'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const state = { servers: {}, logs: {}, current: null, view: 'empty', tunnel: null };
const TYPE_NAMES = { paper: 'Paper', vanilla: 'Vanilla', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge' };
// ------------------------------------------------------------ idiomas
let lang = I18N.pick(localStorage.getItem('panelmc.lang') || navigator.language);
const t = (key, vars) => I18N.t(lang, key, vars);
const stName = (st) => t('st.' + st);
function applyI18n(root = document) {
  document.documentElement.lang = lang;
  root.querySelectorAll('[data-i18n]').forEach((el) => (el.textContent = t(el.dataset.i18n)));
  root.querySelectorAll('[data-i18n-html]').forEach((el) => (el.innerHTML = t(el.dataset.i18nHtml)));
  root.querySelectorAll('[data-i18n-ph]').forEach((el) => (el.placeholder = t(el.dataset.i18nPh)));
}

async function api(path, opts = {}) {
  const r = await fetch('/api/' + path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', 'X-PanelMC': '1' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && data.auth) { location.href = '/login.html'; throw new Error(data.error); }
  if (!r.ok) throw new Error(data.error || t('ui.genericError'));
  return data;
}
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 4000);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ------------------------------------------------------------ vistas
function show(view, id) {
  state.view = view;
  if (id !== undefined) state.current = id;
  $('#emptyView').hidden = view !== 'empty';
  $('#serverView').hidden = view !== 'server';
  $('#shareView').hidden = view !== 'share';
  $('#shareNav').classList.toggle('active', view === 'share');
  if (view === 'server') {
    renderServer(); loadLog();
    if (!$('[data-body=settings]').hidden) loadSettings().catch(() => {});
    if (!$('[data-body=mods]').hidden) { $('#modResults').innerHTML = ''; loadMods(); }
    if (!$('[data-body=backups]').hidden) loadBackups();
    if (!$('[data-body=stats]').hidden) loadStats();
    if (fm.server !== id && id !== undefined) { fm.server = id; fm.path = ''; closeEditor(true); }
    if (!$('[data-body=files]').hidden) loadFiles();
    if (!$('[data-body=tasks]').hidden) loadTasks();
  }
  if (view === 'share') { renderTunnel(); loadNetwork(); renderSecWarn(); }
  renderList();
}

function renderList() {
  const list = Object.values(state.servers).sort((a, b) => a.created.localeCompare(b.created));
  $('#serverList').innerHTML = list.map((s) => `
    <button class="server-item ${state.view === 'server' && state.current === s.id ? 'active' : ''}" data-id="${s.id}">
      <span class="dot ${s.status}"></span>
      <span>${esc(s.name)}<small>${TYPE_NAMES[s.type] || s.type} ${esc(s.version)} · ${t('list.playing', { n: s.players.length })}</small></span>
    </button>`).join('');
  $$('.server-item').forEach((b) => (b.onclick = () => show('server', b.dataset.id)));
}

function renderServer() {
  const s = state.servers[state.current];
  if (!s) return show(Object.keys(state.servers).length ? 'server' : 'empty', Object.keys(state.servers)[0] || null);
  $('#svName').textContent = s.name;
  $('#svBadge').textContent = stName(s.status);
  $('#svBadge').className = 'badge ' + s.status;
  $('#svInfo').textContent = t('sv.info', { type: TYPE_NAMES[s.type] || s.type, version: s.version, loader: s.loader ? ` (${s.loader})` : '', ram: s.ram, port: s.port });
  $('#modsTab').textContent = t(s.type === 'paper' ? 'tab.plugins' : 'tab.mods');
  $('#svTask').textContent = s.task || '';
  $('#vulnBanner').hidden = !s.vulnerable;
  $('#svCracked').hidden = !s.cracked;
  $('#svCracked').classList.toggle('unsafe', s.cracked && !s.crackedAuth);
  renderCracked();
  const on = s.status === 'encendido' || s.status === 'iniciando';
  $('#startBtn').disabled = on || s.status === 'instalando' || s.status === 'deteniendo' || (s.status === 'error' && !s.installed);
  $('#stopBtn').disabled = !on;
  $('#restartBtn').disabled = s.status !== 'encendido';
  $('#cmdInput').disabled = !on;
  $('#playerList').innerHTML = s.players.length
    ? s.players.map((p) => `<span class="player"><img src="https://mc-heads.net/avatar/${encodeURIComponent(p)}/24" alt="">${esc(p)}</span>`).join('')
    : `<span class="hint">${t('pl.nobody')}</span>`;
}

function lineClass(l) {
  if (l.startsWith('[PanelMC]')) return 'panel';
  if (l.startsWith('> ')) return 'me';
  if (/ERROR|Exception|FATAL/.test(l)) return 'err';
  if (/WARN/.test(l)) return 'warn';
  return '';
}
function appendLog(line) {
  const c = $('#console');
  const stick = c.scrollTop + c.clientHeight >= c.scrollHeight - 30;
  const div = document.createElement('div');
  div.textContent = line;
  const cls = lineClass(line);
  if (cls) div.className = cls;
  c.appendChild(div);
  while (c.childNodes.length > 1000) c.removeChild(c.firstChild);
  if (stick) c.scrollTop = c.scrollHeight;
}
async function loadLog() {
  const id = state.current;
  const log = await api(`servers/${id}/log`).catch(() => []);
  if (id !== state.current) return;
  $('#console').innerHTML = '';
  log.forEach(appendLog);
  $('#console').scrollTop = $('#console').scrollHeight;
}

// ------------------------------------------------------------ pestañas
$$('.tab').forEach((t) => (t.onclick = () => {
  $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
  $$('.tab-body').forEach((b) => (b.hidden = b.dataset.body !== t.dataset.tab));
  if (t.dataset.tab === 'settings') loadSettings();
  if (t.dataset.tab === 'mods') loadMods();
  if (t.dataset.tab === 'backups') loadBackups();
  if (t.dataset.tab === 'stats') loadStats();
  if (t.dataset.tab === 'files') { fm.path = fm.path || ''; loadFiles(); }
  if (t.dataset.tab === 'tasks') loadTasks();
}));

// ------------------------------------------------------------ acciones del servidor
$('#startBtn').onclick = guard(() => api(`servers/${state.current}/start`, { method: 'POST' }));
$('#stopBtn').onclick = guard(() => api(`servers/${state.current}/stop`, { method: 'POST' }));
$('#restartBtn').onclick = guard(() => api(`servers/${state.current}/restart`, { method: 'POST' }));
$('#folderBtn').onclick = guard(() => api(`servers/${state.current}/folder`, { method: 'POST' }));
$('#deleteBtn').onclick = guard(async () => {
  const s = state.servers[state.current];
  const typed = prompt(t('set.deleteConfirm', { name: s.name }));
  if (typed !== s.name) return;
  await api(`servers/${s.id}`, { method: 'DELETE' });
  toast(t('set.deleted'));
});
$('#cmdForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  const cmd = $('#cmdInput').value.trim().replace(/^\//, '');
  if (!cmd) return;
  await api(`servers/${state.current}/command`, { body: { command: cmd } });
  $('#cmdInput').value = '';
});
$('#playerForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  const name = $('#playerName').value.trim();
  await api(`servers/${state.current}/command`, { body: { command: `${$('#playerAction').value} ${name}` } });
  toast(t('pl.sent'));
  $('#playerName').value = '';
});

// ------------------------------------------------------------ ajustes
let settings = null;
const fmtRam = (mb) => (mb >= 1024 ? `${+(mb / 1024).toFixed(1)} GB` : `${mb} MB`);

function showSection(sec) {
  $$('#settingsNav .chip').forEach((c) => c.classList.toggle('active', c.dataset.sec === sec));
  $$('.sec').forEach((x) => (x.hidden = x.dataset.sec !== sec));
  $('#saveBar').hidden = sec === 'version' || sec === 'raw';
  if (sec === 'raw') loadRaw();
  if (sec === 'version') loadChgVersions();
}
$$('#settingsNav .chip').forEach((c) => (c.onclick = () => showSection(c.dataset.sec)));

function updateRamHint() {
  const v = +$('#ramRange').value;
  $('#ramLabel').textContent = fmtRam(v);
  const total = settings ? settings.totalRamMb : 0;
  const pct = total ? Math.round((v / total) * 100) : 0;
  let tip = t('p.ramHint', { total: fmtRam(total), pct });
  tip += t(pct > 70 ? 'p.ramHigh' : v < 2048 ? 'p.ramLow' : 'p.ramOk');
  $('#ramHint').textContent = tip;
}
$('#ramRange').oninput = updateRamHint;

async function loadSettings() {
  const d = await api(`servers/${state.current}/settings`);
  settings = d;
  const f = $('#settingsForm');
  f.name.value = d.name;
  f.port.value = d.port;
  f.minRam.value = d.minRam;
  f.jvmPreset.value = d.jvmPreset;
  f.jvmArgs.value = d.jvmArgs;
  f.autoStart.checked = d.autoStart;
  f.autoRestart.checked = d.autoRestart;
  f.discord.checked = d.discord !== false;
  const r = $('#ramRange');
  r.max = Math.max(1024, Math.floor((d.totalRamMb * 0.85) / 512) * 512, d.ram);
  r.value = d.ram;
  updateRamHint();
  for (const [k, v] of Object.entries(d.props)) {
    const el = f.elements['p:' + k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = v === 'true';
    else {
      if (el.tagName === 'SELECT' && ![...el.options].some((o) => o.value === v)) el.add(new Option(v, v));
      el.value = v;
    }
  }
  $('#curVersion').textContent = `${TYPE_NAMES[d.type] || d.type} ${d.version} (Java ${d.java || '?'})`;
  $('#chgType').value = d.type;
  showSection($('#settingsNav .chip.active').dataset.sec);
}
$('#settingsForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  const f = e.target;
  const props = {};
  for (const el of f.elements) {
    if (!el.name || !el.name.startsWith('p:')) continue;
    props[el.name.slice(2)] = el.type === 'checkbox' ? String(el.checked) : el.value;
  }
  const body = {
    name: f.name.value, port: f.port.value, ram: f.ram.value, minRam: f.minRam.value,
    jvmPreset: f.jvmPreset.value, jvmArgs: f.jvmArgs.value,
    autoStart: f.autoStart.checked, autoRestart: f.autoRestart.checked, discord: f.discord.checked, props,
  };
  const r = await api(`servers/${state.current}/settings`, { method: 'PUT', body });
  toast(t(r.restartNeeded ? 'set.savedRestart' : 'set.saved'));
});

async function loadChgVersions() {
  const sel = $('#chgVersion');
  sel.innerHTML = `<option value="">${t('v.loading')}</option>`;
  try {
    const list = await api('versions?type=' + $('#chgType').value);
    sel.innerHTML = list.slice(0, 80).map((v) => `<option>${esc(v)}</option>`).join('');
    if (settings && list.includes(settings.version)) sel.value = settings.version;
  } catch (e) {
    sel.innerHTML = `<option value="">${t('v.offline')}</option>`;
    toast(e.message, true);
  }
}
$('#chgType').onchange = loadChgVersions;
$('#chgBtn').onclick = guard(async () => {
  const type = $('#chgType').value;
  const version = $('#chgVersion').value;
  if (!version) return;
  const s = state.servers[state.current];
  if (s.type === type && s.version === version) return toast(t('v.same'));
  const modded = ['fabric', 'forge', 'neoforge', 'paper'];
  if (s.type !== type && modded.includes(s.type) && !confirm(t('v.switchConfirm', { from: TYPE_NAMES[s.type], to: TYPE_NAMES[type] }))) return;
  if (s.type === type && modded.includes(type) && type !== 'paper') toast(t('v.reinstallMods'));
  const older = s.version.localeCompare(version, undefined, { numeric: true }) > 0;
  if (older && !confirm(t('v.downConfirm', { from: s.version, to: version }))) return;
  await api(`servers/${s.id}/version`, { body: { type, version } });
  toast(t('v.changing'));
  $$('.tab').find((t) => t.dataset.tab === 'console').click();
});

async function loadRaw() {
  const d = await api(`servers/${state.current}/properties`).catch(() => ({ text: '' }));
  $('#rawProps').value = d.text || t('r.empty') + '\n';
}
$('#rawReload').onclick = guard(loadRaw);
$('#rawSave').onclick = guard(async () => {
  const r = await api(`servers/${state.current}/properties`, { method: 'PUT', body: { text: $('#rawProps').value } });
  toast(t(r.restartNeeded ? 'set.savedRestart' : 'r.saved'));
  loadSettings();
});

// ------------------------------------------------------------ mods
const mods = { source: 'modrinth', offset: 0, query: '', hasCfKey: false, kind: 'mods' };
const fmtNum = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + ' M' : n >= 1e3 ? Math.round(n / 1e3) + ' k' : String(n || 0));
const SRC = { modrinth: 'Modrinth', curseforge: 'CurseForge' };

async function loadMods() {
  const s = state.servers[state.current];
  if (!s) return;
  const d = await api(`servers/${s.id}/mods`);
  mods.kind = d.kind;
  $('#modsVanilla').hidden = !!d.kind;
  $('#modsMain').hidden = !d.kind;
  if (!d.kind) return;
  $('#mpCard').hidden = d.kind !== 'mods';
  $('#mpBtn').href = `/api/servers/${encodeURIComponent(s.id)}/modpack`;
  const word = d.kind === 'plugins' ? 'plugins' : 'mods';
  const tv = { type: TYPE_NAMES[s.type], version: s.version };
  $('#modsTitle').textContent = t(`${word}.installedTitle`, { n: d.mods.length });
  $('#searchTitle').textContent = t(`${word}.searchTitle`, tv);
  $('#modsHint').textContent = t(word === 'plugins' ? 'plugins.hint' : 'mods.hint', tv);
  $('#modsList').innerHTML = d.mods.length ? d.mods.map((m) => `
    <div class="mod ${m.enabled ? '' : 'off'}">
      ${m.iconUrl ? `<img src="${esc(m.iconUrl)}" alt="">` : '<span class="ph"></span>'}
      <div class="info">
        <b>${m.pageUrl ? `<a href="${esc(m.pageUrl)}" target="_blank" rel="noopener">${esc(m.title)}</a>` : esc(m.title)}<span class="src ${m.source}">${SRC[m.source] || t('mods.manual')}</span></b>
        <small>${esc(m.version || m.file)} · ${m.sizeKb} KB${m.enabled ? '' : ' · ' + t('mods.disabled')}</small>
      </div>
      <button class="btn" data-toggle="${esc(m.file)}">${t(m.enabled ? 'mods.disable' : 'mods.enable')}</button>
      <button class="btn danger" data-del="${esc(m.file)}">${t('mods.remove')}</button>
    </div>`).join('') : `<span class="hint">${t(word + '.none')}</span>`;
  if (!$('#modResults').innerHTML) searchMods(true);
}

async function refreshCfKey() {
  const c = await api('config').catch(() => ({}));
  mods.hasCfKey = !!c.hasCurseforgeKey;
  $('#cfKeyBox').hidden = !(mods.source === 'curseforge' && !mods.hasCfKey);
}

async function searchMods(reset) {
  const s = state.servers[state.current];
  if (!s || !mods.kind) return;
  if (mods.source === 'curseforge' && !mods.hasCfKey) { $('#modResults').innerHTML = ''; $('#moreMods').hidden = true; $('#searchHint').textContent = ''; return; }
  if (reset) mods.offset = 0;
  $('#searchHint').textContent = t('mods.searching');
  try {
    const list = await api(`servers/${s.id}/mods/search?source=${mods.source}&q=${encodeURIComponent(mods.query)}&offset=${mods.offset}`);
    const html = list.map((m) => `
      <div class="mod">
        ${m.iconUrl ? `<img src="${esc(m.iconUrl)}" alt="" loading="lazy">` : '<span class="ph"></span>'}
        <div class="info">
          <b>${m.pageUrl ? `<a href="${esc(m.pageUrl)}" target="_blank" rel="noopener">${esc(m.title)}</a>` : esc(m.title)}</b>
          <small>${esc(m.author || '')} · ${t('mods.downloads', { n: fmtNum(m.downloads) })}${m.clientOnly ? ' · ' + t('mods.clientOnly') : ''}</small>
          <small class="desc">${esc(m.description || '')}</small>
        </div>
        ${m.installed ? `<span class="badge encendido">${t('mods.installed')}</span>`
          : `<button class="btn primary" data-install="${esc(m.id)}" data-src="${m.source}" ${m.clientOnly ? `disabled title="${esc(t('mods.clientOnlyTip'))}"` : ''}>${t('mods.install')}</button>`}
      </div>`).join('');
    $('#modResults').innerHTML = reset ? html : $('#modResults').innerHTML + html;
    $('#moreMods').hidden = list.length < 20;
    $('#searchHint').textContent = !list.length && reset ? t('mods.noResults') : mods.query ? '' : t('mods.popular');
  } catch (e) {
    $('#searchHint').textContent = e.message;
  }
}

$$('#sourceSeg button').forEach((b) => (b.onclick = async () => {
  mods.source = b.dataset.src;
  $$('#sourceSeg button').forEach((x) => x.classList.toggle('active', x === b));
  await refreshCfKey();
  searchMods(true);
}));
$('#modSearch').onsubmit = (e) => { e.preventDefault(); mods.query = $('#modQuery').value.trim(); searchMods(true); };
$('#moreMods').onclick = () => { mods.offset += 20; searchMods(false); };
$('#cfKeyForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  await api('config', { method: 'PUT', body: { curseforgeKey: $('#cfKey').value } });
  $('#cfKey').value = '';
  await refreshCfKey();
  toast(t('mods.keySaved'));
  searchMods(true);
});
$('#modResults').addEventListener('click', guard(async (e) => {
  const b = e.target.closest('[data-install]');
  if (!b) return;
  b.disabled = true;
  b.textContent = t('mods.installing');
  try {
    const r = await api(`servers/${state.current}/mods/install`, { body: { source: b.dataset.src, id: b.dataset.install } });
    const msg = t('mods.installedToast', { names: r.installed.join(', ') });
    if (r.warnings && r.warnings.length) toast(`${msg}. ${t('mods.warn', { w: r.warnings.join(' ') })}`, true);
    else toast(r.restartNeeded ? `${msg}. ${t('ui.done')}` : msg);
    b.outerHTML = `<span class="badge encendido">${t('mods.installed')}</span>`;
    loadMods();
  } catch (err) {
    b.disabled = false;
    b.textContent = t('mods.install');
    throw err;
  }
}));
$('#modsList').addEventListener('click', guard(async (e) => {
  const tg = e.target.closest('[data-toggle]');
  const d = e.target.closest('[data-del]');
  if (tg) {
    const r = await api(`servers/${state.current}/mods/toggle`, { body: { file: tg.dataset.toggle } });
    if (r.restartNeeded) toast(t('ui.done'));
  }
  if (d) {
    if (!confirm(t('mods.removeConfirm', { file: d.dataset.del }))) return;
    const r = await api(`servers/${state.current}/mods?file=${encodeURIComponent(d.dataset.del)}`, { method: 'DELETE' });
    if (r.restartNeeded) toast(t('ui.done'));
  }
  loadMods();
}));
$('#modUpload').onchange = guard(async (e) => {
  for (const f of e.target.files) {
    const r = await fetch(`/api/servers/${state.current}/mods/upload?name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f, headers: { 'X-PanelMC': '1' } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || t('mods.uploadFail'));
  }
  toast(t('mods.uploaded', { n: e.target.files.length }));
  e.target.value = '';
  loadMods();
});
$('#modsFolder').onclick = guard(() => api(`servers/${state.current}/mods/folder`, { method: 'POST' }));
refreshCfKey();

// ------------------------------------------------------------ nuevo servidor
async function loadVersions() {
  const sel = $('#versionSel');
  sel.innerHTML = `<option>${t('v.loading')}</option>`;
  try {
    const list = await api('versions?type=' + $('#typeSel').value);
    sel.innerHTML = list.slice(0, 60).map((v) => `<option>${esc(v)}</option>`).join('');
  } catch (e) {
    sel.innerHTML = `<option value="">${t('v.offline')}</option>`;
    toast(t('v.listFail', { e: e.message }), true);
  }
}
async function openNew() {
  const net = await api('network').catch(() => ({ totalRamMb: 8192 }));
  const max = Math.max(1024, Math.floor((net.totalRamMb * 0.6) / 512) * 512);
  const opts = [];
  for (let m = 1024; m <= Math.min(max, 16384); m += m < 4096 ? 512 : 1024) opts.push(m);
  $('#ramSel').innerHTML = opts.map((m) => `<option value="${m}" ${m === Math.min(4096, max) ? 'selected' : ''}>${m >= 1024 ? m / 1024 + ' GB' : m + ' MB'}</option>`).join('');
  const { port } = await api('nextport').catch(() => ({ port: 25565 }));
  $('#portInput').value = port;
  $('#newName').value = t('new.defaultName');
  renderTypeHint();
  $('#newDialog').showModal();
  loadVersions();
}
function renderTypeHint() {
  const ty = $('#typeSel').value;
  $('#typeHint').textContent = ['fabric', 'forge', 'neoforge'].includes(ty) ? t('new.hintModded', { type: TYPE_NAMES[ty] })
    : ty === 'paper' ? t('new.hintPaper') : t('new.hintDefault');
}
$('#typeSel').onchange = () => { renderTypeHint(); loadVersions(); };
$('#newBtn').onclick = guard(openNew);
$('#newBtn2').onclick = guard(openNew);
$('#cancelNew').onclick = () => $('#newDialog').close();
$('#newForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = Object.fromEntries(new FormData(f));
  body.eula = f.eula.checked;
  body.whitelist = f.whitelist.checked;
  const s = await api('servers', { body });
  $('#newDialog').close();
  state.servers[s.id] = s;
  show('server', s.id);
  toast(t('new.installing'));
});

// ------------------------------------------------------------ compartir
function addrChip(addr) {
  return `<div class="addr-chip"><span>${esc(addr)}</span><button class="btn" data-copy="${esc(addr)}">${t('sh.copy')}</button></div>`;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-copy]');
  if (b) navigator.clipboard.writeText(b.dataset.copy).then(() => toast(t('sh.copied', { v: b.dataset.copy })));
});
function ports() {
  const list = Object.values(state.servers);
  return list.length ? list.map((s) => s.port) : [25565];
}
async function loadNetwork() {
  const n = await api('network').catch(() => null);
  if (!n) return;
  const ps = ports();
  const fmt = (ip, p) => (p === 25565 ? ip : `${ip}:${p}`);
  $('#lanAddrs').innerHTML = n.lan.flatMap((ip) => ps.map((p) => addrChip(fmt(ip, p)))).join('') || `<span class="hint">${t('sh.noLan')}</span>`;
  $('#publicAddr').innerHTML = n.publicIp ? ps.map((p) => addrChip(fmt(n.publicIp, p))).join('') : `<span class="hint">${t('sh.noIp')}</span>`;
  renderPorts();
}
function renderPorts() {
  const p = esc(ports().join(', '));
  $('#step3').innerHTML = t('sh.s3', { port: p });
  $('#advText').innerHTML = t('sh.advText', { port: p });
}
function renderTunnel() {
  const tu = state.tunnel;
  if (!tu) return;
  const running = !['apagado'].includes(tu.status);
  $('#tunnelDot').className = 'dot ' + (tu.status === 'encendido' ? 'encendido' : running ? 'conectando' : '');
  $('#tunnelStatus').textContent = stName(tu.status) + (tu.progress ? ` ${tu.progress}%` : '');
  $('#tunnelStatus').className = 'badge ' + (tu.status === 'descargando' ? 'conectando' : tu.status);
  $('#tunnelStart').disabled = running;
  $('#tunnelStop').disabled = !running;
  $('#tunnelError').hidden = !tu.error;
  $('#tunnelError').textContent = tu.error;
  $('#claimBox').hidden = !tu.claimUrl;
  $('#claimLink').href = tu.claimUrl;
  $('#claimLink').textContent = tu.claimUrl;
  $('#addrBox').hidden = !tu.addresses.length;
  $('#addrBox').innerHTML = `<b>${t('sh.addr')}</b>` + tu.addresses.map(addrChip).join('');
  const log = $('#tunnelLog');
  log.textContent = tu.log.join('\n');
  log.scrollTop = log.scrollHeight;
}
$('#shareNav').onclick = () => show('share');
$('#tunnelStart').onclick = guard(() => api('tunnel/start', { method: 'POST' }));
$('#tunnelStop').onclick = guard(() => api('tunnel/stop', { method: 'POST' }));
$('#playitPathForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  await api('tunnel/path', { body: { path: $('#playitPath').value } });
  toast(t('sh.pathSaved'));
});

// ------------------------------------------------------------ tiempo real
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', (e) => {
    const d = JSON.parse(e.data);
    state.servers = Object.fromEntries(d.servers.map((s) => [s.id, s]));
    state.tunnel = d.tunnel;
    renderTunnel();
    if (state.view === 'empty' && d.servers.length) show('server', d.servers[0].id);
    else show(state.view);
  });
  es.addEventListener('server', (e) => {
    const s = JSON.parse(e.data);
    const prev = state.servers[s.id];
    state.servers[s.id] = s;
    renderList();
    if (state.view === 'share') renderSecWarn();
    if (prev && prev.backingUp && !s.backingUp && state.current === s.id && !$('[data-body=backups]').hidden) loadBackups();
    if (state.view === 'server' && state.current === s.id) renderServer();
  });
  es.addEventListener('deleted', (e) => {
    const { id } = JSON.parse(e.data);
    delete state.servers[id];
    if (state.current === id) {
      const next = Object.keys(state.servers)[0];
      show(next ? 'server' : 'empty', next || null);
    } else renderList();
  });
  es.addEventListener('log', (e) => {
    const { id, line } = JSON.parse(e.data);
    if (state.view === 'server' && state.current === id) appendLog(line);
  });
  es.addEventListener('stats', (e) => {
    const d = JSON.parse(e.data);
    stats.sys = d.system;
    if (stats.data && stats.data.id === d.id) {
      stats.data.points.push(d.point);
      if (stats.data.points.length > 720) stats.data.points.shift();
      if (!$('[data-body=stats]').hidden && state.current === d.id) drawStats();
    }
  });
  es.addEventListener('tunnel', (e) => {
    state.tunnel = JSON.parse(e.data);
    renderTunnel();
  });
  es.onerror = () => {
    fetch('/api/auth/state').then((r) => r.json()).then((st) => {
      if (!st.authed) location.href = '/login.html';
      else toast(t('ui.lostConn'), true);
    }).catch(() => toast(t('ui.lostConn'), true));
  };
}
// ------------------------------------------------------------ gráficas de uso
const stats = { data: null, sys: null, range: 15, hover: null };
const COLORS = { line: '#5bbf4a', fill: 'rgba(91,191,74,0.12)', grid: '#2a322e', axis: '#93a39a', ref: '#93a39a' };
const fmtMb = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
const METRICS = {
  tps: { fmt: (v) => v.toFixed(1), max: () => 20, ticks: [0, 10, 20] },
  players: { fmt: (v) => String(Math.round(v)), step: true, max: (mx) => Math.max(4, Math.ceil(mx + 1)), int: true },
  cpu: { fmt: (v) => `${v.toFixed(1)}%`, max: (mx) => Math.min(100, Math.max(25, Math.ceil(mx / 25) * 25)) },
  ram: { fmt: fmtMb, max: (mx) => Math.max(mx, (stats.data ? stats.data.ramMax : 0) * 1.3) * 1.05, ref: () => stats.data && stats.data.ramMax },
};

async function loadStats() {
  const id = state.current;
  const d = await api(`servers/${id}/stats`);
  if (id !== state.current) return;
  stats.data = { id, ...d };
  drawStats();
}

function visiblePoints() {
  const from = Date.now() - stats.range * 60000;
  return (stats.data ? stats.data.points : []).filter((p) => p.t >= from);
}
function lastValue(points, key) {
  for (let i = points.length - 1; i >= 0; i--) if (points[i][key] != null) return points[i][key];
  return null;
}

function drawChart(canvas, key, points) {
  const m = METRICS[key];
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const pad = { l: 44, r: 8, t: 8, b: 20 };
  const now = Date.now(), from = now - stats.range * 60000;
  const vals = points.map((p) => p[key]).filter((v) => v != null);
  const ymax = m.max(vals.length ? Math.max(...vals) : 0) || 1;
  const X = (t) => pad.l + ((t - from) / (now - from)) * (w - pad.l - pad.r);
  const Y = (v) => pad.t + (1 - v / ymax) * (h - pad.t - pad.b);
  ctx.font = '11px system-ui, sans-serif';
  // cuadrícula y eje Y (recesivos)
  const ticks = m.ticks || [0, ymax / 2, ymax];
  ctx.strokeStyle = COLORS.grid; ctx.fillStyle = COLORS.axis; ctx.lineWidth = 1;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (const tv of ticks) {
    const y = Math.round(Y(tv)) + 0.5;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillText(m.int ? String(Math.round(tv)) : key === 'ram' ? fmtMb(tv) : key === 'cpu' ? `${Math.round(tv)}%` : String(tv), pad.l - 6, y);
  }
  // eje X: inicio y fin
  ctx.textBaseline = 'alphabetic';
  const hhmm = (t) => new Date(t).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
  ctx.textAlign = 'left'; ctx.fillText(hhmm(from), pad.l, h - 4);
  ctx.textAlign = 'right'; ctx.fillText(hhmm(now), w - pad.r, h - 4);
  // línea de referencia (límite de RAM)
  const ref = m.ref && m.ref();
  if (ref && ref < ymax) {
    const y = Math.round(Y(ref)) + 0.5;
    ctx.setLineDash([4, 4]); ctx.strokeStyle = COLORS.ref;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke(); ctx.setLineDash([]);
    ctx.textAlign = 'right'; ctx.fillStyle = COLORS.axis; ctx.fillText(t('us.limit', { v: fmtMb(ref) }), w - pad.r - 2, y - 4);
  }
  // segmentos continuos (los huecos = servidor apagado)
  const segs = [];
  let cur = [];
  for (const p of points) {
    if (p[key] == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(p);
  }
  if (cur.length) segs.push(cur);
  for (const seg of segs) {
    const path = new Path2D();
    seg.forEach((p, i) => {
      const x = X(p.t), y = Y(p[key]);
      if (i === 0) path.moveTo(x, y);
      else if (m.step) { path.lineTo(x, Y(seg[i - 1][key])); path.lineTo(x, y); }
      else path.lineTo(x, y);
    });
    const area = new Path2D(path);
    area.lineTo(X(seg[seg.length - 1].t), Y(0)); area.lineTo(X(seg[0].t), Y(0)); area.closePath();
    ctx.fillStyle = COLORS.fill; ctx.fill(area);
    ctx.strokeStyle = COLORS.line; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke(path);
    if (seg.length === 1) { ctx.fillStyle = COLORS.line; ctx.beginPath(); ctx.arc(X(seg[0].t), Y(seg[0][key]), 3, 0, 7); ctx.fill(); }
  }
  // capa de hover: cruz + punto
  if (stats.hover && stats.hover.key === key && stats.hover.p) {
    const p = stats.hover.p;
    const x = Math.round(X(p.t)) + 0.5;
    ctx.strokeStyle = COLORS.axis; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, h - pad.b); ctx.stroke();
    if (p[key] != null) {
      ctx.fillStyle = COLORS.line; ctx.strokeStyle = '#1a201d'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(X(p.t), Y(p[key]), 4.5, 0, 7); ctx.fill(); ctx.stroke();
    }
  }
  canvas._geo = { X, from, now, pad, w };
}

function drawStats() {
  if (!stats.data) return;
  const pts = visiblePoints();
  const all = stats.data.points;
  for (const card of $$('.chart-card')) {
    const key = card.dataset.metric;
    drawChart(card.querySelector('canvas'), key, pts);
    const v = lastValue(all.slice(-3), key);
    $(`#v-${key}`).textContent = v == null ? '–' : METRICS[key].fmt(v);
  }
  $$('#rangeSeg button').forEach((b) => b.classList.toggle('active', +b.dataset.min === stats.range));
  $('#h-tps').textContent = stats.data.tpsSupported ? t('us.tpsHint') : t('us.tpsNA');
  $('#h-cpu').textContent = t('us.cpuHint', { n: stats.data.cores });
  $('#sysLine').textContent = stats.sys ? t('us.system', { cpu: stats.sys.cpu, used: fmtMb(stats.sys.memUsed), total: fmtMb(stats.data.totalMemMb) }) : '';
  renderHealth();
}

function renderHealth() {
  const s = state.servers[state.current];
  const items = [];
  const running = s && (s.status === 'encendido' || s.status === 'iniciando');
  if (!running) items.push(['', t('us.noData')]);
  else {
    const recent = stats.data.points.slice(-12);
    const tpsVals = recent.map((p) => p.tps).filter((v) => v != null);
    const tps = tpsVals.length ? tpsVals.reduce((a, b) => a + b, 0) / tpsVals.length : null;
    const ram = lastValue(recent, 'ram');
    if (tps != null && tps < 18) items.push([tps < 15 ? 'bad' : 'warn', t('us.lag', { v: tps.toFixed(1) })]);
    if (ram != null && ram > stats.data.ramMax * 0.95) items.push(['warn', t('us.ramHigh', { p: Math.round((ram / stats.data.ramMax) * 100) })]);
    if (stats.sys && stats.sys.cpu > 90) items.push(['warn', t('us.cpuHigh', { v: Math.round(stats.sys.cpu) })]);
    if (!items.length && s.status === 'encendido') items.push(['ok', t('us.ok')]);
  }
  $('#health').innerHTML = items.map(([cls, msg]) => cls
    ? `<div class="health-item ${cls}"><span class="ico">${cls === 'ok' ? '✓' : '!'}</span><span><b>${t(cls === 'ok' ? 'us.okLabel' : 'us.warnLabel')}:</b>${esc(msg)}</span></div>`
    : `<div class="health-item"><span class="hint">${esc(msg)}</span></div>`).join('');
}

$$('#rangeSeg button').forEach((b) => (b.onclick = () => { stats.range = +b.dataset.min; drawStats(); }));
window.addEventListener('resize', () => { if (!$('[data-body=stats]').hidden) drawStats(); });
for (const card of $$('.chart-card')) {
  const canvas = card.querySelector('canvas');
  const key = card.dataset.metric;
  canvas.addEventListener('mousemove', (e) => {
    const g = canvas._geo;
    if (!g) return;
    const rect = canvas.getBoundingClientRect();
    const tAt = g.from + ((e.clientX - rect.left - g.pad.l) / (g.w - g.pad.l - g.pad.r)) * (g.now - g.from);
    const pts = visiblePoints();
    let best = null;
    for (const p of pts) if (!best || Math.abs(p.t - tAt) < Math.abs(best.t - tAt)) best = p;
    const tip = $('#chartTip');
    if (!best || Math.abs(best.t - tAt) > (g.now - g.from) / 20) { stats.hover = null; tip.hidden = true; drawChart(canvas, key, pts); return; }
    stats.hover = { key, p: best };
    drawChart(canvas, key, pts);
    tip.innerHTML = `<b>${best[key] == null ? '–' : esc(METRICS[key].fmt(best[key]))}</b><small>${esc(new Date(best.t).toLocaleTimeString(lang))}</small>`;
    tip.hidden = false;
    tip.style.left = `${Math.min(e.clientX + 14, window.innerWidth - 140)}px`;
    tip.style.top = `${e.clientY - 44}px`;
  });
  canvas.addEventListener('mouseleave', () => { stats.hover = null; $('#chartTip').hidden = true; drawChart(canvas, key, visiblePoints()); });
}

// ------------------------------------------------------------ copias de seguridad
const fmtDate = (ms) => new Date(ms).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' });
async function loadBackups() {
  const id = state.current;
  const d = await api(`servers/${id}/backups`);
  if (id !== state.current) return;
  $('#bkHours').innerHTML = [0, 1, 3, 6, 12, 24].map((h) => `<option value="${h}">${h ? t('bk.every', { n: h }) : t('bk.off')}</option>`).join('');
  $('#bkHours').value = String(d.hours);
  if ($('#bkHours').value !== String(d.hours)) $('#bkHours').add(new Option(t('bk.every', { n: d.hours }), d.hours, true, true));
  $('#bkKeep').value = d.keep;
  $('#bkLast').textContent = d.lastBackup ? t('bk.last', { d: fmtDate(d.lastBackup) }) : '';
  $('#bkNow').disabled = !!(state.servers[id] && state.servers[id].backingUp);
  $('#bkNow').textContent = $('#bkNow').disabled ? t('bk.creating') : t('bk.now');
  $('#bkList').innerHTML = d.backups.length ? d.backups.map((b) => `
    <div class="bk-row">
      <div class="info"><b>${esc(fmtDate(b.date))}</b><small>${t('bk.kind.' + b.kind)} · ${b.sizeMb} MB</small></div>
      <button class="btn" data-bk-restore="${esc(b.file)}" data-date="${b.date}">${t('bk.restore')}</button>
      <a class="btn" href="/api/servers/${encodeURIComponent(id)}/backups/download?file=${encodeURIComponent(b.file)}">${t('bk.download')}</a>
      <button class="btn danger" data-bk-del="${esc(b.file)}" data-date="${b.date}">${t('bk.delete')}</button>
    </div>`).join('') : `<span class="hint">${t('bk.none')}</span>`;
}
$('#bkNow').onclick = guard(async () => {
  $('#bkNow').disabled = true;
  $('#bkNow').textContent = t('bk.creating');
  try {
    await api(`servers/${state.current}/backups`, { method: 'POST' });
    toast(t('bk.created'));
  } finally { loadBackups(); }
});
$('#bkSettings').onsubmit = guard(async (e) => {
  e.preventDefault();
  await api(`servers/${state.current}/backups/settings`, { method: 'PUT', body: { hours: $('#bkHours').value, keep: $('#bkKeep').value } });
  toast(t('set.saved'));
  loadBackups();
});
$('#bkList').addEventListener('click', guard(async (e) => {
  const r = e.target.closest('[data-bk-restore]');
  const d = e.target.closest('[data-bk-del]');
  if (r) {
    if (!confirm(t('bk.restoreConfirm', { d: fmtDate(+r.dataset.date) }))) return;
    r.disabled = true;
    await api(`servers/${state.current}/backups/restore`, { body: { file: r.dataset.bkRestore } });
    toast(t('bk.restored'));
  }
  if (d) {
    if (!confirm(t('bk.deleteConfirm', { d: fmtDate(+d.dataset.date) }))) return;
    await api(`servers/${state.current}/backups?file=${encodeURIComponent(d.dataset.bkDel)}`, { method: 'DELETE' });
    toast(t('bk.deleted'));
  }
  loadBackups();
}));

// ------------------------------------------------------------ avisos de seguridad al compartir
function renderSecWarn() {
  const list = Object.values(state.servers).filter((s) => s.installed);
  const noWl = list.filter((s) => !s.whitelist).map((s) => esc(s.name));
  const offline = list.filter((s) => !s.onlineMode && !s.crackedAuth).map((s) => esc(s.name));
  $('#secNoWl').hidden = !noWl.length;
  $('#secNoWl').innerHTML = noWl.length ? t('sec.noWhitelist', { names: noWl.join(', ') }) : '';
  $('#secOffline').hidden = !offline.length;
  $('#secOffline').innerHTML = offline.length ? t('sec.offline', { names: offline.join(', ') }) : '';
  $('#secWarn').hidden = !noWl.length && !offline.length;
}

// ------------------------------------------------------------ sesión y contraseña
$('#logoutBtn').onclick = guard(async () => {
  await api('auth/logout', { method: 'POST' }).catch(() => {});
  location.href = '/login.html';
});
$('#pwBtn').onclick = () => { $('#pwForm').reset(); $('#pwDialog').showModal(); };
$('#pwCancel').onclick = () => $('#pwDialog').close();
$('#pwForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  if ($('#pwNew').value !== $('#pwNew2').value) throw new Error(t('login.mismatch'));
  await api('auth/change', { body: { current: $('#pwCur').value, password: $('#pwNew').value } });
  $('#pwDialog').close();
  toast(t('pw.changed'));
});

// ------------------------------------------------------------ modo Cracked
const AUTH_TYPES = ['paper', 'fabric', 'neoforge'];
const AUTH_NAMES = { paper: 'AuthMe Reloaded', fabric: 'EasyAuth', neoforge: 'EasyAuth' };
let crBusy = false;
function renderCracked() {
  const s = state.servers[state.current];
  if (!s) return;
  const tv = { type: TYPE_NAMES[s.type] || s.type, name: s.crackedAuth || AUTH_NAMES[s.type] || '' };
  $('#crState').textContent = s.cracked ? t('cr.badge') : '';
  $('#crState').hidden = !s.cracked;
  $('#crState').className = 'badge cracked' + (s.cracked && !s.crackedAuth ? ' unsafe' : '');
  $('#crInfo').innerHTML = !s.cracked ? t('cr.off') : s.crackedAuth ? t('cr.on', tv) : t('cr.onNoAuth', tv);
  $('#crBox').classList.toggle('warn', s.cracked && !s.crackedAuth);
  $('#crBtn').textContent = crBusy ? t('cr.working') : t(s.cracked ? 'cr.disable' : 'cr.enable');
  $('#crBtn').className = 'btn' + (s.cracked ? '' : ' primary');
  $('#crBtn').disabled = crBusy;
  const prot = s.cracked && !!s.crackedAuth;
  $('#crReserved').hidden = !s.cracked;
  $('#rsChat').hidden = !prot;
  const rs = s.reservedNames || [];
  $('#rsList').innerHTML = rs.length ? rs.map((r) => `<span class="rs-chip ${r.by}">${esc(r.name)} <small>${t(r.by === 'panel' ? 'rs.byPanel' : 'rs.byPlayer')}</small><button type="button" data-rs-del="${esc(r.name)}" title="${esc(t('rs.removeTitle'))}">×</button></span>`).join('') : `<span class="hint">${t('rs.none')}</span>`;
  $('#crProtect').hidden = !prot;
  if (!prot) return;
  const names = s.protectedNames || [], pend = s.pendingProtect || [], ops = s.unprotectedOps || [];
  $('#crNoProt').hidden = names.length > 0 || pend.length > 0;
  $('#crList').hidden = !names.length;
  $('#crList').textContent = t('cr.protectedList', { names: names.join(', ') });
  $('#crPending').hidden = !pend.length;
  $('#crPending').textContent = t('cr.pendingList', { names: pend.join(', ') });
  $('#crOps').hidden = !ops.length;
  $('#crOps').innerHTML = ops.length ? t('cr.opsUnprotected', { names: ops.map(esc).join(', ') }) : '';
}
$('#rsBtn').onclick = guard(async () => {
  await api(`servers/${encodeURIComponent(state.current)}/reserved`, { body: { name: $('#rsName').value.trim() } });
  $('#rsName').value = '';
  toast(t('rs.added'));
});
$('#rsList').addEventListener('click', guard(async (e) => {
  const b = e.target.closest('[data-rs-del]');
  if (!b) return;
  await api(`servers/${encodeURIComponent(state.current)}/reserved`, { body: { name: b.dataset.rsDel, remove: true } });
  toast(t('rs.removed'));
}));
$('#crProtBtn').onclick = guard(async () => {
  const r = await api(`servers/${encodeURIComponent(state.current)}/protect`, { body: { name: $('#crName').value.trim(), password: $('#crPw').value } });
  $('#crPw').value = '';
  $('#crName').value = '';
  toast(t(r.pending ? 'cr.protectQueued' : 'cr.protectDone'));
});
$('#crBtn').onclick = guard(async () => {
  const s = state.servers[state.current];
  const on = !s.cracked;
  const tv = { type: TYPE_NAMES[s.type] || s.type, name: AUTH_NAMES[s.type] || '' };
  if (on && !confirm(t(AUTH_TYPES.includes(s.type) ? 'cr.confirm' : 'cr.confirmNoAuth', tv))) return;
  crBusy = true; renderCracked();
  try {
    const r = await api(`servers/${encodeURIComponent(s.id)}/cracked`, { body: { enabled: on, force: on && !AUTH_TYPES.includes(s.type) } });
    toast(t(on ? 'cr.done' : 'cr.doneOff'));
    (r.warnings || []).forEach((w) => toast(w, true));
  } finally { crBusy = false; renderCracked(); }
});

// ------------------------------------------------------------ administrador de archivos
const fm = { server: null, path: '', file: null, original: '' };
const fmtSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
const joinPath = (a, b) => (a ? a + '/' + b : b);
const fq = (p) => `servers/${encodeURIComponent(state.current)}/files`;
async function loadFiles() {
  if (!state.current) return;
  const id = state.current;
  let d;
  try { d = await api(`${fq()}?path=${encodeURIComponent(fm.path)}`); }
  catch (e) { if (fm.path) { fm.path = ''; return loadFiles(); } throw e; }
  if (id !== state.current) return;
  fm.path = d.path;
  $('#fmPath').textContent = '/' + d.path;
  $('#fmUp').disabled = !d.path;
  $('#fmList').innerHTML = d.entries.length ? d.entries.map((e) => `
    <div class="fm-row" data-name="${esc(e.name)}" data-dir="${e.dir ? 1 : ''}">
      <span class="ic">${e.dir ? '📁' : '📄'}</span>
      <span class="nm ${e.dir || e.text ? 'link' : ''}" data-open>${esc(e.name)}</span>
      <small>${e.dir ? '' : fmtSize(e.size)}</small>
      <small>${esc(fmtDate(e.mtime))}</small>
      ${e.text ? `<button class="btn" data-act="edit">${t('fm.edit')}</button>` : ''}
      <a class="btn" href="/api/${fq()}/download?path=${encodeURIComponent(joinPath(d.path, e.name))}">${t('fm.download')}</a>
      <button class="btn" data-act="rename">${t('fm.rename')}</button>
      <button class="btn danger" data-act="delete">${t('fm.delete')}</button>
    </div>`).join('') : `<div class="fm-row"><span class="hint">${t('fm.empty')}</span></div>`;
}
$('#fmList').addEventListener('click', guard(async (e) => {
  const row = e.target.closest('.fm-row[data-name]');
  if (!row) return;
  const name = row.dataset.name;
  const rel = joinPath(fm.path, name);
  const act = e.target.closest('[data-act]')?.dataset.act || (e.target.closest('[data-open].link') ? (row.dataset.dir ? 'cd' : 'edit') : null);
  if (act === 'cd') { fm.path = rel; return loadFiles(); }
  if (act === 'edit') return openEditor(rel);
  if (act === 'rename') {
    const nn = prompt(t('fm.renamePrompt'), name);
    if (!nn || nn === name) return;
    await api(`${fq()}/rename?path=${encodeURIComponent(rel)}`, { body: { name: nn } });
    return loadFiles();
  }
  if (act === 'delete') {
    if (!confirm(t('fm.deleteConfirm', { name }))) return;
    await api(`${fq()}?path=${encodeURIComponent(rel)}`, { method: 'DELETE' });
    return loadFiles();
  }
}));
$('#fmUp').onclick = guard(() => { fm.path = fm.path.split('/').slice(0, -1).join('/'); return loadFiles(); });
$('#fmMkdir').onclick = guard(async () => {
  const name = prompt(t('fm.folderPrompt'));
  if (!name) return;
  await api(`${fq()}/mkdir?path=${encodeURIComponent(fm.path)}`, { body: { name } });
  loadFiles();
});
async function uploadFiles(input, extract) {
  const files = [...input.files];
  input.value = '';
  try {
    for (const f of files) {
      toast(`${f.name}…`);
      const r = await fetch(`/api/${fq()}/upload?path=${encodeURIComponent(fm.path)}&name=${encodeURIComponent(f.name)}${extract ? '&extract=1' : ''}`,
        { method: 'POST', headers: { 'X-PanelMC': '1', 'Content-Type': 'application/octet-stream' }, body: f });
      const d = await r.json().catch(() => ({}));
      if (r.status === 401 && d.auth) { location.href = '/login.html'; return; }
      if (!r.ok) throw new Error(d.error || t('ui.genericError'));
    }
    if (files.length) toast(t('fm.uploaded'));
  } finally { loadFiles(); }
}
$('#fmUpload').onchange = guard(() => uploadFiles($('#fmUpload'), false));
$('#fmUploadZip').onchange = guard(() => uploadFiles($('#fmUploadZip'), true));
async function openEditor(rel) {
  if (!closeEditor()) return;
  const d = await api(`${fq()}/read?path=${encodeURIComponent(rel)}`);
  fm.file = rel; fm.original = d.text;
  $('#fmText').value = d.text;
  $('#fmEditName').textContent = '/' + rel;
  $('#fmEditor').hidden = false;
  $('#fmBrowser').hidden = true;
  $('#fmText').focus();
}
function closeEditor(force) {
  if (!force && fm.file && $('#fmText').value !== fm.original && !confirm(t('fm.unsaved'))) return false;
  fm.file = null;
  $('#fmEditor').hidden = true;
  $('#fmBrowser').hidden = false;
  return true;
}
$('#fmClose').onclick = () => closeEditor();
$('#fmSave').onclick = guard(async () => {
  const text = $('#fmText').value;
  await api(`${fq()}/write?path=${encodeURIComponent(fm.file)}`, { method: 'PUT', body: { text } });
  fm.original = text;
  toast(t('fm.saved'));
});
$('#fmText').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); $('#fmSave').click(); }
  if (e.key === 'Tab') {
    e.preventDefault();
    const ta = e.target, a = ta.selectionStart;
    ta.setRangeText('  ', a, ta.selectionEnd, 'end');
  }
});
window.addEventListener('beforeunload', (e) => { if (fm.file && $('#fmText').value !== fm.original) e.preventDefault(); });

// ------------------------------------------------------------ tareas programadas
const tasks = { list: [], server: null };
const ACTIONS = ['restart', 'backup', 'say', 'command', 'start', 'stop'];
const newId = () => Math.random().toString(36).slice(2, 10);
async function loadTasks() {
  const id = state.current;
  const list = await api(`servers/${encodeURIComponent(id)}/tasks`);
  if (id !== state.current) return;
  tasks.list = list; tasks.server = id;
  renderTasks();
}
function renderTasks() {
  $('#tkList').innerHTML = tasks.list.length ? tasks.list.map((k, i) => `
    <div class="tk ${k.enabled ? '' : 'off'}" data-i="${i}">
      <label class="check"><input type="checkbox" data-f="enabled" ${k.enabled ? 'checked' : ''} title="${esc(t('tk.enabled'))}"></label>
      <select data-f="action">${ACTIONS.map((a) => `<option value="${a}" ${a === k.action ? 'selected' : ''}>${t('task.' + a)}</option>`).join('')}</select>
      <select data-f="when"><option value="daily" ${k.when === 'daily' ? 'selected' : ''}>${t('tk.daily')}</option><option value="interval" ${k.when === 'interval' ? 'selected' : ''}>${t('tk.interval')}</option></select>
      ${k.when === 'daily'
        ? `<input type="time" data-f="time" value="${esc(k.time)}">
           <span class="days">${[1, 2, 3, 4, 5, 6, 0].map((d) => `<button type="button" data-day="${d}" class="${k.days.includes(d) ? 'on' : ''}">${t('day.' + d)}</button>`).join('')}</span>`
        : `<input type="number" data-f="every" min="5" max="10080" value="${k.every}"> <span class="hint">${t('tk.minutes')}</span>`}
      ${k.action === 'say' || k.action === 'command'
        ? `<input class="tk-text" data-f="text" value="${esc(k.text || '')}" placeholder="${esc(t(k.action === 'say' ? 'tk.textPhSay' : 'tk.textPhCmd'))}">` : ''}
      <span class="tk-btns">
        <button type="button" class="btn" data-act="run">${t('tk.run')}</button>
        <button type="button" class="btn danger" data-act="del">${t('mods.remove')}</button>
      </span>
      ${k.lastRun ? `<span class="last">${t('tk.last', { d: fmtDate(k.lastRun) })}</span>` : ''}
    </div>`).join('') : `<span class="hint">${t('tk.none')}</span>`;
}
$('#tkList').addEventListener('input', (e) => {
  const row = e.target.closest('.tk');
  const f = e.target.dataset.f;
  if (!row || !f) return;
  const k = tasks.list[row.dataset.i];
  if (f === 'enabled') k.enabled = e.target.checked;
  else if (f === 'every') k.every = parseInt(e.target.value, 10) || 60;
  else k[f] = e.target.value;
  if (f === 'action' || f === 'when' || f === 'enabled') renderTasks();
});
$('#tkList').addEventListener('click', guard(async (e) => {
  const row = e.target.closest('.tk');
  if (!row) return;
  const i = +row.dataset.i;
  const k = tasks.list[i];
  const day = e.target.closest('[data-day]');
  if (day) {
    const d = +day.dataset.day;
    k.days = k.days.includes(d) ? k.days.filter((x) => x !== d) : [...k.days, d].sort();
    if (!k.days.length) k.days = [d];
    return renderTasks();
  }
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'del') { tasks.list.splice(i, 1); return renderTasks(); }
  if (act === 'run') {
    await saveTasks(true);
    await api(`servers/${encodeURIComponent(state.current)}/tasks/run?id=${encodeURIComponent(tasks.list[i].id)}`, { method: 'POST' });
    toast(t('tk.started'));
  }
}));
$('#tkAdd').onclick = () => {
  tasks.list.push({ id: newId(), action: 'restart', when: 'daily', time: '05:00', days: [0, 1, 2, 3, 4, 5, 6], every: 60, text: '', enabled: true, lastRun: 0 });
  renderTasks();
};
async function saveTasks(quiet) {
  for (const k of tasks.list) if ((k.action === 'say' || k.action === 'command') && !String(k.text || '').trim()) throw new Error(t('e.taskText'));
  tasks.list = await api(`servers/${encodeURIComponent(state.current)}/tasks`, { method: 'PUT', body: { tasks: tasks.list } });
  renderTasks();
  if (!quiet) toast(t('tk.saved'));
}
$('#tkSave').onclick = guard(() => saveTasks(false));

// ------------------------------------------------------------ avisos por Discord
const DC_EV = ['start', 'stop', 'crash', 'join', 'leave', 'backupFail'];
$('#discordBtn').onclick = guard(async () => {
  const c = await api('config');
  const d = c.discord || { events: {} };
  $('#dcUrl').value = '';
  $('#dcCurrent').hidden = !d.hasUrl;
  $('#dcCurrent').textContent = d.hasUrl ? t('dcui.current', { v: d.urlHint }) : '';
  $('#dcRemove').hidden = !d.hasUrl;
  $('#dcEvents').innerHTML = DC_EV.map((ev) => `<label class="check"><input type="checkbox" value="${ev}" ${d.events[ev] ? 'checked' : ''}> <span>${t('dcui.ev.' + ev)}</span></label>`).join('');
  $('#dcDialog').showModal();
});
const dcEvents = () => Object.fromEntries($$('#dcEvents input').map((i) => [i.value, i.checked]));
$('#dcCancel').onclick = () => $('#dcDialog').close();
$('#dcTest').onclick = guard(async () => {
  await api('config/discord-test', { body: { url: $('#dcUrl').value.trim() } });
  toast(t('dcui.testOk'));
});
$('#dcRemove').onclick = guard(async () => {
  await api('config', { method: 'PUT', body: { discord: { url: '', clear: true, events: dcEvents() } } });
  $('#dcDialog').close();
  toast(t('set.saved'));
});
$('#dcForm').onsubmit = guard(async (e) => {
  e.preventDefault();
  const body = { discord: { events: dcEvents() } };
  if ($('#dcUrl').value.trim()) body.discord.url = $('#dcUrl').value.trim();
  await api('config', { method: 'PUT', body });
  $('#dcDialog').close();
  toast(t('set.saved'));
});

// ------------------------------------------------------------ selector de idioma
async function setLang(code, sync = true) {
  lang = I18N.pick(code);
  localStorage.setItem('panelmc.lang', lang);
  $('#langSel').value = lang;
  applyI18n();
  renderTypeHint();
  renderPorts();
  renderTunnel();
  show(state.view);
  if (!$('[data-body=settings]').hidden && settings) updateRamHint();
  if (!$('[data-body=mods]').hidden) { $('#modResults').innerHTML = ''; loadMods().catch(() => {}); }
  if (!$('[data-body=backups]').hidden) loadBackups().catch(() => {});
  if (!$('[data-body=stats]').hidden) drawStats();
  if (!$('[data-body=files]').hidden) loadFiles().catch(() => {});
  if (!$('[data-body=tasks]').hidden) renderTasks();
  if (sync) await api('config', { method: 'PUT', body: { lang } }).catch(() => {});
}
$('#langSel').innerHTML = I18N.LANGS.map((l) => `<option value="${l.code}">${l.name}</option>`).join('');
$('#langSel').value = lang;
$('#langSel').onchange = () => setLang($('#langSel').value);
applyI18n();
renderTypeHint();
renderPorts();
api('config').then((c) => {
  if (!localStorage.getItem('panelmc.lang') && c.lang) setLang(c.lang, false);
  else if (c.lang !== lang) api('config', { method: 'PUT', body: { lang } }).catch(() => {});
}).catch(() => {});

connect();
