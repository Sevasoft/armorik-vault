'use strict';
const t = (k, s) => browser.i18n.getMessage(k, s) || k;
/*
 * Armorik Vault — background (event page)
 * Všechna kryptografie a přístup k trezoru je tady. Content scripty,
 * popup, sidebar a options komunikují pouze zprávami.
 *
 * Model trezoru (v2): celý trezor = jeden JSON → deflate → AES-GCM
 * → ciphertext se rozsekne na chunky po ~6 KB a uloží jako položky
 * 'v2:c:<i>'. Hlavička 'v2:head' nese IV + počet chunků → atomický zápis
 * jedním STORE.set() (při přeplnění kvóty zůstane stará verze nedotčená).
 * Oproti "1 záznam = 1 položka" šetří kvóty storage.sync:
 *   ~17 položek místo stovek (limit 512), ~1 write-op místo stovek (limit 120/min)
 *   a deflate zmenší data ~2× → do ~100 KB se vejde řádově 600–800 hesel.
 *
 * Úložiště (vše v storage.sync → synchronizuje se přes Firefox Sync):
 *   'v1:meta'        → {salt, iter, check:{iv,ct}, ver}
 *   'v2:head'        → {iv, n, ts}
 *   'v2:c:<i>'       → {d}  (base64 chunk ciphertextu)
 *   'never'          → [host,...]  weby, kde se nenabízí uložení
 *   'settings'       → {lockMinutes, autoFillSingle, matchDomain}
 * storage.session    'key','t'    → surový AES klíč (b64) + čas poslední aktivity
 */

const STORE = browser.storage.sync;
const LOCAL = browser.storage.local;
const SESSION = browser.storage.session || null; // FF >= 115

// Trezor lze uložit do sync (~100 KB, synchronizovaný) nebo local (~10 MB, jen toto zařízení).
// Režim je per-zařízení (v storage.local), nesynchronizuje se — jinak by se 'local' režim
// přenesl i na ostatní zařízení a ta by trezor "ztratila".
async function vaultStore() {
  const { vaultArea } = await LOCAL.get('vaultArea');
  return vaultArea === 'local' ? LOCAL : STORE;
}
async function vaultArea() {
  const { vaultArea } = await LOCAL.get('vaultArea');
  return vaultArea === 'local' ? 'local' : 'sync';
}

// Doprovodný doplněk — druhý storage.sync namespace (+~100 KB kvóty).
// Komunikuje přes runtime.sendMessage na jeho ID (externally_connectable).
const COMPANION_ID = 'ff-password-store@local';
const EXT_PREFIX = 'v2:x:'; // prefix overflow chunků v companionu

async function companion(msg) {
  try { return await browser.runtime.sendMessage(COMPANION_ID, msg); }
  catch (e) { return null; } // není nainstalován
}

const META_KEY = 'v1:meta';
const HEAD_KEY = 'v2:head';
const CHUNK_PREFIX = 'v2:c:';
const OLD_PREFIX = 'v1:e:'; // migruje se při odemčení
const CHECK_PT = 'fpm-ok';
const PENDING_TTL = 120000;
const CHUNK_RAW = 6000; // bajtů ciphertextu na položku (b64 → ~8000 znaků < 8 KB limit)

const te = new TextEncoder();
const td = new TextDecoder();

const b64e = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64d = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ---------- session (klíč v paměti / storage.session) ----------

let sessionKey = null;   // CryptoKey
let vault = null;        // [{id, origin, host, username, password, title, created, updated}]
const pendingSaves = new Map(); // tabId -> {origin,host,username,password,title,ts}
const memSession = {};

async function sessSet(o) { if (SESSION) return SESSION.set(o); Object.assign(memSession, o); }
async function sessGet(k) { if (SESSION) return SESSION.get(k); return { [k]: memSession[k] }; }
async function sessClear() { if (SESSION) return SESSION.clear(); for (const k in memSession) delete memSession[k]; }

// ---------- krypto ----------

// Argon2id (hash-wasm, WASM inline) — memory-hard KDF odolný proti GPU/ASIC.
// Parametry: 64 MB, 3 iterace, parallelism 1 — odpovídá OWASP doporučením.
const ARGON2 = { kdf: 'argon2id', iter: 3, mem: 65536, par: 1 };

async function deriveKey(password, meta) {
  if (meta.kdf === 'argon2id') {
    if (typeof hashwasm === 'undefined') throw new Error('Argon2 module not loaded');
    const raw = await hashwasm.argon2id({
      password: te.encode(password), salt: b64d(meta.salt),
      parallelism: meta.par || 1, iterations: meta.iter || 3,
      memorySize: meta.mem || 65536, hashLength: 32, outputType: 'binary'
    });
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
  }
  // PBKDF2 fallback (staré trezory nebo při selhání WASM)
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: b64d(meta.salt), iterations: meta.iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

function newMeta(saltBytes) {
  return { salt: b64e(saltBytes), ...ARGON2, ver: 1 };
}

async function encJson(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj)));
  return { iv: b64e(iv), ct: b64e(ct) };
}

async function decJson(key, rec) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64d(rec.iv) }, key, b64d(rec.ct));
  return JSON.parse(td.decode(pt));
}

// ---------- komprese (deflate před šifrováním) ----------

async function compress(bytes) {
  const cs = new CompressionStream('deflate');
  const w = cs.writable.getWriter();
  w.write(bytes); w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

async function decompress(bytes) {
  const ds = new DecompressionStream('deflate');
  const w = ds.writable.getWriter();
  w.write(bytes); w.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

// ---------- nastavení ----------

const DEFAULT_SETTINGS = { lockMinutes: 15, autoFillSingle: true, matchDomain: false, searchAllVault: false, disableFfManager: false };

async function applyFfManagerPref() {
  try {
    const s = await getSettings();
    const api = browser.privacy && browser.privacy.services && browser.privacy.services.passwordSavingEnabled;
    if (!api) return;
    if (s.disableFfManager) await api.set({ value: false });
  } catch (e) {}
}

async function getSettings() {
  const { settings } = await STORE.get('settings');
  return Object.assign({}, DEFAULT_SETTINGS, settings || {});
}

// ---------- session klíč / zamykání ----------

async function loadKey() {
  if (sessionKey) return sessionKey;
  const { key } = await sessGet('key');
  if (!key) return null;
  sessionKey = await crypto.subtle.importKey('raw', b64d(key), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const { t } = await sessGet('t');
  if (!t) { await lock(); return null; }
  return sessionKey;
}

async function checkLock() {
  const key = await loadKey();
  if (!key) return null;
  const { t } = await sessGet('t');
  const s = await getSettings();
  if (s.lockMinutes > 0 && Date.now() - (t || 0) > s.lockMinutes * 60000) { await lock(); return null; }
  sessSet({ t: Date.now() });
  if (vault === null) vault = (await readVault()).list; // probuzení event page — klíč přežil, trezor ne
  return key;
}

async function storeSession(key) {
  const raw = await crypto.subtle.exportKey('raw', key);
  sessionKey = key;
  await sessSet({ key: b64e(raw), t: Date.now() });
  updateBadge();
}

// odznacek na ikonce: zamceny trezor pripomina svou existenci
async function updateBadge() {
  try {
    const meta = await getMeta();
    const { key } = await sessGet('key');
    const locked = !!meta && !key;
    await browser.action.setBadgeText({ text: locked ? '\u{1F512}' : '' });
    await browser.action.setBadgeBackgroundColor({ color: '#b8860b' });
  } catch (e) {}
}

async function lock() {
  sessionKey = null;
  vault = null;
  await sessClear();
  updateBadge();
}

// aktivni hlidani idle zamku — passivni checkLock() se spousti az pri pristupu,
// alarm kazdou minutu klic z pameti vymaze i bez interakce (po rezuji event page nahodili znovu)
browser.alarms.create('lockwatch', { periodInMinutes: 1 });
updateBadge(); // pocatecni stav odznacku pri startu/probuzeni event page
browser.alarms.onAlarm.addListener(async (a) => {
  if (a.name !== 'lockwatch') return;
  // jen kontrola expirace, BEZ refreshovani timestampu (to dela checkLock pri realne aktivite)
  try {
    const { key } = await sessGet('key');
    if (!key) return;
    const { t: ts } = await sessGet('t');
    const s = await getSettings();
    if (s.lockMinutes > 0 && Date.now() - (ts || 0) > s.lockMinutes * 60000) await lock();
  } catch (e) {}
});

// ---------- meta / unlock ----------

async function getMeta() {
  const o = await STORE.get(META_KEY);
  return o[META_KEY] || null;
}

async function setupMaster(password) {
  if (await getMeta()) return { error: t('errVaultExists') };
  const meta = newMeta(crypto.getRandomValues(new Uint8Array(16)));
  const key = await deriveKey(password, meta);
  meta.check = await encJson(key, CHECK_PT);
  await STORE.set({ [META_KEY]: meta });
  await storeSession(key);
  vault = (await readVault()).list;
  await migrateV1();
  return { ok: true };
}

async function unlock(password) {
  const meta = await getMeta();
  if (!meta) return { error: 'novault' };
  try {
    const key = await deriveKey(password, meta);
    const check = await decJson(key, meta.check);
    if (check !== CHECK_PT) return { error: t('errBadMaster') };
    await storeSession(key);
    const rv = await readVault();
    if (rv.err) { await lock(); return { error: rv.err }; }
    vault = rv.list;
    await migrateV1();
    await upgradeKdf(password, meta);
    serverSyncPull().catch(() => {});
    return { ok: true };
  } catch (e) {
    return { error: /Argon2/.test(String(e && e.message)) ? e.message : t('errBadMaster') };
  }
}

// transparentní upgrade KDF: PBKDF2/staré parametry → Argon2id (při odemčení,
// máme heslo i dešifrovaný trezor → přešifrujeme atomicky jedním zápisem)
async function upgradeKdf(password, meta) {
  if (meta.kdf === ARGON2.kdf && meta.iter === ARGON2.iter && meta.mem === ARGON2.mem) return;
  const oldKey = sessionKey;
  try {
    const meta2 = newMeta(crypto.getRandomValues(new Uint8Array(16)));
    const key2 = await deriveKey(password, meta2);
    meta2.check = await encJson(key2, CHECK_PT);
    sessionKey = key2;
    const w = await writeVault(vault || []);
    if (w.ok) {
      await STORE.set({ [META_KEY]: meta2 });
      await storeSession(key2);
    } else {
      sessionKey = oldKey; // kvóta — příště znovu
    }
  } catch (e) {
    sessionKey = oldKey; // upgrade nesmí rozbít odemčení
  }
}

// ---------- trezor: read / write ----------

// kompaktní wire formát: pole místo objektů (kvóta ~100 KB je malá)
// v5: [host, username, password, title, created_s, lastUsed_s, id, extras?] — extras = {n:notes, f:favorite, t:totp, g:tags}
// v4: [host, username, password, title, created_s, lastUsed_s, id]
// v3: [host, username, password, title, id]
// v2: [host, username, password, title, updated_s, id]
const shortId = () => [...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, '0')).join('');
const pack = (e) => {
  const base = [e.host, e.username, e.password, e.title || '', e.created || 0, e.lastUsed || 0, e.id];
  const x = {};
  if (e.notes) x.n = e.notes;
  if (e.favorite) x.f = 1;
  if (e.totp) x.t = e.totp;
  if (e.tags && e.tags.length) x.g = e.tags;
  if (e.type && e.type !== 'login') x.y = e.type;
  if (e.card) x.c = e.card;
  if (Object.keys(x).length) base.push(x);
  return base;
};
const unpack = (a) => {
  const v5 = a.length >= 8 && typeof a[7] === 'object' && a[7] !== null;
  const x = v5 ? a[7] : {};
  const e = {
    id: v5 ? a[6] : (a[a.length - 1] || shortId()), host: a[0], username: a[1], password: a[2],
    title: a[3] || '',
    created: a.length >= 6 ? (a[4] || 0) : 0,
    lastUsed: a.length >= 7 ? (a[5] || 0) : 0,
    origin: 'https://' + a[0]
  };
  if (x.n) e.notes = x.n;
  if (x.f) e.favorite = true;
  if (x.t) e.totp = x.t;
  if (x.g) e.tags = x.g;
  if (x.y) e.type = x.y;
  if (x.c) e.card = x.c;
  return e;
};

// sesbírá chunky: vlastní (v2:c:i) + companion overflow (v2:x:i)
// vrátí {head, raw:[b64 strings]} nebo {err}
async function gatherChunks() {
  const store = await vaultStore();
  const all = await store.get(null);
  const head = all[HEAD_KEY];
  if (!head || !head.n) return { raw: [] };
  const raw = [];
  for (let i = 0; i < head.n; i++) {
    const c = all[CHUNK_PREFIX + i];
    if (!c) return { raw: [], err: t('errCorrupt') };
    raw.push(c.d);
  }
  if (head.n2 > 0) {
    const keys = [];
    for (let i = 0; i < head.n2; i++) keys.push(EXT_PREFIX + i);
    const r = await companion({ op: 'get', keys });
    if (!r || !r.ok) return { raw: [], err: t('errCompPart') };
    for (let i = 0; i < head.n2; i++) {
      const c = r.items[EXT_PREFIX + i];
      if (!c) return { raw: [], err: t('errCorruptComp') };
      raw.push(c.d);
    }
  }
  return { head, raw };
}

async function readVault() {
  const g = await gatherChunks();
  if (g.err) return { list: [], err: g.err };
  if (!g.raw.length) return { list: [] };
  const parts = g.raw.map(b64d);
  const ct = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { ct.set(p, off); off += p.length; }
  try {
    const comp = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64d(g.head.iv) }, sessionKey, ct);
    return { list: JSON.parse(td.decode(await decompress(new Uint8Array(comp)))).map(unpack) };
  } catch (e) {
    return { list: [], err: t('errDecrypt') };
  }
}

// Rozložení chunků: vlastní sync namespace (~95 KB budget) → overflow do
// companion doplňku (dalších ~95 KB). Companion jde první — když chybí,
// nedojde k zápisu vlastní hlavičky a stará verze zůstane konzistentní.
async function putSyncChunks(ivB64, datas) {
  const all = await STORE.get(null);
  let other = 0;
  for (const k of Object.keys(all)) {
    if (!k.startsWith(CHUNK_PREFIX) && !k.startsWith(OLD_PREFIX) && k !== HEAD_KEY)
      other += k.length + JSON.stringify(all[k]).length;
  }
  const budget = 95000 - other;
  let used = 120; // hlavička
  const own = [], ext = [];
  for (const d of datas) {
    const sz = d.length + 18;
    if (used + sz <= budget) { own.push(d); used += sz; } else ext.push(d);
  }
  if (ext.length) {
    const items = {};
    ext.forEach((d, j) => { items[EXT_PREFIX + j] = { d }; });
    const pr = await companion({ op: 'put', items });
    if (!pr) return { error: t('errNeedComp') };
    if (pr.error) return { error: t('errCompPrefix') + pr.error };
    await companion({ op: 'keep', keep: ext.length });
  } else {
    companion({ op: 'clear' });
  }
  const batch = { [HEAD_KEY]: { iv: ivB64, n: own.length, n2: ext.length, ts: Date.now() } };
  own.forEach((d, j) => { batch[CHUNK_PREFIX + j] = { d }; });
  try { await STORE.set(batch); }
  catch (e) { if (/quota/i.test(String(e))) return { error: t('errQuota') }; throw e; }
  const stale = Object.keys(all).filter((k) => k.startsWith(CHUNK_PREFIX) && +k.slice(CHUNK_PREFIX.length) >= own.length);
  if (stale.length) await STORE.remove(stale).catch(() => {});
  return { ok: true };
}

// Atomický zápis: jedno set() s hlavičkou + chunky. Při kvótě se nic nezapíše.
async function writeVault(entries) {
  const key = sessionKey;
  if (!key) return { locked: true };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const comp = await compress(te.encode(JSON.stringify(entries.map(pack))));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, comp));
  const datas = [];
  for (let i = 0; i < ct.length; i += CHUNK_RAW) datas.push(b64e(ct.slice(i, i + CHUNK_RAW)));
  if (!datas.length) datas.push(b64e(ct));
  const store = await vaultStore();
  if (store === STORE) {
    const r = await putSyncChunks(b64e(iv), datas);
    if (!r.ok) return r;
  } else {
    const batch = { [HEAD_KEY]: { iv: b64e(iv), n: datas.length, ts: Date.now() } };
    datas.forEach((d, i) => { batch[CHUNK_PREFIX + i] = { d }; });
    await store.set(batch);
    const all = await store.get(null);
    const stale = Object.keys(all).filter((k) => k.startsWith(CHUNK_PREFIX) && +k.slice(CHUNK_PREFIX.length) >= datas.length);
    if (stale.length) await store.remove(stale).catch(() => {});
  }
  vault = entries;
  scheduleSyncPush();
  return { ok: true };
}

// Migrace starého formátu v1 (1 položka = 1 záznam) → v2 chunky + úklid orphan klíčů
async function migrateV1() {
  const all = await STORE.get(null);
  const known = new Set([META_KEY, HEAD_KEY, 'never', 'settings']);
  const oldKeys = Object.keys(all).filter((k) => k.startsWith(OLD_PREFIX));
  // orphan klíče (neznámé, ze starších verzí/pokusů) — sync úložiště je per-extension, smazat lze bezpečně
  const junk = Object.keys(all).filter((k) => !known.has(k) && !k.startsWith(CHUNK_PREFIX) && !k.startsWith(OLD_PREFIX));
  if (!oldKeys.length) { if (junk.length) await STORE.remove(junk).catch(() => {}); return; }
  const migrated = [];
  for (const k of oldKeys) {
    try {
      const e = await decJson(sessionKey, all[k]);
      e.id = e.id || k.slice(OLD_PREFIX.length);
      migrated.push(normEntry(e));
    } catch (e) { /* nečitelný záznam přeskočíme */ }
  }
  const existing = new Set(vault.map((e) => e.id));
  const merged = vault.concat(migrated.filter((e) => !existing.has(e.id)));
  const r = await writeVault(merged);
  if (r.ok) await STORE.remove(oldKeys.concat(junk)).catch(() => {});
}

// ---------- operace nad záznamy ----------

const normHost = (h) => (h || '').toLowerCase().replace(/^www\./, '');
// dvouúrovňové veřejné suffixy — u nich je základní doména o label delší
const SUFFIX_2L = new Set(('gov.cz edu.cz ac.uk co.uk org.uk gov.uk co.jp or.jp ac.jp ne.jp go.jp com.au net.au org.au edu.au ' +
  'com.br org.br com.cn edu.cn gov.cn com.tw edu.tw org.tw com.hk edu.hk com.sg edu.sg com.my edu.my co.kr ac.kr or.kr co.nz ac.nz govt.nz ' +
  'com.mx org.mx edu.mx gob.mx com.ar org.ar com.co edu.co com.cl com.pe edu.pe com.tr org.tr edu.tr co.za co.il com.in co.in ac.in gov.in ' +
  'com.vn edu.vn com.ph com.th ac.th co.id com.pk org.pk com.eg com.sa com.pl com.ru com.ua com.pt com.es com.gr com.ro com.hu com.sk').split(' '));
const baseDomain = (h) => {
  const p = normHost(h).split('.');
  const last2 = p.slice(-2).join('.');
  if (SUFFIX_2L.has(last2) && p.length > 2) return p.slice(-3).join('.');
  return last2;
};

function hostMatch(entryHost, pageHost, matchDomain) {
  if (normHost(entryHost) === normHost(pageHost)) return true;
  return matchDomain && baseDomain(entryHost) === baseDomain(pageHost);
}

const pubEntry = ({ id, origin, host, username, title, created, lastUsed, type, card, favorite, tags, notes, totp }) => ({ id, origin, host, username, title, created, lastUsed, type, card, favorite, tags, notes, totp: !!totp });

async function entriesForHost(host) {
  const s = await getSettings();
  const norm = normHost(host);
  const all = (vault || []).filter((e) => hostMatch(e.host, host, s.matchDomain)).map(pubEntry);
  for (const e of all) e.exact = normHost(e.host) === norm;
  all.sort((a, b) => (b.exact - a.exact));
  return all;
}

async function saveEntry(e) {
  if (!(await checkLock())) return { locked: true };
  const now = Math.floor(Date.now() / 1000);
  const rec = {
    id: shortId(),
    origin: e.origin || (e.host ? 'https://' + e.host : ''),
    host: normHost(e.host || e.origin || ''),
    username: e.username || '', password: e.password || '',
    title: e.title || '', created: now, lastUsed: now
  };
  for (const k of ['notes', 'favorite', 'totp', 'tags', 'type', 'card']) if (e[k] != null) rec[k] = e[k];
  const r = await writeVault([...(vault || []), rec]);
  if (!r.ok) return r;
  if (e.tabId != null) pendingSaves.delete(e.tabId);
  return { ok: true, id: rec.id };
}

async function updateEntry(id, patch) {
  if (!(await checkLock())) return { locked: true };
  const list = (vault || []).map((e) => e.id === id
    ? Object.assign({}, e, patch, { host: normHost(patch.host || e.host), updated: Math.floor(Date.now() / 1000) }) : e);
  if (!list.some((e) => e.id === id)) return { error: t('errNotFound') };
  return writeVault(list);
}

async function deleteEntry(id) {
  if (!(await checkLock())) return { locked: true };
  return writeVault((vault || []).filter((e) => e.id !== id));
}

async function getEntry(id) {
  if (!(await checkLock())) return { locked: true };
  const e = (vault || []).find((x) => x.id === id);
  return e ? Object.assign({}, e) : { error: t('errNotFound') };
}


// ---------- TOTP (RFC 6238) ----------
function base32Decode(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = (s || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const ch of clean) {
    val = (val << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return new Uint8Array(out);
}

let totpKeyCache = new Map(); // secret -> CryptoKey
async function totpFor(secret, when) {
  const raw = base32Decode(secret);
  if (!raw.length) return null;
  const t = Math.floor(((when || Date.now()) / 1000) / 30);
  let key = totpKeyCache.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    if (totpKeyCache.size > 200) totpKeyCache.clear();
    totpKeyCache.set(secret, key);
  }
  const buf = new ArrayBuffer(8);
  new DataView(buf).setUint32(4, t, false);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
  const off = sig[19] & 0xf;
  const code = (((sig[off] & 0x7f) << 24) | (sig[off+1] << 16) | (sig[off+2] << 8) | sig[off+3]) % 1000000;
  return String(code).padStart(6, '0');
}


// ---------- server sync (Android obchází chybějící storage.sync) ----------
// Přenáší se jen zašifrovaný blob (head+chunky) — server hesla nikdy nevidí.

async function serverCfg() {
  const s = await getSettings();
  return (s.serverSync && s.serverSync.enabled && s.serverSync.url && s.serverSync.token) ? s.serverSync : null;
}

let syncStatus = { lastOk: 0, lastErr: '', direction: '' };
async function syncReport(direction, err) {
  syncStatus = { lastOk: err ? (syncStatus.lastOk || 0) : Date.now(), lastErr: err || '', direction };
}

async function collectBlob() {
  const store = await vaultStore();
  const all = await store.get(null);
  const head = all[HEAD_KEY];
  if (!head) return null;
  const chunks = {};
  for (const k of Object.keys(all)) if (k.startsWith(CHUNK_PREFIX)) chunks[k] = all[k];
  return { head, chunks };
}

async function applyBlob(pkg) {
  const store = await vaultStore();
  const batch = Object.assign({}, pkg.chunks);
  batch[HEAD_KEY] = pkg.head;
  await store.set(batch);
  const all = await store.get(null);
  const stale = Object.keys(all).filter((k) => k.startsWith(CHUNK_PREFIX) && +k.slice(CHUNK_PREFIX.length) >= pkg.head.n);
  if (stale.length) await store.remove(stale).catch(() => {});
  if (sessionKey) vault = (await readVault()).list; // přečíst dešifrovaný obsah, pokud je trezor odemčen
}

async function serverSyncPush() {
  const cfg = await serverCfg();
  if (!cfg) return;
  const pkg = await collectBlob();
  if (!pkg) return;
  try {
    const r = await fetch(cfg.url.replace(/\/$/, '') + '/blob', {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
      body: JSON.stringify(pkg)
    });
    await syncReport('push', r.ok ? '' : 'HTTP ' + r.status);
  } catch (e) { await syncReport('push', t('errServerDown')); }
}

async function serverSyncPull() {
  const cfg = await serverCfg();
  if (!cfg) return { skipped: true };
  try {
    const r = await fetch(cfg.url.replace(/\/$/, '') + '/blob', { headers: { authorization: 'Bearer ' + cfg.token } });
    if (r.status === 404) { await syncReport('pull', ''); return { empty: true }; } // server prázdný — nahrajeme lokální
    if (!r.ok) { await syncReport('pull', 'HTTP ' + r.status); return { error: 'HTTP ' + r.status }; }
    const pkg = await r.json();
    const local = await collectBlob();
    const localTs = (local && local.head && local.head.ts) || 0;
    if ((pkg.head.ts || 0) > localTs) {
      await applyBlob(pkg);
      await syncReport('pull', '');
      return { applied: true };
    }
    if (localTs > (pkg.head.ts || 0)) {
      await serverSyncPush(); // lokální je novější — nahrajeme na server
      return { pushed: true };
    }
    await syncReport('pull', '');
    return { same: true };
  } catch (e) { await syncReport('pull', t('errServerDown')); return { error: t('errServerDown') }; }
}

// push debounce — po každém zápisu trezoru
let syncPushTimer = null;
function scheduleSyncPush() {
  clearTimeout(syncPushTimer);
  syncPushTimer = setTimeout(() => { serverSyncPush().catch(() => {}); }, 2000);
}

// periodický pull (persistent background — interval drží)
setInterval(() => { serverSyncPull().catch(() => {}); }, 5 * 60 * 1000);
setTimeout(() => { serverSyncPull().catch(() => {}); }, 3000); // po startu

// ---------- never-list ----------

async function neverList() {
  const { never } = await STORE.get('never');
  return never || [];
}
async function neverAdd(host) {
  const l = await neverList();
  if (!l.includes(normHost(host))) { l.push(normHost(host)); await STORE.set({ never: l }); }
  return { ok: true };
}
async function neverDel(host) {
  await STORE.set({ never: (await neverList()).filter((h) => h !== normHost(host)) });
  return { ok: true };
}

// ---------- candidate / pending (nabídka uložení po přihlášení) ----------

async function handleCandidate(msg, sender) {
  const host = normHost(msg.host);
  if ((await neverList()).includes(host)) return { ask: false };
  const meta = await getMeta();
  const key = await checkLock();
  if (key && vault) {
    // duplicita: stejný host + jméno + heslo → nenabízet
    const same = vault.find((e) => hostMatch(e.host, host, false) && e.username === msg.username && e.password === msg.password);
    if (same) return { ask: false };
  }
  const entry = { origin: msg.origin, host, username: msg.username, password: msg.password, title: msg.title };
  const tabId = sender.tab && sender.tab.id;
  if (tabId != null) pendingSaves.set(tabId, Object.assign({ ts: Date.now() }, entry));
  return { ask: true, locked: !key, hasVault: !!meta, entry };
}

function pendingFor(sender) {
  const tabId = sender.tab && sender.tab.id;
  const p = tabId != null && pendingSaves.get(tabId);
  return p && Date.now() - p.ts < PENDING_TTL ? p : null;
}

// ---------- generátor ----------

function generatePassword(o) {
  const sets = {
    lower: 'abcdefghijkmnopqrstuvwxyz',
    upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ',
    digit: '23456789',
    symbol: '!@#$%^&*()-_=+[]{};:,.?/'
  };
  let pool = '';
  for (const k of ['lower', 'upper', 'digit', 'symbol']) if (o[k] !== false) pool += sets[k];
  if (!pool) pool = sets.lower + sets.digit;
  const len = Math.min(128, Math.max(8, o.len || 20));
  const rnd = crypto.getRandomValues(new Uint32Array(len));
  return [...rnd].map((r) => pool[r % pool.length]).join('');
}

// ---------- import / export / změna hlavního hesla ----------

// CSV parser (FF export: "url","username","password","httpRealm",...)
function parseCsv(text) {
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

function csvToEntries(text) {
  const rows = parseCsv(text).filter((r) => r.length > 1);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.toLowerCase().trim());
  const hasHeader = head.includes('url') || head.includes('username') || head.includes('password');
  const ix = {
    url: hasHeader ? head.indexOf('url') : 0,
    username: hasHeader ? head.indexOf('username') : 1,
    password: hasHeader ? head.indexOf('password') : 2,
    created: hasHeader ? head.indexOf('timecreated') : -1,
    lastUsed: hasHeader ? head.indexOf('timelastused') : -1
  };
  const sec = (v) => Math.floor((+v || 0) / 1000);
  const entries = [];
  for (const r of rows.slice(hasHeader ? 1 : 0)) {
    const url = (r[ix.url] || '').trim();
    const password = r[ix.password] || '';
    if (!url || !password) continue;
    let host = '', origin = url;
    try { const u = new URL(/^https?:\/\//i.test(url) ? url : 'https://' + url); host = u.hostname; origin = u.origin; }
    catch (e) { host = url; }
    entries.push({
      origin, host: normHost(host), username: (r[ix.username] || '').trim(), password,
      title: normHost(host),
      created: ix.created >= 0 ? sec(r[ix.created]) : 0,
      lastUsed: ix.lastUsed >= 0 ? sec(r[ix.lastUsed]) : 0
    });
  }
  return entries;
}

const normEntry = (e) => ({
  origin: e.origin || (e.host ? 'https://' + e.host : ''),
  host: normHost(e.host || e.origin || ''),
  username: e.username || '',
  password: e.password || '',
  title: e.title || normHost(e.host || ''),
  created: e.created || 0,
  lastUsed: e.lastUsed || 0
});

// jen parse → náhled před uložením (options stránka)
async function parseImport(msg) {
  if (msg.csv != null) {
    const entries = csvToEntries(msg.csv);
    return entries.length ? { entries } : { error: t('errCsvEmpty') };
  }
  const data = msg.data;
  const key = await checkLock();
  if (!key) return { locked: true };
  if (data && data.format === 'fpm-encrypted-v2' && data.chunks) {
    const meta = await getMeta();
    if (!meta || !data.meta || meta.salt !== data.meta.salt || meta.iter !== data.meta.iter)
      return { error: t('errWrongMaster') };
    try {
      const ct = b64d(data.chunks);
      const comp = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64d(data.head.iv) }, key, ct);
      const entries = JSON.parse(td.decode(await decompress(new Uint8Array(comp))));
      return { entries: entries.map(normEntry).filter((e) => e.password) };
    } catch (e) {
      return { error: t('errFileDecrypt') };
    }
  }
  const raw = data && data.format === 'fpm-plain-v1' ? data.entries : (Array.isArray(data) ? data : null);
  if (!raw) return { error: t('errFileFormat') };
  const entries = raw.map(normEntry).filter((e) => e.password);
  return entries.length ? { entries } : { error: t('errFileEmpty') };
}

async function importEntries(entries) {
  if (!(await checkLock())) return { locked: true };
  // deduplikace: vůči trezoru i uvnitř importní dávky (host|jméno|heslo).
  // Duplicita = nepřidává se, ale datumy se doplní/aktualizují z importu.
  const byKey = new Map((vault || []).map((e) => [`${e.host}|${e.username}|${e.password}`, e]));
  const add = [];
  let skipped = 0, healed = false;
  for (const e of entries) {
    const n = normEntry(e);
    const key = `${n.host}|${n.username}|${n.password}`;
    const ex = byKey.get(key);
    if (ex) {
      skipped++;
      if ((n.lastUsed || 0) > (ex.lastUsed || 0)) { ex.lastUsed = n.lastUsed; healed = true; }
      if (!(ex.created || 0) && n.created) { ex.created = n.created; healed = true; }
      continue;
    }
    byKey.set(key, null);
    add.push(Object.assign(n, { id: shortId() }));
  }
  if (!add.length && !healed) return { ok: true, count: 0, skipped };
  const r = await writeVault([...(vault || []), ...add]);
  if (!r.ok) return r;
  return { ok: true, count: add.length, skipped };
}

async function exportVault(decrypted) {
  const key = await checkLock();
  if (!key) return { locked: true };
  if (decrypted) return { ok: true, data: { format: 'fpm-plain-v1', entries: vault || [] } };
  // zašifrovaný export: meta + head + sloučený ciphertext (přenositelný)
  const g = await gatherChunks();
  if (g.err) return { error: g.err };
  if (!g.head) return { error: t('errVaultEmpty') };
  return { ok: true, data: { format: 'fpm-encrypted-v2', meta: await getMeta(), head: { iv: g.head.iv }, chunks: g.raw.join('') } };
}

async function changeMaster(oldPw, newPw) {
  const r = await unlock(oldPw);
  if (!r.ok) return r;
  const entries = vault || [];
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const meta = newMeta(salt);
  const newKey = await deriveKey(newPw, meta);
  meta.check = await encJson(newKey, CHECK_PT);
  sessionKey = newKey;
  const w = await writeVault(entries);
  if (!w.ok) { sessionKey = await loadKey(); return w; }
  await STORE.set({ [META_KEY]: meta });
  await storeSession(newKey);
  return { ok: true };
}

// přesun trezoru mezi sync ↔ local (chunky jsou zašifrované → kopírují se bez dešifrování)
async function moveVault(area) {
  if (area === 'local') {
    const g = await gatherChunks(); // own + companion chunky
    if (g.err) return { error: g.err };
    await LOCAL.set({ vaultArea: 'local' });
    if (!g.head) return { ok: true };
    const batch = { [HEAD_KEY]: { iv: g.head.iv, n: g.raw.length, ts: Date.now() } };
    g.raw.forEach((d, i) => { batch[CHUNK_PREFIX + i] = { d }; });
    await LOCAL.set(batch);
    const all = await STORE.get(null);
    const drop = Object.keys(all).filter((k) => k === HEAD_KEY || k.startsWith(CHUNK_PREFIX));
    if (drop.length) await STORE.remove(drop).catch(() => {});
    companion({ op: 'clear' });
    return { ok: true };
  }
  const all = await LOCAL.get(null);
  const head = all[HEAD_KEY];
  if (!head) { await LOCAL.set({ vaultArea: 'sync' }); return { ok: true }; }
  const raw = [];
  for (let i = 0; i < head.n; i++) raw.push(all[CHUNK_PREFIX + i].d);
  const r = await putSyncChunks(head.iv, raw);
  if (!r.ok) return r;
  await LOCAL.set({ vaultArea: 'sync' });
  const drop = Object.keys(all).filter((k) => k === HEAD_KEY || k.startsWith(CHUNK_PREFIX));
  if (drop.length) await LOCAL.remove(drop).catch(() => {});
  return { ok: true };
}

async function storageUsage() {
  const area = await vaultArea();
  try {
    const store = await vaultStore();
    const bytes = await store.getBytesInUse(null);
    const cr = await companion({ op: 'usage' });
    return { ok: true, bytes, extBytes: (cr && cr.bytes > 0) ? cr.bytes : 0, count: (vault || []).length, area };
  } catch (e) {
    return { ok: true, bytes: -1, extBytes: 0, count: (vault || []).length, area };
  }
}

// ---------- router ----------

async function handle(msg, sender) {
  switch (msg.type) {
    case 'status': {
      const key = await checkLock();
      return { locked: !key, hasVault: !!(await getMeta()) };
    }
    case 'setup': return setupMaster(msg.password);
    case 'unlock': return unlock(msg.password);
    case 'lock': await lock(); return { ok: true };
    case 'candidate': return handleCandidate(msg, sender);
    case 'pending': {
      const p = pendingFor(sender);
      if (!p) return { entry: null };
      const key = await checkLock();
      return { entry: p, locked: !key, hasVault: !!(await getMeta()) };
    }
    case 'pending-clear': if (sender.tab) pendingSaves.delete(sender.tab.id); return { ok: true };
    case 'save': return saveEntry(Object.assign(msg.entry, { tabId: sender.tab && sender.tab.id }));
    case 'save-unlock': {
      const r = await unlock(msg.master);
      if (!r.ok) return r;
      return saveEntry(Object.assign(msg.entry, { tabId: sender.tab && sender.tab.id }));
    }
    case 'setup-save': {
      const r = await setupMaster(msg.master);
      if (!r.ok) return r;
      return saveEntry(Object.assign(msg.entry, { tabId: sender.tab && sender.tab.id }));
    }
    case 'list-for-url': {
      if (!(await checkLock())) return { locked: true, entries: [] };
      return { locked: false, entries: await entriesForHost(normHost(msg.host)) };
    }
    case 'list': {
      if (!(await checkLock())) return { locked: true, entries: [] };
      return { locked: false, entries: (vault || []).map(pubEntry) };
    }
    case 'entry': return getEntry(msg.id);
    case 'purge': {
      if (!(await checkLock())) return { locked: true };
      const cut = msg.cut || 0; // epoch s — záznamy s lastUsed/created starší smažeme
      const keep = [], drop = [];
      for (const e of vault || []) {
        const d = e.lastUsed || e.created || 0;
        const old = d !== 0 && d < cut;
        const undated = d === 0 && msg.inclNoDate;
        (old || undated) ? drop.push(e) : keep.push(e);
      }
      if (!drop.length) return { ok: true, removed: 0 };
      const r = await writeVault(keep);
      if (!r.ok) return r;
      return { ok: true, removed: drop.length };
    }
    case 'used': {
      if (!(await checkLock())) return { locked: true };
      const now = Math.floor(Date.now() / 1000);
      return writeVault((vault || []).map((e) => {
        if (e.id !== msg.id) return e;
        const patch = { lastUsed: now };
        // název: doplnit z titulku stránky, když chybí nebo je jen host/web
        const t = (msg.title || '').trim();
        if (t && (!e.title || e.title === e.host || e.title === normHost(e.host))) patch.title = t;
        return Object.assign({}, e, patch);
      }));
    }
    case 'update': return updateEntry(msg.id, msg.patch);
    case 'delete': return deleteEntry(msg.id);
    case 'delete-many': {
      if (!(await checkLock())) return { locked: true };
      const ids = new Set(msg.ids || []);
      const keep = (vault || []).filter((e) => !ids.has(e.id));
      const removed = (vault || []).length - keep.length;
      if (!removed) return { ok: true, removed: 0 };
      const r = await writeVault(keep);
      if (!r.ok) return r;
      return { ok: true, removed };
    }
    case 'never-add': await neverAdd(msg.host); if (sender.tab) pendingSaves.delete(sender.tab.id); return { ok: true };
    case 'never-list': return { hosts: await neverList() };
    case 'never-del': return neverDel(msg.host);
    case 'generate': return { password: generatePassword(msg.opts || {}) };
    case 'export': return exportVault(msg.decrypted);
    case 'totp': {
      if (!(await checkLock())) return { locked: true };
      const e = (vault || []).find((x) => x.id === msg.id);
      if (!e || !e.totp) return { error: t('errNoTotp') };
      const code = await totpFor(e.totp);
      if (!code) return { error: t('errBadTotp') };
      return { ok: true, code, remaining: 30 - (Math.floor(Date.now() / 1000) % 30) };
    }
    case 'totp-validate': {
      const code = await totpFor(msg.secret || '');
      return code ? { ok: true } : { error: t('errBadTotpHint') };
    }
    case 'audit': {
      if (!(await checkLock())) return { locked: true };
      const list = vault || [];
      const weak = [], reused = [];
      const byPw = new Map();
      const COMMON = new Set(['heslo', 'heslo123', '123456', '12345678', 'qwerty', 'password', '123456789', '111111', 'abc123', '12345', 'admin', 'letmein']);
      for (const e of list) {
        if ((e.type || 'login') !== 'login') continue; // karty/piny/poznámky audit neřeší
        const p = e.password || '';
        const entropy = /[a-z]/.test(p) + /[A-Z]/.test(p) + /\d/.test(p) + /[^a-zA-Z\d]/.test(p);
        if (p.length < 8 || COMMON.has(p.toLowerCase()) || (p.length < 12 && entropy <= 1))
          weak.push({ id: e.id, host: e.host, username: e.username, why: p.length < 8 ? t('whyShort') : COMMON.has(p.toLowerCase()) ? t('whyCommon') : t('whySimple') });
        if (!byPw.has(p)) byPw.set(p, []);
        byPw.get(p).push({ id: e.id, host: e.host, username: e.username });
      }
      for (const g of byPw.values()) if (g.length > 1) reused.push(g);
      // HIBP — k-anonymita: odešle se jen prvních 5 znaků SHA-1 hashe
      let pwned = [];
      if (msg.hibp) {
        try {
          const seen = new Map(); // password -> entries
          for (const e of list) if (e.password && (e.type || 'login') === 'login') {
            if (!seen.has(e.password)) seen.set(e.password, []);
            seen.get(e.password).push(e);
          }
          const uniq = [...seen.keys()].slice(0, 150);
          for (const pw of uniq) {
            const hbuf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(pw));
            const hex = [...new Uint8Array(hbuf)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
            const resp = await fetch('https://api.pwnedpasswords.com/range/' + hex.slice(0, 5));
            if (!resp.ok) break;
            const txt = await resp.text();
            const hit = txt.split('\n').find((l) => l.startsWith(hex.slice(5)));
            if (hit) {
              const count = parseInt(hit.split(':')[1], 10) || 0;
              for (const e of seen.get(pw)) pwned.push({ id: e.id, host: e.host, username: e.username, count });
            }
          }
        } catch (e) { /* offline / rate limit — hibp prostě přeskočíme */ }
      }
      return { ok: true, total: list.length, weak, reused: reused.slice(0, 50), reusedGroups: reused.length, pwned, hibpDone: !!msg.hibp };
    }
    case 'parse-import': return parseImport(msg);
    case 'import-entries': return importEntries(msg.entries || []);
    case 'storage-usage': return storageUsage();
    case 'change-master': return changeMaster(msg.oldPw, msg.newPw);
    case 'get-settings': return { settings: await getSettings(), vaultArea: await vaultArea() };
    case 'apply-ff-pref': await applyFfManagerPref(); return { ok: true };
    case 'set-settings': {
      const s = await getSettings();
      const patch = Object.assign({}, msg.patch);
      const area = patch.vaultArea;
      delete patch.vaultArea;
      if (area && area !== (await vaultArea())) {
        const r = await moveVault(area);
        if (r.error) return r;
      }
      if (Object.keys(patch).length) await STORE.set({ settings: Object.assign(s, patch) });
      return { ok: true };
    }
    case 'delete-all': { // jen záznamy — meta (hlavní heslo), settings, never zůstávají
      const store = await vaultStore();
      const all = await store.get(null);
      const drop = Object.keys(all).filter((k) => k === HEAD_KEY || k.startsWith(CHUNK_PREFIX));
      if (drop.length) await store.remove(drop);
      companion({ op: 'clear' });
      vault = [];
      return { ok: true };
    }
    case 'wipe': {
      await STORE.clear();                       // sync: meta, chunky, settings, never
      await LOCAL.clear();                       // local: chunky, vaultArea
      await lock();                              // session klíč
      companion({ op: 'clear' });                // companion chunky (best effort)
      vault = [];
      return { ok: true };
    }
    case 'open-sidebar': try { await browser.sidebarAction.open(); } catch (e) {} return { ok: true };
    case 'server-sync-now': {
      const r = await serverSyncPull();
      if (!r || !r.error) await serverSyncPush();
      return Object.assign({ ok: true }, r || {}, syncStatus);
    }
    case 'server-sync-status': return Object.assign({ ok: true }, syncStatus);
    case 'open-manager': browser.tabs.create({ url: browser.runtime.getURL('manager/manager.html') }); return { ok: true };
    case 'open-options': browser.runtime.openOptionsPage(); return { ok: true };
  }
  return { error: 'unknown message' };
}

browser.runtime.onMessage.addListener((msg, sender) =>
  handle(msg, sender).catch((e) => ({ error: String(e && e.message || e) })));

// ---------- kontextová menu (pravý klik do pole) ----------

// trvalé položky: menu Nástroje + kontext stránky
browser.runtime.onInstalled.addListener(createStaticMenus);
browser.runtime.onStartup.addListener(createStaticMenus);
createStaticMenus();
function createStaticMenus() {
  try {
    browser.contextMenus.create({ id: 'fpm-tools', title: '🔑 Armorik Vault', contexts: ['tools_menu'] }, () => void browser.runtime.lastError);
    browser.contextMenus.create({ id: 'fpm-tools-mgr', title: t('cmManager'), contexts: ['tools_menu'] }, () => void browser.runtime.lastError);
  } catch (e) {}
}

browser.contextMenus.onShown.addListener(async (info, tab) => {
  try {
    await browser.contextMenus.removeAll();
    createStaticMenus();
    const key = await checkLock();
    if (!key) {
      browser.contextMenus.create({ id: 'fpm-unlock', title: t('cmLockedOpen'), contexts: ['editable'] });
    } else {
      const host = normHost(new URL(tab.url || 'https://x/').hostname);
      const items = (await entriesForHost(host)).filter((e) => e.exact);
      if (!items.length) {
        browser.contextMenus.create({ id: 'fpm-none', title: t('cmNoPw', host), contexts: ['editable'], enabled: false });
      }
      items.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
      for (const e of items.slice(0, 8)) {
        const tt = e.title && e.title !== e.host ? ` — ${e.title}` : '';
        browser.contextMenus.create({ id: 'fpm-fill:' + e.id, title: `🔑 ${e.username || t('cxNoName')}${tt}`, contexts: ['editable'] });
      }
    }
    browser.contextMenus.create({ id: 'fpm-open', title: t('cmOpenVault'), contexts: ['all'] });
    await browser.contextMenus.refresh();
  } catch (e) { /* removeAll race — ignorovat */ }
});

browser.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId.startsWith('fpm-fill:')) {
    browser.tabs.sendMessage(tab.id, { type: 'fill-by-id', id: info.menuItemId.slice(9) });
  } else if (info.menuItemId === 'fpm-tools' || info.menuItemId === 'fpm-unlock' || info.menuItemId === 'fpm-open') {
    try { await browser.sidebarAction.open(); } catch (e) {}
  } else if (info.menuItemId === 'fpm-tools-mgr') {
    browser.tabs.create({ url: browser.runtime.getURL('manager/manager.html') });
  }
});

// při startu znovu aplikovat vypnutí FF správce, pokud je zapnuté
applyFfManagerPref();
