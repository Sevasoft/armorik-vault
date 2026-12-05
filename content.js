'use strict';
/* Armorik Vault — content script
 * - zachycuje submit login formulářů → nabídka uložení (banner v shadow DOM)
 * - nabízí autofill přes ikonu klíče v heslovém poli + kontextové menu
 */
(() => {
  const t = (k, s) => browser.i18n.getMessage(k, s) || k;
  const isTop = window === window.top;
  const pageHost = location.hostname;
  const send = (m) => browser.runtime.sendMessage(m).then(
    (r) => { if (r && r.error) console.debug('[FPM]', m.type, r.error); return r; },
    (e) => { console.debug('[FPM] zpráva zamítnuta:', m.type, e && e.message); return null; }
  );

  let bannerHost = null, chooserHost = null, iconHost = null;
  let shownBannerKey = '';

  // ---------- detekce polí ----------

  const visible = (el) => !!(el && !el.disabled && el.getClientRects().length);
  // shadow-piercing: moderní weby (SPA komponenty) mají login pole uvnitř shadow rootů
  function* iterInputs(root) {
    yield* root.querySelectorAll('input');
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) yield* iterInputs(el.shadowRoot);
    }
  }
  const allInputs = () => [...iterInputs(document)];
  const pwFields = () => allInputs().filter((i) => i.type === 'password').filter(visible);

  function userFieldFor(pw) {
    const scope = pw.form || document;
    const inputs = (pw.form ? [...pw.form.querySelectorAll('input')] : allInputs()).filter((i) =>
      !['hidden', 'submit', 'button', 'checkbox', 'radio', 'password', 'file', 'image', 'reset'].includes(i.type) && !i.disabled);
    const named = inputs.find((i) => /^(username|email)$|username|email/i.test(i.autocomplete || '')) ||
      inputs.find((i) => /user|login|email|e-mail|mail/i.test(`${i.name} ${i.id} ${i.placeholder}`));
    if (named) return named;
    const before = inputs.filter((i) => i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
    return before[before.length - 1] || inputs[0] || null;
  }

  function loginishField() {
    return allInputs().filter((i) => /^(text|email)$/.test(i.type) && visible(i) &&
      /user|login|email|e-mail|mail/i.test(`${i.name} ${i.id} ${i.placeholder} ${i.autocomplete}`))[0] || null;
  }

  function capturedCreds() {
    const pws = pwFields().filter((f) => f.value);
    if (!pws.length) return null;
    if (pws.length > 1 && new Set(pws.map((f) => f.value)).size > 1) return null; // změna hesla apod.
    const uf = userFieldFor(pws[0]);
    return {
      origin: location.origin, host: pageHost,
      username: uf ? uf.value : '', password: pws[0].value,
      title: document.title
    };
  }

  // ---------- vyplnění ----------

  function setVal(el, v) {
    const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (d && d.set) d.set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function fillEntry(id, anchor) {
    const e = await send({ type: 'entry', id });
    if (!e || e.error || e.locked) return;
    const pw = anchor && anchor.type === 'password' && visible(anchor) ? anchor : pwFields()[0];
    if (pw) setVal(pw, e.password);
    let uf = pw ? userFieldFor(pw) : null;
    if (!uf && anchor && anchor.type !== 'password' && visible(anchor)) uf = anchor;
    if (uf && e.username) setVal(uf, e.username);
    send({ type: 'used', id, title: (document.title || '').slice(0, 80) });
    closeChooser();
  }

  // ---------- shadow DOM UI ----------

  const UI_CSS = `
    *{box-sizing:border-box;font:13px/1.4 system-ui,sans-serif}
    .box{position:fixed;top:10px;right:10px;z-index:2147483647;background:#79aed2;color:#10151a;
      border:1px solid #3d7196;border-radius:10px;padding:12px;width:270px;
      box-shadow:0 8px 30px rgba(28,54,72,.3)}
    .t{font-weight:600;margin-bottom:6px}
    .u{color:#10151a;font-size:12px;margin-bottom:8px;word-break:break-all}
    input{width:100%;padding:6px 8px;margin:4px 0 8px;border:1px solid #3d7196;border-radius:6px;
      background:#eaf3f9;color:#10151a}
    .row{display:flex;gap:6px;flex-wrap:wrap}
    button{padding:5px 9px;border:0;border-radius:6px;cursor:pointer;background:#4d87b4;color:#fff}
    button:hover{background:#3d7196}
    .p{background:#f59e0b;color:#10151a;font-weight:700}
    .p:hover{background:#fbbf24}
    .x{position:absolute;top:6px;right:8px;background:none;color:#10151a;padding:2px}
    .err{color:#dc2626;font-size:12px;min-height:14px}
    .ch{position:absolute;z-index:2147483647;background:#79aed2;color:#10151a;border:1px solid #3d7196;
      border-radius:8px;min-width:200px;max-width:280px;box-shadow:0 8px 30px rgba(28,54,72,.35);padding:4px}
    .ch input{background:#eaf3f9;border-color:#3d7196;color:#10151a}
    .ci{padding:7px 9px;border-radius:6px;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ci:hover{background:#a8cbe4}
    .ic{position:absolute;z-index:2147483647;width:22px;height:22px;cursor:pointer;display:flex;
      align-items:center;justify-content:center;border-radius:5px;background:rgba(245,158,11,.35);box-shadow:0 0 3px rgba(0,0,0,.4)}
    .ic:hover{background:rgba(245,158,11,.2)}
    svg{display:block}`;

  const KEY_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="12" cy="12" r="3.4"/><path d="M12 10.2v1.8l1.4 1.4"/><path d="M6.5 20v1.6M17.5 20v1.6"/><circle cx="17.2" cy="8" r="0.4" fill="#f59e0b"/></svg>`;

  function mkHost(cssPos) {
    const h = document.createElement('div');
    h.setAttribute('data-fpm', '1');
    h.style.cssText = cssPos + ';position:absolute;z-index:2147483647';
    h.attachShadow({ mode: 'open' }).innerHTML = `<style>${UI_CSS}</style>`;
    (document.body || document.documentElement).appendChild(h);
    return h;
  }
  const kill = (el) => { if (el) { el.remove(); } };

  // ---------- banner "uložit heslo?" ----------

  function showBanner(entry, locked, hasVault) {
    if (!isTop || bannerHost) return;
    shownBannerKey = entry.host + '|' + entry.username + '|' + entry.password;
    bannerHost = mkHost('position:fixed;top:0;right:0');
    const r = bannerHost.shadowRoot;
    const needUnlock = locked || !hasVault;
    r.appendChild(Object.assign(document.createElement('div'), { className: 'box' }));
    const box = r.querySelector('.box');
    box.innerHTML = `
      <button class="x" title="${esc(t('cxClose'))}">✕</button>
      <div class="t">${esc(t('cxSavePrompt', entry.host))}</div>
      <div class="u">${esc(entry.username || t('cxNoUser'))}</div>
      ${!hasVault ? `<input type="password" placeholder="${esc(t('cxNewMaster'))}" class="m">` : ''}
      ${hasVault && locked ? `<input type="password" placeholder="${esc(t('cxMasterPw'))}" class="m">` : ''}
      <div class="err"></div>
      <div class="row">
        <button class="p b-save">${needUnlock ? (hasVault ? t('cxUnlockSave') : t('cxCreateSave')) : t('save')}</button>
        <button class="b-ignore">${esc(t('cxIgnore'))}</button>
        <button class="b-never">${esc(t('cxNever'))}</button>
      </div>`;
    const err = box.querySelector('.err');
    const done = (msg) => { box.innerHTML = `<div class="t">${msg}</div>`; setTimeout(() => { kill(bannerHost); bannerHost = null; }, 1600); };
    box.querySelector('.x').onclick = box.querySelector('.b-ignore').onclick = () => {
      send({ type: 'pending-clear' }); kill(bannerHost); bannerHost = null;
    };
    box.querySelector('.b-never').onclick = () => {
      send({ type: 'never-add', host: entry.host }); send({ type: 'pending-clear' });
      done(t('cxNeverDone'));
    };
    box.querySelector('.b-save').onclick = async () => {
      err.textContent = '';
      const m = box.querySelector('.m');
      let res;
      if (!hasVault) {
        if (!m.value || m.value.length < 4) { err.textContent = t('cxMasterShort'); return; }
        res = await send({ type: 'setup-save', master: m.value, entry });
      } else if (locked) {
        if (!m.value) { err.textContent = t('cxEnterMaster'); return; }
        res = await send({ type: 'save-unlock', master: m.value, entry });
      } else {
        res = await send({ type: 'save', entry });
      }
      if (res && res.error) { err.textContent = res.error === 'novault' ? t('cxNoVault') : res.error; return; }
      send({ type: 'pending-clear' });
      done(t('savedOk'));
    };
  }

  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- autofill ikona + chooser ----------

  let lastCtx = null; // {target, entries, locked} pro auto-otevření chooseru
  function injectIcon(pw, entries, locked) {
    lastCtx = { target: pw, entries, locked };
    kill(iconHost);
    const b = pw.getBoundingClientRect();
    iconHost = mkHost(`left:${b.right + scrollX - 24}px;top:${b.top + scrollY + (b.height - 22) / 2}px`);
    const ic = iconHost.shadowRoot.appendChild(Object.assign(document.createElement('div'), { className: 'ic' }));
    ic.innerHTML = KEY_SVG;
    ic.title = locked ? t('cxUnlockVault') : t('cxFillCreds');
    ic.onclick = (ev) => { ev.stopPropagation(); toggleChooser(pw, entries, locked); };
  }

  function closeChooser() { kill(chooserHost); chooserHost = null; }

  async function toggleChooser(pw, entries, locked) {
    if (chooserHost) { closeChooser(); return; }
    const b = pw.getBoundingClientRect();
    chooserHost = mkHost(`left:${b.left + scrollX}px;top:${b.bottom + scrollY + 4}px`);
    const ch = chooserHost.shadowRoot.appendChild(Object.assign(document.createElement('div'), { className: 'ch' }));
    // čerstvý stav trezoru — ikona/lastCtx může být zastaralá (odemčení mezitím)
    const r = await send({ type: 'list-for-url', origin: location.origin, host: pageHost });
    if (!chooserHost) return; // mezitím zavřeno
    if (r && !r.error) { entries = r.entries || []; locked = r.locked; }
    if (lastCtx) { lastCtx.entries = entries; lastCtx.locked = locked; }
    renderChooser(ch, pw, entries, locked);
  }

  function renderChooser(ch, pw, entries, locked) {
    ch.innerHTML = '';
    if (locked) {
      ch.innerHTML = `<div style="padding:6px 8px;font-weight:600">${esc(t('extName') || 'Armorik Vault')}</div>
        <div style="padding:0 8px 6px;opacity:.75">${esc(t('cxVaultLocked'))}</div>
        <div style="padding:0 8px"><input type="password" placeholder="${esc(t('cxMasterPw'))}" class="m"><div class="err"></div></div>
        <div style="padding:4px 8px 8px"><button class="p">${esc(t('cxUnlock'))}</button></div>`;
      const inp = ch.querySelector('.m');
      const go = async () => {
        const r = await send({ type: 'unlock', password: inp.value });
        if (!r || !r.ok) { ch.querySelector('.err').textContent = (r && r.error) || t('cxError'); return; }
        const l = await send({ type: 'list-for-url', origin: location.origin, host: pageHost });
        renderChooser(ch, pw, (l && l.entries) || [], false);
      };
      ch.querySelector('button').onclick = go;
      inp.onkeydown = (e) => { if (e.key === 'Enter') go(); };
      inp.focus();
      return;
    }
    // chooser: nahoře hledání přes celý trezor, pod ním spárované záznamy pro web
    ch.innerHTML = `<div style="padding:2px 4px 4px"><input class="s" placeholder="${esc(t('cxSearchVault'))}" autocomplete="off"></div><div class="lst"></div>`;
    const inp = ch.querySelector('.s');
    const lst = ch.querySelector('.lst');
    const fold = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    let all = null;
    const pageNorm = pageHost.toLowerCase().replace(/^www\./, '');
    const isExact = (e) => (e.host || '').toLowerCase().replace(/^www\./, '') === pageNorm;
    const addItem = (e) => {
      const it = lst.appendChild(Object.assign(document.createElement('div'), { className: 'ci' }));
      it.style.cssText = 'display:flex;align-items:center;gap:6px';
      const label = document.createElement('span');
      label.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis';
      label.textContent = `${e.username || t('cxNoName')} · ${e.title && e.title !== e.host ? e.title + ' · ' : ''}${e.host}`;
      const pen = document.createElement('span');
      pen.textContent = '✏';
      pen.title = t('cxEditTitle');
      pen.style.cssText = 'opacity:.55;cursor:pointer;flex:none;font-size:12px';
      pen.onmouseenter = () => pen.style.opacity = '1';
      pen.onmouseleave = () => pen.style.opacity = '.55';
      it.onclick = () => fillEntry(e.id, pw);
      pen.onclick = (ev) => {
        ev.stopPropagation();
        // inline editace názvu přímo v chooseru
        const inp = document.createElement('input');
        inp.value = e.title || '';
        inp.placeholder = t('cxTitlePh');
        inp.style.cssText = 'flex:1;margin:0;padding:2px 5px;font-size:12px';
        const commit = async () => {
          const tv = inp.value.trim();
          if (tv && tv !== e.title) { await send({ type: 'update', id: e.id, patch: { title: tv } }); e.title = tv; }
          it.replaceChildren(label, pen);
          label.textContent = `${e.username || t('cxNoName')} · ${e.title && e.title !== e.host ? e.title + ' · ' : ''}${e.host}`;
        };
        inp.onkeydown = (ke) => {
          ke.stopPropagation();
          if (ke.key === 'Enter') commit();
          if (ke.key === 'Escape') it.replaceChildren(label, pen);
        };
        inp.onblur = commit;
        inp.onclick = (ce) => ce.stopPropagation();
        it.replaceChildren(inp);
        it.onclick = null;
        inp.focus();
        inp.select();
      };
      it.replaceChildren(label, pen);
    };
    const addHead = (t) => {
      const h = lst.appendChild(Object.assign(document.createElement('div'), { textContent: t }));
      h.style.cssText = 'padding:4px 9px 2px;font-size:10px;color:#10151a;text-transform:uppercase;letter-spacing:.5px';
    };
    const draw = (list, note) => {
      lst.innerHTML = '';
      if (note) lst.appendChild(Object.assign(document.createElement('div'), { className: 'ci', textContent: note })).style.cssText = 'color:#10151a;cursor:default';
      list.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
      const mine = list.filter(isExact), rest = list.filter((e) => !isExact(e));
      if (mine.length && rest.length) addHead('Tento web');
      for (const e of mine.slice(0, 12)) addItem(e);
      if (rest.length) {
        if (mine.length) addHead(t('cxOthers'));
        for (const e of rest.slice(0, 12 - mine.length)) addItem(e);
      }
    };
    // výchozí nabídka = jen přesné shody hostu; cizí weby jen přes hledání nahoře
    const exactEntries = entries.filter((e) => e.exact !== false);
    const initial = exactEntries.length ? exactEntries : [];
    draw(initial, initial.length ? '' : t('cxNoMatch'));
    let sTimer = null;
    inp.oninput = () => {
      clearTimeout(sTimer);
      sTimer = setTimeout(async () => {
        const q = fold(inp.value);
        if (!q) { draw(initial, initial.length ? '' : t('cxNoMatch')); return; }
        const st = await send({ type: 'get-settings' });
        if (st && st.settings && st.settings.searchAllVault) {
          if (!all) { const r = await send({ type: 'list' }); all = (r && r.entries) || []; }
        } else {
          all = entries;
        }
        const hits = all.filter((e) => fold(`${e.host} ${e.username} ${e.title}`).includes(q));
        draw(hits, hits.length ? '' : 'Nic nenalezeno');
      }, 150);
    };
    inp.onkeydown = (e) => { if (e.key === 'Enter') { const first = lst.querySelector('.ci[onclick],.ci'); if (first && first.onclick) first.click(); } };
    inp.focus();
  }

  document.addEventListener('click', (e) => {
    if (chooserHost && !e.composedPath().includes(chooserHost)) { chooserDismissed = true; closeChooser(); }
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && chooserHost) { chooserDismissed = true; closeChooser(); } }, true);

  // ---------- nabídka autofill ----------

  let offering = false;
  async function offerFill() {
    if (offering || iconHost) return;
    const pws = pwFields();
    const userOnly = !pws.length ? loginishField() : null;
    if (!pws.length && !userOnly) return;
    offering = true;
    try {
      const r = await send({ type: 'list-for-url', origin: location.origin, host: pageHost });
      if (!r || r.error) return;
      console.log('[FPM] trezor:', r.locked ? 'zamčen' : `odemčen, ${(r.entries || []).length} spárovaných záznamů`);
      const target = pws.length ? (userFieldFor(pws[0]) || pws[0]) : userOnly;
      if (r.locked) { injectIcon(target, [], true); return; }
      const entries = r.entries || [];
      // autofill jen když je právě jedna přesná shoda (doménové kandidáty ignorujeme)
      const exacts = entries.filter((e) => e.exact !== false);
      const cands = exacts.length ? exacts : entries;
      if (cands.length === 1) {
        const s = await send({ type: 'get-settings' });
        const emptyAnchor = pws.length ? pws[0] : userOnly;
        if (s && s.settings && s.settings.autoFillSingle && emptyAnchor && !emptyAnchor.value) await fillEntry(cands[0].id, target);
      }
      // ikona vždy — chooser umožňuje hledat přes celý trezor i bez spárovaného hostu
      injectIcon(target, entries, false);
    } finally { offering = false; }
  }

  // ---------- zachycení submitu ----------

  document.addEventListener('submit', () => setTimeout(captureSubmit, 60), true);
  // některé SPA odesílají login bez <form> submitu — zkusíme i klik na "přihlásit" tlačítko
  document.addEventListener('click', (e) => {
    const t = e.target.closest && e.target.closest('button,[type=submit],[role=button]');
    if (t && /přihl|login|log in|sign ?in|signin|entrar|anmelden|connexion/i.test(`${t.textContent} ${t.value} ${t.id} ${t.name}`)) {
      setTimeout(captureSubmit, 400);
    }
  }, true);

  async function captureSubmit() {
    const c = capturedCreds();
    if (!c) return;
    if (shownBannerKey === c.host + '|' + c.username + '|' + c.password) return;
    const r = await send({ type: 'candidate', ...c });
    if (r && r.ask) showBanner(r.entry, r.locked, !r.hasVault ? false : r.hasVault);
  }

  // ---------- po načtení: pending banner + autofill ----------

  offerFill(); // nezávisle na komunikaci s backgroundem
  setTimeout(offerFill, 800);  // pozdní render formulářů
  setTimeout(offerFill, 2500);
  (async () => {
    const r = await send({ type: 'pending' });
    if (r && r.entry) showBanner(r.entry, r.locked, r.hasVault);
  })();

  // focus do pole → nabídnout vyplnění; chooser se otevře sám (jednou, dokud ho uživatel nezavře)
  let chooserDismissed = false;
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!t || t.hasAttribute && t.hasAttribute('data-fpm')) return;
    const isPw = t.type === 'password';
    const isUser = /^(text|email)$/.test(t.type) && /user|login|email|e-mail|mail|jméno|jmeno/i.test(`${t.name} ${t.id} ${t.placeholder} ${t.autocomplete}`);
    if (!(visible(t) && (isPw || isUser))) return;
    if (isPw || isUser) offerFill();
    // auto-open: počkat na offerFill, pak otevřít chooser u ikony
    setTimeout(() => {
      if (chooserHost || chooserDismissed || !lastCtx || !lastCtx.target || !visible(lastCtx.target)) return;
      if (!lastCtx.entries.length && !lastCtx.locked) return; // nemá co nabídnout
      toggleChooser(lastCtx.target, lastCtx.entries, lastCtx.locked);
    }, isPw ? 350 : 60);
  }, true);

  // SPA: sledovat nově přidaná heselná pole
  let moTimer = null;
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      if (n.nodeType === 1 && !n.hasAttribute('data-fpm') &&
          (n.matches && n.matches('input[type=password]') || n.querySelector && n.querySelector('input[type=password]'))) {
        clearTimeout(moTimer);
        moTimer = setTimeout(offerFill, 400);
        return;
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- zprávy z backgroundu / popupu ----------

  browser.runtime.onMessage.addListener((m) => {
    if (m.type === 'fill-by-id') fillEntry(m.id, pwFields()[0]);
    if (m.type === 'reoffer') offerFill();
  });
})();
