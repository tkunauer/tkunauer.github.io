// ==UserScript==
// @name         Instagram Focus
// @namespace    https://tkunauer.github.io/instagram-focus/
// @version      2.1.0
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
    dailyMinutes: 20,
    nextDailyMinutes: null, // increases only take effect the next day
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
    if (s.day !== today()) {
      s.day = today();
      s.usedSeconds = 0;
      s.bonusUsed = false;
      if (s.nextDailyMinutes) { s.dailyMinutes = s.nextDailyMinutes; s.nextDailyMinutes = null; }
    }
    return s;
  }

  function save(s) {
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* storage blocked */ }
  }

  function limitSeconds(s) { return s.dailyMinutes * 60 + (s.bonusUsed ? BONUS_SECONDS : 0); }
  function secondsLeft(s) { return Math.max(0, limitSeconds(s) - s.usedSeconds); }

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
      position: fixed; left: 12px; bottom: 76px; z-index: 2147483645; border: 0; border-radius: 999px; padding: 11px 16px;
      background: #c96442; color: #fff; font: 700 15px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 2px 12px rgba(0,0,0,.3); cursor: pointer;
    }
    #igf-save.igf-done { background: #2f6f5e; }
    @media (min-width: 768px) { #igf-save { bottom: 20px; left: auto; right: 150px; } }
    .igf-tile { position: relative !important; }
    .igf-add {
      position: absolute; right: 6px; bottom: 6px; z-index: 5; width: 34px; height: 34px; border-radius: 999px; border: 0;
      background: rgba(201,100,66,.95); color: #fff; font: 700 22px/34px -apple-system, sans-serif; text-align: center; padding: 0;
      box-shadow: 0 1px 6px rgba(0,0,0,.35); cursor: pointer;
    }
    .igf-add.igf-done { background: rgba(47,111,94,.95); font-size: 17px; }
    .igf-off { opacity: .14; filter: grayscale(1); transition: opacity .2s; }
    .igf-off:hover { opacity: .6; }
    #igf-filterbar {
      position: fixed; left: 50%; top: 8px; transform: translateX(-50%); z-index: 2147483645; display: flex; gap: 8px; align-items: center;
      background: rgba(29,27,25,.9); color: #fff; border-radius: 999px; padding: 6px 6px 6px 12px; max-width: calc(100vw - 24px);
      font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    #igf-vc {
      position: fixed; left: 12px; right: 12px; bottom: 132px; z-index: 2147483644; display: flex; align-items: center; gap: 6px;
      max-width: 560px; margin: 0 auto; background: rgba(29,27,25,.88); color: #fff; border-radius: 14px; padding: 6px 8px;
      font: 600 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; -webkit-user-select: none; user-select: none;
      box-shadow: 0 2px 10px rgba(0,0,0,.35);
    }
    #igf-vc button { border: 0; background: rgba(255,255,255,.16); color: #fff; border-radius: 9px; min-width: 38px; height: 34px; padding: 0 6px; font: inherit; font-size: 13px; cursor: pointer; }
    #igf-vc input[type=range] { flex: 1; min-width: 40px; accent-color: #c96442; height: 28px; margin: 0; }
    #igf-vc .igf-t { min-width: 34px; text-align: center; font-variant-numeric: tabular-nums; }
    @media (min-width: 768px) { #igf-vc { bottom: 76px; } }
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

  function renderHome() {
    const s = load();
    const r = root();
    r.dataset.screen = 'home';
    r.textContent = '';

    const input = el('input', { type: 'search', placeholder: 'What are you looking for?', 'aria-label': 'Search Instagram', enterkeyhint: 'search', autocomplete: 'off' });
    const altLink = el('a', { href: '#', text: 'Search Instagram posts via Google instead' });
    altLink.addEventListener('click', (e) => { e.preventDefault(); if (input.value.trim()) location.assign(googleUrl(input.value)); else input.focus(); });

    const used = Math.min(s.usedSeconds, limitSeconds(s));
    const pct = Math.round((used / limitSeconds(s)) * 100);

    const savedHref = s.username ? '/' + s.username + '/saved/' : null;

    const chip = (q) => el('button', { class: 'igf-chip', type: 'button', text: q, on: { click: () => doSearch(q) } });

    const wrap = el('div', { class: 'igf-wrap' }, [
      el('h1', { text: 'What are you here for?' }),
      el('p', { class: 'igf-muted', text: fmtMin(secondsLeft(s)) + ' left today · no feed, no Reels tab, no Explore' }),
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

      el('h2', { text: 'Today' }),
      el('div', { class: 'igf-card' }, [
        el('p', { text: Math.floor(used / 60) + ' of ' + Math.round(limitSeconds(s) / 60) + ' minutes used' }),
        el('div', { class: 'igf-meter' }, [el('span', { style: 'width:' + pct + '%' })]),
      ]),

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
    const mins = el('input', { type: 'number', min: '1', max: '240', value: String(s.nextDailyMinutes || s.dailyMinutes) });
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
      const m = Math.max(1, Math.min(240, parseInt(mins.value, 10) || st.dailyMinutes));
      let note = 'Saved.';
      if (m > st.dailyMinutes) { st.nextDailyMinutes = m; note = 'Saved. The higher limit (' + m + ' min) starts tomorrow.'; }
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
        el('label', { text: 'Daily limit in minutes (raising it only applies from tomorrow)' }), mins,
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
    const tomorrow = s.nextDailyMinutes || s.dailyMinutes;
    r.appendChild(el('div', { class: 'igf-wrap' }, [
      el('h1', { text: 'That’s it for today.' }),
      el('p', { class: 'igf-muted', style: 'margin-top:8px', text: 'You used your ' + Math.round(limitSeconds(s) / 60) + ' minutes. Tomorrow you get ' + tomorrow + ' minutes again.' }),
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
        b.disabled = false; renderSaveButton(); if (!ok) b.textContent = '＋ Save to library';
      });
      document.body.appendChild(b);
    }
    const done = savedCodes.has(code);
    b.dataset.code = code;
    b.classList.toggle('igf-done', done);
    const label = done ? '✓ In your library' : '＋ Save to library';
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
        if (!(code in verdicts) && isGridPage()) pending.set(code, img.getAttribute('alt') || '');
      }
      const v = verdicts[code];
      const btn = a.querySelector('.igf-add');
      if (v && v.saved && btn && !btn.classList.contains('igf-done')) { btn.classList.add('igf-done'); btn.textContent = '✓'; }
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
      batch.forEach(([c]) => { verdicts[c] = { keep: keep.has(c), saved: saved.has(c) }; if (saved.has(c)) savedCodes.add(c); });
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
  function fmtTime(t) {
    if (!isFinite(t)) return '0:00';
    t = Math.max(0, Math.floor(t));
    return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
  }
  function enterFullscreen(v) {
    try {
      if (v.webkitEnterFullscreen) { v.webkitEnterFullscreen(); return; } // iPhone: native player with scrubbing
      if (v.requestFullscreen) { v.requestFullscreen(); return; }
      if (v.webkitRequestFullscreen) v.webkitRequestFullscreen();
    } catch (e) { /* ignore */ }
  }
  function stop(e) { e.stopPropagation(); }
  let vcVideo = null;
  let vcDragging = false;
  function mainVideo() {
    // The video that covers most of the screen right now.
    let best = null, bestArea = 0;
    const vw = window.innerWidth, vh = window.innerHeight;
    document.querySelectorAll('video').forEach((v) => {
      const r = v.getBoundingClientRect();
      const w = Math.min(r.right, vw) - Math.max(r.left, 0), h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
      const area = w > 0 && h > 0 ? w * h : 0;
      if (area > bestArea && r.width >= 120) { best = v; bestArea = area; }
    });
    return bestArea > vw * vh * 0.12 ? best : null;
  }
  function vcSync() {
    const bar = document.getElementById('igf-vc'), v = vcVideo;
    if (!bar || !v) return;
    bar.querySelector('[data-k=play]').textContent = v.paused ? '▶' : '❚❚';
    bar.querySelector('.igf-t').textContent = fmtTime(v.currentTime);
    const range = bar.querySelector('input');
    if (!vcDragging && v.duration) range.value = String(Math.round(v.currentTime / v.duration * 1000));
  }
  function buildVideoBar() {
    const btn = (k, label, text, fn) => el('button', { type: 'button', 'data-k': k, 'aria-label': label, text, on: { click: (e) => { stop(e); e.preventDefault(); if (vcVideo) fn(vcVideo); vcSync(); } } });
    const jump = (v, d) => { try { v.currentTime = Math.min(Math.max(0, v.currentTime + d), v.duration || 0); } catch (e) { /* ignore */ } };
    const range = el('input', { type: 'range', min: '0', max: '1000', value: '0', 'aria-label': 'Position' });
    range.addEventListener('input', (e) => {
      stop(e); vcDragging = true;
      const v = vcVideo;
      if (v && v.duration) { v.currentTime = Number(range.value) / 1000 * v.duration; vcSync(); }
    });
    range.addEventListener('change', () => { vcDragging = false; });
    const bar = el('div', { id: 'igf-vc' }, [
      btn('back', 'Back 10 seconds', '−10', (v) => jump(v, -10)),
      btn('play', 'Play or pause', '▶', (v) => { if (v.paused) { v.muted = false; v.play().catch(() => {}); } else v.pause(); }),
      btn('fwd', 'Forward 10 seconds', '+10', (v) => jump(v, 10)),
      range,
      el('span', { class: 'igf-t', text: '0:00' }),
      btn('full', 'Full screen', '⛶', (v) => { v.muted = false; enterFullscreen(v); }),
    ]);
    ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup'].forEach((t) => bar.addEventListener(t, stop));
    return bar;
  }
  function updateVideoBar() {
    const v = mainVideo();
    let bar = document.getElementById('igf-vc');
    if (!v) { if (bar) bar.remove(); vcVideo = null; return; }
    if (!bar) { bar = buildVideoBar(); document.body.appendChild(bar); }
    if (v !== vcVideo) {
      vcVideo = v;
      if (!v.dataset.igfVc) {
        v.dataset.igfVc = '1';
        ['timeupdate', 'play', 'pause', 'loadedmetadata', 'seeked'].forEach((t) => v.addEventListener(t, () => { if (v === vcVideo) vcSync(); }));
      }
    }
    vcSync();
  }
  function removeVideoBar() { const b = document.getElementById('igf-vc'); if (b) b.remove(); vcVideo = null; }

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
    setInterval(() => { if (classify(location.pathname).type === 'allow' && !document.getElementById('igf-root')) updateVideoBar(); else removeVideoBar(); }, 400);
    setInterval(tick, 1000);
    // Instagram is a single-page app: catch in-app navigation quickly.
    let seen = location.href;
    setInterval(() => { if (location.href !== seen) { seen = location.href; update(false); } }, 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
