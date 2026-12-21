// ==UserScript==
// @name         Instagram Focus
// @namespace    https://tkunauer.github.io/instagram-focus/
// @version      2.20.0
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
  // Read our link parts at once: Instagram's own start-up code can rewrite the address before Focus is ready.
  const BOOT_HASH = location.hash;
  const bootHash = () => (/igf-/.test(location.hash) ? location.hash : BOOT_HASH);
  const VERSION = '2.20.0'; // keep in sync with @version above
  if (window.__igFocusVersion) return; // this or a newer copy already runs
  // Versions before 2.10.1 set only __igFocusLoaded. If one of them started first,
  // an outdated second copy is installed: don't run twice, just tell the user.
  const olderCopyRunning = !!window.__igFocusLoaded;
  window.__igFocusLoaded = true;
  window.__igFocusVersion = VERSION;
  if (olderCopyRunning) { setInterval(checkOldCopy, 1000); setTimeout(() => checkOldCopy(true), 1500); return; }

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

  async function loadTasteCache() {
    try { if (gm && gm.getValue) tasteCache = JSON.parse((await gm.getValue('igf.taste', '')) || 'null'); } catch (e) { /* ignore */ }
  }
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
  function takeFeedFromHash() {
    const hash = bootHash();
    const m = hash.match(/igf-feed=([^&]+)/);
    if (!m) return;
    const c = hash.match(/igf-city=([^&]+)/);
    const us = hash.match(/igf-users=([^&]+)/);
    const topic = decodeURIComponent(m[1]);
    const city = c ? decodeURIComponent(c[1]) : '';
    try {
      sessionStorage.setItem('igf.feedOpen', topic);
      if (city) localStorage.setItem('igf.feedCity', JSON.stringify(city));
      // The link carries its accounts too, so the feed opens even before Focus has the lists from the Library.
      const users = us ? decodeURIComponent(us[1]).split(',').map((u) => u.trim().replace(/^@/, '').toLowerCase()).filter((u) => /^[a-z0-9._]{1,30}$/.test(u)).slice(0, 120) : [];
      if (users.length) sessionStorage.setItem('igf.feedLinked', JSON.stringify({ topic, city: city || null, users }));
    } catch (e) { /* private mode */ }
    if (/igf-/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
  }
  async function takeSetupFromHash() {
    const m = bootHash().match(/igf-setup=([^&]+)/);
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
    /* While a home page loads, cover Instagram's splash and feed until the Focus screen is drawn. */
    html.igf-boot::after { content: ""; position: fixed; inset: 0; z-index: 2147483645; background: #ffffff; }
    @media (prefers-color-scheme: dark) { html.igf-boot::after { background: #000000; } }

    #igf-root, #igf-root * { box-sizing: border-box; }
    /* Looks and feels like Instagram itself: white (or black), grey fields, blue buttons, round creator rings. */
    #igf-root {
      --bg: #ffffff; --text: #000000; --muted: #737373; --line: #dbdbdb; --chip: #efefef; --chip-hover: #dbdbdb;
      --accent: #0095f6; --accent-hover: #1877f2; --accent-text: #ffffff; --card: #ffffff;
      position: fixed; inset: 0; z-index: 2147483646; overflow-y: auto; overscroll-behavior: contain;
      background: var(--bg); color: var(--text);
      font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      -webkit-text-size-adjust: 100%;
    }
    @media (prefers-color-scheme: dark) {
      #igf-root { --bg: #000000; --text: #f5f5f5; --muted: #a8a8a8; --line: #262626; --chip: #262626; --chip-hover: #363636; --card: #121212; }
    }
    #igf-root .igf-top { position: sticky; top: 0; z-index: 2; background: var(--bg); border-bottom: 1px solid var(--line); padding-top: env(safe-area-inset-top, 0px); }
    #igf-root .igf-top-in { max-width: 600px; margin: 0 auto; height: 54px; padding: 0 8px 0 16px; display: flex; align-items: center; gap: 2px; }
    #igf-root .igf-top h1 { flex: 1; font-size: 22px; font-weight: 700; margin: 0; letter-spacing: -0.01em; }
    #igf-root .igf-top h1 small { font-size: 13px; font-weight: 500; color: var(--muted); margin-left: 8px; letter-spacing: 0; }
    #igf-root .igf-icon { background: none; color: var(--text); padding: 8px; border-radius: 8px; display: inline-grid; place-items: center; text-decoration: none; }
    #igf-root .igf-icon:hover { background: var(--chip); }
    #igf-root .igf-icon svg { width: 24px; height: 24px; display: block; }
    #igf-root .igf-wrap { max-width: 600px; margin: 0 auto; padding: 14px 16px 48px; }
    #igf-root h1 { font-size: 22px; line-height: 1.2; margin: 0 0 4px; font-weight: 700; }
    #igf-root h2 { font-size: 16px; color: var(--text); margin: 26px 0 10px; font-weight: 600; }
    #igf-root .igf-label { font-size: 14px; font-weight: 600; color: var(--muted); margin: 12px 0 8px; }
    #igf-root p { margin: 0; }
    #igf-root .igf-muted { color: var(--muted); font-size: 13px; }
    #igf-root form.igf-search { position: relative; margin: 0; }
    #igf-root form.igf-search svg { position: absolute; left: 14px; top: 50%; transform: translateY(-50%); width: 16px; height: 16px; color: var(--muted); pointer-events: none; }
    #igf-root input, #igf-root textarea {
      font: inherit; font-size: 16px; color: var(--text); background: var(--chip); border: 0;
      border-radius: 8px; padding: 10px 14px; width: 100%; min-width: 0; outline: none;
    }
    #igf-root input.igf-q { padding-left: 40px; }
    #igf-root input:focus, #igf-root textarea:focus { box-shadow: 0 0 0 1px var(--line) inset; }
    #igf-root button, #igf-root .igf-btn {
      font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; border: 0; border-radius: 8px; padding: 7px 16px;
      background: var(--accent); color: var(--accent-text); text-decoration: none; display: inline-block; white-space: nowrap;
    }
    #igf-root button:hover, #igf-root .igf-btn:hover { background: var(--accent-hover); }
    #igf-root .igf-btn.igf-secondary, #igf-root button.igf-secondary { background: var(--chip); color: var(--text); }
    #igf-root .igf-btn.igf-secondary:hover, #igf-root button.igf-secondary:hover { background: var(--chip-hover); }
    #igf-root button.igf-icon, #igf-root button.igf-icon:hover { background: none; color: var(--text); padding: 8px; }
    #igf-root button.igf-icon:hover { background: var(--chip); }
    /* Rows of search pills scroll sideways on the phone, like Instagram's own. */
    #igf-root .igf-chips { display: flex; gap: 8px; overflow-x: auto; scrollbar-width: none; margin: 0 -16px; padding: 0 16px 2px; }
    #igf-root .igf-chips::-webkit-scrollbar { display: none; }
    @media (min-width: 768px) { #igf-root .igf-chips { flex-wrap: wrap; overflow: visible; margin: 0; padding: 0; } }
    #igf-root .igf-chip {
      flex: none; background: var(--chip); color: var(--text); border-radius: 8px; padding: 7px 12px; font-size: 14px; font-weight: 600;
      text-decoration: none; cursor: pointer; border: 0; white-space: nowrap;
    }
    #igf-root button.igf-chip { background: var(--chip); color: var(--text); padding: 7px 12px; }
    #igf-root .igf-chip:hover, #igf-root button.igf-chip:hover { background: var(--chip-hover); }
    #igf-root .igf-alt { font-size: 13px; margin-top: 8px; color: var(--muted); }
    #igf-root .igf-alt a { color: var(--accent); text-decoration: none; font-weight: 600; }
    /* Your creators as round rings, like the stories row. */
    #igf-root .igf-stories { display: flex; gap: 14px; overflow-x: auto; scrollbar-width: none; margin: 16px -16px 0; padding: 2px 16px 6px; }
    #igf-root .igf-stories::-webkit-scrollbar { display: none; }
    #igf-root .igf-story { display: block; flex: none; width: 70px; text-align: center; text-decoration: none; color: var(--text); font-size: 12px; }
    #igf-root .igf-ring { display: block; width: 66px; height: 66px; border-radius: 50%; padding: 2px; background: var(--line); margin: 0 auto 5px; }
    #igf-root .igf-ring.igf-fav { background: linear-gradient(45deg, #feda75, #fa7e1e, #d62976, #962fbf, #4f5bd5); }
    #igf-root .igf-ava { width: 100%; height: 100%; border-radius: 50%; border: 3px solid var(--bg); display: grid; place-items: center; font-weight: 700; font-size: 22px; color: #fff; text-transform: uppercase; }
    #igf-root .igf-story .igf-u { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #igf-root .igf-rows { margin-top: 26px; border-top: 1px solid var(--line); }
    #igf-root .igf-rowlink { display: flex; align-items: center; gap: 12px; padding: 12px 0; color: var(--text); text-decoration: none; border-bottom: 1px solid var(--line); }
    #igf-root .igf-rowlink .igf-ico { width: 44px; height: 44px; border-radius: 50%; background: var(--chip); display: grid; place-items: center; flex: none; }
    #igf-root .igf-rowlink .igf-ico svg { width: 22px; height: 22px; }
    #igf-root .igf-rowlink > svg { width: 16px; height: 16px; flex: none; color: var(--muted); }
    #igf-root .igf-rowlink strong { display: block; font-weight: 600; }
    #igf-root .igf-rowlink .igf-muted { display: block; }
    #igf-root .igf-rowlink > span:nth-child(2) { flex: 1; min-width: 0; }
    #igf-root .igf-card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 16px; }
    #igf-root .igf-meter { height: 4px; border-radius: 999px; background: var(--chip); overflow: hidden; margin-top: 10px; }
    #igf-root .igf-meter > span { display: block; height: 100%; background: var(--accent); }
    #igf-root details.igf-settings { margin-top: 26px; }
    #igf-root details summary { cursor: pointer; color: var(--muted); font-size: 14px; font-weight: 600; }
    #igf-root label { display: block; font-size: 13px; color: var(--muted); margin: 14px 0 6px; }
    #igf-root .igf-foot { margin-top: 28px; text-align: center; }
    #igf-root .igf-foot a { color: inherit; }
    /* Feeds: the newest posts of the accounts you chose for a topic, newest first. */
    #igf-root .igf-chip.igf-on, #igf-root button.igf-chip.igf-on { background: var(--text); color: var(--bg); }
    #igf-root .igf-feedrow { display: flex; gap: 8px; flex-wrap: wrap; }
    #igf-root .igf-topic { flex: 1 1 140px; text-align: left; background: var(--chip); color: var(--text); border-radius: 12px; padding: 12px 14px; }
    #igf-root button.igf-topic:hover { background: var(--chip-hover); }
    #igf-root .igf-topic strong { display: block; font-size: 15px; }
    #igf-root .igf-topic span { display: block; font-size: 12px; font-weight: 500; color: var(--muted); }
    #igf-root .igf-status { color: var(--muted); font-size: 13px; margin: 10px 0 4px; }
    #igf-root .igf-post a.igf-plink { display: block; color: var(--text); text-decoration: none; }
    #igf-root .igf-x { border: 0; background: none; color: var(--muted); font-size: 18px; line-height: 1; padding: 4px 6px; cursor: pointer; }
    #igf-root .igf-addrow { display: flex; gap: 8px; margin: 2px 0 12px; }
    #igf-root .igf-addrow input { flex: 1; min-width: 0; border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; font: inherit; font-size: 14px; background: var(--bg); color: var(--text); }
    #igf-root .igf-addrow button { border: 0; border-radius: 8px; padding: 8px 12px; font-weight: 600; background: var(--chip); color: var(--text); cursor: pointer; }
    #igf-feedbtn { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(8px + env(safe-area-inset-bottom, 0px)); z-index: 2147483645;
      border: 0; border-radius: 8px; padding: 9px 16px; background: #0095f6; color: #fff; white-space: nowrap; box-shadow: 0 2px 10px rgba(0,0,0,.2);
      font: 700 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; cursor: pointer; }
    #igf-feedbtn.igf-done { background: #262626; }
    @media (min-width: 768px) { #igf-feedbtn { bottom: 20px; left: auto; right: 20px; transform: none; } }
    #igf-feedsheet { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483646; background: #fff; color: #111; border-radius: 14px 14px 0 0;
      padding: 16px 16px calc(16px + env(safe-area-inset-bottom, 0px)); box-shadow: 0 -4px 30px rgba(0,0,0,.25); font: 15px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 600px; margin: 0 auto; }
    @media (prefers-color-scheme: dark) { #igf-feedsheet { background: #1c1c1e; color: #f2f2f2; } }
    #igf-feedsheet h3 { font-size: 16px; margin: 0 0 4px; }
    #igf-feedsheet p { margin: 0 0 12px; font-size: 13px; opacity: .7; }
    #igf-feedsheet .igf-opts { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    #igf-feedsheet button { border: 0; border-radius: 999px; padding: 8px 14px; font: 600 14px/1 inherit; background: rgba(127,127,127,.18); color: inherit; cursor: pointer; }
    #igf-feedsheet button.igf-on { background: #0095f6; color: #fff; }
    #igf-feedsheet .igf-new { display: flex; gap: 8px; }
    #igf-feedsheet input { flex: 1; min-width: 0; border: 1px solid rgba(127,127,127,.4); border-radius: 8px; padding: 8px 10px; font: inherit; background: transparent; color: inherit; }
    #igf-root .igf-post { display: block; color: var(--text); text-decoration: none; border-bottom: 1px solid var(--line); padding: 14px 0; }
    #igf-root .igf-post-head { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; margin-bottom: 8px; }
    #igf-root .igf-post-head strong { font-weight: 600; }
    #igf-root .igf-post img { width: 100%; aspect-ratio: 4 / 5; object-fit: cover; border-radius: 6px; background: var(--chip); display: block; }
    #igf-root .igf-post p { margin-top: 8px; font-size: 14px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    #igf-root .igf-post .igf-kind { color: var(--muted); font-size: 12px; }
    #igf-root .igf-failed { margin-top: 14px; }
    /* Start screen: a calm overview – your feeds first, then shortcuts, then the rest. */
    #igf-root .igf-badge { font-size: 12px; font-weight: 600; color: var(--muted); background: var(--chip); border-radius: 999px; padding: 4px 10px; margin-right: 4px; white-space: nowrap; }
    #igf-root .igf-badge.igf-low { color: #b3261e; }
    #igf-root .igf-head { display: flex; align-items: baseline; justify-content: space-between; margin: 26px 0 10px; }
    #igf-root .igf-head h2 { margin: 0; }
    #igf-root .igf-head a { color: var(--accent); font-size: 14px; font-weight: 600; text-decoration: none; }
    #igf-root .igf-city { display: inline-flex; align-items: center; gap: 4px; }
    #igf-root .igf-city svg { width: 14px; height: 14px; }
    #igf-root .igf-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    @media (min-width: 560px) { #igf-root .igf-grid { grid-template-columns: repeat(3, 1fr); } }
    #igf-root .igf-fcard { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 10px; text-align: left; white-space: normal;
      background: var(--card); color: var(--text); border: 1px solid var(--line); border-radius: 16px; padding: 14px; min-height: 112px; }
    #igf-root button.igf-fcard:hover { background: var(--chip); }
    #igf-root .igf-fico { width: 40px; height: 40px; border-radius: 12px; display: grid; place-items: center; background: hsl(var(--h) 75% 93%); color: hsl(var(--h) 50% 35%); }
    @media (prefers-color-scheme: dark) { #igf-root .igf-fico { background: hsl(var(--h) 35% 20%); color: hsl(var(--h) 70% 75%); } }
    #igf-root .igf-fico svg { width: 22px; height: 22px; }
    #igf-root .igf-fcard strong { font-size: 15px; font-weight: 700; display: block; }
    #igf-root .igf-fcard small { font-size: 12px; color: var(--muted); font-weight: 500; }
    #igf-root .igf-new { position: absolute; top: 12px; right: 12px; background: var(--accent); color: #fff; border-radius: 999px; font-size: 11px; font-weight: 700; padding: 3px 8px; }
    #igf-root .igf-short { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
    #igf-root .igf-short a { display: flex; flex-direction: column; align-items: center; gap: 6px; text-decoration: none; color: var(--text); font-size: 12px; font-weight: 600; text-align: center; }
    #igf-root .igf-short span.igf-sico { width: 52px; height: 52px; border-radius: 16px; background: var(--chip); display: grid; place-items: center; }
    #igf-root .igf-short svg { width: 24px; height: 24px; }
    #igf-root .igf-box { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 4px 14px 14px; }
    #igf-root .igf-box .igf-label:first-child { margin-top: 12px; }
    #igf-root .igf-empty { border: 1px dashed var(--line); border-radius: 16px; padding: 16px; color: var(--muted); font-size: 14px; }
    #igf-root .igf-empty a { color: var(--accent); font-weight: 600; text-decoration: none; }
    #igf-root .igf-tabs { position: sticky; top: calc(54px + env(safe-area-inset-top, 0px)); z-index: 1; background: var(--bg); padding: 10px 0; border-bottom: 1px solid var(--line); }
    #igf-root .igf-tabs .igf-chips { max-width: 600px; margin: 0 auto; }
    #igf-root .igf-tabs .igf-chips + .igf-chips { margin-top: 8px; }
    /* Side menu, like the Library's */
    #igf-root .igf-scrim { position: fixed; inset: 0; background: rgba(0,0,0,.35); z-index: 5; }
    #igf-root .igf-drawer { position: fixed; top: 0; bottom: 0; left: 0; width: min(300px, 84vw); z-index: 6; background: var(--bg); border-right: 1px solid var(--line);
      padding: calc(12px + env(safe-area-inset-top, 0px)) 12px 20px; overflow-y: auto; box-shadow: 0 0 40px rgba(0,0,0,.2); animation: igf-in .18s ease-out; }
    @keyframes igf-in { from { transform: translateX(-100%); } to { transform: none; } }
    #igf-root .igf-drawer-head { display: flex; align-items: center; justify-content: space-between; padding: 4px 4px 12px; }
    #igf-root .igf-drawer-head strong { font-size: 20px; }
    #igf-root .igf-nav { display: flex; align-items: center; gap: 12px; width: 100%; padding: 11px 12px; border-radius: 10px; color: var(--text); text-decoration: none;
      background: none; font-size: 15px; font-weight: 600; text-align: left; }
    #igf-root button.igf-nav { background: none; color: var(--text); padding: 11px 12px; }
    #igf-root .igf-nav:hover, #igf-root button.igf-nav:hover { background: var(--chip); }
    #igf-root .igf-nav.igf-on { background: var(--chip); }
    #igf-root .igf-nav svg { width: 22px; height: 22px; flex: none; }
    #igf-root .igf-nav .igf-n { margin-left: auto; font-size: 12px; color: var(--muted); font-weight: 600; }
    #igf-root .igf-nav .igf-new { position: static; margin-left: auto; }
    #igf-root .igf-navtitle { font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; margin: 16px 12px 6px; }
    #igf-root .igf-allcard { grid-column: 1 / -1; flex-direction: row; align-items: center; min-height: 0; }
    #igf-root .igf-allcard .igf-new { position: static; margin-left: auto; }
    #igf-root .igf-post-head { align-items: center; }
    #igf-root .igf-post-head .igf-who { display: flex; align-items: center; gap: 8px; min-width: 0; }
    #igf-root .igf-pava { width: 30px; height: 30px; border-radius: 50%; display: grid; place-items: center; color: #fff; font-weight: 700; font-size: 13px; text-transform: uppercase; flex: none; }
    #igf-root .igf-ptopic { font-size: 11px; color: var(--muted); font-weight: 600; display: block; }

    #igf-pill {
      position: fixed; right: 12px; bottom: 76px; z-index: 2147483645;
      background: #0095f6; color: #fff; border: 0; border-radius: 8px; padding: 8px 12px;
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 2px 10px rgba(0,0,0,.25); cursor: pointer;
    }
    @media (min-width: 768px) { #igf-pill { bottom: 20px; right: 20px; } }

    #igf-toast {
      position: fixed; left: 50%; bottom: 130px; transform: translate(-50%, 20px); opacity: 0; pointer-events: none;
      z-index: 2147483647; background: #262626; color: #fff; border-radius: 8px; padding: 12px 16px; max-width: calc(100vw - 32px);
      font: 600 14px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; transition: opacity .2s, transform .2s; text-align: center;
    }
    #igf-toast.igf-show { opacity: 1; transform: translate(-50%, 0); }
    #igf-save {
      position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(8px + env(safe-area-inset-bottom, 0px)); z-index: 2147483645;
      border: 0; border-radius: 8px; padding: 9px 16px; background: #0095f6; color: #fff; white-space: nowrap; box-shadow: 0 2px 10px rgba(0,0,0,.2);
      font: 700 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; cursor: pointer;
    }
    #igf-save.igf-done { background: #262626; }
    @media (min-width: 768px) { #igf-save { bottom: 20px; left: auto; right: 20px; transform: none; } }
    .igf-tile { position: relative !important; isolation: isolate; } /* the ★ mark stays below Instagram's bottom bar */
    .igf-off { opacity: .14; filter: grayscale(1); transition: opacity .2s; }
    .igf-off:hover { opacity: .6; }
    #igf-filterbar {
      position: fixed; left: 50%; top: 8px; transform: translateX(-50%); z-index: 2147483645; display: flex; gap: 8px; align-items: center;
      background: rgba(38,38,38,.94); color: #fff; border-radius: 8px; padding: 6px 6px 6px 12px; max-width: calc(100vw - 24px);
      font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    #igf-filterbar button { border: 0; border-radius: 8px; padding: 6px 10px; background: #fff; color: #000; font: inherit; cursor: pointer; }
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
      if (gm && gm.setValue) Promise.resolve(gm.setValue('igf.taste', JSON.stringify(t))).catch(() => {}); // shown straight away next time
      const r = document.getElementById('igf-root');
      if (r && r.dataset.screen === 'home' && !r.contains(document.activeElement)) renderHome(); // an open feed stays as it is
    }).catch(() => { tasteAt = Date.now(); }).finally(() => { tasteLoading = false; });
  }

  // Small line icons, drawn like Instagram's own (built with DOM calls: Instagram doesn't allow innerHTML here).
  const ICONS = {
    search: ['M10.5 3a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15z', 'M16 16l5 5'],
    gear: ['M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z', 'M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.5 7.5 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 1.7-1l2.4 1 2-3.4z'],
    bookmark: ['M6 3h12v18l-6-5-6 5z'],
    library: ['M4 4h5v16H4z', 'M10 4h5v16h-5z', 'M16 5l4 1-3 15-4-1z'],
    chevron: ['M9 5l7 7-7 7'],
    feed: ['M5 4h14a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M5 13h14a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z'],
    calendar: ['M4 6h16v14H4z', 'M4 10h16', 'M8 3v5', 'M16 3v5'],
    food: ['M7 3v8', 'M4.5 3v4.5a2.5 2.5 0 0 0 5 0V3', 'M7 11v10', 'M17 21V3c-2 1.5-3 4-3 7.5h3'],
    globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3 12h18', 'M12 3c2.6 2.6 3.8 5.6 3.8 9s-1.2 6.4-3.8 9c-2.6-2.6-3.8-5.6-3.8-9S9.4 5.6 12 3z'],
    spark: ['M11 3.5l1.9 5.1L18 10.5l-5.1 1.9L11 17.5l-1.9-5.1L4 10.5l5.1-1.9z', 'M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z'],
    house: ['M4 11l8-6.5 8 6.5', 'M6 9.5V20h12V9.5'],
    pin: ['M12 21s6.5-5.8 6.5-11.2a6.5 6.5 0 0 0-13 0C5.5 15.2 12 21 12 21z', 'M12 7.5a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6z'],
    heart: ['M12 20s-7.5-4.6-7.5-10.2A4.2 4.2 0 0 1 12 7.4a4.2 4.2 0 0 1 7.5 2.4C19.5 15.4 12 20 12 20z'],
    music: ['M9 18V5.5l11-2V16', 'M6.5 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z', 'M17.5 13.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z'],
    art: ['M12 3.5c-4.7 0-8.5 3.6-8.5 8.2 0 4.2 3.3 7.8 7.5 7.8 1.3 0 1.8-.8 1.8-1.6 0-1.2-1-1.5-1-2.6 0-1 .8-1.6 1.8-1.6h2.2c2.6 0 4.7-2 4.7-4.6 0-3.1-3.8-5.6-8.5-5.6z'],
    clock: ['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z', 'M12 7.5V12l3 2'],
    menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
    close: ['M6 6l12 12', 'M18 6L6 18'],
    home: ['M4 10.5 12 4l8 6.5', 'M6 9v11h12V9'],
    out: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v6H4V6h6'],
  };
  const TOPIC_ICON = [[/event|party|club|ausgehen|veranstalt|nightlife/i, 'calendar'], [/food|essen|koch|cook|recipe|rezept|restaurant|bar|drink/i, 'food'],
    [/travel|reise|trip|places|orte/i, 'globe'], [/\bai\b|\bki\b|tech/i, 'spark'], [/home|interior|wohn|design/i, 'house'], [/music|musik|dj/i, 'music'],
    [/art|kunst|kultur|culture|galer/i, 'art']];
  const topicIcon = (t) => { const m = TOPIC_ICON.find(([re]) => re.test(t)); return m ? m[1] : 'feed'; };
  const hueOf = (t) => { let h = 0; for (const ch of String(t).toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
  function svgIcon(name) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
    ICONS[name].forEach((d) => { const path = document.createElementNS(NS, 'path'); path.setAttribute('d', d); svg.appendChild(path); });
    return svg;
  }
  function avatarColor(u) { let h = 0; for (const ch of u) h = (h * 31 + ch.charCodeAt(0)) % 360; return 'hsl(' + h + ',42%,52%)'; }
  function storyRing(c) {
    return el('a', { class: 'igf-story', href: '/' + c.u + '/', title: '@' + c.u }, [
      el('span', { class: 'igf-ring' + (c.pinned ? ' igf-fav' : '') }, [el('span', { class: 'igf-ava', style: 'background:' + avatarColor(c.u), text: c.u.replace(/[^a-z0-9]/gi, '').slice(0, 1) || '@' })]),
      el('span', { class: 'igf-u', text: c.u }),
    ]);
  }
  function rowLink(href, iconName, title, sub) {
    return el('a', { class: 'igf-rowlink', href }, [
      el('span', { class: 'igf-ico' }, [svgIcon(iconName)]),
      el('span', null, [el('strong', { text: title }), sub ? el('span', { class: 'igf-muted', text: sub }) : null]),
      svgIcon('chevron'),
    ]);
  }

  /* ------------------------------------------------------------------ *
   * Feeds: your own lists of accounts per topic (and city), set in the Library under "What we like".
   * Their newest posts are loaded here, in your own browser, gently: one account after the other,
   * at most 15 per topic, and kept for 6 hours.
   * ------------------------------------------------------------------ */
  const FEED_KEY = 'igf.feedOpen', CITY_KEY = 'igf.feedCity', POSTS_PREFIX = 'igf.p.';
  const FEED_DAYS = 21;
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* full or blocked */ } };
  const cityKeyOf = (c) => { const k = String(c || '').toLowerCase().trim(); return ({ vienna: 'wien', viena: 'wien', baires: 'buenos aires', caba: 'buenos aires' })[k] || k; };
  function feedCity() {
    const ev = (tasteCache && tasteCache.events) || {};
    return lsGet(CITY_KEY, null) || ev.city || 'Wien';
  }
  // Topics for the chosen city: lists without a city count everywhere.
  function feedTopics(city) {
    const feeds = [...((tasteCache && tasteCache.feeds) || [])];
    try {
      const linked = JSON.parse(sessionStorage.getItem('igf.feedLinked') || 'null');
      if (linked && linked.topic && Array.isArray(linked.users) && !feeds.some((f) => f.topic === linked.topic && (!f.city || !linked.city || cityKeyOf(f.city) === cityKeyOf(linked.city)))) feeds.push(linked);
    } catch (e) { /* ignore */ }
    const byTopic = new Map();
    feeds.filter((f) => !f.city || cityKeyOf(f.city) === cityKeyOf(city)).forEach((f) => {
      const t = byTopic.get(f.topic) || { topic: f.topic, users: [] };
      f.users.forEach((u) => { if (!t.users.includes(u)) t.users.push(u); });
      byTopic.set(f.topic, t);
    });
    return [...byTopic.values()];
  }
  const ALL = '*';
  function feedFor(topic, city) {
    const ts = feedTopics(city);
    if (topic !== ALL) return ts.find((x) => x.topic === topic) || null;
    const users = [];
    ts.forEach((t) => t.users.forEach((u) => { if (!users.includes(u)) users.push(u); }));
    return { topic: ALL, users };
  }
  function topicOfUser(city) {
    const m = new Map();
    feedTopics(city).forEach((t) => t.users.forEach((u) => { if (!m.has(u)) m.set(u, t.topic); }));
    return m;
  }
  function feedCities() {
    const feeds = (tasteCache && tasteCache.feeds) || [];
    const seen = new Map();
    [feedCity(), ...feeds.map((f) => f.city).filter(Boolean)].forEach((c) => { if (!seen.has(cityKeyOf(c))) seen.set(cityKeyOf(c), c); });
    return [...seen.values()];
  }
  // Feeds come from Our Library: its server reads the accounts through Instagram's official API, so Focus never asks Instagram itself.
  async function loadFeedPosts(users, topic, city) {
    const r = await libRequest('POST', '/feed', topic && topic !== ALL ? { users, topic, city } : { users });
    return r;
  }
  // Add or remove one account in a feed (topic + city); the lists live in Our Library.
  async function editFeedUser(topic, city, u, add) {
    const feeds = (tasteCache && tasteCache.feeds) || [];
    const sameCity = (f) => !f.city || !city || cityKeyOf(f.city) === cityKeyOf(city);
    let result = null;
    if (add) {
      const f = feeds.find((x) => x.topic === topic && x.city && city && cityKeyOf(x.city) === cityKeyOf(city))
        || feeds.find((x) => x.topic === topic && !x.city) || { topic, city: city || null, users: [] };
      if (f.users.includes(u)) return;
      result = await libRequest('PATCH', '/feeds', { topic: f.topic, city: f.city, users: [...f.users, u] });
    } else {
      for (const f of feeds.filter((x) => x.topic === topic && sameCity(x) && x.users.includes(u))) {
        result = await libRequest('PATCH', '/feeds', { topic: f.topic, city: f.city, users: f.users.filter((x) => x !== u) });
      }
      try { const l = JSON.parse(sessionStorage.getItem('igf.feedLinked') || 'null'); if (l && l.topic === topic) { l.users = l.users.filter((x) => x !== u); sessionStorage.setItem('igf.feedLinked', JSON.stringify(l)); } } catch (e) { /* ignore */ }
    }
    if (Array.isArray(result)) {
      tasteCache = { ...(tasteCache || {}), feeds: result };
      if (gm && gm.setValue) Promise.resolve(gm.setValue('igf.taste', JSON.stringify(tasteCache))).catch(() => {});
    }
  }
  function ago(ms) {
    const h = Math.max(1, Math.round((Date.now() - ms) / 3600000));
    return h < 24 ? h + ' h' : Math.round(h / 24) + ' d';
  }
  function postCard(x, topic, onRemove) {
    const href = x.code ? '/' + (x.reel ? 'reel' : 'p') + '/' + x.code + '/' : (x.permalink || '#');
    return el('div', { class: 'igf-post' }, [
      el('div', { class: 'igf-post-head' }, [
        el('span', { class: 'igf-who' }, [
          el('span', { class: 'igf-pava', style: 'background:' + avatarColor(x.u), text: x.u.replace(/[^a-z0-9]/gi, '').slice(0, 1) || '@' }),
          el('span', null, [el('strong', { text: x.u }), topic ? el('span', { class: 'igf-ptopic', text: topic }) : null]),
        ]),
        el('span', null, [
          el('span', { class: 'igf-muted', text: ago(x.at) + (x.video ? ' · video' : '') }),
          onRemove ? el('button', { class: 'igf-x', type: 'button', title: 'Remove @' + x.u + ' from this feed', 'aria-label': 'Remove @' + x.u + ' from this feed', text: '✕', on: { click: onRemove } }) : null,
        ]),
      ]),
      el('a', { class: 'igf-plink', href }, [
        x.img ? el('img', { src: x.img, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' })
          : x.video ? el('video', { src: x.video + '#t=0.1', muted: '', playsinline: '', preload: 'metadata' }) : null,
        x.text ? el('p', { text: x.text }) : null,
      ]),
    ]);
  }
  let feedRun = 0;
  function renderFeed(topic) {
    sessionStorage.setItem(FEED_KEY, topic);
    const city = feedCity();
    const t = feedFor(topic, city);
    const who = topicOfUser(city);
    const r = root();
    r.dataset.screen = 'feed';
    r.textContent = '';
    fitAroundInstagramNav();
    const back = () => { sessionStorage.removeItem(FEED_KEY); feedRun++; renderHome(); };
    const top = el('div', { class: 'igf-top' }, [el('div', { class: 'igf-top-in' }, [
      el('button', { class: 'igf-icon', type: 'button', 'aria-label': 'Menu', on: { click: () => openMenu('feed') } }, [svgIcon('menu')]),
      el('h1', null, [topic === ALL ? 'Feed' : topic, el('small', { text: city })]),
      el('button', { class: 'igf-icon', type: 'button', 'aria-label': 'Back', title: 'Start', on: { click: back } }, [svgIcon('home')]),
    ])]);
    const others = feedTopics(city);
    const cities = feedCities();
    const tabs = el('div', { class: 'igf-tabs' }, [
      cities.length > 1 ? el('div', { class: 'igf-chips' }, cities.map((c) => el('button', { class: 'igf-chip igf-city' + (cityKeyOf(c) === cityKeyOf(city) ? ' igf-on' : ''), type: 'button',
        on: { click: () => { lsSet(CITY_KEY, c); renderFeed(topic !== ALL && feedFor(topic, c) ? topic : ALL); } } }, [svgIcon('pin'), c]))) : null,
      others.length > 1 ? el('div', { class: 'igf-chips' }, [{ topic: ALL }, ...others].map((o) =>
        el('button', { class: 'igf-chip' + (o.topic === topic ? ' igf-on' : ''), type: 'button', text: o.topic === ALL ? 'All' : o.topic, on: { click: () => { if (o.topic !== topic) renderFeed(o.topic); } } }))) : null,
    ]);
    const seenKey = 'igf.seen.' + cityKeyOf(city) + '.' + topic.toLowerCase();
    setTimeout(() => { lsSet(seenKey, Date.now()); if (topic === ALL) others.forEach((o) => lsSet('igf.seen.' + cityKeyOf(city) + '.' + o.topic.toLowerCase(), Date.now())); }, 0);
    const status = el('p', { class: 'igf-status', text: '' });
    const list = el('div');
    const failed = el('div', { class: 'igf-failed' });
    const addIn = el('input', { type: 'text', placeholder: '@account to add to ' + (topic === ALL ? 'this city' : topic), autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
    const addRow = topic === ALL ? null : el('form', { class: 'igf-addrow', on: { submit: async (e) => {
      e.preventDefault();
      const u = addIn.value.trim().toLowerCase().replace(/^@/, '').replace(/^https?:\/\/(www\.)?instagram\.com\//, '').replace(/\/.*$/, '');
      if (!/^[a-z0-9._]{1,30}$/.test(u)) return toast('That isn’t an Instagram name');
      try { await editFeedUser(topic, city, u, true); toast('@' + u + ' added to ' + topic); renderFeed(topic); }
      catch (err) { toast('Couldn’t change the feed: ' + (err && err.message ? err.message : err)); }
    } } }, [addIn, el('button', { type: 'submit', text: '＋ Add' })]);
    const wrap = el('div', { class: 'igf-wrap' }, [addRow, status, list, failed]);
    r.append(top);
    if (tabs.childNodes.length) r.append(tabs);
    r.append(wrap);
    if (!t || !t.users.length) {
      status.textContent = 'No feeds for ' + city + ' yet. ';
      status.appendChild(el('a', { href: LIB_APP + '#/feeds', text: 'Set them up in the Library ›' }));
      return;
    }

    const since = Date.now() - FEED_DAYS * 86400000;
    const run = ++feedRun;
    status.textContent = 'Loading ' + t.users.length + ' accounts…';
    const show = (res) => {
      list.textContent = '';
      failed.textContent = '';
      // Only what fits the topic (Claude checked each post on the server).
      const tk = String(topic).toLowerCase();
      const posts = (res.posts || []).filter((x) => x.at >= since && !(x.fit && x.fit[tk] === false));
      // Remember only the dates per account – enough for the "N new" badges.
      const by = new Map(); posts.forEach((x) => { if (!by.has(x.u)) by.set(x.u, []); by.get(x.u).push({ at: x.at }); });
      by.forEach((ps, u) => lsSet(POSTS_PREFIX + u, { at: Date.now(), posts: ps }));
      posts.forEach((x) => {
        const tp = topic === ALL ? who.get(x.u) : topic;
        list.appendChild(postCard(x, topic === ALL ? tp : null, async () => {
          if (!tp || !confirm('Remove @' + x.u + ' from ' + tp + ' · ' + city + '?')) return;
          try { await editFeedUser(tp, city, x.u, false); toast('@' + x.u + ' removed from ' + tp); renderFeed(topic); }
          catch (e) { toast('Couldn’t change the feed: ' + (e && e.message ? e.message : e)); }
        }));
      });
      if (!posts.length) list.appendChild(el('p', { class: 'igf-muted', text: res.pending ? 'Still loading the accounts…' : 'Nothing new in the last ' + FEED_DAYS + ' days.' }));
      status.textContent = t.users.length + ' accounts · newest first · last ' + FEED_DAYS + ' days'
        + (res.pending ? ' · ' + res.pending + ' still loading' : '') + (res.slowed ? ' · Instagram asked to slow down, more later' : '');
      if ((res.missing || []).length) {
        failed.appendChild(el('p', { class: 'igf-label', text: 'Can’t be read (private or not a professional account) – open them yourself' }));
        failed.appendChild(el('div', { class: 'igf-chips' }, res.missing.map((m) => el('a', { class: 'igf-chip', href: '/' + m.u + '/', title: m.reason, text: '@' + m.u }))));
      }
    };
    (async () => {
      // Big lists arrive in parts (the server asks Instagram for about 20 accounts at a time): ask again until all are in.
      for (let round = 0; round < 8; round++) {
        let res;
        try { res = await loadFeedPosts(t.users, topic, city); }
        catch (e) { if (run === feedRun) status.textContent = 'Couldn’t load the feed: ' + (e && e.message ? e.message : e); return; }
        if (run !== feedRun || r.dataset.screen !== 'feed') return;
        if (res.configured === false) { status.textContent = 'The Instagram connection isn’t set up on the server yet (IG_TOKEN).'; return; }
        show(res);
        if (!res.pending || res.slowed) return;
        await new Promise((ok) => setTimeout(ok, 1500));
      }
    })();
  }
  function openMenu(current) {
    const r = document.getElementById('igf-root');
    if (!r || r.querySelector('.igf-drawer')) return;
    const city = feedCity();
    const s = load();
    const close = () => { scrim.remove(); drawer.remove(); };
    const scrim = el('div', { class: 'igf-scrim', on: { click: () => close() } });
    const go = (fn) => () => { close(); fn(); };
    const item = (iconName, label, on, extra, isOn) => el('button', { class: 'igf-nav' + (isOn ? ' igf-on' : ''), type: 'button', on: { click: go(on) } }, [svgIcon(iconName), label, extra || null]);
    const link = (href, iconName, label) => el('a', { class: 'igf-nav', href }, [svgIcon(iconName), label, svgIcon('out')]);
    const topics = feedTopics(city);
    const allNew = topics.reduce((n, t) => n + newCount(t, city), 0);
    const openFeedTopic = (tp) => () => renderFeed(tp);
    const drawer = el('nav', { class: 'igf-drawer', 'aria-label': 'Focus menu' }, [
      el('div', { class: 'igf-drawer-head' }, [el('strong', { text: 'Focus' }),
        el('button', { class: 'igf-icon', type: 'button', 'aria-label': 'Close menu', on: { click: close } }, [svgIcon('close')])]),
      item('home', 'Start', () => { sessionStorage.removeItem(FEED_KEY); feedRun++; renderHome(); }, null, current === 'home'),
      item('feed', 'Feed', openFeedTopic(ALL), allNew ? el('span', { class: 'igf-new', text: allNew + ' new' }) : el('span', { class: 'igf-n', text: city }), current === 'feed'),
      ...topics.map((t) => { const n = newCount(t, city); return el('button', { class: 'igf-nav', type: 'button', style: 'padding-left:46px;font-weight:500', on: { click: go(openFeedTopic(t.topic)) } },
        [t.topic, n ? el('span', { class: 'igf-new', text: n + ' new' }) : el('span', { class: 'igf-n', text: String(t.users.length) })]); }),
      item('search', 'Search', () => { sessionStorage.removeItem(FEED_KEY); feedRun++; renderHome(); setTimeout(() => { const q = document.querySelector('#igf-root .igf-q'); if (q) q.focus(); }, 60); }),
      el('p', { class: 'igf-navtitle', text: 'Our Library' }),
      link(LIB_APP, 'library', 'Library'),
      link(LIB_APP + '#/events', 'calendar', 'Events'),
      link(LIB_APP + '#/feeds', 'feed', 'Edit feeds'),
      link(LIB_APP + '#/taste', 'heart', 'What we like'),
      el('p', { class: 'igf-navtitle', text: 'Instagram' }),
      s.username ? el('a', { class: 'igf-nav', href: '/' + s.username + '/saved/' }, [svgIcon('bookmark'), 'Saved']) : null,
      item('gear', 'Settings', () => { sessionStorage.removeItem(FEED_KEY); feedRun++; renderHome(); setTimeout(() => { const d = document.querySelector('#igf-root details.igf-settings'); if (d) { d.open = true; d.scrollIntoView({ block: 'start' }); } }, 60); }),
    ]);
    r.append(scrim, drawer);
  }
  function newCount(t, city) {
    const seen = lsGet('igf.seen.' + cityKeyOf(city) + '.' + t.topic.toLowerCase(), 0);
    if (!seen) return 0;
    let n = 0;
    t.users.forEach((u) => { const c = lsGet(POSTS_PREFIX + u, null); if (c) n += c.posts.filter((x) => x.at > seen).length; });
    return n;
  }
  function renderHome() {
    loadTaste();
    const openFeed = sessionStorage.getItem(FEED_KEY);
    if (openFeed && (openFeed === ALL ? feedTopics(feedCity()).length : feedTopics(feedCity()).some((t) => t.topic === openFeed))) {
      const r0 = document.getElementById('igf-root');
      if (!r0 || r0.dataset.screen !== 'feed') return renderFeed(openFeed);
      return;
    }
    const favs = ((tasteCache && tasteCache.creators) || []).filter((c) => !c.hidden).slice(0, 20);
    const interests = ((tasteCache && tasteCache.interests) || []).filter((i) => i.status !== 'paused').slice(0, 5);
    const oldSearches = ((tasteCache && tasteCache.searches) || []).filter((q) => !load().recent.includes(q)).slice(0, 8);
    const ev = (tasteCache && tasteCache.events) || {};
    const city = feedCity();
    const cityLow = city.toLowerCase();
    const s = load();
    const r = root();
    r.dataset.screen = 'home';
    r.textContent = '';
    fitAroundInstagramNav();

    const input = el('input', { class: 'igf-q', type: 'search', placeholder: 'Search Instagram', 'aria-label': 'Search Instagram', enterkeyhint: 'search', autocomplete: 'off' });
    const altLink = el('a', { href: '#', text: 'via Google' });
    altLink.addEventListener('click', (e) => { e.preventDefault(); if (input.value.trim()) location.assign(googleUrl(input.value)); else input.focus(); });

    const used = Math.min(s.usedSeconds, limitSeconds(s));
    const pct = hasLimit(s) ? Math.round((used / limitSeconds(s)) * 100) : 0;
    const savedHref = s.username ? '/' + s.username + '/saved/' : null;

    const chip = (q) => el('button', { class: 'igf-chip', type: 'button', text: q, on: { click: () => doSearch(q) } });
    const tagChip = (t) => el('a', { class: 'igf-chip', href: '/explore/tags/' + encodeURIComponent(t) + '/', text: '#' + t });
    const userChip = (u, pinned) => el('a', { class: 'igf-chip' + (pinned ? ' igf-pinned' : ''), href: '/' + u + '/', text: '@' + u });
    const head = (title, link) => el('div', { class: 'igf-head' }, [el('h2', { text: title }), link || null]);
    const settings = settingsPanel(s);

    // Top bar: name, time left today, Library, settings.
    const left = hasLimit(s) ? secondsLeft(s) : null;
    const top = el('div', { class: 'igf-top' }, [el('div', { class: 'igf-top-in' }, [
      el('button', { class: 'igf-icon', type: 'button', 'aria-label': 'Menu', on: { click: () => openMenu('home') } }, [svgIcon('menu')]),
      el('h1', { text: 'Focus' }),
      left != null ? el('span', { class: 'igf-badge' + (left < 5 * 60 ? ' igf-low' : ''), text: fmtMin(left) + ' left' }) : null,
      el('a', { class: 'igf-icon', href: LIB_APP, title: 'Our Library', 'aria-label': 'Our Library' }, [svgIcon('library')]),
      el('button', { class: 'igf-icon', type: 'button', title: 'Settings', 'aria-label': 'Settings', on: { click: () => { settings.open = true; settings.scrollIntoView({ behavior: 'smooth', block: 'start' }); } } }, [svgIcon('gear')]),
    ])]);

    // Feeds: one card per topic for the chosen city.
    const topics = feedTopics(city);
    const cities = feedCities();
    const cityRow = cities.length > 1 ? el('div', { class: 'igf-chips', style: 'margin-bottom:10px' }, cities.map((c) =>
      el('button', { class: 'igf-chip igf-city' + (cityKeyOf(c) === cityKeyOf(city) ? ' igf-on' : ''), type: 'button', on: { click: () => { lsSet(CITY_KEY, c); renderHome(); } } }, [svgIcon('pin'), c]))) : null;
    const feedCards = topics.length
      ? el('div', { class: 'igf-grid' }, [(() => {
        const n = topics.reduce((a, t) => a + newCount(t, city), 0);
        return el('button', { class: 'igf-fcard igf-allcard', type: 'button', style: '--h:210', on: { click: () => renderFeed(ALL) } }, [
          el('span', { class: 'igf-fico' }, [svgIcon('feed')]),
          el('span', null, [el('strong', { text: 'All posts' }), el('small', { text: 'Everything from your feeds in ' + city + ', newest first' })]),
          n ? el('span', { class: 'igf-new', text: n + ' new' }) : null,
        ]);
      })(), ...topics.map((t) => {
        const n = newCount(t, city);
        return el('button', { class: 'igf-fcard', type: 'button', style: '--h:' + hueOf(t.topic), on: { click: () => renderFeed(t.topic) } }, [
          el('span', { class: 'igf-fico' }, [svgIcon(topicIcon(t.topic))]),
          el('span', null, [el('strong', { text: t.topic }), el('small', { text: t.users.length + (t.users.length === 1 ? ' account' : ' accounts') })]),
          n ? el('span', { class: 'igf-new', text: n + ' new' }) : null,
        ]);
      })])
      : el('p', { class: 'igf-empty' }, [conn ? 'No feeds for ' + city + ' yet. ' : 'Connect Our Library in Settings to see your feeds. ', conn ? el('a', { href: LIB_APP + '#/feeds', text: 'Set them up in the Library ›' }) : null]);

    // Shortcuts
    const short = (href, iconName, label) => el('a', { href }, [el('span', { class: 'igf-sico' }, [svgIcon(iconName)]), label]);
    const shortcuts = el('div', { class: 'igf-short' }, [
      short(LIB_APP, 'library', 'Library'),
      short(LIB_APP + '#/events', 'calendar', 'Events'),
      savedHref ? short(savedHref, 'bookmark', 'Saved') : short(LIB_APP + '#/places', 'pin', 'Places'),
      short(LIB_APP + '#/taste', 'heart', 'We like'),
    ]);

    // Going out in the chosen city: quick searches, hashtags and a few of your event accounts.
    const evCity = cityKeyOf(ev.city || 'Wien') === cityKeyOf(city);
    const goingOut = [
      ...['events ' + cityLow, 'food pop up ' + cityLow, 'vernissage ' + cityLow, 'club ' + cityLow].map(chip),
      ...(evCity ? (ev.hashtags || []).slice(0, 6).map(tagChip) : []),
    ];

    const searches = [
      s.recent.length ? el('p', { class: 'igf-label', text: 'Recent' }) : null,
      s.recent.length ? el('div', { class: 'igf-chips' }, s.recent.map(chip)) : null,
      el('p', { class: 'igf-label', text: 'Quick searches' }),
      el('div', { class: 'igf-chips' }, s.quick.map(chip)),
      oldSearches.length ? el('p', { class: 'igf-label', text: 'You used to search for' }) : null,
      oldSearches.length ? el('div', { class: 'igf-chips' }, oldSearches.map(chip)) : null,
    ];

    const wrap = el('div', { class: 'igf-wrap' }, [
      el('form', { class: 'igf-search', on: { submit: (e) => { e.preventDefault(); doSearch(input.value); } } }, [svgIcon('search'), input]),
      el('p', { class: 'igf-alt' }, ['Words, #hashtag or @account · ', altLink]),

      head('Your feeds', conn ? el('a', { href: LIB_APP + '#/feeds', text: 'Edit' }) : null),
      cityRow, feedCards,

      el('div', { style: 'margin-top:22px' }, [shortcuts]),

      ...(favs.length ? [head('Favourite creators'), el('div', { class: 'igf-stories', style: 'margin-top:0', 'aria-label': 'Your creators' }, favs.map(storyRing))] : []),

      ...(interests.length ? [head('Our interests'), el('div', { class: 'igf-box' }, interests.map((it) => {
        const p = it.plan || {};
        return el('div', { class: 'igf-interest' }, [
          el('p', { class: 'igf-label igf-interest-name', text: it.name }),
          el('div', { class: 'igf-chips' }, [
            ...(p.searches || []).slice(0, 5).map((x) => chip(x.q)),
            ...(p.hashtags || []).slice(0, 3).map(tagChip),
            ...(p.creators || []).slice(0, 2).map((c) => userChip(c.u)),
          ]),
        ]);
      }))] : []),

      head('Going out in ' + city),
      el('div', { class: 'igf-chips igf-events' }, goingOut),

      head('Searches'),
      el('div', { class: 'igf-box' }, searches),

      hasLimit(s) ? el('div', { class: 'igf-card', style: 'margin-top:22px' }, [
        el('p', { text: Math.floor(used / 60) + ' of ' + Math.round(limitSeconds(s) / 60) + ' minutes used today' }),
        el('div', { class: 'igf-meter' }, [el('span', { style: 'width:' + pct + '%' })]),
      ]) : null,

      settings,

      el('p', { class: 'igf-muted igf-foot' }, [
        'Instagram Focus ' + VERSION + ' · no algorithm, no Reels, no Explore · ',
        el('a', { href: '/accounts/login/', text: 'Log in' }),
      ]),
    ]);
    r.append(top, wrap);
    setTimeout(() => { if (window.matchMedia('(min-width: 768px)').matches) input.focus(); }, 50);
  }

  // Leave Instagram's own menu (bottom bar on the phone, sidebar on the computer) visible next to
  // the Focus screen, so switching between the two feels like one app. Found by its Home link.
  function instagramNavBox() {
    const W = innerWidth, H = innerHeight;
    let box = null;
    document.querySelectorAll('a[href="/"]').forEach((a) => {
      if (a.closest('#igf-root')) return;
      for (let n = a, i = 0; n && n !== document.body && i < 14; n = n.parentElement, i++) {
        const r = n.getBoundingClientRect();
        if (!r.width || !r.height) break;
        if (r.height > 30 && r.height < 140 && r.bottom >= H - 4 && r.top > H / 2 && r.width > W * 0.6) box = { bottom: Math.round(H - r.top) };
        else if (W >= 700 && r.left <= 2 && r.width > 40 && r.width < Math.min(420, W * 0.4) && r.height > H * 0.6) box = { left: Math.round(r.right) };
      }
    });
    return box;
  }
  function fitAroundInstagramNav() {
    const r = document.getElementById('igf-root');
    if (!r) return;
    const box = instagramNavBox();
    const bottom = box && box.bottom ? box.bottom + 'px' : '0px', left = box && box.left ? box.left + 'px' : '0px';
    if (r.style.bottom !== bottom) r.style.bottom = bottom;
    if (r.style.left !== left) r.style.left = left;
  }

  // Back buttons: Instagram's own arrow sometimes jumps to the home feed (when it doesn't know where you
  // came from). We keep a trail of the pages you opened in this tab and go back along it instead.
  const TRAIL_KEY = 'igf.trail';
  function readTrail() { try { return JSON.parse(sessionStorage.getItem(TRAIL_KEY)) || []; } catch (e) { return []; } }
  function noteTrail() {
    const here = location.pathname + location.search;
    const t = readTrail();
    if (t[t.length - 1] === here) return;
    if (t.length >= 2 && t[t.length - 2] === here) t.pop(); // went back
    else if (t.length && classify(t[t.length - 1].split('?')[0]).type === 'redirect') t[t.length - 1] = here; // a reels link we turned into a single reel
    else t.push(here);
    try { sessionStorage.setItem(TRAIL_KEY, JSON.stringify(t.slice(-40))); } catch (e) { /* ignore */ }
  }
  const BACK_SVG = ['Back', 'Zurück', 'Atrás', 'Volver', 'Retour', 'Indietro'].map((l) => 'svg[aria-label="' + l + '"]').join(',');
  const SEARCH_SVG = ['Search', 'Suche', 'Suchen', 'Buscar', 'Búsqueda'].map((l) => 'svg[aria-label="' + l + '"]').join(',');
  function controlWith(target, svgSel) {
    if (!target || !target.closest) return null;
    const c = target.closest('a, button, [role="button"], [role="link"]');
    if (c && !c.closest('#igf-root') && c.querySelector(svgSel)) return c;
    const svg = target.closest(svgSel);
    return svg && !svg.closest('#igf-root') ? svg : null;
  }
  function onNavTap(e) {
    // On the Focus screen, Instagram's Search in the sidebar would open behind it: use our search field instead.
    if (document.getElementById('igf-root') && controlWith(e.target, SEARCH_SVG)) {
      e.preventDefault(); e.stopImmediatePropagation();
      const q = document.querySelector('#igf-root input.igf-q'); if (q) q.focus();
      return;
    }
    if (!controlWith(e.target, BACK_SVG)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const t = readTrail(), prev = t.length >= 2 ? t[t.length - 2] : '/';
    // Back to the Focus home: switch right here instead of loading Instagram's home page again.
    if (classify(prev.split('?')[0]).type === 'home') { history.pushState(null, '', '/'); update(true); }
    else history.back();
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
    const setup = el('textarea', { rows: '3', placeholder: conn ? 'Connected ✓ – paste a new code to change' : 'Paste the setup code from the Library app (Settings → Invite your partner)' });
    const msg = el('p', { class: 'igf-muted', style: 'margin-top:10px' });

    function onSave(e) {
      e.preventDefault();
      const st = load();
      st.username = user.value.trim().replace(/^@/, '');
      st.quick = quick.value.split('\n').map((q) => q.trim()).filter(Boolean).slice(0, 12);
      st.interests = interests.value.trim().slice(0, 600);
      st.filter = filterOn.checked;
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
      const d = document.querySelector('#igf-root details.igf-settings');
      if (d) d.open = true;
    }

    msg.className = 'igf-muted igf-settings-msg';
    return el('details', { class: 'igf-settings' }, [
      el('summary', { text: 'Settings' }),
      el('form', { on: { submit: onSave } }, [
        el('label', { text: 'Your Instagram username (for the Saved link)' }), user,
        el('label', { text: 'Daily limit in minutes – 0 = no limit (loosening it only applies from tomorrow)' }), mins,
        el('label', { text: 'Quick searches (one per line)' }), quick,
        el('label', { text: 'Your interests (the AI filter keeps results about these on profiles)' }), interests,
        el('label', { style: 'display:flex;align-items:center;color:inherit' }, [filterOn, 'Dim off-topic results with AI (about 0.01 cent per page)']),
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
    document.documentElement.classList.remove('igf-boot'); // the right screen is drawn below, before the next paint
    noteTrail();

    const s = load();
    const over = secondsLeft(s) <= 0;

    // Logged out: Instagram shows its login form (often on the home page). Never cover it.
    if (route.type === 'account' || loginVisible()) { removeRoot(); removePill(); lastHref = href; return; }

    if (over) { renderDone(); removePill(); pauseMedia(); lastHref = href; return; }

    if (route.type === 'home') {
      const r = document.getElementById('igf-root');
      if (force || href !== lastHref || !r || r.dataset.screen !== 'home') renderHome();
      else fitAroundInstagramNav();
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
  // On a profile: "＋ Feed" puts the account into one of your feeds (or takes it out again).
  const NOT_PROFILE = /^(p|reel|reels|tv|explore|accounts|direct|stories|saved|about|legal|developer|web|challenge|emails|session|privacy)$/;
  function profileName() {
    const m = location.pathname.match(/^\/([A-Za-z0-9._]{1,30})\/?$/);
    return m && !NOT_PROFILE.test(m[1].toLowerCase()) ? m[1].toLowerCase() : null;
  }
  function renderFeedButton() {
    const u = conn ? profileName() : null;
    let b = document.getElementById('igf-feedbtn');
    if (!u) { if (b) b.remove(); const sh = document.getElementById('igf-feedsheet'); if (sh) sh.remove(); return; }
    if (!b) {
      b = el('button', { id: 'igf-feedbtn', type: 'button', on: { click: () => openFeedSheet(profileName()) } });
      document.body.appendChild(b);
    }
    const city = feedCity();
    const inTopics = feedTopics(city).filter((t) => t.users.includes(u)).map((t) => t.topic);
    const label = inTopics.length ? '✓ In ' + inTopics.join(', ') : '＋ Feed';
    b.classList.toggle('igf-done', !!inTopics.length);
    if (b.textContent !== label) b.textContent = label;
  }
  function openFeedSheet(u) {
    if (!u) return;
    const old = document.getElementById('igf-feedsheet'); if (old) { old.remove(); return; }
    const city = feedCity();
    const topics = feedTopics(city);
    const sheet = el('div', { id: 'igf-feedsheet' });
    const draw = () => {
      sheet.textContent = '';
      const cur = feedTopics(city);
      sheet.append(
        el('h3', { text: '@' + u + ' in your feeds · ' + city }),
        el('p', { text: 'Tap a feed to add or remove this account.' }),
        el('div', { class: 'igf-opts' }, (cur.length ? cur : topics).map((t) => {
          const on = t.users.includes(u);
          return el('button', { type: 'button', class: on ? 'igf-on' : '', text: (on ? '✓ ' : '＋ ') + t.topic, on: { click: async () => {
            try { await editFeedUser(t.topic, city, u, !on); toast(on ? '@' + u + ' removed from ' + t.topic : '@' + u + ' added to ' + t.topic); draw(); renderFeedButton(); }
            catch (e) { toast('Couldn’t change the feed: ' + (e && e.message ? e.message : e)); }
          } } });
        })),
      );
      const inp = el('input', { type: 'text', placeholder: 'New feed, e.g. Coffee' });
      sheet.append(el('form', { class: 'igf-new', on: { submit: async (e) => {
        e.preventDefault(); const tp = inp.value.trim().slice(0, 40); if (!tp) return;
        try { await editFeedUser(tp, city, u, true); toast('@' + u + ' added to ' + tp); draw(); renderFeedButton(); }
        catch (err) { toast('Couldn’t change the feed: ' + (err && err.message ? err.message : err)); }
      } } }, [inp, el('button', { type: 'submit', text: 'Add' }), el('button', { type: 'button', text: 'Close', on: { click: () => sheet.remove() } })]));
    };
    draw();
    document.body.appendChild(sheet);
  }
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
        if (!(code in verdicts) && isGridPage()) pending.set(code, img.getAttribute('alt') || '');
      }
      const v = verdicts[code];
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
    if (e.target && e.target.closest && e.target.closest('#igf-save, #igf-feedbtn, #igf-feedsheet, #igf-pill, #igf-filterbar, a[href]')) return;
    const v = videoAt(e.clientX, e.clientY);
    if (!v) return;
    e.preventDefault(); e.stopPropagation();
    v.muted = false;
    const p = v.play(); if (p && p.catch) p.catch(() => {});
    enterFullscreen(v);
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

  // Older versions (before 2.10) put ＋/▶ buttons and previews on the tiles. If they show up,
  // a second, outdated copy of this script is still installed in the Userscripts app.
  var oldCopyWarned = false; // var: also used when this copy returns early
  function checkOldCopy(force) {
    const stale = document.querySelectorAll('.igf-add, .igf-peek, .igf-inline');
    if (!stale.length && !force) return;
    stale.forEach((b) => b.remove());
    if (oldCopyWarned || !document.body) return;
    oldCopyWarned = true;
    const w = document.createElement('div');
    w.id = 'igf-oldcopy';
    w.textContent = 'An older copy of Instagram Focus is still installed and is getting in the way. Open the Userscripts app, delete every Instagram Focus entry except version ' + VERSION + ', then reload. (Tap to close)';
    w.style.cssText = 'position:fixed;left:12px;right:12px;top:12px;z-index:2147483647;background:#b3261e;color:#fff;font:600 15px/1.35 -apple-system,system-ui,sans-serif;padding:14px 16px;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.4)';
    w.addEventListener('click', () => w.remove());
    document.body.appendChild(w);
  }

  // At document-start the page may not even have its <html> element yet: wait for it.
  function whenRoot(fn) {
    if (document.documentElement) return fn();
    const mo = new MutationObserver(() => { if (document.documentElement) { mo.disconnect(); fn(); } });
    mo.observe(document, { childList: true });
  }
  whenRoot(() => {
    injectCSS();
    if (classify(location.pathname).type !== 'home' || document.getElementById('igf-root')) return;
    document.documentElement.classList.add('igf-boot');
    setTimeout(() => document.documentElement.classList.remove('igf-boot'), 5000); // never leave a blank page
  });
  async function start() {
    await Promise.all([loadConn(), loadTasteCache()]);
    await takeSetupFromHash();
    takeFeedFromHash();
    update(true);
    setInterval(() => { if (classify(location.pathname).type === 'allow') { scanTiles(); renderSaveButton(); renderFeedButton(); } else renderFeedButton(); }, 800);
    // A feed link opened while Instagram is already loaded only changes the address part after '#'.
    window.addEventListener('hashchange', () => {
      if (!/igf-feed=/.test(location.hash)) return;
      takeFeedFromHash(); feedRun++;
      const r = document.getElementById('igf-root'); if (r) r.dataset.screen = '';
      update(true);
    });
    document.addEventListener('click', onVideoTap, true);
    window.addEventListener('click', onNavTap, true);
    setInterval(tick, 1000);
    setInterval(checkOldCopy, 1000);
    // Instagram is a single-page app: catch in-app navigation quickly.
    let seen = location.href;
    setInterval(() => { if (location.href !== seen) { seen = location.href; update(false); } }, 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
