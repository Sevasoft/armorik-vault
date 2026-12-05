document.addEventListener('DOMContentLoaded', () => { const el = document.getElementById('ver-tag'); if (el) el.textContent = 'v' + browser.runtime.getManifest().version; });
'use strict';
const send = (m) => browser.runtime.sendMessage(m);
const $ = (id) => document.getElementById(id);

let curArea = 'sync';

async function load() {
  const r = await send({ type: 'get-settings' });
  const { settings } = r;
  curArea = r.vaultArea || 'sync';
  $('o-autofill').checked = settings.autoFillSingle;
  $('o-domain').checked = settings.matchDomain;
  $('o-sall').checked = !!settings.searchAllVault;
  $('o-lock').value = String(settings.lockMinutes);
  $('o-area').value = curArea;
  renderNever();
  const ss = settings.serverSync || {};
  $('ss-url').value = ss.url || 'https://syncing.sejfmypassword.sevasoft.eu';
  $('ss-token').value = ss.token || '';
  $('ss-enabled').checked = !!ss.enabled;
  refreshSyncStatus();
  loadFfSetting();
  const u = await send({ type: 'storage-usage' });
  if (u && u.bytes >= 0) {
    const lim = u.area === 'sync' ? t('syncQuota') : t('localSuffix');
    const ext = u.extBytes ? t('extSuffix', (u.extBytes / 1024).toFixed(1)) : '';
    $('usage').textContent = t('usageLine', [u.count, (u.bytes / 1024).toFixed(1), ext, lim]);
  }
}

$('o-area').onchange = () => {
  $('o-area-note').textContent = $('o-area').value === 'local'
    ? t('localWarn')
    : '';
};

// vestavěný správce hesel FF — ovládání přes privacy API
async function loadFfSetting() {
  try {
    const s = await browser.privacy.services.passwordSavingEnabled.get({});
    $('o-ffdisable').checked = s.value === false;
    $('ff-note').textContent = s.levelOfControl === 'controlled_by_this_extension'
      ? t('ffControlled')
      : '';
  } catch (e) { $('ff-note').textContent = t('ffNoControl'); }
}
$('o-ffdisable').onchange = async () => {
  const off = $('o-ffdisable').checked;
  $('o-err').textContent = '';
  try {
    if (off) await browser.privacy.services.passwordSavingEnabled.set({ value: false });
    else await browser.privacy.services.passwordSavingEnabled.clear({});
    // uložit flag do nastavení doplňku — aplikuje se znovu při každém startu
    await send({ type: 'set-settings', patch: { disableFfManager: off } });
    // zpětné ověření, že systém nastavení přijal
    const chk = await browser.privacy.services.passwordSavingEnabled.get({});
    if (off && chk.value === false) {
      $('o-ok').textContent = t('ffPwdOff');
    } else if (!off) {
      $('o-ok').textContent = t('ffControlBack');
    } else {
      $('o-err').textContent = t('ffSetupFail');
    }
  } catch (e) { $('o-err').textContent = t('ffSetupErr', e.message); }
};

$('o-trezor').onclick = async () => {
  try { await browser.sidebarAction.open(); }
  catch (e) { $('o-ok').textContent = t('sidebarHowto'); }
};

$('o-addons').onclick = async () => {
  try { await browser.tabs.create({ url: 'about:addons' }); }
  catch (e) { $('o-ok').textContent = t('addonsManual'); }
};

$('o-lock').onchange = async () => {
  await send({ type: 'set-settings', patch: { lockMinutes: +$('o-lock').value } });
  $('o-ok').textContent = t('saved');
  setTimeout(() => ($('o-ok').textContent = ''), 1500);
};

// autosave — checkboxy i select úložiště se ukládají hned při změně
async function autoSave() {
  $('o-ok').textContent = '';
  const r = await send({
    type: 'set-settings',
    patch: {
      autoFillSingle: $('o-autofill').checked, matchDomain: $('o-domain').checked, searchAllVault: $('o-sall').checked,
      lockMinutes: +$('o-lock').value, vaultArea: $('o-area').value
    }
  });
  if (r && r.error) { $('x-err').textContent = r.error; $('o-area').value = curArea; return; }
  curArea = $('o-area').value;
  $('o-ok').textContent = t('savedOk');
  setTimeout(() => ($('o-ok').textContent = ''), 1500);
}
for (const id of ['o-autofill', 'o-domain', 'o-sall', 'o-area']) $(id).onchange = autoSave;

$('m-go').onclick = async () => {
  $('m-err').textContent = '';
  if ($('m-new').value.length < 4) { $('m-err').textContent = t('newPwShort'); return; }
  const r = await send({ type: 'change-master', oldPw: $('m-old').value, newPw: $('m-new').value });
  if (!r.ok) { $('m-err').textContent = r.error || 'Chyba'; return; }
  $('m-old').value = $('m-new').value = '';
  $('m-err').textContent = '';
  $('o-ok').textContent = t('pwChanged');
};

async function renderNever() {
  const { hosts } = await send({ type: 'never-list' });
  const el = $('never');
  el.innerHTML = '';
  if (!hosts.length) { el.innerHTML = '<div class="muted">' + t('noneFound') + '</div>'; return; }
  for (const h of hosts) {
    const it = el.appendChild(Object.assign(document.createElement('div'), { className: 'item' }));
    it.innerHTML = `<span class="grow"></span><button class="ghost">Odebrat</button>`;
    it.querySelector('span').textContent = h;
    it.querySelector('button').onclick = async () => { await send({ type: 'never-del', host: h }); renderNever(); };
  }
}

function download(name, obj) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

$('x-enc').onclick = async () => {
  const r = await send({ type: 'export', decrypted: false });
  if (r.locked) { $('x-err').textContent = t('locked'); return; }
  download('fpm-vault-encrypted.json', r.data);
};
$('x-plain').onclick = async () => {
  if (!confirm(t('plainExportWarn'))) return;
  const r = await send({ type: 'export', decrypted: true });
  if (r.locked) { $('x-err').textContent = t('locked'); return; }
  download('fpm-vault-plain.json', r.data);
};
$('x-file').onchange = async (ev) => {
  $('x-err').textContent = $('x-ok').textContent = '';
  $('preview').classList.add('hidden');
  const f = ev.target.files[0];
  if (!f) return;
  try {
    const text = await f.text();
    const r = /\.csv$/i.test(f.name)
      ? await send({ type: 'parse-import', csv: text })
      : await send({ type: 'parse-import', data: JSON.parse(text) });
    if (r.locked) { $('x-err').textContent = t('lockedSide'); return; }
    if (r.error) { $('x-err').textContent = r.error; return; }
    showPreview(r.entries);
  } catch (e) {
    $('x-err').textContent = t('fileReadErr') + e.message;
  }
  ev.target.value = '';
};

async function showPreview(entries) {
  // duplicity: host+username už v trezoru → odškrtnout
  const l = await send({ type: 'list' });
  const have = new Set(((l && l.entries) || []).map((e) => `${e.host}|${e.username}`));
  const inFile = new Set();
  const rows = $('p-rows');
  rows.innerHTML = '';
  for (const e of entries) {
    const k = `${e.host}|${e.username}`;
    const dup = have.has(k) || inFile.has(k);
    inFile.add(k);
    const row = rows.appendChild(Object.assign(document.createElement('div'), { className: 'prow' + (dup ? ' dup' : '') }));
    row.innerHTML = `
      <input type="checkbox" class="p-sel" ${dup ? '' : 'checked'}>
      <input type="text" class="p-host" title="${esc(t('webHost'))}">
      <input type="text" class="p-user" title="${esc(t('username'))}">
      <input type="text" class="p-pass" title="Heslo">
      <span class="tag">${dup ? 'duplicita' : ''}</span>`;
    row.querySelector('.p-host').value = e.host;
    row.querySelector('.p-user').value = e.username;
    row.querySelector('.p-pass').value = e.password;
    row.dataset.created = e.created || 0;
    row.dataset.lastUsed = e.lastUsed || 0;
  }
  $('preview').classList.remove('hidden');
  $('preview').scrollIntoView({ behavior: 'smooth' });
}

$('p-all').onchange = () => {
  const v = $('p-all').checked;
  document.querySelectorAll('.p-sel').forEach((c) => { c.checked = v; });
};
$('p-cancel').onclick = () => $('preview').classList.add('hidden');

$('p-import').onclick = async () => {
  $('p-err').textContent = '';
  const sel = [];
  document.querySelectorAll('#p-rows .prow').forEach((row) => {
    if (!row.querySelector('.p-sel').checked) return;
    const host = row.querySelector('.p-host').value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const password = row.querySelector('.p-pass').value;
    if (!host || !password) return;
    sel.push({
      host, origin: 'https://' + host,
      username: row.querySelector('.p-user').value, password, title: host,
      created: +row.dataset.created || 0, lastUsed: +row.dataset.lastUsed || 0
    });
  });
  if (!sel.length) { $('p-err').textContent = t('nothingToImport'); return; }
  const r = await send({ type: 'import-entries', entries: sel });
  if (r.locked) { $('p-err').textContent = t('vaultLockedRetry'); return; }
  if (r.error) {
    $('p-err').textContent = r.error;
    $('p-local').classList.toggle('hidden', !/kvót|doprovodn|95 KB|quota|companion/i.test(r.error));
    return;
  }
  $('p-local').classList.add('hidden');
  $('preview').classList.add('hidden');
  $('x-ok').textContent = tp('importedFull', r.count) + (r.skipped ? t('skippedDup', r.skipped) : '');
};

$('g-purge').onclick = async () => {
  $('g-ok').textContent = '';
  const days = +$('g-period').value;
  if (!confirm(t('pruneConfirm', days))) return;
  const cut = Math.floor(Date.now() / 1000) - days * 86400;
  const r = await send({ type: 'purge', cut, inclNoDate: $('g-nodate').checked });
  if (r.locked) { $('g-ok').textContent = t('locked'); return; }
  if (r.error) { $('g-ok').textContent = r.error; return; }
  $('g-ok').textContent = tp('prunedN', r.removed);
};

$('p-local').onclick = async () => {
  $('p-err').textContent = '';
  const r = await send({ type: 'set-settings', patch: { vaultArea: 'local' } });
  if (r && r.error) { $('p-err').textContent = r.error; return; }
  curArea = 'local';
  $('o-area').value = 'local';
  $('p-local').classList.add('hidden');
  $('p-import').click(); // zkusí import znovu — stejný výběr v náhledu
};

$('delall').onclick = async () => {
  if (!confirm(t('delAllConfirm'))) return;
  const r = await send({ type: 'delete-all' });
  $('d-ok').textContent = r && r.ok ? t('entriesDeleted') : (r && r.error) || 'Chyba';
};

$('wipe').onclick = async () => {
  if (!confirm(t('wipeConfirm'))) return;
  if (!confirm(t('finalWarn'))) return;
  await send({ type: 'wipe' });
  location.reload();
};


// ---------- taby v nastavení ----------
(function tabsInit() {
  // stabilní mapování sekce → tab podle ID (nezávislé na jazyku)
  const SECTION_TAB = {
    'sec-autofill': 't-general', 'sec-security': 't-general', 'sec-never': 't-general',
    'sec-storage': 't-general', 'sync-section': 't-sync',
    'sec-export': 't-backup', 'sec-purge': 't-backup',
    'sec-audit': 't-tools', 'sec-hibp': 't-tools', 'sec-danger': 't-tools',
    'sec-upd': 't-addon'
  };
  const secs = [...document.querySelectorAll('body > section')];
  const tabOf = {};
  for (const s of secs) if (SECTION_TAB[s.id]) tabOf[s.id] = SECTION_TAB[s.id];
  function activate(tab) {
    document.querySelectorAll('.tabbtn').forEach((b) => {
      b.classList.toggle('primary', b.dataset.tab === tab);
      b.classList.toggle('ghost', b.dataset.tab !== tab);
    });
    const vp = document.getElementById('vault-page');
    if (vp) vp.style.display = tab === 't-vault' ? '' : 'none';
    const ap = document.getElementById('addon-page');
    if (ap) ap.style.display = tab === 't-addon' ? '' : 'none';
    secs.forEach((s) => { s.style.display = (tab !== 't-vault' && tabOf[s.id] === tab) ? '' : 'none'; });
  }
  document.querySelectorAll('.tabbtn').forEach((b) => { b.onclick = () => activate(b.dataset.tab); });
  activate('t-general');
})();

load();

// audit hesel
async function runAudit(hibp) {
  const out = hibp ? $('a-out-hibp') : $('a-out');
  out.innerHTML = '<div class="muted">' + t('computing') + '</div>';
  const r = await send({ type: 'audit', hibp });
  if (!r || !r.ok) { out.innerHTML = '<div class="err">' + t('lockedSidebar') + '</div>'; return; }
  const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let html = `<div class="ok" style="margin-bottom:6px">${esc(t('auditSummary', r.total))}<a href="#audit-weak" style="color:inherit">${esc(t('auditWeakCount', r.weak.length))}</a>, <a href="#audit-reused" style="color:inherit">${esc(t('auditReusedCount', r.reusedGroups))}</a></div>`;
  if (r.reused.length) {
    html += '<div id="audit-reused" style="font-weight:600;margin:8px 0 4px">' + t('reusedHead') + '</div>';
    for (const g of r.reused) {
      html += '<div style="margin:4px 0;padding:6px 8px;background:var(--panel2);border-radius:6px;font-size:12px">' +
        g.map((e) => `<a href="../manager/manager.html#e=${e.id}" class="audit-link" data-eid="${e.id}" style="color:inherit">${esc(e.host)} (${esc(e.username)})</a>`).join(' · ') + '</div>';
    }
  }
  if (r.weak.length) {
    html += '<div id="audit-weak" style="font-weight:600;margin:8px 0 4px">' + t('weakHead') + '</div>';
    for (const w of r.weak.slice(0, 30)) {
      html += `<div style="font-size:12px;margin:2px 0"><a href="../manager/manager.html#e=${w.id}" class="audit-link" data-eid="${w.id}" style="color:inherit">${esc(w.host)} (${esc(w.username)})</a> — <span class="err">${esc(w.why)}</span></div>`;
    }
  }
  if (r.pwned && r.pwned.length) {
    html += '<div style="font-weight:600;margin:8px 0 4px;color:#ef4444">' + esc(t('pwnedHead')) + '</div>';
    for (const p of r.pwned.slice(0, 30)) {
      html += `<div style="font-size:12px;margin:2px 0">${esc(p.host)} (${esc(p.username)}) — <span class="err">uniklo ${p.count}×</span></div>`;
    }
  } else if (r.hibpDone) {
    html += '<div class="ok" style="margin-top:6px">' + t('hibpNone') + '</div>';
  }
  if (!r.weak.length && !r.reusedGroups && !(r.pwned && r.pwned.length)) html += '<div class="ok" style="margin-top:4px">' + t('vaultOk') + '</div>';
  out.innerHTML = html;
};
$('a-go').onclick = () => runAudit(false);
$('a-hibp-go').onclick = () => runAudit(true);

// ---------- server sync ----------
$('ss-save').onclick = async () => {
  $('ss-ok').textContent = $('ss-err').textContent = '';
  const url = $('ss-url').value.trim().replace(/\/+$/, '');
  const token = $('ss-token').value.trim();
  if ($('ss-enabled').checked && (!url || token.length < 16)) {
    $('ss-err').textContent = t('fillUrlToken');
    return;
  }
  if (url && !/^https:\/\//.test(url)) {
    $('ss-err').textContent = t('serverHttps');
  }
  await send({ type: 'set-settings', patch: { serverSync: { url, token, enabled: $('ss-enabled').checked } } });
  $('ss-ok').textContent = t('saved');
  setTimeout(() => ($('ss-ok').textContent = ''), 1500);
};

async function refreshSyncStatus() {
  const r = await send({ type: 'server-sync-status' });
  if (!r) return;
  $('ss-status').textContent = r.lastOk
    ? t('lastSyncOk', new Date(r.lastOk).toLocaleString()) + (r.lastErr ? t('lastError') + r.lastErr : '')
    : (r.lastErr ? t('lastErrorCap', r.lastErr) : '');
}

$('ss-now').onclick = async () => {
  $('ss-ok').textContent = $('ss-err').textContent = '';
  $('ss-status').textContent = 'Synchronizuji…';
  const r = await send({ type: 'server-sync-now' });
  if (!r) { $('ss-status').textContent = ''; return; }
  if (r.error) $('ss-err').textContent = 'Synchronizace selhala: ' + r.error;
  else if (r.applied) $('ss-ok').textContent = t('vaultFromServer');
  else if (r.pushed || r.direction === 'push' || r.empty) $('ss-ok').textContent = t('vaultToServer');
  else $('ss-ok').textContent = t('vaultCurrent');
  refreshSyncStatus();
};

// ruční kontrola aktualizací — requestUpdateCheck Firefox nemá, kontrolujeme updates.json sami
function cmpVer(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}
if ($('upd-check')) $('upd-check').onclick = async () => {
  $('upd-status').textContent = 'kontroluji…';
  $('upd-link').textContent = '';
  try {
    const r = await fetch('https://syncing.sejfmypassword.sevasoft.eu/updates.json?_=' + Date.now());
    const d = await r.json();
    const ups = (d.addons['ff-password-manager@local'] || {}).updates || [];
    const cur = browser.runtime.getManifest().version;
    const newest = ups.map((u) => u.version).sort(cmpVer).pop();
    if (!newest) { $('upd-status').textContent = t('serverNoVersion'); return; }
    if (cmpVer(newest, cur) > 0) {
      const u = ups.find((x) => x.version === newest);
      $('upd-status').textContent = t('updAvailable', [newest, cur]);
      const a = $('upd-link');
      a.textContent = t('download');
      a.href = u.update_link;
      a.setAttribute('download', '');
      a.title = t('xpiHowto');
    } else {
      $('upd-status').textContent = t('updCurrent', cur);
    }
  } catch (e) { $('upd-status').textContent = t('serverDown') + e.message; }
};
// automatická kontrola při otevření nastavení
if ($('upd-check')) $('upd-check').click();


// ---------- konfigurační řetězec syncu (přenos mezi zařízeními) ----------
function b64urlEncode(s) {
  return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  return decodeURIComponent(escape(atob(s)));
}
// ---------- párování zařízení ----------
$('ss-pairgen').onclick = async () => {
  $('ss-err').textContent = '';
  const url = $('ss-url').value.trim().replace(/\/+$/, '');
  const token = $('ss-token').value.trim();
  if (!url || !token) { $('ss-err').textContent = t('notPaired'); return; }
  try {
    const r = await fetch(url + '/pair', { method: 'POST', headers: { authorization: 'Bearer ' + token } });
    const d = await r.json();
    if (!d.code) { $('ss-err').textContent = t('serverNoCode'); return; }
    $('ss-paircode').textContent = d.code;
    $('ss-ok').textContent = t('pairCodeValid');
  } catch (e) { $('ss-err').textContent = t('serverDown') + e.message; }
};

$('ss-pairgo').onclick = async () => {
  $('ss-err').textContent = $('ss-ok').textContent = '';
  const code = $('ss-pairin').value.trim().toUpperCase();
  const url = $('ss-url').value.trim().replace(/\/+$/, '');
  if (!code) { $('ss-err').textContent = t('pairPrompt'); return; }
  try {
    const r = await fetch(url + '/pair/' + encodeURIComponent(code));
    const d = await r.json();
    if (!d.token) { $('ss-err').textContent = t('pairBad'); return; }
    $('ss-token').value = d.token;
    $('ss-enabled').checked = true;
    $('ss-pairin').value = '';
    $('ss-save').click();
    $('ss-ok').textContent = t('pairedOk');
  } catch (e) { $('ss-err').textContent = t('serverDown') + e.message; }
};
document.addEventListener('click', async (ev) => {
  const a = ev.target.closest && ev.target.closest('a.audit-link');
  if (!a) return;
  ev.preventDefault();
  try {
    await browser.storage.local.set({ pendingEntry: a.dataset.eid });
    browser.runtime.sendMessage({ type: 'open-entry', id: a.dataset.eid }).catch(() => {});
    if (browser.sidebarAction && browser.sidebarAction.open) await browser.sidebarAction.open();
    else window.open('../manager/manager.html#e=' + a.dataset.eid, '_blank');
  } catch (e) {
    window.open('../manager/manager.html#e=' + a.dataset.eid, '_blank');
  }
});
