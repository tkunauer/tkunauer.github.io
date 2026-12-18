// ==UserScript==
// @name         Instagram Focus
// @namespace    https://tkunauer.github.io/instagram-focus/
// @version      2.8.0
// @description  Use Instagram on purpose: search only, no feed, Reels tab, Explore or Stories. An AI filter dims off-topic results, and every post gets a "Save to library" button for Our Library.
// @match        https://www.instagram.com/*
// @match        https://instagram.com/*
// @run-at       document-start
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @connect      supabase.co
// @connect      *
// @downloadURL  https://tkunauer.github.io/instagram-focus/instagram-focus.user.js
// @updateURL    https://tkunauer.github.io/instagram-focus/instagram-focus.user.js
// ==/UserScript==

(function () {
  'use strict';
  if (window.__igFocusLoaded) return;
  window.__igFocusLoaded = true;

  /* ------------------------------------------------------------------ *
   * Settings & daily usage (stored in this browser only)
   * ------------------------------------------------------------------ */
  const KEY = 'igFocus.v1';
  const BONUS_SECONDS = 5 * 60;
  const DEFAULTS = {
    dailyMinutes: 0, // 0 = no daily limit
    nextDailyMinutes: null, // loosening only takes effect the next day
    username: '',
    quick: [
      'rezepte karotten tomaten',
      'one pot pasta',
      'buenos aires restaurants',
      'vienna hidden spots',
      'ai tools tips',
    ],
    interests: 'Kochen und Rezepte, Reisen, praktische AI-Tipps, Interior, Sport, News',
    filter: true,
    autoPreview: true, // the result in the middle of the screen plays a short preview by itself
    recent: [],
    day: '',
    usedSeconds: 0,
    bonusUsed: false,
  };

  function today() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function load() {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { s = {}; }
    s = Object.assign({}, DEFAULTS, s);
    if (!s.noLimitDefault) { s.dailyMinutes = 0; s.nextDailyMinutes = null; s.noLimitDefault = true; } // 2.3: no limit by default
    if (s.day !== today()) {
      s.day = today();
      s.usedSeconds = 0;
      s.bonusUsed = false;
      if (s.nextDailyMinutes != null) { s.dailyMinutes = s.nextDailyMinutes; s.nextDailyMinutes = null; }
    }
    return s;
  }

  function save(s) {
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* storage blocked */ }
  }

  function limitSeconds(s) { return s.dailyMinutes * 60 + (s.bonusUsed ? BONUS_SECONDS : 0); }
  function hasLimit(s) { return s.dailyMinutes > 0; }
  function secondsLeft(s) { return hasLimit(s) ? Math.max(0, limitSeconds(s) - s.usedSeconds) : Infinity; }

  /* ------------------------------------------------------------------ *
   * Our Library connection (kept in the script's own storage, not the page's)
   * ------------------------------------------------------------------ */
  const LIB_APP = 'https://tkunauer.github.io/library/';
  let conn = null; // { api, code }
  const gm = typeof GM !== 'undefined' ? GM : null;

  async function loadConn() {
    try { if (gm && gm.getValue) conn = JSON.parse((await gm.getValue('igf.library', '')) || 'null'); } catch (e) { conn = null; }
    if (!conn) { try { conn = JSON.parse(localStorage.getItem('igFocus.library') || 'null'); } catch (e) { conn = null; } }
    return conn;
  }
  async function saveConn(c) {
    conn = c;
    const v = c ? JSON.stringify(c) : '';
    if (gm && gm.setValue) { try { await gm.setValue('igf.library', v); return; } catch (e) { /* fall through */ } }
    try { if (c) localStorage.setItem('igFocus.library', v); else localStorage.removeItem('igFocus.library'); } catch (e) { /* ignore */ }
  }
  function decodeSetup(text) {
    const c = JSON.parse(decodeURIComponent(escape(atob(String(text).trim()))));
    if (!c.a || !c.c) throw new Error('bad code');
    return { api: String(c.a).replace(/\/+$/, ''), code: String(c.c) };
  }
  // One-tap connect from the Library app: instagram.com/#igf-setup=<setup code>. Removed from the address right away.
  async function takeSetupFromHash() {
    const m = location.hash.match(/igf-setup=([^&]+)/);
    if (!m) return false;
    history.replaceState(null, '', location.pathname + location.search);
    try { await saveConn(decodeSetup(decodeURIComponent(m[1]))); toast('Connected to Our Library ✓'); return true; }
    catch (e) { toast('That setup link didn’t work – paste the setup code in Settings instead.'); return false; }
  }

  // Cross-site requests go through the userscript manager (Instagram's page rules would block a plain fetch).
  function libRequest(method, path, body) {
    return new Promise((resolve, reject) => {
      if (!conn) return reject(new Error('Not connected to Our Library yet – open Settings on the Focus home.'));
      const xhr = (gm && gm.xmlHttpRequest) || (typeof GM_xmlhttpRequest !== 'undefined' ? GM_xmlhttpRequest : null);
      const url = conn.api + path;
      const headers = { 'content-type': 'application/json', 'x-space-code': conn.code };
      const done = (status, text) => {
        let data = {}; try { data = JSON.parse(text || '{}'); } catch (e) { /* ignore */ }
        if (status >= 200 && status < 300) resolve(data); else reject(new Error(data.error || ('Library error ' + status)));
      };
      if (xhr) {
        xhr({ method, url, headers, data: body ? JSON.stringify(body) : undefined, timeout: 30000,
          onload: (r) => done(r.status, r.responseText != null ? r.responseText : r.response),
          onerror: () => reject(new Error('Could not reach Our Library')), ontimeout: () => reject(new Error('Our Library took too long')) });
      } else {
        fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined })
          .then((r) => r.text().then((t) => done(r.status, t))).catch(() => reject(new Error('Could not reach Our Library')));
      }
    });
  }

  function toast(msg) {
    if (!document.body) return setTimeout(() => toast(msg), 300);
    let t = document.getElementById('igf-toast');
    if (!t) { t = document.createElement('div'); t.id = 'igf-toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg; t.classList.add('igf-show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('igf-show'), 2600);
  }

  /* ------------------------------------------------------------------ *
   * Reading the post you're looking at (only what your browser already shows you)
   * ------------------------------------------------------------------ */
  const CODE_RE = /\/(?:[\w.]+\/)?(p|reel|reels|tv)\/([\w-]+)/;
  function codeOf(href) { const m = String(href || '').match(CODE_RE); return m ? m[2] : null; }
  function postUrl(code, href) { return 'https://www.instagram.com/' + (/\/reels?\//.test(href || '') ? 'reel' : 'p') + '/' + code + '/'; }

  function unescapeJson(str) { try { return JSON.parse('"' + str + '"'); } catch (e) { return null; } }

  function pageData(code) {
    const out = { caption: null, author: null, image_url: null, video_url: null };
    const ogUrl = (document.querySelector('meta[property="og:url"]') || {}).content || '';
    if (ogUrl.includes(code)) {
      out.image_url = (document.querySelector('meta[property="og:image"]') || {}).content || null;
      const d = (document.querySelector('meta[property="og:description"]') || {}).content || '';
      const m = d.match(/:\s*["“](.*)["”]\s*$/s); // 'N likes, M comments - user on date: "caption"'
      if (m) out.caption = m[1];
    }
    // The caption shown on the page (Instagram renders it as a heading next to the post).
    const scope = document.querySelector('main') || document.body;
    let best = '';
    scope.querySelectorAll('h1').forEach((h) => { const t = (h.innerText || '').trim(); if (t.length > best.length) best = t; });
    if (best.length > (out.caption || '').length) out.caption = best;
    // Data Instagram already sent to your browser for this post: full caption, author, video file.
    for (const sc of document.querySelectorAll('script[type="application/json"], script:not([src])')) {
      const t = sc.textContent || '';
      const at = t.indexOf(code);
      if (at < 0 || t.length < 200) continue;
      const near = t.slice(Math.max(0, at - 20000), at + 60000);
      if (!out.video_url) { const v = near.match(/"video_url":"([^"]+)"/) || near.match(/"video_versions":\[\{[^\]]*?"url":"([^"]+)"/); if (v) out.video_url = unescapeJson(v[1]); }
      if (!out.author) { const u = near.match(/"owner":\{[^}]*?"username":"([\w.]+)"/) || near.match(/"user":\{[^}]*?"username":"([\w.]+)"/); if (u) out.author = u[1]; }
      const c = near.match(/"caption":\{[^{}]*?"text":"((?:[^"\\]|\\.)*)"/);
      if (c) { const txt = unescapeJson(c[1]); if (txt && txt.length > (out.caption || '').length) out.caption = txt; }
      if (!out.image_url) { const im = near.match(/"display_url":"([^"]+)"/) || near.match(/"image_versions2":\{"candidates":\[\{[^\]]*?"url":"([^"]+)"/); if (im) out.image_url = unescapeJson(im[1]); }
    }
    if (!out.image_url) {
      const img = scope.querySelector('article img[srcset], main img[srcset]');
      if (img) out.image_url = img.currentSrc || img.src;
    }
    if (out.video_url && !/^https:/.test(out.video_url)) out.video_url = null; // blob: players can't be passed on
    return out;
  }

  const savedCodes = new Set();
  async function saveToLibrary(code, href, extra) {
    if (!conn) { toast('Connect Our Library first: Focus home → Settings.'); return false; }
    const body = Object.assign({ url: postUrl(code, href) }, extra || {});
    try {
      const r = await libRequest('POST', '/items', body);
      savedCodes.add(code);
      toast(r.duplicate ? 'Already in your library ✓' : 'Saved ✓ – sorting it into your library');
      return true;
    } catch (e) { toast(e.message); return false; }
  }

  /* ------------------------------------------------------------------ *
   * Routing: decide what each Instagram page is allowed to be
   * ------------------------------------------------------------------ */
  function classify(path) {
    if (path === '/' || path === '') return { type: 'home' };            // endless home feed
    if (/^\/reels\/?$/.test(path)) return { type: 'home' };               // Reels tab
    const reelsFeed = path.match(/^\/reels\/([^/]+)\/?$/);                // swipeable reel viewer
    if (reelsFeed) return { type: 'redirect', to: '/reel/' + reelsFeed[1] + '/' };
    if (/^\/explore\/?$/.test(path)) return { type: 'home' };             // Explore grid
    if (/^\/direct(\/|$)/.test(path)) return { type: 'home' };            // DMs
    if (/^\/stories(\/|$)/.test(path)) return { type: 'home' };           // auto-advancing stories
    if (/^\/accounts(\/|$)/.test(path)) return { type: 'account' };       // login, settings, logout
    return { type: 'allow' };                                              // search, posts, single reels, profiles, saved
  }

  /* ------------------------------------------------------------------ *
   * CSS: hide the attention traps that remain on allowed pages
   * ------------------------------------------------------------------ */
  const LABELS_TO_HIDE = [
    // English
    'New post', 'Create', 'Notifications', 'Messenger', 'Messages', 'Direct messaging', 'Threads', 'Explore',
    // German
    'Neuer Beitrag', 'Erstellen', 'Benachrichtigungen', 'Nachrichten', 'Entdecken',
    // Spanish
    'Nueva publicación', 'Crear', 'Notificaciones', 'Mensajes', 'Explorar',
  ];
  const labelSelectors = LABELS_TO_HIDE
    .map((l) => `:is(a,[role="link"],[role="button"]):has(svg[aria-label="${l}"])`)
    .join(',\n');

  const CSS = `
    a[href="/reels/"], a[href="/explore/"],
    a[href^="/direct/"], a[href*="threads.net"], a[href*="threads.com"],
    ${labelSelectors} { display: none !important; }

    html.igf-covered, html.igf-covered body { overflow: hidden !important; }

    #igf-root, #igf-root * { box-sizing: border-box; }
    #igf-root {
      --bg: #faf8f5; --card: #ffffff; --text: #1d1b19; --muted: #6b655e; --line: #e6e1da;
      --accent: #2f6f5e; --accent-text: #ffffff; --chip: #efeae3;
      position: fixed; inset: 0; z-index: 2147483646; overflow-y: auto;
      background: var(--bg); color: var(--text);
      font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      -webkit-text-size-adjust: 100%;
    }
    @media (prefers-color-scheme: dark) {
      #igf-root { --bg: #151413; --card: #1f1d1b; --text: #f2eee9; --muted: #a39b92; --line: #34302c;
        --accent: #7cc4ad; --accent-text: #10201b; --chip: #2a2724; }
    }
    #igf-root .igf-wrap { max-width: 560px; margin: 0 auto; padding: 48px 16px 64px; }
    #igf-root h1 { font-size: 26px; line-height: 1.2; margin: 0 0 4px; font-weight: 650; letter-spacing: -0.01em; }
    #igf-root h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 28px 0 10px; font-weight: 600; }
    #igf-root p { margin: 0; }
    #igf-root .igf-muted { color: var(--muted); font-size: 14px; }
    #igf-root form.igf-search { display: flex; gap: 8px; margin-top: 20px; }
    #igf-root input, #igf-root textarea {
      font: inherit; color: var(--text); background: var(--card); border: 1px solid var(--line);
      border-radius: 12px; padding: 12px 14px; width: 100%; min-width: 0; outline: none;
    }
    #igf-root input:focus, #igf-root textarea:focus { border-color: var(--accent); }
    #igf-root button, #igf-root .igf-btn {
      font: inherit; font-weight: 600; cursor: pointer; border: 0; border-radius: 12px; padding: 12px 16px;
      background: var(--accent); color: var(--accent-text); text-decoration: none; display: inline-block; white-space: nowrap;
    }
    #igf-root .igf-btn.igf-secondary, #igf-root button.igf-secondary { background: var(--chip); color: var(--text); }
    #igf-root .igf-chips { display: flex; flex-wrap: wrap; gap: 8px; }
    #igf-root .igf-chip {
      background: var(--chip); color: var(--text); border-radius: 999px; padding: 8px 14px; font-size: 14px;
      text-decoration: none; cursor: pointer; border: 0; font-weight: 500;
    }
    #igf-root .igf-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    #igf-root .igf-card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 16px; }
    #igf-root .igf-meter { height: 6px; border-radius: 999px; background: var(--chip); overflow: hidden; margin-top: 10px; }
    #igf-root .igf-meter > span { display: block; height: 100%; background: var(--accent); }
    #igf-root details summary { cursor: pointer; color: var(--muted); font-size: 14px; margin-top: 32px; }
    #igf-root label { display: block; font-size: 14px; color: var(--muted); margin: 14px 0 6px; }
    #igf-root .igf-alt { font-size: 14px; margin-top: 10px; }
    #igf-root .igf-alt a { color: var(--accent); }

    #igf-pill {
      position: fixed; right: 12px; bottom: 76px; z-index: 2147483645;
      background: #2f6f5e; color: #fff; border: 0; border-radius: 999px; padding: 8px 12px;
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 2px 10px rgba(0,0,0,.25); cursor: pointer;
    }
    @media (min-width: 768px) { #igf-pill { bottom: 20px; right: 20px; } }

    #igf-toast {
      position: fixed; left: 50%; bottom: 130px; transform: translate(-50%, 20px); opacity: 0; pointer-events: none;
      z-index: 2147483647; background: #1d1b19; color: #fff; border-radius: 999px; padding: 10px 16px; max-width: calc(100vw - 32px);
      font: 600 14px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; transition: opacity .2s, transform .2s; text-align: center;
    }
    #igf-toast.igf-show { opacity: 1; transform: translate(-50%, 0); }
    #igf-save {
      position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(8px + env(safe-area-inset-bottom, 0px)); z-index: 2147483645;
      border: 0; border-radius: 999px; padding: 9px 14px; background: #c96442; color: #fff; white-space: nowrap;
      font: 700 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; cursor: pointer;
    }
    #igf-save.igf-done { background: #2f6f5e; }
    @media (min-width: 768px) { #igf-save { bottom: 20px; left: auto; right: 20px; transform: none; } }
    .igf-tile { position: relative !important; isolation: isolate; } /* our buttons stay below Instagram's bottom bar */
    .igf-add {
      position: absolute; left: 46px; bottom: 6px; z-index: 5; width: 34px; height: 34px; border-radius: 999px; border: 0;
      background: rgba(201,100,66,.95); color: #fff; font: 700 22px/34px -apple-system, sans-serif; text-align: center; padding: 0;
      box-shadow: 0 1px 6px rgba(0,0,0,.35); cursor: pointer;
    }
    .igf-peek {
      position: absolute; left: 6px; bottom: 6px; z-index: 5; width: 34px; height: 34px; border-radius: 999px; border: 0; padding: 0;
      background: rgba(0,0,0,.6); color: #fff; font: 700 14px/34px -apple-system, sans-serif; text-align: center; cursor: pointer;
      box-shadow: 0 1px 6px rgba(0,0,0,.35);
    }
    #igf-preview {
      position: fixed; inset: 0; z-index: 2147483646; background: rgba(0,0,0,.55); display: flex; align-items: flex-end; justify-content: center;
      font: 15px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    #igf-preview .igf-pv-sheet {
      width: 100%; max-width: 520px; background: #141312; color: #f2eee9; border-radius: 18px 18px 0 0;
      padding: 12px 12px calc(12px + env(safe-area-inset-bottom, 0px)); max-height: 92vh; display: flex; flex-direction: column; gap: 10px;
    }
    #igf-preview .igf-pv-media { position: relative; background: #000; border-radius: 12px; overflow: hidden; display: flex; justify-content: center; height: min(62vh, 560px); }
    #igf-preview .igf-pv-media video, #igf-preview .igf-pv-media img, #igf-preview .igf-pv-media iframe { width: 100%; height: 100%; object-fit: contain; border: 0; background: #000; }
    #igf-preview .igf-pv-dots { position: absolute; left: 0; right: 0; top: 8px; display: flex; gap: 4px; padding: 0 10px; pointer-events: none; }
    #igf-preview .igf-pv-dots span { flex: 1; height: 3px; border-radius: 2px; background: rgba(255,255,255,.35); }
    #igf-preview .igf-pv-dots span.on { background: #fff; }
    #igf-preview .igf-pv-hint { position: absolute; left: 50%; bottom: 10px; transform: translateX(-50%); background: rgba(0,0,0,.6); color: #fff; font-size: 12px; padding: 5px 10px; border-radius: 999px; pointer-events: none; white-space: nowrap; }
    #igf-preview .igf-pv-cap { font-size: 14px; color: #cfc8c0; max-height: 4.2em; overflow: hidden; }
    #igf-preview .igf-pv-cap b { color: #fff; }
    #igf-preview .igf-pv-row { display: flex; gap: 8px; }
    #igf-preview .igf-pv-row > * { flex: 1; border: 0; border-radius: 12px; padding: 12px; font: 700 15px/1 -apple-system, sans-serif; text-align: center; text-decoration: none; cursor: pointer; background: #2a2724; color: #fff; }
    #igf-preview .igf-pv-row .igf-pv-save { background: #c96442; }
    #igf-preview .igf-pv-row .igf-pv-save.igf-done { background: #2f6f5e; }
    #igf-preview .igf-pv-row .igf-pv-close { flex: 0 0 48px; }
    .igf-inline { position: absolute; inset: 0; z-index: 3; pointer-events: none; background: #000; overflow: hidden; }
    .igf-inline video, .igf-inline img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .igf-inline .igf-pv-dots { position: absolute; left: 0; right: 0; top: 5px; display: flex; gap: 3px; padding: 0 6px; }
    .igf-inline .igf-pv-dots span { flex: 1; height: 2px; border-radius: 2px; background: rgba(255,255,255,.4); }
    .igf-inline .igf-pv-dots span.on { background: #fff; }
    .igf-favmark {
      position: absolute; left: 6px; top: 6px; z-index: 5; width: 24px; height: 24px; border-radius: 999px; pointer-events: none;
      background: rgba(201,100,66,.95); color: #fff; font: 700 14px/24px -apple-system, sans-serif; text-align: center;
    }
    #igf-root .igf-chip.igf-pinned { font-weight: 700; }
    #igf-root .igf-interest { margin-bottom: 14px; }
    #igf-root .igf-interest-name { font-weight: 700; margin: 0 0 8px; }
    .igf-add.igf-done { background: rgba(47,111,94,.95); font-size: 17px; }
    .igf-off { opacity: .14; filter: grayscale(1); transition: opacity .2s; }
    .igf-off:hover { opacity: .6; }
    #igf-filterbar {
      position: fixed; left: 50%; top: 8px; transform: translateX(-50%); z-index: 2147483645; display: flex; gap: 8px; align-items: center;
      background: rgba(29,27,25,.9); color: #fff; border-radius: 999px; padding: 6px 6px 6px 12px; max-width: calc(100vw - 24px);
      font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    #igf-filterbar button { border: 0; border-radius: 999px; padding: 6px 10px; background: #fff; color: #1d1b19; font: inherit; cursor: pointer; }
  `;

  function injectCSS() {
    const target = document.head || document.documentElement;
    if (!target || document.getElementById('igf-style')) return;
    const style = document.createElement('style');
    style.id = 'igf-style';
    style.textContent = CSS;
    target.appendChild(style);
  }

  /* ------------------------------------------------------------------ *
   * Helpers
   * ------------------------------------------------------------------ */
  function el(tag, attrs, children) {
    const n = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'on') for (const ev in attrs.on) n.addEventListener(ev, attrs.on[ev]);
      else n.setAttribute(k, attrs[k]);
    }
    (children || []).forEach((c) => c && n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c));
    return n;
  }

  function searchUrl(q) {
    q = q.trim();
    if (q.startsWith('#')) return '/explore/tags/' + encodeURIComponent(q.slice(1).replace(/\s+/g, '')) + '/';
    if (q.startsWith('@')) return '/' + encodeURIComponent(q.slice(1).trim()) + '/';
    return '/explore/search/keyword/?q=' + encodeURIComponent(q);
  }

  function googleUrl(q) {
    return 'https://www.google.com/search?q=' + encodeURIComponent('site:instagram.com ' + q.trim());
  }

  function doSearch(q) {
    if (!q || !q.trim()) return;
    const s = load();
    s.recent = [q.trim()].concat(s.recent.filter((r) => r.toLowerCase() !== q.trim().toLowerCase())).slice(0, 6);
    save(s);
    location.assign(searchUrl(q));
  }

  function fmtMin(sec) { const m = Math.ceil(sec / 60); return m + ' min'; }

  /* ------------------------------------------------------------------ *
   * Screens
   * ------------------------------------------------------------------ */
  function root() {
    let r = document.getElementById('igf-root');
    if (!r) { r = el('div', { id: 'igf-root', role: 'dialog', 'aria-label': 'Instagram Focus' }); document.body.appendChild(r); }
    document.documentElement.classList.add('igf-covered');
    return r;
  }

  function removeRoot() {
    const r = document.getElementById('igf-root');
    if (r) r.remove();
    document.documentElement.classList.remove('igf-covered');
  }

  // Your favourite creators and past searches, from the Library (refreshed at most every 10 minutes).
  let tasteCache = null, tasteAt = 0, tasteLoading = false;
  function loadTaste() {
    if (!conn || tasteLoading || Date.now() - tasteAt < 10 * 60 * 1000) return;
    tasteLoading = true;
    libRequest('GET', '/taste').then((t) => {
      tasteCache = t; tasteAt = Date.now();
      const r = document.getElementById('igf-root');
      if (r && r.dataset.screen === 'home' && !r.contains(document.activeElement)) renderHome();
    }).catch(() => { tasteAt = Date.now(); }).finally(() => { tasteLoading = false; });
  }

  function renderHome() {
    loadTaste();
    const favs = ((tasteCache && tasteCache.creators) || []).filter((c) => !c.hidden).slice(0, 16);
    const interests = ((tasteCache && tasteCache.interests) || []).filter((i) => i.status !== 'paused').slice(0, 5);
    const oldSearches = ((tasteCache && tasteCache.searches) || []).filter((q) => !load().recent.includes(q)).slice(0, 8);
    const s = load();
    const r = root();
    r.dataset.screen = 'home';
    r.textContent = '';

    const input = el('input', { type: 'search', placeholder: 'What are you looking for?', 'aria-label': 'Search Instagram', enterkeyhint: 'search', autocomplete: 'off' });
    const altLink = el('a', { href: '#', text: 'Search Instagram posts via Google instead' });
    altLink.addEventListener('click', (e) => { e.preventDefault(); if (input.value.trim()) location.assign(googleUrl(input.value)); else input.focus(); });

    const used = Math.min(s.usedSeconds, limitSeconds(s));
    const pct = hasLimit(s) ? Math.round((used / limitSeconds(s)) * 100) : 0;

    const savedHref = s.username ? '/' + s.username + '/saved/' : null;

    const chip = (q) => el('button', { class: 'igf-chip', type: 'button', text: q, on: { click: () => doSearch(q) } });

    const wrap = el('div', { class: 'igf-wrap' }, [
      el('h1', { text: 'What are you here for?' }),
      el('p', { class: 'igf-muted', text: (hasLimit(s) ? fmtMin(secondsLeft(s)) + ' left today' : 'No time limit') + ' · no feed, no Reels tab, no Explore' }),
      el('form', { class: 'igf-search', on: { submit: (e) => { e.preventDefault(); doSearch(input.value); } } }, [
        input,
        el('button', { type: 'submit', text: 'Search' }),
      ]),
      el('p', { class: 'igf-alt' }, [altLink]),
      el('p', { class: 'igf-muted igf-alt', text: 'Tip: start with # for a hashtag (#asado) or @ for an account (@bonappetitmag).' }),

      s.recent.length ? el('h2', { text: 'Recent' }) : null,
      s.recent.length ? el('div', { class: 'igf-chips' }, s.recent.map(chip)) : null,

      el('h2', { text: 'Quick searches' }),
      el('div', { class: 'igf-chips' }, s.quick.map(chip)),

      interests.length ? el('h2', { text: 'Our interests' }) : null,
      ...interests.map((it) => {
        const p = it.plan || {};
        return el('div', { class: 'igf-interest' }, [
          el('p', { class: 'igf-interest-name', text: it.name }),
          el('div', { class: 'igf-chips' }, [
            ...(p.searches || []).slice(0, 5).map((x) => chip(x.q)),
            ...(p.hashtags || []).slice(0, 3).map((t) => el('a', { class: 'igf-chip', href: '/explore/tags/' + encodeURIComponent(t) + '/', text: '#' + t })),
            ...(p.creators || []).slice(0, 2).map((c) => el('a', { class: 'igf-chip', href: '/' + c.u + '/', text: '@' + c.u })),
          ]),
        ]);
      }),

      favs.length ? el('h2', { text: 'Your creators' }) : null,
      favs.length ? el('div', { class: 'igf-chips' }, favs.map((c) => el('a', { class: 'igf-chip' + (c.pinned ? ' igf-pinned' : ''), href: '/' + c.u + '/', text: (c.pinned ? '★ ' : '') + '@' + c.u }))) : null,

      oldSearches.length ? el('h2', { text: 'You used to search for' }) : null,
      oldSearches.length ? el('div', { class: 'igf-chips' }, oldSearches.map(chip)) : null,

      el('h2', { text: 'Our Library' }),
      el('div', { class: 'igf-card' }, [
        el('p', { class: 'igf-muted', style: 'margin-bottom:12px', text: conn
          ? 'Connected. Tap + on any result, or “Save to library” on a post – the AI sorts it and writes up recipes.'
          : 'Not connected yet. In the Library app: Settings → “Connect Instagram Focus”, or paste the setup code under Settings below.' }),
        el('div', { class: 'igf-row' }, [el('a', { class: 'igf-btn', href: LIB_APP, text: 'Open our library' })]),
      ]),

      el('h2', { text: 'Your saved posts' }),
      el('div', { class: 'igf-card' }, [
        savedHref
          ? el('div', { class: 'igf-row' }, [
              el('a', { class: 'igf-btn', href: savedHref, text: 'Open saved collections' }),
              el('a', { class: 'igf-btn igf-secondary', href: '/' + s.username + '/', text: 'Profile' }),
            ])
          : el('p', { class: 'igf-muted', text: 'Add your Instagram username in Settings below to get a one-tap link to your saved collections (Recipes, Travel, Design…).' }),
      ]),

      hasLimit(s) ? el('h2', { text: 'Today' }) : null,
      hasLimit(s) ? el('div', { class: 'igf-card' }, [
        el('p', { text: Math.floor(used / 60) + ' of ' + Math.round(limitSeconds(s) / 60) + ' minutes used' }),
        el('div', { class: 'igf-meter' }, [el('span', { style: 'width:' + pct + '%' })]),
      ]) : null,

      settingsPanel(s),

      el('p', { class: 'igf-muted', style: 'margin-top:24px' }, [
        'Not logged in? ',
        el('a', { href: '/accounts/login/', style: 'color:inherit', text: 'Log in' }),
      ]),
    ]);
    r.appendChild(wrap);
    setTimeout(() => { if (window.matchMedia('(min-width: 768px)').matches) input.focus(); }, 50);
  }

  function settingsPanel(s) {
    const user = el('input', { type: 'text', value: s.username, placeholder: 'yourusername', autocapitalize: 'off', autocomplete: 'off' });
    const mins = el('input', { type: 'number', min: '0', max: '240', value: String(s.nextDailyMinutes != null ? s.nextDailyMinutes : s.dailyMinutes) });
    const quick = el('textarea', { rows: '5' });
    quick.value = s.quick.join('\n');
    const interests = el('textarea', { rows: '3' });
    interests.value = s.interests || '';
    const filterOn = el('input', { type: 'checkbox', style: 'width:auto;margin-right:8px' });
    filterOn.checked = s.filter !== false;
    const autoOn = el('input', { type: 'checkbox', style: 'width:auto;margin-right:8px' });
    autoOn.checked = s.autoPreview !== false;
    const setup = el('textarea', { rows: '3', placeholder: conn ? 'Connected ✓ – paste a new code to change' : 'Paste the setup code from the Library app (Settings → Invite your partner)' });
    const msg = el('p', { class: 'igf-muted', style: 'margin-top:10px' });

    function onSave(e) {
      e.preventDefault();
      const st = load();
      st.username = user.value.trim().replace(/^@/, '');
      st.quick = quick.value.split('\n').map((q) => q.trim()).filter(Boolean).slice(0, 12);
      st.interests = interests.value.trim().slice(0, 600);
      st.filter = filterOn.checked;
      st.autoPreview = autoOn.checked;
      if (setup.value.trim()) {
        try { saveConn(decodeSetup(setup.value)).then(() => renderHome()); } catch (err) { toast('That setup code doesn’t look right'); }
      }
      const parsed = parseInt(mins.value, 10);
      const m = Math.max(0, Math.min(240, isNaN(parsed) ? st.dailyMinutes : parsed));
      let note = 'Saved.';
      const looser = hasLimit(st) && (m === 0 || m > st.dailyMinutes);
      if (looser) { st.nextDailyMinutes = m; note = m === 0 ? 'Saved. No limit from tomorrow.' : 'Saved. The higher limit (' + m + ' min) starts tomorrow.'; }
      else { st.dailyMinutes = m; st.nextDailyMinutes = null; }
      save(st);
      renderHome();
      const newMsg = document.querySelector('#igf-root .igf-settings-msg');
      if (newMsg) newMsg.textContent = note;
      const d = document.querySelector('#igf-root details');
      if (d) d.open = true;
    }

    msg.className = 'igf-muted igf-settings-msg';
    return el('details', null, [
      el('summary', { text: 'Settings' }),
      el('form', { on: { submit: onSave } }, [
        el('label', { text: 'Your Instagram username (for the Saved link)' }), user,
        el('label', { text: 'Daily limit in minutes – 0 = no limit (loosening it only applies from tomorrow)' }), mins,
        el('label', { text: 'Quick searches (one per line)' }), quick,
        el('label', { text: 'Your interests (the AI filter keeps results about these on profiles)' }), interests,
        el('label', { style: 'display:flex;align-items:center;color:inherit' }, [filterOn, 'Dim off-topic results with AI (about 0.01 cent per page)']),
        el('label', { style: 'display:flex;align-items:center;color:inherit' }, [autoOn, 'Preview automatically: visible results play a short silent preview by themselves (max. 40 look-ups per search)']),
        el('label', { text: 'Our Library setup code' }), setup,
        el('div', { style: 'margin-top:14px' }, [el('button', { type: 'submit', text: 'Save settings' })]),
        msg,
      ]),
    ]);
  }

  function renderDone() {
    const s = load();
    const r = root();
    if (r.dataset.screen === 'done') return;
    r.dataset.screen = 'done';
    r.textContent = '';
    const tomorrow = s.nextDailyMinutes != null ? s.nextDailyMinutes : s.dailyMinutes;
    r.appendChild(el('div', { class: 'igf-wrap' }, [
      el('h1', { text: 'That’s it for today.' }),
      el('p', { class: 'igf-muted', style: 'margin-top:8px', text: 'You used your ' + Math.round(limitSeconds(s) / 60) + ' minutes. ' + (tomorrow > 0 ? 'Tomorrow you get ' + tomorrow + ' minutes again.' : 'From tomorrow there is no limit.') }),
      el('p', { style: 'margin-top:20px', text: 'Anything you found worth keeping is already in your saved collections.' }),
      el('div', { class: 'igf-row', style: 'margin-top:24px' }, [
        s.bonusUsed ? null : el('button', {
          type: 'button', class: 'igf-secondary', text: 'I need 5 more minutes (once a day)',
          on: { click: () => { const st = load(); st.bonusUsed = true; save(st); update(true); } },
        }),
        el('a', { class: 'igf-btn igf-secondary', href: '/accounts/edit/', text: 'Account settings' }),
      ]),
    ]));
  }

  function renderPill() {
    if (!document.body) return;
    let p = document.getElementById('igf-pill');
    if (!p) {
      p = el('button', { id: 'igf-pill', type: 'button', title: 'Back to Focus home', on: { click: () => location.assign('/') } });
      document.body.appendChild(p);
    }
    const label = '◎ ' + fmtMin(secondsLeft(load())) + ' left';
    p.style.display = secondsLeft(load()) <= 5 * 60 ? '' : 'none';
    if (p.textContent !== label) p.textContent = label;
  }

  function removePill() { const p = document.getElementById('igf-pill'); if (p) p.remove(); }

  function pauseMedia() {
    document.querySelectorAll('video, audio').forEach((m) => { try { if (!m.paused) m.pause(); m.muted = true; } catch (e) { /* ignore */ } });
  }

  /* ------------------------------------------------------------------ *
   * Main loop
   * ------------------------------------------------------------------ */
  let lastHref = '';

  function update(force) {
    if (!document.body) return;
    injectCSS();
    const href = location.href;
    const route = classify(location.pathname);

    if (route.type === 'redirect') { location.replace(route.to + location.search); return; }

    const s = load();
    const over = secondsLeft(s) <= 0;

    // Logged out: Instagram shows its login form (often on the home page). Never cover it.
    if (route.type === 'account' || loginVisible()) { removeRoot(); removePill(); lastHref = href; return; }

    if (over) { renderDone(); removePill(); pauseMedia(); lastHref = href; return; }

    if (route.type === 'home') {
      const r = document.getElementById('igf-root');
      if (force || href !== lastHref || !r || r.dataset.screen !== 'home') renderHome();
      removePill();
      pauseMedia();
    } else {
      removeRoot();
      renderPill();
      renderSaveButton();
      scanTiles();
    }
    if (route.type !== 'allow') { removeSaveButton(); removeFilterBar(); }
    lastHref = href;
  }

  /* ------------------------------------------------------------------ *
   * Save buttons: on a single post, and a + on every tile in a grid
   * ------------------------------------------------------------------ */
  function currentPostCode() { return codeOf(location.pathname); }
  function removeSaveButton() { const b = document.getElementById('igf-save'); if (b) b.remove(); }
  function renderSaveButton() {
    const code = currentPostCode();
    if (!code) return removeSaveButton();
    let b = document.getElementById('igf-save');
    if (!b) {
      b = el('button', { id: 'igf-save', type: 'button' });
      b.addEventListener('click', async () => {
        const c = currentPostCode(); if (!c || b.disabled) return;
        b.disabled = true; b.textContent = 'Saving…';
        const ok = await saveToLibrary(c, location.pathname, pageData(c));
        b.disabled = false; renderSaveButton(); if (!ok) b.textContent = '＋ Save';
      });
      document.body.appendChild(b);
    }
    const done = savedCodes.has(code);
    b.dataset.code = code;
    b.classList.toggle('igf-done', done);
    const label = done ? '✓ Saved' : '＋ Save';
    if (b.textContent !== label && !b.disabled) b.textContent = label;
  }

  const verdicts = {}; // code -> { keep, saved }
  let pending = new Map();
  let filterTimer = null;
  let shownOff = false;

  function pageQuery() {
    const p = location.pathname;
    if (/^\/explore\/search\//.test(p)) return new URLSearchParams(location.search).get('q') || '';
    const tag = p.match(/^\/explore\/tags\/([^/]+)/);
    if (tag) return '#' + decodeURIComponent(tag[1]);
    return '';
  }
  function isGridPage() { return !currentPostCode() && classify(location.pathname).type === 'allow'; }

  function scanTiles() {
    if (!document.body) return;
    const s = load();
    document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]').forEach((a) => {
      const img = a.querySelector('img');
      if (!img) return;
      const code = codeOf(a.getAttribute('href'));
      if (!code || code === currentPostCode()) return;
      if (!a.classList.contains('igf-tile')) {
        a.classList.add('igf-tile');
        const add = el('button', { class: 'igf-add', type: 'button', 'aria-label': 'Save to library', text: '+' });
        add.addEventListener('click', async (e) => {
          e.preventDefault(); e.stopPropagation();
          if (add.disabled) return; add.disabled = true;
          const alt = img.getAttribute('alt') || '';
          const ok = await saveToLibrary(code, a.getAttribute('href'), { fallback_text: alt || null, image_url: img.currentSrc || img.src || null });
          add.disabled = false; if (ok) { add.classList.add('igf-done'); add.textContent = '✓'; }
        }, true);
        a.appendChild(add);
        const peek = el('button', { class: 'igf-peek', type: 'button', 'aria-label': 'Quick preview', text: '▶' });
        peek.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openPreview(code, a.getAttribute('href'), img); }, true);
        a.appendChild(peek);
        if (!(code in verdicts) && isGridPage()) pending.set(code, img.getAttribute('alt') || '');
      }
      const v = verdicts[code];
      const btn = a.querySelector('.igf-add');
      if (v && v.saved && btn && !btn.classList.contains('igf-done')) { btn.classList.add('igf-done'); btn.textContent = '✓'; }
      if (v && v.fav && !a.querySelector('.igf-favmark')) a.appendChild(el('span', { class: 'igf-favmark', title: 'One of your creators', text: '★' }));
      const off = !!(v && !v.keep && !v.saved && s.filter !== false && !shownOff);
      if (a.classList.contains('igf-off') !== off) a.classList.toggle('igf-off', off);
    });
    if (pending.size && conn && !filterTimer) filterTimer = setTimeout(runFilter, 700);
    renderFilterBar();
  }

  async function runFilter() {
    filterTimer = null;
    const batch = Array.from(pending.entries()).slice(0, 40);
    batch.forEach(([c]) => pending.delete(c));
    const s = load();
    if (s.filter === false) { batch.forEach(([c]) => { verdicts[c] = { keep: true, saved: false }; }); return; }
    try {
      const r = await libRequest('POST', '/filter', { query: pageQuery(), interests: s.interests, tiles: batch.map(([code, text]) => ({ code, text })) });
      const keep = new Set(r.keep || []); const saved = new Set(r.saved || []);
      const fav = new Set(r.fav || []);
      batch.forEach(([c]) => { verdicts[c] = { keep: keep.has(c) || fav.has(c), saved: saved.has(c), fav: fav.has(c) }; if (saved.has(c)) savedCodes.add(c); });
    } catch (e) {
      batch.forEach(([c]) => { verdicts[c] = { keep: true, saved: false }; });
    }
    scanTiles();
  }

  function removeFilterBar() { const b = document.getElementById('igf-filterbar'); if (b) b.remove(); }
  function renderFilterBar() {
    const offCount = Object.keys(verdicts).filter((c) => !verdicts[c].keep && !verdicts[c].saved && document.querySelector('a.igf-tile[href*="' + c + '"]')).length;
    if (!isGridPage() || !offCount || load().filter === false) return removeFilterBar();
    let b = document.getElementById('igf-filterbar');
    if (!b) {
      b = el('div', { id: 'igf-filterbar' }, [el('span'), el('button', { type: 'button' })]);
      b.querySelector('button').addEventListener('click', () => { shownOff = !shownOff; scanTiles(); });
      document.body.appendChild(b);
    }
    const label = shownOff ? offCount + ' off-topic shown' : offCount + ' off-topic dimmed';
    if (b.firstChild.textContent !== label) b.firstChild.textContent = label;
    const btxt = shownOff ? 'Dim' : 'Show';
    if (b.lastChild.textContent !== btxt) b.lastChild.textContent = btxt;
  }

  /* ------------------------------------------------------------------ *
   * Video controls: seek bar, jump ±10 s, full screen (native iOS player)
   * ------------------------------------------------------------------ */
  function enterFullscreen(v) {
    try {
      if (v.webkitEnterFullscreen) { v.webkitEnterFullscreen(); return; } // iPhone: native player with scrubbing
      if (v.requestFullscreen) { v.requestFullscreen(); return; }
      if (v.webkitRequestFullscreen) v.webkitRequestFullscreen();
    } catch (e) { /* ignore */ }
  }
  // Tap on a video: open it in the phone's own full-screen player (seek bar, ±15 s, rotate).
  function videoAt(x, y) {
    let hit = null;
    document.querySelectorAll('video').forEach((v) => {
      const r = v.getBoundingClientRect();
      if (r.width >= 120 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hit = v;
    });
    return hit;
  }
  function onVideoTap(e) {
    if (classify(location.pathname).type !== 'allow' || document.getElementById('igf-root')) return;
    // Our own buttons and real links (profile names, hashtags) keep working.
    if (e.target && e.target.closest && e.target.closest('#igf-save, #igf-pill, #igf-filterbar, #igf-preview, .igf-add, .igf-peek, a[href]')) return;
    const v = videoAt(e.clientX, e.clientY);
    if (!v) return;
    e.preventDefault(); e.stopPropagation();
    v.muted = false;
    const p = v.play(); if (p && p.catch) p.catch(() => {});
    enterFullscreen(v);
  }

  /* ------------------------------------------------------------------ *
   * Quick preview of a search result: a reel is skimmed at a few points, a carousel cycles
   * through its pictures. Loaded only when you tap ▶ (the same request Instagram's own web app makes).
   * ------------------------------------------------------------------ */
  const IG_APP_ID = '936619743392459';
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  function mediaId(code) {
    let id = 0n;
    for (const ch of String(code).slice(0, 11)) { const i = B64.indexOf(ch); if (i < 0) return null; id = id * 64n + BigInt(i); }
    return id.toString();
  }
  const mediaCache = new Map(); // code -> Promise<data>
  function fetchMediaCached(code) {
    if (!mediaCache.has(code)) mediaCache.set(code, fetchMedia(code).catch((e) => { throw e; }));
    return mediaCache.get(code);
  }
  async function fetchMedia(code) {
    const id = mediaId(code);
    if (!id) throw new Error('bad code');
    const r = await fetch('/api/v1/media/' + id + '/info/', { credentials: 'include', headers: { 'X-IG-App-ID': IG_APP_ID, 'X-Requested-With': 'XMLHttpRequest' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const it = j && j.items && j.items[0];
    if (!it) throw new Error('no item');
    const first = (xs) => (xs && xs[0] && xs[0].url) || null;
    const slides = (it.carousel_media && it.carousel_media.length ? it.carousel_media : [it])
      .map((m) => ({ video: first(m.video_versions), image: first(m.image_versions2 && m.image_versions2.candidates) }))
      .filter((x) => x.video || x.image);
    return { slides, caption: (it.caption && it.caption.text) || '', user: (it.user && it.user.username) || '' };
  }
  let pvTimer = null;
  function closePreview() {
    clearInterval(pvTimer); pvTimer = null;
    const p = document.getElementById('igf-preview');
    if (p) { p.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch (e) { /* ignore */ } }); p.remove(); }
  }
  async function openPreview(code, href, img) {
    closePreview();
    pauseMedia();
    const media = el('div', { class: 'igf-pv-media' }, [img ? el('img', { src: img.currentSrc || img.src, alt: '' }) : null]);
    const cap = el('div', { class: 'igf-pv-cap', text: 'Loading preview…' });
    const save = el('button', { class: 'igf-pv-save' + (savedCodes.has(code) ? ' igf-done' : ''), type: 'button', text: savedCodes.has(code) ? '✓ Saved' : '＋ Save' });
    const sheet = el('div', { class: 'igf-pv-sheet' }, [
      media, cap,
      el('div', { class: 'igf-pv-row' }, [
        el('a', { href: postUrl(code, href).replace('https://www.instagram.com', ''), text: 'Open' }),
        save,
        el('button', { class: 'igf-pv-close', type: 'button', 'aria-label': 'Close', text: '✕', on: { click: closePreview } }),
      ]),
    ]);
    const wrap = el('div', { id: 'igf-preview' }, [sheet]);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) closePreview(); });
    document.body.appendChild(wrap);
    let data = null;
    save.addEventListener('click', async () => {
      if (save.disabled || savedCodes.has(code)) return;
      save.disabled = true; save.textContent = 'Saving…';
      const extra = { fallback_text: (data && data.caption) || (img && img.getAttribute('alt')) || null, author: (data && data.user) || null,
        image_url: (data && data.slides[0] && data.slides[0].image) || (img && (img.currentSrc || img.src)) || null,
        video_url: (data && data.slides[0] && data.slides[0].video) || null };
      const ok = await saveToLibrary(code, href, extra);
      save.disabled = false;
      if (ok) { save.classList.add('igf-done'); save.textContent = '✓ Saved'; scanTiles(); } else save.textContent = '＋ Save';
    });
    try {
      data = await fetchMediaCached(code);
    } catch (e) {
      // Fallback: Instagram's official embed player.
      if (!document.body.contains(wrap)) return;
      media.textContent = '';
      media.appendChild(el('iframe', { src: '/p/' + code + '/embed/captioned/', allow: 'autoplay; encrypted-media', title: 'Instagram post' }));
      cap.textContent = '';
      return;
    }
    if (!document.body.contains(wrap)) return;
    cap.textContent = '';
    if (data.user) cap.appendChild(el('b', { text: '@' + data.user + ' ' }));
    cap.appendChild(document.createTextNode(data.caption.slice(0, 300)));
    showSlides(media, data.slides);
  }
  function showSlides(media, slides) {
    media.textContent = '';
    if (!slides.length) return;
    const dots = el('div', { class: 'igf-pv-dots' });
    const hint = el('div', { class: 'igf-pv-hint' });
    media.append(dots);
    const setDots = (n, on) => { dots.textContent = ''; for (let i = 0; i < n; i++) dots.appendChild(el('span', { class: i === on ? 'on' : '' })); };
    if (slides.length === 1 && slides[0].video) {
      // Reel: jump through a few points of the video, muted, then loop.
      const v = el('video', { src: slides[0].video, muted: '', playsinline: '', autoplay: '', preload: 'auto' });
      v.muted = true;
      media.prepend(v);
      hint.textContent = 'Quick look · tap for sound & full screen';
      media.append(hint);
      const POINTS = [0.04, 0.22, 0.4, 0.58, 0.76, 0.9];
      let step = 0, skimming = true;
      const jump = () => {
        if (!skimming || !isFinite(v.duration) || !v.duration) return;
        try { v.currentTime = POINTS[step] * v.duration; } catch (e) { /* ignore */ }
        setDots(POINTS.length, step);
        step = (step + 1) % POINTS.length;
      };
      v.addEventListener('loadedmetadata', () => { jump(); v.play().catch(() => {}); });
      pvTimer = setInterval(jump, 1700);
      v.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        skimming = false; clearInterval(pvTimer); pvTimer = null; hint.remove(); dots.textContent = '';
        v.muted = false; v.currentTime = 0; v.play().catch(() => {}); enterFullscreen(v);
      });
      return;
    }
    // Carousel or photo: cycle through the pictures (a video slide shows its cover).
    const im = el('img', { alt: '' });
    media.prepend(im);
    let i = 0;
    const show = () => { im.src = slides[i].image || ''; setDots(slides.length > 1 ? slides.length : 0, i); i = (i + 1) % slides.length; };
    show();
    if (slides.length > 1) pvTimer = setInterval(show, 1700);
  }

  // Automatic previews: every visible result plays a short silent preview by itself.
  // Look-ups run one after another (about two per second), at most AUTO_MAX per search page,
  // and only for results on screen – so it stays calm for Instagram and for the phone.
  const AUTO_MAX = 40, AUTO_GAP = 500, AUTO_LIVE = 12, SKIM = [0.04, 0.22, 0.4, 0.58, 0.76, 0.9];
  let auto = { page: '', used: 0, busy: false, last: 0, live: new Map() }; // live: tile -> stop()
  function stopTile(a) { const stop = auto.live.get(a); if (stop) stop(); auto.live.delete(a); }
  function stopInline() { Array.from(auto.live.keys()).forEach(stopTile); }
  function visibleTiles() {
    const vh = window.innerHeight, vw = window.innerWidth;
    const out = [];
    document.querySelectorAll('a.igf-tile').forEach((a) => {
      if (a.classList.contains('igf-off')) return;
      const r = a.getBoundingClientRect();
      if (r.width < 60 || r.bottom < 40 || r.top > vh - 40 || r.right < 0 || r.left > vw) return;
      out.push({ a, d: Math.hypot(r.left + r.width / 2 - vw / 2, r.top + r.height / 2 - vh / 2) });
    });
    return out.sort((x, y) => x.d - y.d).map((x) => x.a);
  }
  function playInline(a, data) {
    const slides = data.slides;
    const isVideo = slides.length === 1 && slides[0].video;
    if (!isVideo && slides.length < 2) { auto.live.set(a, () => {}); return; } // a single photo: the thumbnail already shows it
    const box = el('div', { class: 'igf-inline' });
    const dots = el('div', { class: 'igf-pv-dots' });
    const setDots = (n, on) => { dots.textContent = ''; for (let i = 0; i < n; i++) dots.appendChild(el('span', { class: i === on ? 'on' : '' })); };
    let timer = null;
    const offset = Math.floor(Math.random() * 900); // not every tile jumps at the same moment
    if (isVideo) {
      const v = el('video', { src: slides[0].video, muted: '', playsinline: '', autoplay: '', preload: 'auto' });
      v.muted = true;
      box.append(v, dots);
      let step = 0;
      const jump = () => {
        if (!isFinite(v.duration) || !v.duration) return;
        try { v.currentTime = SKIM[step] * v.duration; } catch (e) { /* ignore */ }
        setDots(SKIM.length, step); step = (step + 1) % SKIM.length;
      };
      v.addEventListener('loadedmetadata', () => { jump(); v.play().catch(() => {}); });
      setTimeout(() => { if (box.isConnected) timer = setInterval(jump, 1600); }, offset);
    } else {
      const im = el('img', { alt: '' });
      box.append(im, dots);
      let i = 0;
      const show = () => { im.src = slides[i].image || ''; setDots(slides.length, i); i = (i + 1) % slides.length; };
      show();
      setTimeout(() => { if (box.isConnected) timer = setInterval(show, 1600); }, offset);
    }
    a.appendChild(box);
    auto.live.set(a, () => { clearInterval(timer); box.querySelectorAll('video').forEach((v) => { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { /* ignore */ } }); box.remove(); });
  }
  function autoPreviewTick() {
    const s = load();
    const page = location.pathname + location.search;
    if (page !== auto.page) { stopInline(); auto = { page, used: 0, busy: false, last: 0, live: new Map() }; }
    if (s.autoPreview === false || !isGridPage() || document.getElementById('igf-preview') || document.getElementById('igf-root') || document.visibilityState !== 'visible') { stopInline(); return; }
    const want = visibleTiles().slice(0, AUTO_LIVE);
    const wantSet = new Set(want);
    Array.from(auto.live.keys()).forEach((a) => { if (!wantSet.has(a) || !a.isConnected) stopTile(a); });
    for (const a of want) {
      if (auto.live.has(a)) continue;
      const code = codeOf(a.getAttribute('href'));
      if (!code) continue;
      if (mediaCache.has(code)) {
        mediaCache.get(code).then((data) => { if (!auto.live.has(a) && wantSet.has(a) && a.isConnected) playInline(a, data); }).catch(() => auto.live.set(a, () => {}));
        continue;
      }
      // One new look-up at a time, spaced out.
      if (auto.busy || auto.used >= AUTO_MAX || Date.now() - auto.last < AUTO_GAP) continue;
      auto.busy = true; auto.used++; auto.last = Date.now();
      fetchMediaCached(code).then((data) => { if (a.isConnected && !auto.live.has(a)) playInline(a, data); })
        .catch(() => { auto.live.set(a, () => {}); })
        .finally(() => { auto.busy = false; auto.last = Date.now(); });
    }
  }

  function loginVisible() {
    return !!document.querySelector('input[type="password"], input[name="password"], form#loginForm, a[href^="/accounts/login"][role="button"]')
      && !document.querySelector('a[href$="/saved/"], svg[aria-label="Home"], svg[aria-label="Startseite"]');
  }

  function tick() {
    const s = load();
    const r = document.getElementById('igf-root');
    const onDone = r && r.dataset.screen === 'done';
    if (document.visibilityState === 'visible' && !onDone && classify(location.pathname).type !== 'account' && !loginVisible()) {
      s.usedSeconds += 1;
    }
    save(s);
    update(false);
  }

  injectCSS();
  async function start() {
    await loadConn();
    await takeSetupFromHash();
    update(true);
    setInterval(() => { if (classify(location.pathname).type === 'allow') { scanTiles(); renderSaveButton(); } }, 800);
    document.addEventListener('click', onVideoTap, true);
    setInterval(autoPreviewTick, 300);
    setInterval(tick, 1000);
    // Instagram is a single-page app: catch in-app navigation quickly.
    let seen = location.href;
    setInterval(() => { if (location.href !== seen) { seen = location.href; update(false); } }, 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
