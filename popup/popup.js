'use strict';
const send = (m) => browser.runtime.sendMessage(m);
const $ = (id) => document.getElementById(id);
const show = (id) => { for (const v of ['v-locked', 'v-setup', 'v-main']) $(v).classList.toggle('hidden', v !== id); };

async function tab() {
  const [t] = await browser.tabs.query({ active: true, currentWindow: true });
  return t;
}

async function render() {
  const st = await send({ type: 'status' });
  if (!st.hasVault) { show('v-setup'); return; }
  if (st.locked) { show('v-locked'); $('pw').focus(); return; }
  show('v-main');
  const actTab = await tab();
  let host = '';
  try {
    const u = new URL(actTab.url);
    if (u.protocol === 'http:' || u.protocol === 'https:') host = u.hostname;
  } catch (e) {}
  $('site').textContent = host || t('internalPage');
  const r = await send({ type: 'list-for-url', host });
  const list = $('list');
  list.innerHTML = '';
  const entries = ((r && r.entries) || []).filter((e) => e.exact !== false);
  if (!entries.length) list.innerHTML = '<div class="muted">' + t('noPwForSite') + '</div>';
  for (const e of entries) {
    const it = list.appendChild(Object.assign(document.createElement('div'), { className: 'item' }));
    it.innerHTML = `<span class="u"></span><span class="sp"></span><span class="h"></span>`;
    it.querySelector('.u').textContent = e.username || t('cxNoName');
    it.querySelector('.h').textContent = e.host;
    it.onclick = async () => { await browser.tabs.sendMessage(actTab.id, { type: 'fill-by-id', id: e.id }); window.close(); };
  }
}

$('b-unlock').onclick = async () => {
  const r = await send({ type: 'unlock', password: $('pw').value });
  if (!r.ok) { $('err').textContent = r.error || t('errGeneric'); return; }
  render();
};
$('pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('b-unlock').click(); });
$('b-setup').onclick = async () => {
  if ($('pw1').value.length < 4) { $('err2').textContent = t('min4'); return; }
  if ($('pw1').value !== $('pw2').value) { $('err2').textContent = t('pwMismatch'); return; }
  const r = await send({ type: 'setup', password: $('pw1').value });
  if (!r.ok) { $('err2').textContent = r.error || t('errGeneric'); return; }
  render();
};
$('b-vault').onclick = async () => {
  try { await browser.sidebarAction.open(); window.close(); }
  catch (e) { await send({ type: 'open-manager' }); window.close(); }
};
if ($('b-mgr')) $('b-mgr').onclick = async () => { await send({ type: 'open-manager' }); window.close(); };
$('b-lock').onclick = async () => { await send({ type: 'lock' }); render(); };

render();
