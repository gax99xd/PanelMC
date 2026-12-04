'use strict';
const $ = (s) => document.querySelector(s);
let lang = I18N.pick(localStorage.getItem('panelmc.lang') || navigator.language);
let setup = false;
const t = (k, v) => I18N.t(lang, k, v);

function render() {
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => (el.textContent = t(el.dataset.i18n)));
  document.querySelectorAll('[data-i18n-html]').forEach((el) => (el.innerHTML = t(el.dataset.i18nHtml)));
  $('#title').textContent = t(setup ? 'login.setupTitle' : 'login.title');
  $('#submit').textContent = t(setup ? 'login.create' : 'login.enter');
  $('#setupText').hidden = !setup;
  $('#confirmRow').hidden = !setup;
  $('#forgot').hidden = setup;
  $('#pw').placeholder = setup ? t('login.minLen', { n: 8 }) : '';
  $('#pw').autocomplete = setup ? 'new-password' : 'current-password';
}

async function post(path, body) {
  const r = await fetch('/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PanelMC': '1' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Error');
  return d;
}

$('#langSel').innerHTML = I18N.LANGS.map((l) => `<option value="${l.code}">${l.name}</option>`).join('');
$('#langSel').value = lang;
$('#langSel').onchange = () => { lang = $('#langSel').value; localStorage.setItem('panelmc.lang', lang); render(); };

$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  const err = $('#err');
  err.hidden = true;
  const password = $('#pw').value;
  try {
    if (setup) {
      if (password.length < 8) throw new Error(t('login.minLen', { n: 8 }));
      if (password !== $('#pw2').value) throw new Error(t('login.mismatch'));
      await post('auth/setup', { password, remember: $('#remember').checked });
    } else {
      await post('auth/login', { password, remember: $('#remember').checked });
    }
    location.href = '/';
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
    $('#pw').select();
  }
};

fetch('/api/auth/state').then((r) => r.json()).then((st) => {
  if (st.authed) return (location.href = '/');
  setup = st.setup;
  if (!localStorage.getItem('panelmc.lang') && st.lang) { lang = I18N.pick(st.lang); $('#langSel').value = lang; }
  render();
}).catch(render);
render();
