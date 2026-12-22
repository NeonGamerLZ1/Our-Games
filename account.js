/* Our Games: accounts.
   Saves the progress of every game online, so you can continue on another device.
   Loaded by index.html and by every game, before the game reads its own save.
   Without the two codes below nothing changes: games just save on this device. */
(() => {
  'use strict';

  // ---------- The two codes from the Firebase console (Project settings) ----------
  // These are not secret. The Firestore rules decide who may read what.
  const CONFIG = Object.assign({ apiKey: 'AIzaSyAfZbRA8A0-r1Mn8ljQVdj4uONd25W-EwQ', projectId: 'our-games-2c06d' }, window.OG_CONFIG);

  // Which saves belong to our games. Everything else on this domain is left alone.
  const MINE = /^(kip|vb-|kc-|[a-z]{2}-|stc_|cookieCat3D|sneeuwbal|squareSprint|voerdirecteur$|tostitoren$|susschakel$|snackninja$|omax3m$|mergeohio$|kabrun$|kaasval$|frikandelslang$|flappywc$|bobajump$|playedGames$|recentGames$|ogName$)/;
  // Choices that belong to a device, not to a person (and lap ghosts, which are big).
  const DEVICE = /(-mobile|MobileControls|-lang|-quality|-tilt|_quality|_lang|_mobile)$|-ghost-|^kiptaal$|^sneeuwbalTaal$/;
  const wanted = k => MINE.test(k) && !DEVICE.test(k);

  const META = 'ogacc';
  const LIMIT = 900000;
  const LATE = 8000;

  let LS;
  try { LS = window.localStorage; LS.getItem(META); } catch (e) { return; }
  const P = Storage.prototype;
  const rawGet = P.getItem, rawSet = P.setItem, rawDel = P.removeItem, rawClear = P.clear;
  const get = k => rawGet.call(LS, k);
  const put = (k, v) => { if (v === null) rawDel.call(LS, k); else rawSet.call(LS, k, v); };

  const meta = () => { try { return JSON.parse(get(META)); } catch (e) { return null; } };
  const setMeta = m => { try { put(META, m && JSON.stringify(m)); } catch (e) { /* storage full */ } };
  const uidNow = () => (meta() || {}).uid || '';

  const enabled = !!(CONFIG.apiKey && CONFIG.projectId);
  const HOME = !!document.currentScript && document.currentScript.hasAttribute('data-home');
  const isHome = () => HOME;
  const born = Date.now();
  const bornUid = uidNow();
  const touched = new Set();   // saves this page has used
  const fresh = new Set();     // saves changed before we knew what is online
  let checked = false;         // have we compared with the online save yet?
  let held = false;            // waiting for the player to load newer progress
  let frozen = false;          // about to reload: the game may not write anymore
  let last = null;             // the online save as we last saw it: { cloud, ut }
  let status = 'idle', timer = 0, lastSync = 0, busy = null, flushing = false;

  const tell = s => { if (s) status = s; window.dispatchEvent(new Event('ogaccount')); };

  // ---------- Notice every change a game makes ----------
  function changed(k) {
    const m = meta();
    if (!m || !m.uid) return;
    const old = m.dirty[k];
    if (!checked && !isHome()) {
      if (old !== undefined) return;
      fresh.add(k);
      m.dirty[k] = 0;
    } else {
      const now = Math.max(Date.now(), (m.seen[k] || 0) + 1);
      if (old && now - old < 3000) { plan(); return; }
      m.dirty[k] = now;
    }
    setMeta(m);
    plan();
  }

  if (enabled) {
    P.getItem = function (k) {
      if (this === LS) touched.add(String(k));
      return rawGet.call(this, k);
    };
    P.setItem = function (k, v) {
      if (this !== LS) return rawSet.call(this, k, v);
      if (frozen) return;
      k = String(k); v = String(v);
      const same = rawGet.call(this, k) === v;
      rawSet.call(this, k, v);
      if (!wanted(k)) return;
      touched.add(k);
      if (!same) changed(k);
    };
    P.removeItem = function (k) {
      if (this !== LS) return rawDel.call(this, k);
      if (frozen) return;
      k = String(k);
      const had = rawGet.call(this, k) !== null;
      rawDel.call(this, k);
      if (had && wanted(k)) { touched.add(k); changed(k); }
    };
    P.clear = function () { if (this !== LS || !frozen) rawClear.call(this); };
  }

  // ---------- Talking to Firebase ----------
  class Fail extends Error { constructor(code) { super(code); this.code = code; } }

  async function call(url, opt) {
    let r;
    try { r = await fetch(url, opt); } catch (e) { throw new Fail('NETWORK'); }
    let j = {};
    try { j = await r.json(); } catch (e) { /* empty answer */ }
    if (!r.ok) {
      const e = j.error || {};
      const f = new Fail(String(e.message || r.status).split(' ')[0]);
      f.http = r.status;
      f.status = e.status || '';
      throw f;
    }
    return j;
  }
  const auth = (what, body) => call(`https://identitytoolkit.googleapis.com/v1/accounts:${what}?key=${encodeURIComponent(CONFIG.apiKey)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const docUrl = uid => `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(CONFIG.projectId)}/databases/(default)/documents/saves/${encodeURIComponent(uid)}`;

  async function token() {
    let m = meta();
    if (!m || !m.uid) throw new Fail('SIGNED_OUT');
    if (m.expired) throw new Fail('EXPIRED');
    if (m.tok && m.exp > Date.now() + 60000) return m.tok;
    const uid = m.uid;
    let j;
    try {
      j = await call(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(CONFIG.apiKey)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(m.rt)
      });
    } catch (e) {
      if (/TOKEN_EXPIRED|USER_DISABLED|USER_NOT_FOUND|INVALID_REFRESH_TOKEN/.test(e.code)) {
        m = meta();
        if (m && m.uid === uid) { m.expired = true; setMeta(m); }
        throw new Fail('EXPIRED');
      }
      throw e;
    }
    m = meta();
    if (!m || m.uid !== uid) throw new Fail('SIGNED_OUT');
    m.tok = j.id_token; m.rt = j.refresh_token; m.exp = Date.now() + j.expires_in * 1000;
    setMeta(m);
    return m.tok;
  }

  async function read(uid, tok) {
    try {
      const j = await call(docUrl(uid), { headers: { Authorization: 'Bearer ' + tok }, cache: 'no-store' });
      return { cloud: JSON.parse(j.fields.data.stringValue), ut: j.updateTime };
    } catch (e) {
      if (e.http === 404 && e.status === 'NOT_FOUND') return { cloud: {}, ut: null };
      throw e;
    }
  }
  function write(uid, tok, cloud, ut, keepalive) {
    const data = JSON.stringify(cloud);
    if (data.length > LIMIT) return Promise.reject(new Fail('TOO_BIG'));
    const body = JSON.stringify({ fields: { data: { stringValue: data } } });
    // Browsers only finish small requests after the page is closed.
    if (keepalive && new Blob([body]).size > 60000) return Promise.reject(new Fail('TOO_BIG'));
    const guard = ut ? 'currentDocument.updateTime=' + encodeURIComponent(ut) : 'currentDocument.exists=false';
    return call(docUrl(uid) + '?' + guard, {
      method: 'PATCH', keepalive: !!keepalive, body,
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }
    });
  }
  const outdated = e => /FAILED_PRECONDITION|ALREADY_EXISTS|ABORTED|NOT_FOUND/.test(e.status || '');

  // ---------- Two devices changed the same save: keep the newest, never lose a high score ----------
  const HIGH = /^(kip|kipschool|vb-high|sneeuwbalHighscore|stc_hi)$|^[a-z]{2}-(high|wave-)/;
  const isObj = o => !!o && typeof o === 'object' && !Array.isArray(o);
  const parse = s => { try { return JSON.parse(s); } catch (e) { return undefined; } };

  function mergeTop(a, b) {
    const known = new Set(), n = {};
    return a.concat(b)
      .filter(x => { const s = JSON.stringify(x); return isObj(x) && !known.has(s) && known.add(s); })
      .sort((x, y) => (+y.s || 0) - (+x.s || 0))
      .filter(x => (n[x.m | 0] = (n[x.m | 0] || 0) + 1) <= 10);
  }
  function merge(k, mine, theirs, mineNewer) {
    const a = mineNewer ? mine : theirs, b = mineNewer ? theirs : mine;   // a = newest
    if (HIGH.test(k)) return (+b || 0) > (+a || 0) ? b : a;
    if (a === null || b === null) return a;
    if (/^[a-z]{2}-lap-/.test(k)) return +b > 0 && (!(+a > 0) || +b < +a) ? b : a;
    const A = parse(a), B = parse(b);
    if (Array.isArray(A) && Array.isArray(B)) {
      if (k === 'kiptop') return JSON.stringify(mergeTop(A, B));
      if (k === 'vb-scores') return JSON.stringify(mergeTop(A, B).slice(0, 5));
      if (k === 'playedGames') return JSON.stringify([...new Set(A.concat(B))]);
      return a;
    }
    if (!isObj(A) || !isObj(B)) return a;
    if (k === 'vb-levels') return JSON.stringify({ ...B, ...A });
    let touchedAny = false;
    if (Array.isArray(A.top) && Array.isArray(B.top)) { A.top = mergeTop(A.top, B.top); touchedAny = true; }
    if (/^(sneeuwbal|squareSprint)/.test(k)) {
      for (const f of ['best', 'stars', 'done']) {
        if (!isObj(A[f]) || !isObj(B[f])) continue;
        for (const i in B[f]) {
          const x = +A[f][i] || 0, y = +B[f][i] || 0;
          A[f][i] = f === 'stars' && k.startsWith('square') ? x | y : Math.max(x, y);
        }
        touchedAny = true;
      }
    }
    return touchedAny ? JSON.stringify(A) : a;
  }

  // ---------- Compare this device with the online save ----------
  function compare(m, cloud) {
    const now = Date.now(), out = { ...cloud }, pushed = {}, apply = {}, clean = {};
    for (const k of new Set([...Object.keys(cloud), ...Object.keys(m.dirty)])) {
      if (!wanted(k)) continue;
      const c = cloud[k], d = m.dirty[k], seen = m.seen[k], mine = get(k);
      if (d === undefined) {
        if (c.t !== seen) apply[k] = c.v;
      } else if (!c || c.t === seen) {
        out[k] = { v: mine, t: Math.max(d || now, c ? c.t + 1 : 0) };
        pushed[k] = mine;
      } else if (c.v === mine) {
        clean[k] = mine;
      } else {
        const v = merge(k, mine, c.v, d > c.t);
        if (v !== c.v) { out[k] = { v, t: Math.max(now, c.t + 1) }; pushed[k] = mine; }
        if (v !== mine) apply[k] = v; else if (v === c.v) clean[k] = mine;
      }
    }
    return { out, pushed, apply, clean };
  }

  async function run() {
    const uid = uidNow();
    if (!uid) return;
    const tok = await token();
    for (let i = 0; i < 4; i++) {
      const doc = await read(uid, tok);
      let m = meta();
      if (!m || m.uid !== uid) return;
      const first = !checked && !isHome();
      const r = compare(m, doc.cloud);

      // A running game keeps its save in memory, so new values only work after a reload.
      const inUse = isHome() ? [] : Object.keys(r.apply).filter(k => touched.has(k) && get(k) !== r.apply[k]);
      if (first && inUse.length && Date.now() - born > LATE && !frozen) { held = true; offerReload(); return; }

      let ut = doc.ut;
      if (Object.keys(r.pushed).length) {
        try { ut = (await write(uid, tok, r.out, doc.ut)).updateTime; }
        catch (e) { if (outdated(e) && i < 3) continue; throw e; }
      }
      m = meta();
      if (!m || m.uid !== uid) return;
      last = { cloud: r.out, ut };
      const reload = first && inUse.length > 0;
      if (reload) frozen = true;
      for (const k in { ...r.pushed, ...r.clean }) {
        const before = k in r.pushed ? r.pushed[k] : r.clean[k];
        if (k in r.apply) continue;
        m.seen[k] = r.out[k].t;
        if (get(k) === before) delete m.dirty[k];
      }
      for (const k in r.apply) {
        if (!reload && inUse.includes(k)) { if (r.pushed[k] === get(k)) delete m.dirty[k]; continue; }
        try { put(k, r.apply[k]); } catch (e) { continue; }
        m.seen[k] = r.out[k].t;
        delete m.dirty[k];
      }
      setMeta(m);
      checked = true;
      fresh.clear();
      if (reload) { location.reload(); return; }
      if (Object.keys(m.dirty).length) plan();
      return;
    }
  }

  function sync() {
    if (!enabled || !uidNow() || frozen || held) return Promise.resolve(false);
    if (busy) return busy;
    clearTimeout(timer); timer = 0;
    tell('busy');
    busy = run().then(() => { lastSync = Date.now(); tell('ok'); return true; }, e => {
      // Offline: what you play now is real progress, so it gets a real time.
      if (e.code === 'NETWORK' && fresh.size) {
        const m = meta();
        if (m) { for (const k of fresh) if (m.dirty[k] === 0) m.dirty[k] = Date.now(); setMeta(m); }
        fresh.clear();
      }
      status = e.code === 'EXPIRED' ? 'expired' : e.code === 'NETWORK' ? 'offline' : 'error';
      tell();
      throw e;
    }).finally(() => { busy = null; });
    return busy;
  }
  const quiet = () => sync().catch(() => {});

  // Save a little later, and not more than twice a minute.
  function plan() {
    if (timer || held || frozen) return;
    timer = setTimeout(() => { timer = 0; quiet(); }, isHome() ? 1500 : Math.max(10000, 30000 - (Date.now() - lastSync)));
  }

  // Page is closing: send the last changes without waiting for an answer.
  function flush() {
    const m = meta();
    if (!checked || held || frozen || flushing || busy || !last || !m || !m.uid || m.expired) return;
    if (!Object.keys(m.dirty).length || !(m.exp > Date.now() + 5000)) return;
    const r = compare(m, last.cloud);
    if (!Object.keys(r.pushed).length) return;
    flushing = true;
    write(m.uid, m.tok, r.out, last.ut, true).then(j => {
      const n = meta();
      if (!n || n.uid !== m.uid) return;
      last = { cloud: r.out, ut: j.updateTime };
      for (const k in r.pushed) {
        if (k in r.apply) continue;
        n.seen[k] = r.out[k].t;
        if (get(k) === r.pushed[k]) delete n.dirty[k];
      }
      setMeta(n);
    }).catch(() => {}).finally(() => { flushing = false; });
  }

  function offerReload() {
    if (document.getElementById('og-newer')) return;
    if (!document.body) { document.addEventListener('DOMContentLoaded', offerReload); return; }
    const nl = get('lang') === 'nl';
    const b = document.createElement('button');
    b.id = 'og-newer';
    b.type = 'button';
    b.textContent = nl ? '☁️ Nieuwere voortgang gevonden. Tik om te laden' : '☁️ Newer progress found. Tap to load it';
    b.style.cssText = 'position:fixed;left:50%;bottom:calc(16px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:2147483000;max-width:92vw;background:#ffc928;color:#22202e;border:4px solid #22202e;border-radius:18px;box-shadow:0 5px 0 #22202e;padding:12px 18px;font:900 16px "Arial Rounded MT Bold","Segoe UI",Arial,sans-serif;cursor:pointer';
    b.onclick = () => { b.disabled = true; frozen = true; held = false; run().catch(() => {}).then(() => location.reload()); };
    document.body.appendChild(b);
  }

  // ---------- Accounts ----------
  const NAME = 'ogName';
  const cleanName = s => [...String(s || '').replace(/\s+/g, ' ').trim()].slice(0, 16).join('');
  function wipe() {
    for (const k of Object.keys(LS)) if (wanted(k)) put(k, null);
    setMeta(null);
    last = null;
  }
  async function enter(what, email, password, name) {
    const j = await auth(what, { email, password, returnSecureToken: true });
    const old = meta();
    const same = old && old.uid === j.localId;
    // This device still holds someone else's saves: never mix two accounts.
    if (old && old.uid && !same) wipe();
    const m = { uid: j.localId, email: j.email || email, rt: j.refreshToken, tok: j.idToken, exp: Date.now() + j.expiresIn * 1000, seen: {}, dirty: {} };
    if (same) { m.seen = old.seen; m.dirty = old.dirty; }
    else for (const k of Object.keys(LS)) if (wanted(k)) m.dirty[k] = 0;
    if (cleanName(name)) { put(NAME, cleanName(name)); m.dirty[NAME] = Date.now(); }
    setMeta(m);
    tell();
    await quiet();
  }

  window.OGAccount = {
    enabled,
    get user() { const m = meta(); return m && m.uid ? { email: m.email, name: get(NAME) || '', expired: !!m.expired } : null; },
    get status() { return status; },
    sync: quiet,
    login: (email, password) => enter('signInWithPassword', email, password),
    signup: (email, password, name) => enter('signUp', email, password, name),
    async rename(name) { LS.setItem(NAME, cleanName(name)); tell(); await quiet(); },
    reset: email => auth('sendOobCode', { requestType: 'PASSWORD_RESET', email }),
    // First save everything online, only then clear this device.
    async logout(force) {
      if (busy) await busy.catch(() => {});
      if (!force) {
        await sync();
        const m = meta();
        if (m && Object.keys(m.dirty).length) throw new Fail('NETWORK');
      }
      wipe();
      tell('idle');
    },
    async remove(password) {
      const m = meta();
      const j = await auth('signInWithPassword', { email: m.email, password, returnSecureToken: true });
      if (j.localId !== m.uid) throw new Fail('INVALID_PASSWORD');
      if (busy) await busy.catch(() => {});
      await call(docUrl(m.uid), { method: 'DELETE', headers: { Authorization: 'Bearer ' + j.idToken } });
      await auth('delete', { idToken: j.idToken });
      put(NAME, null);
      setMeta(null);   // the progress stays on this device
      last = null;
      tell('idle');
    }
  };
  if (!enabled) return;

  // ---------- When to save ----------
  const restart = () => { frozen = true; location.reload(); };
  addEventListener('storage', e => {
    if (e.key === META && uidNow() !== bornUid && !isHome()) restart();
    else if (e.key === META) tell();
  });
  addEventListener('pageshow', e => {
    if (!e.persisted) return;
    if (!isHome()) restart(); else { tell(); quiet(); }
  });
  addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); else quiet(); });
  addEventListener('online', quiet);
  quiet();
})();
