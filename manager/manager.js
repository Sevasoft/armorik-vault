// vložený v nastavení (iframe): odkaz na nastavení nemá smysl
if (window !== window.top) {
  const l = document.getElementById('m-opt-link');
  if (l) l.parentElement.style.display = 'none';
  const ex = document.getElementById('b-export');
  if (ex) ex.style.display = 'none';
  const im = document.getElementById('b-import');
  if (im && im.parentElement) im.parentElement.style.display = 'none';
}
document.addEventListener('DOMContentLoaded', () => { const el = document.getElementById('ver-tag'); if (el) el.textContent = 'v' + browser.runtime.getManifest().version; });
'use strict';
const send = (m) => browser.runtime.sendMessage(m);
const $ = (id) => document.getElementById(id);
const VIEWS = ['v-unlock', 'v-setup', 'v-list', 'v-edit', 'v-gen'];
const show = (id) => VIEWS.forEach((v) => $(v).classList.toggle('hidden', v !== id));

let entries = [];
let editingId = null;
let usageTxt = '';
const checked = new Set(); // id vybraných záznamů pro hromadnou akci
let tabHost = '';        // host aktuální záložky
let siteFilterOn = true; // filtr „jen aktuální web"

// po zkopírování citlivého údaje schránku za 30 s přepíše prázdnou (pokud mezitím nikdo nekopíroval jinam)
let clipTimer = null;
async function copySensitive(text) {
  await navigator.clipboard.writeText(text);
  clearTimeout(clipTimer);
  clipTimer = setTimeout(async () => {
    try { if ((await navigator.clipboard.readText()) === text) await navigator.clipboard.writeText(''); } catch (e) {}
  }, 30000);
}

const normHost = (h) => (h || '').toLowerCase().replace(/^www\./, '');

async function detectTabHost() {
  try {
    // ve stránce správce je aktivní tab sám manager — hledáme poslední aktivní webový tab
    const [me] = await browser.tabs.query({ active: true, currentWindow: true });
    if (me && me.url && /^https?:/.test(me.url)) {
      tabHost = normHost(new URL(me.url).hostname);
    } else {
      const tabs = await browser.tabs.query({ url: ['http://*/*', 'https://*/*'], active: true });
      const last = tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
      tabHost = last ? normHost(new URL(last.url).hostname) : '';
    }
  } catch (e) { tabHost = ''; }
  const chip = $('site-chip');
  if (!chip) return;
  chip.classList.toggle('hidden', !tabHost);
  chip.textContent = tabHost ? `🌐 ${tabHost} ✕` : '';
  chip.title = t('chipFilter');
  chip.classList.toggle('off', !siteFilterOn);
}

async function render() {
  const st = await send({ type: 'status' });
  if (!st.hasVault) { show('v-setup'); return; }
  if (st.locked) { show('v-unlock'); $('u-pw').focus(); return; }
  const r = await send({ type: 'list' });
  entries = r.entries || [];
  const u = await send({ type: 'storage-usage' });
  usageTxt = u && u.bytes >= 0
    ? ` · ${(u.bytes / 1024).toFixed(1)} KB` + (u.extBytes ? ` + ${(u.extBytes / 1024).toFixed(1)} KB ext` : '')
    : '';
  await detectTabHost();
  renderList();
  show('v-list');
}

const fmtDate = (s) => s ? new Date(s * 1000).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

function fillTagFilter() {
  const sel = $('s-tag');
  const cur = sel.value;
  const tags = [...new Set(entries.flatMap((e) => e.tags || []))].sort((a, b) => a.localeCompare(b, 'cs'));
  sel.innerHTML = '<option value="">' + t('allTags') + '</option>';
  for (const tg of tags) {
    const o = document.createElement('option');
    o.value = tg; o.textContent = '🏷 ' + tg;
    sel.appendChild(o);
  }
  sel.value = tags.includes(cur) ? cur : '';
  sel.classList.toggle('hidden', !tags.length);
}

function renderList() {
  const fold = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const q = fold($('q').value);
  const sort = $('s-sort').value;
  const list = $('list');
  list.innerHTML = '';
  fillTagFilter();
  let pool = entries;
  if (siteFilterOn && tabHost) {
    const byHost = entries.filter((e) => normHost(e.host) === tabHost || (e.type || 'login') !== 'login');
    if (byHost.length || !q) pool = byHost; // mimo web s hledáním hledat všude
  }
  const tagF = $('s-tag').value;
  const typeF = $('s-type').value;
  const shown = pool.filter((e) =>
    (!q || fold(`${e.host} ${e.username} ${e.title} ${(e.tags || []).join(' ')}`).includes(q)) &&
    (!tagF || (e.tags || []).includes(tagF)) &&
    (!typeF || (e.type || 'login') === typeF));
  const cmp = {
    host: (a, b) => (a.host || '').localeCompare(b.host || '') || (a.username || '').localeCompare(b.username || ''),
    lastUsed: (a, b) => (b.lastUsed || 0) - (a.lastUsed || 0),
    lastUsedAsc: (a, b) => (a.lastUsed || 0) - (b.lastUsed || 0),
    created: (a, b) => (b.created || 0) - (a.created || 0)
  }[sort] || (() => 0);
  shown.sort((a, b) => ((b.favorite ? 1 : 0) - (a.favorite ? 1 : 0)) || cmp(a, b));
  for (const e of shown) {
    const it = list.appendChild(Object.assign(document.createElement('div'), { className: 'item' }));
    it.dataset.eid = e.id;
    it.innerHTML = `<input type="checkbox" class="sel"><div class="grow"><div class="u"></div><div class="h"></div></div><span>›</span>`;
    const et = e.type || 'login';
    const ic = et === 'card' ? '💳 ' : et === 'pin' ? '🔢 ' : et === 'note' ? '📝 ' : '';
    const nm = e.username || (e.card && e.card.holder) || e.title || t('noName');
    it.querySelector('.u').textContent = (e.favorite ? '★ ' : '') + ic + nm;
    const d = fmtDate(e.lastUsed || e.created);
    const sub = et === 'card' ? (e.card && e.card.num ? '•••• ' + e.card.num.replace(/\s/g, '').slice(-4) : t('defCard'))
      : et === 'pin' ? 'PIN'
      : et === 'note' ? (e.notes || '').slice(0, 40)
      : e.host;
    it.querySelector('.h').textContent =
      `${sub}${d ? ' · ' + d : ''}${e.title && (et === 'login' || !nm.startsWith(e.title)) ? ' — ' + e.title : ''}${(e.tags || []).length ? ' 🏷' + e.tags.join(' ') : ''}`;
    const cb = it.querySelector('.sel');
    cb.checked = checked.has(e.id);
    cb.onclick = (ev) => {
      ev.stopPropagation();
      cb.checked ? checked.add(e.id) : checked.delete(e.id);
      updateSelBar();
    };
    it.onclick = () => openEdit(e.id);
  }
  kbIndex = Math.min(kbIndex, shown.length - 1);
  kbHighlight();
  updateSelBar();
  $('count').textContent = `${tp('entriesCount', shown.length)}${usageTxt}`;
}

function updateSelBar() {
  const ids = new Set(entries.map((e) => e.id));
  for (const id of [...checked]) if (!ids.has(id)) checked.delete(id); // smazané pryč z výběru
  $('sel-bar').classList.toggle('hidden', !checked.size);
  $('sel-count').textContent = checked.size ? tp('selectedN', checked.size) : '';
}

// potvrzovací dialog; checkbox "5 minut se neptat" potlačí ptaní
let muteConfirmUntil = 0;
function confirmDelete(msg) {
  if (Date.now() < muteConfirmUntil) return Promise.resolve(true);
  return new Promise((resolve) => {
    $('cfm-msg').textContent = msg;
    $('cfm-mute').checked = false;
    $('cfm').classList.remove('hidden');
    $('cfm-yes').focus();
    $('cfm-yes').onclick = () => {
      if ($('cfm-mute').checked) muteConfirmUntil = Date.now() + 5 * 60 * 1000;
      $('cfm').classList.add('hidden');
      resolve(true);
    };
    $('cfm-no').onclick = () => { $('cfm').classList.add('hidden'); resolve(false); };
  });
}

async function deleteIds(ids) {
  if (!ids.length) return;
  if (!await confirmDelete(tp('delNConfirm', ids.length))) return;
  const r = await send({ type: 'delete-many', ids });
  if (r && r.ok) { checked.clear(); render(); }
  else $('io-err').textContent = (r && r.error) || t('errDeleting');
}
const deleteSelected = () => deleteIds([...checked]);
$('b-del-sel').onclick = deleteSelected;

// klávesy: šipky = pohyb v seznamu, Space = označit, Delete = smazat označené (nebo kurzorový záznam)
let kbIndex = -1;
function kbHighlight() {
  [...$('list').children].forEach((el, i) => el.classList.toggle('kbf', i === kbIndex));
  const el = $('list').children[kbIndex];
  if (el) el.scrollIntoView({ block: 'nearest' });
}
document.addEventListener('keydown', (ev) => {
  if ($('v-list').classList.contains('hidden')) return;
  if (!$('cfm').classList.contains('hidden')) return; // modál má přednost
  const tag = ev.target.tagName;
  if (['TEXTAREA', 'SELECT'].includes(tag)) return;
  if (tag === 'INPUT' && ev.target.type === 'password') return;
  const items = [...$('list').children];
  if (!items.length) return;
  const inSearch = ev.target.id === 'q';
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault();
    kbIndex = ev.key === 'ArrowDown'
      ? Math.min(kbIndex + 1, items.length - 1)
      : Math.max(kbIndex - 1, kbIndex === -1 ? items.length - 1 : 0);
    kbHighlight();
  } else if (ev.key === ' ' && !inSearch && kbIndex >= 0) {
    ev.preventDefault();
    const cb = items[kbIndex].querySelector('.sel');
    if (cb) cb.click();
  } else if (ev.key === 'Enter' && !inSearch && kbIndex >= 0) {
    ev.preventDefault();
    items[kbIndex].click();
  } else if (ev.key === 'Delete' && !inSearch) {
    ev.preventDefault();
    if (checked.size) deleteSelected();
    else if (kbIndex >= 0) {
      const row = items[kbIndex];
      const id = row.dataset.eid;
      if (id) deleteIds([id]);
    }
  }
});

$('b-clear-sel').onclick = () => { checked.clear(); renderList(); };

async function openEdit(id) {
  editingId = id;
  const e = id ? await send({ type: 'entry', id }) : { host: '', username: '', password: '', title: '', origin: '' };
  if (e.locked) { render(); return; }
  const typ = e.type || 'login';
  $('e-type').value = typ;
  $('e-title').value = e.title || '';
  $('e-host').value = e.host || (e.origin ? new URL(e.origin).hostname : '');
  const cd = e.card || {};
  $('ec-holder').value = cd.holder || '';
  $('ec-num').value = cd.num || '';
  $('ec-exp').value = cd.exp || '';
  $('ec-cvv').value = cd.cvv || '';
  $('ec-pin').value = cd.pin || '';
  $('ec-bank').value = cd.bank || '';
  $('e-user').value = e.username || '';
  $('e-pass').value = e.password || '';
  $('e-pass').type = 'password';
  $('e-totp').value = e.totp || '';
  $('e-notes').value = e.notes || '';
  $('e-tags').value = (e.tags || []).join(', ');
  favState = !!e.favorite;
  paintFav();
  strengthMeter();
  totpUiUpdate();
  applyTypeUI();
  $('e-err').textContent = '';
  const fmt = (s) => s ? new Date(s * 1000).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
  $('e-dates').textContent = id ? t('createdUsed', [fmt(e.created), fmt(e.lastUsed)]) : '';
  $('e-del').classList.toggle('hidden', !id);
  show('v-edit');
}

$('u-go').onclick = async () => {
  const r = await send({ type: 'unlock', password: $('u-pw').value });
  if (!r.ok) { $('u-err').textContent = r.error || 'Chyba'; return; }
  $('u-pw').value = ''; render();
};
$('u-pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('u-go').click(); });

$('s-go').onclick = async () => {
  if ($('s-pw1').value.length < 4) { $('s-err').textContent = t('errMin4'); return; }
  if ($('s-pw1').value !== $('s-pw2').value) { $('s-err').textContent = t('errPwMismatch'); return; }
  const r = await send({ type: 'setup', password: $('s-pw1').value });
  if (!r.ok) { $('s-err').textContent = r.error || 'Chyba'; return; }
  render();
};

$('q').oninput = renderList;
$('s-sort').onchange = renderList;
$('s-tag').onchange = renderList;
$('s-type').onchange = renderList;
$('b-new').onclick = () => openEdit(null);
$('b-lock').onclick = async () => { await send({ type: 'lock' }); render(); };
$('b-gen').onclick = () => { show('v-gen'); genPw(); };
$('g-back').onclick = () => show('v-list');
$('e-back').onclick = () => show('v-list');
$('a-opt').onclick = (e) => { e.preventDefault(); send({ type: 'open-options' }); };

// ---------- export / import přímo v sidebaru ----------

function download(name, obj) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

$('b-export').onclick = async () => {
  $('io-err').textContent = $('io-ok').textContent = '';
  const r = await send({ type: 'export', decrypted: false });
  if (r.locked || r.error) { $('io-err').textContent = r.error || t('lockedSidebar'); return; }
  download('fpm-vault-encrypted.json', r.data);
  $('io-ok').textContent = t('ioExported');
};

$('b-import').onchange = async (ev) => {
  $('io-err').textContent = $('io-ok').textContent = '';
  const f = ev.target.files[0];
  if (!f) return;
  try {
    const text = await f.text();
    const p = /\.csv$/i.test(f.name)
      ? await send({ type: 'parse-import', csv: text })
      : await send({ type: 'parse-import', data: JSON.parse(text) });
    if (p.locked) { $('io-err').textContent = t('lockedSidebar'); return; }
    if (p.error) { $('io-err').textContent = p.error; return; }
    const r = await send({ type: 'import-entries', entries: p.entries });
    if (r.error) { $('io-err').textContent = r.error; return; }
    $('io-ok').textContent = tp('ioImported', r.count, r.skipped || 0);
    render();
  } catch (e) {
    $('io-err').textContent = t('fileReadErr') + e.message;
  }
  ev.target.value = '';
};

$('e-show').onclick = () => { $('e-pass').type = $('e-pass').type === 'password' ? 'text' : 'password'; };
$('e-copy').onclick = async () => { await copySensitive($('e-pass').value); };

// ---------- typy záznamů: login/card/pin/note ----------
function applyTypeUI() {
  const et = $('e-type').value;
  const showLogin = et === 'login' || et === 'pin';
  $('ef-login').classList.toggle('hidden', !showLogin);
  $('ef-card').classList.toggle('hidden', et !== 'card');
  // pin: jen heslo/PIN pole, bez webu/jména/totp
  $('ef-host-w').classList.toggle('hidden', et !== 'login');
  $('ef-user-w').classList.toggle('hidden', et !== 'login');
  $('ef-totp-w').classList.toggle('hidden', et !== 'login');
  $('e-strength').classList.toggle('hidden', et !== 'login');
  $('e-pass-label').textContent = et === 'pin' ? 'PIN' : 'Heslo';
}
$('e-type').onchange = applyTypeUI;
const wirePeek = (inp, btn) => { $(btn).onclick = () => { const i = $(inp); i.type = i.type === 'password' ? 'text' : 'password'; }; };
$('e-host-open').onclick = () => {
  const host = $('e-host').value.trim();
  if (host) browser.tabs.create({ url: 'https://' + host.replace(/^https?:\/\//, '') });
};
wirePeek('ec-num', 'ec-num-show');
wirePeek('ec-pin', 'ec-pin-show');
wirePeek('ec-cvv', 'ec-cvv-show');
$('ec-num-copy').onclick = async () => { await copySensitive($('ec-num').value.replace(/\s/g, '')); };
$('ec-pin-copy').onclick = async () => { await copySensitive($('ec-pin').value); };

$('e-save').onclick = async () => {
  const typ = $('e-type').value;
  const host = $('e-host').value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const patch = {
    type: typ, host, origin: 'https://' + host,
    username: $('e-user').value, password: $('e-pass').value, title: $('e-title').value,
    notes: $('e-notes').value, favorite: favState,
    totp: $('e-totp').value.trim().replace(/\s+/g, ''),
    tags: $('e-tags').value.split(',').map((t) => t.trim()).filter(Boolean)
  };
  if (typ === 'card') {
    patch.card = {
      holder: $('ec-holder').value.trim(), num: $('ec-num').value.trim(),
      exp: $('ec-exp').value.trim(), cvv: $('ec-cvv').value.trim(),
      pin: $('ec-pin').value.trim(), bank: $('ec-bank').value.trim()
    };
    patch.username = patch.card.holder;
    if (!patch.card.num) { $('e-err').textContent = t('fillCardNum'); return; }
  } else if (typ === 'pin') {
    if (!patch.password) { $('e-err').textContent = t('fillPin'); return; }
  } else if (typ === 'note') {
    if (!patch.notes) { $('e-err').textContent = t('noteEmpty'); return; }
  } else if (!host || !patch.password) { $('e-err').textContent = t('fillWebPw'); return; }
  const r = editingId ? await send({ type: 'update', id: editingId, patch })
                      : await send({ type: 'save', entry: patch });
  if (!r.ok && !r.id) { $('e-err').textContent = r.error || 'Chyba'; return; }
  render();
};

$('e-del').onclick = async () => {
  if (!await confirmDelete(t('confirmDelEntry'))) return;
  await send({ type: 'delete', id: editingId });
  render();
};

async function genPw() {
  $('g-lenv').textContent = $('g-len').value;
  const r = await send({
    type: 'generate',
    opts: { len: +$('g-len').value, upper: $('g-upper').checked, digit: $('g-digit').checked, symbol: $('g-symbol').checked }
  });
  $('g-out').value = r.password || '';
  if (r.password && genHist[0] !== r.password) {
    genHist.unshift(r.password);
    genHist = genHist.slice(0, 5);
    saveGenHist();
    renderGenHist();
  }
}
$('g-len').oninput = genPw;
for (const id of ['g-upper', 'g-digit', 'g-symbol']) $(id).onchange = genPw;
$('g-regen').onclick = genPw;
$('g-copy').onclick = async () => { await copySensitive($('g-out').value); };

// auto-refresh při změně trezoru odkudkoliv (import z options, save z banneru,
// autofill 'used', editace) — storage.onChanged se propaguje mezi kontexty
let refreshTimer = null;
browser.storage.onChanged.addListener((changes, area) => {
  if ((area === 'sync' || area === 'local') &&
      Object.keys(changes).some((k) => k === 'v2:head' || k.startsWith('v2:c:'))) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(render, 300); // debounce — více zápisů za sebou
  }
});

render();

// chip filtru — přepnutí
document.addEventListener('click', (ev) => {
  if (ev.target && ev.target.id === 'site-chip') {
    siteFilterOn = !siteFilterOn;
    detectTabHost();
    renderList();
  }
});

// při návratu focusu do sidebaru přezjistit aktivní záložku
window.addEventListener('focus', async () => { await detectTabHost(); renderList(); });


// ---------- oblíbené (hvězdička v editaci) ----------
let favState = false;
function paintFav() {
  $('e-fav').textContent = favState ? '★' : '☆'; $('e-fav').classList.remove('fav-pop'); void $('e-fav').offsetWidth; $('e-fav').classList.add('fav-pop');
  $('e-fav').style.color = favState ? 'var(--accent)' : '';
  $('e-fav').title = favState ? t('favRemove') : t('favAdd');
}
$('e-fav').onclick = () => { favState = !favState; paintFav(); };

// ---------- měřič síly hesla ----------
function pwStrength(p) {
  if (!p) return 0;
  let bits = p.length * 4;
  if (/[a-z]/.test(p) && /[A-Z]/.test(p)) bits += 8;
  if (/\d/.test(p)) bits += 8;
  if (/[^a-zA-Z\d]/.test(p)) bits += 12;
  if (p.length < 8) bits -= 20;
  return Math.max(0, Math.min(100, bits));
}
function strengthMeter() {
  const v = pwStrength($('e-pass').value);
  const bar = $('e-strength-bar');
  bar.style.width = v + '%';
  bar.style.background = v < 35 ? '#ef4444' : v < 65 ? '#f59e0b' : '#22c55e';
  // upozornění na recyklaci: stejné heslo má jiný záznam?
  const same = entries.filter((x) => x.id !== editingId && x.password && x.password === $('e-pass').value).length;
  const lbl = $('e-strength-label');
  const word = !$('e-pass').value ? '' : v < 35 ? t('pwWeak') : v < 65 ? t('pwMedium') : v < 85 ? t('pwStrong') : t('pwGreat');
  if (lbl) lbl.textContent = (word ? word : '') + (same ? t('samePwWarn', same + 1) : '');
  $('e-strength').title = t('strengthTitle', v);
}
$('e-pass').addEventListener('input', strengthMeter);

// ---------- TOTP live v editaci ----------
let totpTimer = null;
async function totpUiUpdate() {
  clearInterval(totpTimer); totpTimer = null;
  const row = $('e-totp-live');
  const secret = $('e-totp').value.trim();
  if (!secret || !editingId) { row.classList.add('hidden'); return; }
  // kód zobrazíme jen pro uložený secret (odpovídá trezoru) — jinak validace nového
  const tick = async () => {
    const r = await send({ type: 'totp', id: editingId });
    if (r && r.ok) {
      row.classList.remove('hidden');
      $('e-totp-code').textContent = r.code.slice(0, 3) + ' ' + r.code.slice(3);
      $('e-totp-timer').textContent = t('totpNewIn', r.remaining);
    } else row.classList.add('hidden');
  };
  await tick();
  totpTimer = setInterval(tick, 1000);
}
$('e-totp-copy').onclick = async () => {
  const code = $('e-totp-code').textContent.replace(/\s/g, '');
  if (code) await copySensitive(code);
};
$('e-totp').addEventListener('input', async () => {
  // validace nového secretu hned při psaní
  const v = $('e-totp').value.trim();
  if (!v) { $('e-totp').style.borderColor = ''; return; }
  const r = await send({ type: 'totp-validate', secret: v });
  $('e-totp').style.borderColor = r && r.ok ? '#22c55e' : '#ef4444';
});
$('e-back').addEventListener('click', () => { clearInterval(totpTimer); });

// ---------- generátor: historie ----------
let genHist = [];
function loadGenHist() {
  try { genHist = JSON.parse(localStorage.getItem('fpm-genhist') || '[]'); } catch (e) { genHist = []; }
}
function saveGenHist() {
  try { localStorage.setItem('fpm-genhist', JSON.stringify(genHist.slice(0, 5))); } catch (e) {}
}
function renderGenHist() {
  const w = $('g-hist-wrap');
  w.classList.toggle('hidden', !genHist.length);
  $('g-hist').innerHTML = '';
  for (const pw of genHist.slice(0, 5)) {
    const d = document.createElement('div');
    d.className = 'mono';
    d.style.cssText = 'font-size:12px;padding:3px 6px;border-radius:4px;cursor:pointer;color:var(--muted)';
    d.textContent = pw;
    d.title = t('clickToCopy');
    d.onclick = async () => { await copySensitive(pw); d.style.color = 'var(--accent)'; };
    d.onmouseenter = () => { d.style.background = 'var(--panel2)'; };
    d.onmouseleave = () => { d.style.background = ''; };
    $('g-hist').appendChild(d);
  }
}
loadGenHist();
renderGenHist();

// deep-link z auditu: manager.html#e=<id> — otevře záznam rovnou v editaci
setTimeout(async () => {
  const m = location.hash.match(/#e=([a-f0-9]+)/);
  if (m) { try { await openEdit(m[1]); } catch (e) {} }
}, 300);

// copyflash: zvýrazni tlačítko po zkopírování
document.addEventListener('click', (ev) => {
  const b = ev.target.closest && ev.target.closest('button');
  if (b && /copy|kopie/i.test(b.id)) { b.classList.remove('copied'); void b.offsetWidth; b.classList.add('copied'); }
});
