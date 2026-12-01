// ==UserScript==
// @name         Instagram Focus
// @namespace    https://tkunauer.github.io/instagram-focus/
// @version      1.0.0
// @description  Use Instagram on purpose: search and saved posts only. No feed, no Reels tab, no Explore, no Stories, and a daily time limit.
// @match        https://www.instagram.com/*
// @match        https://instagram.com/*
// @run-at       document-start
// @grant        none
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
      'Buenos Aires restaurants',
      'easy weeknight dinner recipes',
      'Lisbon travel tips',
      'minimalist interior design',
      'capsule wardrobe',
    ],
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
    const msg = el('p', { class: 'igf-muted', style: 'margin-top:10px' });

    function onSave(e) {
      e.preventDefault();
      const st = load();
      st.username = user.value.trim().replace(/^@/, '');
      st.quick = quick.value.split('\n').map((q) => q.trim()).filter(Boolean).slice(0, 12);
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

    if (route.type === 'account') { removeRoot(); removePill(); lastHref = href; return; }

    if (over) { renderDone(); removePill(); pauseMedia(); lastHref = href; return; }

    if (route.type === 'home') {
      const r = document.getElementById('igf-root');
      if (force || href !== lastHref || !r || r.dataset.screen !== 'home') renderHome();
      removePill();
      pauseMedia();
    } else {
      removeRoot();
      renderPill();
    }
    lastHref = href;
  }

  function tick() {
    const s = load();
    const r = document.getElementById('igf-root');
    const onDone = r && r.dataset.screen === 'done';
    if (document.visibilityState === 'visible' && !onDone && classify(location.pathname).type !== 'account') {
      s.usedSeconds += 1;
    }
    save(s);
    update(false);
  }

  injectCSS();
  function start() {
    update(true);
    setInterval(tick, 1000);
    // Instagram is a single-page app: catch in-app navigation quickly.
    let seen = location.href;
    setInterval(() => { if (location.href !== seen) { seen = location.href; update(false); } }, 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
