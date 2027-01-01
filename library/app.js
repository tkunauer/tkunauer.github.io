/* Our Library – a calm, shared place for saved posts, recipes and tips. */
(function () {
  'use strict';

  /* ================================================================ *
   * Config & API
   * ================================================================ */
  const CFG_KEY = 'library.config';
  const CACHE_KEY = 'library.cache';
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
  };
  let config = store.get(CFG_KEY, null);

  function apiBase() { return (config && config.api || '').replace(/\/+$/, ''); }
  function coverUrl(path) {
    if (!path) return null;
    if (String(path).startsWith('demo:') && window.LibraryDemo) return window.LibraryDemo.cover(path);
    try { return new URL(apiBase()).origin + '/storage/v1/object/public/covers/' + String(path).split('/').map(encodeURIComponent).join('/'); } catch (e) { return null; }
  }

  // Which browser Instagram opens in. Instagram Focus only runs in Safari on the iPhone (Chrome there has no extensions).
  const IG_BROWSER_KEY = 'library.igBrowser';
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  function igHref(url, forceSafari) {
    if (!isIOS) return url;
    const b = forceSafari ? 'safari' : store.get(IG_BROWSER_KEY, 'safari');
    if (b === 'chrome') return url.replace(/^https:\/\//, 'googlechromes://');
    if (b === 'safari') return 'x-safari-' + url;
    return url;
  }
  const isDemo = () => !!(config && config.demo && window.LibraryDemo);
  async function api(method, path, body) {
    if (isDemo()) return window.LibraryDemo.api(method, path, body);
    const res = await fetch(apiBase() + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-space-code': config.code },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
    return data;
  }

  /* ================================================================ *
   * State
   * ================================================================ */
  const cached = store.get(CACHE_KEY, { folders: [], items: [] });
  let folders = cached.folders || [];
  let items = cached.items || [];
  let asks = cached.asks || [];
  let taste = cached.taste || null; // {creators, topics, searches, imported_at}
  let eventsData = cached.events || null; // {prefs, finds, weekend, today, ai}
  let space = cached.space || '';
  const libTitle = () => (space && space !== 'main' ? space.charAt(0).toUpperCase() + space.slice(1) + '’s library' : 'Our Library');
  let aiMode = cached.ai || 'claude-api'; // 'claude-api' = assistant in the app; 'claude-app' = via the Claude connector
  let pollTimer = null;
  let pollUntil = 0;

  const byId = () => new Map(folders.map((f) => [f.id, f]));
  // Topics (top level) follow their tab order; categories inside are alphabetical.
  const byPosition = (a, b) => (a.position ?? 1e9) - (b.position ?? 1e9) || a.name.localeCompare(b.name);
  function childrenOf(id) { return folders.filter((f) => (f.parent_id || null) === (id || null)).sort(id ? (a, b) => a.name.localeCompare(b.name) : byPosition); }
  function pathOf(id) {
    const map = byId(); const out = [];
    let cur = id ? map.get(id) : null; let guard = 0;
    while (cur && guard++ < 50) { out.unshift(cur); cur = cur.parent_id ? map.get(cur.parent_id) : null; }
    return out;
  }
  function pathLabel(id) { return id ? pathOf(id).map((f) => f.name).join(' › ') : 'No topic yet'; }
  function descendantIds(id) {
    const out = new Set([id]); let added = true;
    while (added) { added = false; folders.forEach((f) => { if (f.parent_id && out.has(f.parent_id) && !out.has(f.id)) { out.add(f.id); added = true; } }); }
    return out;
  }
  function saveCache() { store.set(CACHE_KEY, { folders, items, asks, ai: aiMode, space, taste, events: eventsData }); }
  function countIn(id) { const ids = descendantIds(id); return items.filter((i) => i.folder_id && ids.has(i.folder_id)).length; }

  const FEED_ORDER_KEY = 'library-feed-order';
  const feedKey = (f) => f.topic + '@' + (f.city || '');
  // Sort feeds by the order kept on this device (feeds it doesn't know keep their place after).
  function applyFeedOrder(feeds) {
    const order = (store.get(FEED_ORDER_KEY, null) || []).map((k) => k.toLowerCase());
    if (!order.length) return feeds;
    const pos = (f, i) => { const j = order.indexOf(feedKey(f).toLowerCase()); return j < 0 ? order.length + i : j; };
    return feeds.map((f, i) => [f, pos(f, i)]).sort((a, b) => a[1] - b[1]).map(([f]) => f);
  }
  // ---- Reading a video: the app takes stills from it (the server has too little computing time for that) ----
  const STILLS_KEY = 'library-stills-tried';
  let stillsBusy = false;
  const stillsTried = () => store.get(STILLS_KEY, {});
  function markStills(id) { const t = stillsTried(); t[id] = Date.now(); const ks = Object.keys(t).sort((a, b) => t[b] - t[a]); ks.slice(300).forEach((k) => delete t[k]); store.set(STILLS_KEY, t); }
  const waitFor = (el, ev, ms) => new Promise((ok, fail) => { const tm = setTimeout(() => fail(new Error(ev + ' timeout')), ms); el.addEventListener(ev, () => { clearTimeout(tm); ok(); }, { once: true }); });
  // Stills spread over the whole video, at most 768 px, as JPEG (base64 without the data: prefix).
  async function videoBlob(id) {
    const res = await fetch(apiBase() + '/items/' + id + '/video', { headers: { 'x-space-code': config.code } });
    return res.ok ? await res.blob() : null; // null: a photo, or an account the API can't read
  }
  // What is said in the video, recognised on this device (Whisper, open source; no account or key).
  // The model (about 80 MB) is downloaded once and then stays in the browser.
  let asrModel = null;
  async function speechToText(blob) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !window.OfflineAudioContext) return null;
    const ac = new AC();
    let buf;
    try { buf = await ac.decodeAudioData(await blob.arrayBuffer()); } catch { return null; } finally { ac.close && ac.close(); }
    if (!buf || buf.duration < 1) return null;
    const secs = Math.min(buf.duration, 600);
    const off = new OfflineAudioContext(1, Math.ceil(secs * 16000), 16000);
    const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
    const audio = (await off.startRendering()).getChannelData(0);
    let peak = 0; for (let j = 0; j < audio.length; j += 97) peak = Math.max(peak, Math.abs(audio[j]));
    if (peak < 0.01) return null; // silent
    if (!asrModel) {
      const T = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1');
      T.env.allowLocalModels = false;
      asrModel = await T.pipeline('automatic-speech-recognition', 'onnx-community/whisper-base', { dtype: 'q8' });
    }
    const out = await asrModel(audio, { chunk_length_s: 30, stride_length_s: 5 });
    const text = String((out && out.text) || '').trim();
    return text.length > 3 ? text.slice(0, 20000) : null;
  }
  async function videoStills(blob, max = 16) {
    const url = URL.createObjectURL(blob);
    const v = h('video', { class: 'stills-video', muted: true, playsinline: true, preload: 'auto' });
    v.muted = true; v.src = url;
    document.body.append(v); // Safari on the iPhone decodes reliably only while the video is in the page
    try {
      await waitFor(v, 'loadeddata', 30000);
      const d = v.duration;
      if (!isFinite(d) || d <= 0 || !v.videoWidth) return null;
      const n = Math.max(4, Math.min(max, Math.round(d / 2.5)));
      const k = Math.min(1, 768 / Math.max(v.videoWidth, v.videoHeight));
      const c = document.createElement('canvas'); c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
      const ctx = c.getContext('2d');
      const out = [];
      for (let j = 0; j < n; j++) {
        v.currentTime = Math.min(d - 0.05, (j + 0.5) * d / n);
        await waitFor(v, 'seeked', 8000);
        ctx.drawImage(v, 0, 0, c.width, c.height);
        out.push(c.toDataURL('image/jpeg', 0.72).split(',')[1]);
      }
      return out;
    } finally { v.remove(); URL.revokeObjectURL(url); }
  }
  // Send the stills of one post; the server analyses it again with them (and with what is said in it).
  async function readVideo(i, quiet) {
    if (stillsBusy) return false;
    stillsBusy = true;
    try {
      markStills(i.id);
      const blob = await videoBlob(i.id);
      const frames = blob ? await videoStills(blob) : null;
      if (!frames || !frames.length) { if (!blob) api('POST', '/items/' + i.id + '/frames', { none: true }).catch(() => {}); if (!quiet) toast('No video to read for this post'); return false; }
      if (!quiet) toast(asrModel ? 'Listening to the video…' : 'Listening to the video… (the first time loads the speech model, about 80 MB)');
      const transcript = await speechToText(blob).catch((e) => { console.warn('speech', e); return null; });
      await api('POST', '/items/' + i.id + '/frames', { frames, transcript });
      if (!quiet) toast('Reading the video…');
      return true;
    } catch (e) { if (!quiet) toast('Couldn’t read the video: ' + e.message); return false; }
    finally { stillsBusy = false; }
  }
  // Saved posts are analysed right away on the server; if that didn't happen (busy, error), the app starts it once.
  const kicked = new Set();
  async function analyseWaiting() {
    const stuck = items.filter((i) => (i.status === 'waiting_ai' || i.status === 'needs_caption' || i.status === 'error') && !kicked.has(i.id)
      && Date.now() - Date.parse(i.created_at) < 14 * 86400000 && Date.now() - Date.parse(i.created_at) > 90000).slice(0, 3);
    if (!stuck.length) return false;
    for (const i of stuck) { kicked.add(i.id); await api('POST', '/items/' + i.id + '/reprocess', {}).catch(() => {}); }
    startPolling();
    return true;
  }
  // New Instagram posts get their video read once, quietly, while the app is open.
  async function readNewVideos() {
    if (!inApp() || stillsBusy || isDemo()) return;
    if (await analyseWaiting()) return;
    const tried = stillsTried();
    const next = items.find((i) => i.source === 'instagram' && i.ig_code && i.status === 'ready' && !(i.extra && i.extra.frames_at) && !tried[i.id]
      && Date.now() - Date.parse(i.created_at) < 14 * 86400000);
    if (!next) return;
    if (await readVideo(next, true)) { await new Promise((ok) => setTimeout(ok, 1500)); startPolling(); }
  }

  // Fresh picture/video links of a saved post: asked once, kept for an hour, and asked early when you touch a post.
  const MEDIA_KEY = 'library-media';
  const mediaMem = new Map(Object.entries(store.get(MEDIA_KEY, {})).filter(([, c]) => c && Date.now() - c.at < 3600000).map(([k, c]) => [k, { at: c.at, p: Promise.resolve(c.m) }]));
  function itemMediaOf(id) {
    const c = mediaMem.get(id);
    if (c && Date.now() - c.at < 3600000) return c.p;
    const p = api('GET', '/items/' + id + '/media');
    mediaMem.set(id, { at: Date.now(), p });
    p.then((m) => {
      const all = store.get(MEDIA_KEY, {});
      all[id] = { at: Date.now(), m };
      const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
      keys.slice(80).forEach((k) => delete all[k]);
      store.set(MEDIA_KEY, all);
    }, () => mediaMem.delete(id));
    return p;
  }
  const prefetchMedia = (e) => {
    const a = e.target.closest && e.target.closest('[data-item], a[href^="#/item/"]');
    if (!a || !config || isDemo()) return;
    const id = a.dataset.item || decodeURIComponent(a.getAttribute('href').slice(7));
    const it = items.find((x) => x.id === id);
    if (it && it.source === 'instagram') itemMediaOf(id).catch(() => {});
  };
  document.addEventListener('pointerdown', prefetchMedia, { passive: true });
  document.addEventListener('mouseover', prefetchMedia, { passive: true });

  // quiet: fetch the newest data but leave the page as it is (coming back to the app must not rebuild what you were looking at).
  async function refresh(quiet) {
    if (!config) return;
    try {
      // All three at once (they used to wait for each other).
      const [data, t, ev] = await Promise.all([api('GET', '/library'), api('GET', '/taste').catch(() => null), api('GET', '/events').catch(() => null)]);
      folders = data.folders; items = data.items; asks = data.asks || []; aiMode = data.ai || aiMode; space = data.space || space;
      if (t) {
        taste = t;
        // The order you arranged on this device wins; if the server lost it, send it again.
        if (Array.isArray(t.feeds)) {
          const mine = store.get(FEED_ORDER_KEY, null);
          const fixed = applyFeedOrder(t.feeds);
          const own = (fs) => fs.filter((f) => f.topic !== 'Events').map(feedKey).join('|');
          if (mine && own(fixed) !== own(t.feeds)) {
            taste = { ...t, feeds: fixed };
            api('PUT', '/feeds/order', { order: fixed.map(feedKey) }).catch(() => {});
          }
        }
      }
      if (ev) eventsData = ev;
      saveCache();
      // Don't rebuild an open post (it would jump back to the top); only refresh the list behind it.
      if (quiet) { /* shown with the next page you open */ }
      else if (document.body.classList.contains('nav-open')) { renderAfterNav = true; /* drawn when the menu closes (or with the page you pick) */ }
      else if (route().kind === 'item' && document.querySelector('.sheet')) renderMain({ kind: 'home' });
      else render();
      schedulePoll();
      setTimeout(() => readNewVideos().catch(() => {}), 2000);
    } catch (e) {
      if (!quiet) toast(e.message === 'Failed to fetch' ? 'Offline – showing saved copy' : e.message);
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    const busy = items.some(isBusy);
    if (busy && Date.now() < pollUntil) pollTimer = setTimeout(refresh, 3000);
  }
  function isBusy(i) { return ['pending', 'gathering', 'processing'].includes(i.status); }
  const isNew = (i) => i.status === 'waiting_ai';
  const inApp = () => aiMode === 'claude-api';

  /* Claude app: the analysis and questions run there (your claude.ai plan, no API costs). */
  function claudeLink(prompt) { return 'https://claude.ai/new?q=' + encodeURIComponent(prompt); }
  const ASK_ANALYSE = 'Werte die neuen Einträge in unserer Library aus: sortiere sie in die passenden Ordner, bereite Rezepte auf und mach die Küchenchef-Auswertung.';
  function askClaudeBtn(label, prompt, cls) {
    return h('a', { class: 'btn ' + (cls || ''), href: claudeLink(prompt), target: '_blank', rel: 'noopener' }, label);
  }

  function startPolling() { pollUntil = Date.now() + 3 * 60 * 1000; schedulePoll(); }

  /* ================================================================ *
   * Tiny DOM helpers
   * ================================================================ */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'html') el.innerHTML = v; // only used with static icon markup
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    kids.flat(Infinity).forEach((c) => { if (c == null || c === false) return; el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c); });
    return el;
  }
  const ICON = {
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
    more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    ask: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.2"/><path d="M12 16.5h.01"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  };
  const icon = (name) => h('span', { html: ICON[name], style: 'display:contents' });

  /* Line icons for topics, events and the menu – one consistent set instead of emojis. */
  const LINE = {
    overview: '<path d="M4 10.5 12 4l8 6.5"/><path d="M6 9v11h12V9"/><path d="M10 20v-5h4v5"/>',
    cook: '<path d="M4 11h16v3a6 6 0 0 1-6 6h-4a6 6 0 0 1-6-6z"/><path d="M2 11h20"/><path d="M9 7.5c0-1.2 1-1.6 1-2.8M14 7.5c0-1.2 1-1.6 1-2.8"/>',
    travel: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.6 2.6 3.8 5.6 3.8 9s-1.2 6.4-3.8 9c-2.6-2.6-3.8-5.6-3.8-9S9.4 5.6 12 3z"/>',
    events: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/><path d="M12 12.6l1 2 2.2.3-1.6 1.5.4 2.2-2-1.1-2 1.1.4-2.2-1.6-1.5 2.2-.3z"/>',
    ai: '<path d="M11 3.5l1.9 5.1L18 10.5l-5.1 1.9L11 17.5l-1.9-5.1L4 10.5l5.1-1.9z"/><path d="M18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
    home: '<path d="M5 11V8.5A2.5 2.5 0 0 1 7.5 6h9A2.5 2.5 0 0 1 19 8.5V11"/><path d="M3 13a2 2 0 0 1 4 0v1.5h10V13a2 2 0 0 1 4 0v5H3z"/><path d="M5.5 18v2M18.5 18v2"/>',
    sport: '<circle cx="6" cy="16.5" r="3.5"/><circle cx="18" cy="16.5" r="3.5"/><path d="M6 16.5 9.5 9h5.5l3 7.5M9.5 9l3 7.5H6M13.5 5.5H16l-1 3.5"/>',
    style: '<path d="M8.5 3.5 4 5.5 2.5 9.5l3 1.5 1-1V20.5h11V10l1 1 3-1.5L20 5.5l-4.5-2c0 1.8-1.6 3-3.5 3s-3.5-1.2-3.5-3z"/>',
    work: '<rect x="3" y="7" width="18" height="13" rx="2.5"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7M3 12.5h18"/>',
    culture: '<path d="M12 3.5c-4.7 0-8.5 3.6-8.5 8.2 0 4.6 3.7 8.3 8.3 8.3 1 0 1.5-.7 1.5-1.4 0-1-.9-1.4-.9-2.4 0-.9.7-1.6 1.6-1.6h2.1c2.6 0 4.4-1.9 4.4-4.3 0-3.9-3.8-6.8-8.5-6.8z"/><circle cx="7.8" cy="11.5" r=".9"/><circle cx="10.2" cy="7.6" r=".9"/><circle cx="14.8" cy="7.8" r=".9"/>',
    news: '<path d="M4 5h12.5v13.5A2.5 2.5 0 0 1 14 21H6.5A2.5 2.5 0 0 1 4 18.5z"/><path d="M16.5 9H20v9.5a2.5 2.5 0 0 1-2.5 2.5M7.5 9h5.5M7.5 13h5.5M7.5 17h3"/>',
    kids: '<circle cx="12" cy="12" r="8.5"/><path d="M8.7 14.2a4 4 0 0 0 6.6 0M9.2 9.7h.01M14.8 9.7h.01"/>',
    money: '<rect x="3" y="6" width="18" height="13.5" rx="2.5"/><path d="M3 10.5h18M15.5 15h2"/>',
    health: '<path d="M5.5 19C5.5 10 10.5 5 20 4.5 19.5 14 14.5 19 5.5 19z"/><path d="M5.5 19l7.5-7.5"/>',
    music: '<path d="M9 18V5.5l11-2V16"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
    film: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M7.5 4v16M16.5 4v16M3.5 9h4M3.5 15h4M16.5 9h4M16.5 15h4"/>',
    book: '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z"/><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3"/>',
    camera: '<path d="M4 8h3l1.8-2.5h6.4L17 8h3v11H4z"/><circle cx="12" cy="13.2" r="3.4"/>',
    drink: '<path d="M7 3.5h10l-1 6a4 4 0 0 1-8 0z"/><path d="M12 13.5V20M8.5 20.5h7"/>',
    car: '<path d="M5 16.5V12l2-5h10l2 5v4.5"/><path d="M3.5 16.5h17v-4.5h-17z"/><circle cx="7.5" cy="16.8" r="1.7"/><circle cx="16.5" cy="16.8" r="1.7"/>',
    mountain: '<path d="M2.5 19.5 9 8l3.5 6 2.5-4 6.5 9.5z"/><path d="M7 11.5l2 1.5 1.5-1"/>',
    folder: '<path d="M3.5 7A2 2 0 0 1 5.5 5h3.8l2 2.2h7.2a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
    heart: '<path d="M12 20s-7.5-4.6-7.5-10.2A4.2 4.2 0 0 1 12 7.3a4.2 4.2 0 0 1 7.5 2.5C19.5 15.4 12 20 12 20z"/>',
    star: '<path d="M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.7L12 16.8l-5.1 2.7 1-5.7-4.1-4 5.7-.8z"/>',
    // event kinds
    food: '<path d="M7 3v7.5M4.5 3v4.5a2.5 2.5 0 0 0 5 0V3M7 10.5V21"/><path d="M17.5 21V3c-2.2 1.2-3.5 4.2-3.5 8.5h3.5"/>',
    club: '<circle cx="12" cy="12.5" r="7.5"/><path d="M4.5 12.5h15M12 5c2 2 3 4.5 3 7.5s-1 5.5-3 7.5c-2-2-3-4.5-3-7.5S10 7 12 5M12 2v3"/>',
    party: '<path d="M4 20.5 8.5 7l8.5 8.5z"/><path d="M14 3.5c.5 1.5-.2 2.6-1.5 3M20.5 10c-1.5-.5-2.6.2-3 1.5M18 3.5v.01M20.5 6v.01M11 12.5l1.5 4"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6"/>',
    live: '<path d="M9 18V5.5l11-2V16"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
    market: '<path d="M4.5 8.5h15l-1.2 11.5H5.7z"/><path d="M8.5 11V7a3.5 3.5 0 0 1 7 0v4"/>',
    festival: '<path d="M3 20.5 12 4l9 16.5z"/><path d="M12 4v16.5M9 20.5l3-6 3 6"/>',
    pin: '<path d="M12 21s6.5-5.8 6.5-11.2a6.5 6.5 0 0 0-13 0C5.5 15.2 12 21 12 21z"/><circle cx="12" cy="9.8" r="2.4"/>',
    // small helpers
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    ticket: '<path d="M3.5 8.5V6.5h17v2a2.2 2.2 0 0 0 0 4.4v2.1h-17v-2.1a2.2 2.2 0 0 0 0-4.4z" transform="translate(0 1.5)"/><path d="M14.5 8v1.5M14.5 12v1.5M14.5 16v1"/>',
    repeat: '<path d="M17 3.5l3 3-3 3"/><path d="M4 11.5v-1a4 4 0 0 1 4-4h12M7 20.5l-3-3 3-3"/><path d="M20 12.5v1a4 4 0 0 1-4 4H4"/>',
    warn: '<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2h.01"/>',
    inbox: '<path d="M3.5 13.5h5l1.5 2.5h4l1.5-2.5h5"/><path d="M6 5h12l2.5 8.5V19h-17v-5.5z"/>',
    focus: '<circle cx="12" cy="12" r="8.5"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    feed: '<rect x="4" y="3.5" width="16" height="7.5" rx="2"/><rect x="4" y="13" width="16" height="7.5" rx="2"/>',
    close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    chevron: '<path d="M9.5 6l6 6-6 6"/>',
    list: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><path d="M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" stroke-width="2.6"/>',
    grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
    sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15"/>',
  };
  // Icons a topic can have (shown in the picker), with a label for screen readers.
  const TOPIC_ICONS = [['cook', 'Cooking'], ['travel', 'Travel'], ['events', 'Events'], ['ai', 'AI'], ['home', 'Home'], ['sport', 'Sport'], ['mountain', 'Outdoors'],
    ['style', 'Style'], ['work', 'Work'], ['culture', 'Culture'], ['music', 'Music'], ['film', 'Film'], ['book', 'Books'], ['camera', 'Photography'], ['news', 'News'],
    ['drink', 'Drinks'], ['food', 'Food'], ['car', 'Cars'], ['kids', 'Family'], ['money', 'Money'], ['health', 'Health'], ['heart', 'Favourites'], ['star', 'Special'], ['folder', 'Folder']];
  function line(key, cls) {
    return h('span', { class: 'li' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true',
      html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + (LINE[key] || LINE.folder) + '</svg>' });
  }

  let toastTimer;
  function toast(msg) {
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    const t = h('div', { class: 'toast', role: 'status', text: msg });
    document.body.appendChild(t);
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), 3200);
  }

  /* ================================================================ *
   * Routing (hash based so the back button works)
   * ================================================================ */
  function route() {
    const hash = location.hash.replace(/^#\/?/, '');
    const [kind, id] = hash.split('/');
    return { kind: kind || 'home', id: id ? decodeURIComponent(id) : null };
  }
  function go(hash) { location.hash = hash; }
  let keepQuery = false;
  let lastKind = route().kind;
  window.addEventListener('hashchange', () => {
    const kind = route().kind;
    if (!keepQuery && kind !== 'item' && lastKind !== 'item') query = '';
    if (kind !== 'item' && lastKind !== 'item') courseFilter = '';
    keepQuery = false; lastKind = kind;
    closeSheets(); render(); window.scrollTo(0, 0);
  });

  /* ================================================================ *
   * Main render
   * ================================================================ */
  const app = document.getElementById('app');
  let query = '';
  // One search field for three things: the library (filters as you type), the assistant and Instagram (on Enter).
  let searchMode = 'lib', searchDraft = '';

  function render() {
    if (!config) return renderSetup();
    const r = route();
    if (r.kind === 'item') { renderMain({ kind: 'home' }); return openItem(r.id); }
    renderMain(r);
  }

  /* ---------- topics and categories ----------
   * Top-level folders are topics, folders inside are their categories. Everything is reachable
   * from the side menu (a permanent sidebar on a computer, a drawer on the phone), top to bottom:
   * Overview, Events, the topics with their categories, What we like, Settings. */
  const ICON_GUESS = [
    [/^(events?|veranstaltungen)$/i, 'events'],
    [/cook|kitchen|cuisine|recipe|rezept|koch|küche|essen|backen|baking/i, 'cook'],
    [/\bfood\b/i, 'food'],
    [/travel|reise|places|trip|urlaub/i, 'travel'],
    [/\bai\b|\bki\b|tech|\bit\b|cod(e|ing)|develop|software|programm/i, 'ai'],
    [/home|interior|wohn|deko/i, 'home'],
    [/garden|garten|plant|pflanz|health|gesund/i, 'health'],
    [/hik|wander|mountain|berg|outdoor/i, 'mountain'],
    [/sport|fitness|training|cycl|bike|\brad|running/i, 'sport'],
    [/style|fashion|mode\b|groom/i, 'style'],
    [/work|business|job|career|arbeit|beruf/i, 'work'],
    [/music|musik/i, 'music'], [/film|movie|kino|serie/i, 'film'], [/book|bücher|lesen|read/i, 'book'],
    [/\bart\b|kunst|cultur|kultur/i, 'culture'],
    [/photo|foto/i, 'camera'], [/wine|wein|drink|cocktail|coffee|kaffee/i, 'drink'], [/\bcars?\b|auto/i, 'car'],
    [/news|nachricht/i, 'news'],
    [/kid|kinder|family|familie|baby/i, 'kids'],
    [/money|finanz|financ|invest/i, 'money'],
  ];
  // Older topics were saved with an emoji; they get the matching line icon.
  const FROM_EMOJI = { '🎉': 'events', '🍳': 'cook', '✈️': 'travel', '✈': 'travel', '🤖': 'ai', '🏡': 'home', '🏠': 'home', '🚴': 'sport', '👔': 'style', '💼': 'work',
    '🎨': 'culture', '📰': 'news', '🧸': 'kids', '💶': 'money', '🌿': 'health', '📁': 'folder', '🎵': 'music', '🎬': 'film', '📚': 'book', '📷': 'camera', '🍷': 'drink', '🍜': 'food' };
  function topicIcon(f) {
    if (f && f.icon && LINE[f.icon]) return f.icon;
    if (f && f.icon && FROM_EMOJI[f.icon]) return FROM_EMOJI[f.icon];
    const m = f && ICON_GUESS.find(([re]) => re.test(f.name));
    return m ? m[1] : 'folder';
  }
  function topOf(id) { return id ? pathOf(id)[0] || null : null; }
  const COURSE_ORDER = ['Frühstück', 'Vorspeise', 'Suppe', 'Zwischengang', 'Hauptgang', 'Beilage', 'Snack', 'Dessert', 'Getränk'];
  let courseFilter = ''; // recipes in a topic narrowed to one course; reset when you switch page
  const topics = () => childrenOf(null).filter((t) => !isEventsTopic(t));
  const unsorted = () => items.filter((i) => !i.folder_id);

  function centerActive(row) {
    requestAnimationFrame(() => {
      const on = row.querySelector('.on');
      if (on) row.scrollLeft = on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2;
    });
  }

  // List or tiles – lists show more at once, so they're the default. Remembered on this device.
  const VIEW_KEY = 'library.view';
  let view = store.get(VIEW_KEY, 'list') === 'grid' ? 'grid' : 'list';
  function viewToggle(rerender) {
    const b = (v, label) => h('button', { type: 'button', class: view === v ? 'on' : '', 'aria-pressed': view === v ? 'true' : 'false', 'aria-label': label, title: label,
      onclick: () => { if (view === v) return; view = v; store.set(VIEW_KEY, v); rerender(); } }, line(v));
    return h('div', { class: 'seg', role: 'group', 'aria-label': 'View' }, b('list', 'Show as list'), b('grid', 'Show as tiles'));
  }

  /* ---------- the side menu ---------- */
  const NAV_KEY = 'library.navOpen'; // which topics are unfolded
  const NAV_HIDE_KEY = 'library.navHidden'; // on a computer you can tuck the sidebar away
  const navUnfolded = new Set(store.get(NAV_KEY, []));
  const upcomingCount = () => { const t = todayStr(); return eventItems().filter((i) => i.event.starts && ['today', 'tomorrow', 'weekend', 'week'].includes(bucketOf(i.event, t))).length; };
  const eventsHref = () => { const t = childrenOf(null).find(isEventsTopic); return t ? '#/folder/' + t.id : '#/events'; };
  const wide = () => window.matchMedia('(min-width: 1000px)').matches;

  function sideNav(active, onPath) {
    const link = (href, key, label, on, count, cls) => h('a', { class: 'nav-item' + (on ? ' on' : '') + (cls ? ' ' + cls : ''), href, 'aria-current': on ? 'page' : null },
      key ? line(key) : h('span', { class: 'nav-dot', 'aria-hidden': 'true' }), h('span', { class: 'nav-label', text: label }),
      count ? h('span', { class: 'nav-count', text: count }) : null);

    const branch = (parent, depth) => {
      const ul = h('ul', { class: 'nav-sub' });
      childrenOf(parent.id).forEach((c) => ul.append(node(c, depth)));
      return ul;
    };
    const node = (f, depth) => {
      const kids = childrenOf(f.id);
      const open = kids.length && (navUnfolded.has(f.id) || onPath.has(f.id));
      const li = h('li', { class: 'nav-node' + (open ? ' open' : '') });
      const row = h('div', { class: 'nav-row', style: depth ? '--depth:' + depth : null },
        link('#/folder/' + f.id, depth ? null : topicIcon(f), f.name, active === f.id, countIn(f.id) || null, depth ? 'sub' : ''),
        kids.length ? h('button', { class: 'nav-fold', type: 'button', 'aria-expanded': open ? 'true' : 'false', 'aria-label': (open ? 'Fold ' : 'Unfold ') + f.name,
          onclick: (e) => {
            e.preventDefault();
            const nowOpen = !li.classList.contains('open');
            li.classList.toggle('open', nowOpen); e.currentTarget.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
            e.currentTarget.setAttribute('aria-label', (nowOpen ? 'Fold ' : 'Unfold ') + f.name);
            if (nowOpen) navUnfolded.add(f.id); else navUnfolded.delete(f.id);
            store.set(NAV_KEY, [...navUnfolded]);
          } }, line('chevron')) : h('span', { class: 'nav-fold-space', 'aria-hidden': 'true' }));
      li.append(row);
      if (kids.length) li.append(branch(f, depth + 1));
      return li;
    };

    const chrome = isIOS && store.get(IG_BROWSER_KEY, 'safari') === 'chrome';
    return h('nav', { class: 'side', id: 'side', 'aria-label': 'Library' },
      h('div', { class: 'side-head' }, h('strong', { text: libTitle() }),
        h('button', { class: 'icon-btn ghost', type: 'button', 'aria-label': wide() ? 'Hide menu' : 'Close menu', title: wide() ? 'Hide menu' : 'Close menu', onclick: toggleNav }, line(wide() ? 'sidebar' : 'close'))),
      h('div', { class: 'nav-group' },
        link('#/', 'overview', 'Overview', active === 'home'),
        link('#/map', 'pin', 'Map', active === 'map'),
        link('#/feeds', 'feed', 'Feeds', active === 'feeds', ((taste && taste.feeds) || []).length || null)),
      h('div', { class: 'nav-title' }, h('span', { text: 'Topics' }),
        h('button', { class: 'nav-add', type: 'button', 'aria-label': 'New topic', title: 'New topic', onclick: () => createFolder(null) }, icon('plus'))),
      h('ul', { class: 'nav-tree' }, topics().map((t) => node(t, 0))),
      h('div', { class: 'nav-group nav-foot' },
        link('#/taste', 'heart', 'What we like', active === 'taste'),
        h('a', { class: 'nav-item', href: igHref('https://www.instagram.com/'), target: '_blank', rel: 'noopener' }, line('focus'),
          h('span', { class: 'nav-label', text: chrome ? 'Instagram' : 'Instagram Focus' })),
        h('button', { class: 'nav-item', type: 'button', onclick: () => { closeNav(); openSettings(); } }, h('span', { class: 'li', html: ICON.gear, 'aria-hidden': 'true' }), h('span', { class: 'nav-label', text: 'Settings' }))));
  }
  let renderAfterNav = false;
  function closeNav() {
    const was = document.body.classList.contains('nav-open');
    document.body.classList.remove('nav-open');
    if (was && renderAfterNav) { renderAfterNav = false; setTimeout(() => { if (!document.body.classList.contains('nav-open')) render(); }, 0); }
  }
  function toggleNav() {
    if (wide()) {
      const hidden = !document.body.classList.contains('nav-hidden');
      document.body.classList.toggle('nav-hidden', hidden); store.set(NAV_HIDE_KEY, hidden);
    } else {
      const open = document.body.classList.toggle('nav-open');
      // Videos behind the menu stop (several playing under the sliding menu could turn the screen white).
      if (open) autoVids.forEach((v) => { if (!v.paused) v.pause(); });
    }
  }
  document.body.classList.toggle('nav-hidden', !!store.get(NAV_HIDE_KEY, false));

  function renderMain(r) {
    app.textContent = '';
    renderAfterNav = false; // this draw already uses the newest data
    closeNav();
    const folder = r.kind === 'folder' && r.id ? byId().get(r.id) : null;
    const isInbox = r.kind === 'inbox';
    const isWaiting = r.kind === 'waiting';
    const isTaste = r.kind === 'taste';
    const isPlaces = r.kind === 'places';
    const isFeeds = r.kind === 'feeds';
    const isMap = r.kind === 'map';
    const top = folder ? topOf(folder.id) : isPlaces ? travelTopic() : null;
    const isEvents = r.kind === 'events' || isEventsTopic(top);
    const title = isMap ? 'Map' : isEvents ? 'Events' : isPlaces ? 'Places' : isFeeds ? 'Feeds' : top ? top.name : isInbox ? 'No topic yet' : isWaiting ? 'Not analysed yet' : isTaste ? 'What we like' : libTitle();
    const titleIcon = isMap ? 'pin' : isFeeds ? 'feed' : isEvents ? 'events' : top ? topicIcon(top) : isTaste ? 'heart' : isInbox || isWaiting ? 'inbox' : null;
    const libHint = isPlaces ? 'Search places…' : top && !isEvents ? 'Search in ' + top.name + '…' : 'Search your library…';
    if (searchMode === 'ask' && !inApp()) searchMode = 'lib';
    const modes = [['lib', 'Library'], inApp() ? ['ask', 'Ask AI'] : null, ['ig', 'Instagram']].filter(Boolean);
    const hints = { lib: libHint, ask: 'Ask anything… e.g. “What can we cook with carrots?”', ig: 'Search Instagram: words, #hashtag or @account' };
    const searchInput = h('input', { type: 'search', value: searchMode === 'lib' ? query : searchDraft, enterkeyhint: searchMode === 'lib' ? 'search' : searchMode === 'ask' ? 'send' : 'go', autocomplete: 'off' });
    const modeBtns = modes.map(([m, label]) => h('button', { type: 'button', class: 'sm-' + m, 'data-mode': m, text: label, onclick: () => setMode(m) }));
    const setLook = () => {
      searchInput.placeholder = hints[searchMode]; searchInput.setAttribute('aria-label', hints[searchMode]);
      searchInput.enterKeyHint = searchMode === 'lib' ? 'search' : searchMode === 'ask' ? 'send' : 'go';
      searchInput.autocapitalize = searchMode === 'ig' ? 'off' : 'sentences';
      modeBtns.forEach((b) => { const on = b.dataset.mode === searchMode; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      searchForm.dataset.mode = searchMode;
    };
    function setMode(m) {
      const v = searchInput.value;
      searchMode = m;
      if (m === 'lib') { query = v; searchDraft = ''; } else { searchDraft = v; if (query) { query = ''; } }
      setLook(); renderList(); searchInput.focus();
    }
    searchInput.addEventListener('input', () => { if (searchMode === 'lib') { query = searchInput.value; renderList(); } else searchDraft = searchInput.value; });
    const searchForm = h('form', { class: 'search', role: 'search', onsubmit: (e) => {
      e.preventDefault();
      const v = searchInput.value.trim();
      if (searchMode === 'lib') return searchInput.blur();
      if (!v.replace(/^[#@]/, '').trim()) return searchInput.focus();
      if (searchMode === 'ask') { openAsk(v); searchDraft = ''; searchInput.value = ''; return; }
      const a = h('a', { href: igFind(v), target: '_blank', rel: 'noopener' }); document.body.append(a); a.click(); a.remove(); searchInput.blur();
    } }, h('div', { class: 'search-field' }, icon('search'), searchInput), h('div', { class: 'search-modes', role: 'group', 'aria-label': 'Search in' }, modeBtns));
    setLook();

    const header = h('header', { class: 'topbar' },
      h('div', { class: 'topbar-row' },
        h('button', { class: 'icon-btn menu-btn', type: 'button', 'aria-label': 'Menu', 'aria-controls': 'side', onclick: toggleNav }, line('menu')),
        h('h1', null, titleIcon ? line(titleIcon, 'h-ico') : null, h('span', { text: title })),
        folder && !isEventsTopic(folder) ? h('button', { class: 'icon-btn', 'aria-label': 'Options for ' + folder.name, onclick: () => folderMenu(folder) }, icon('more')) : null,
        inApp() ? h('button', { class: 'icon-btn', 'aria-label': 'Ask the assistant', onclick: () => openAsk() }, icon('ask')) : null,
        h('button', { class: 'icon-btn', 'aria-label': 'Settings', onclick: openSettings }, icon('gear'))),
      isFeeds || isMap ? null : searchForm);

    const onPath = new Set(folder ? pathOf(folder.id).map((f) => f.id) : isPlaces && top ? [top.id] : []);
    const active = isMap ? 'map' : isFeeds ? 'feeds' : isEvents ? 'events' : isTaste ? 'taste' : isInbox ? 'inbox' : folder ? folder.id : isPlaces && top ? top.id : 'home';
    const list = h('main', { id: 'list' });
    app.append(h('div', { class: 'shell' },
      sideNav(active, onPath),
      h('div', { class: 'scrim', onclick: closeNav }),
      h('div', { class: 'content' }, header, list)),
      ...(isFeeds || isMap ? [] : [h('button', { class: 'fab', 'aria-label': 'Save a link', onclick: () => openAdd(folder && !isEvents ? folder.id : isPlaces && top ? top.id : null) }, icon('plus'))]));

    function renderList() {
      list.textContent = '';
      if (isPlaces) return renderPlaces(list, r.id);
      if (isMap) { try { return renderMap(list, r.id); } catch (e) { console.error(e); list.append(h('div', { class: 'empty' }, h('strong', { text: 'The map couldn’t start' }), String(e && e.message || e))); return; } }
      if (isFeeds) return r.id ? renderFeedRead(list, r.id) : renderFeeds(list);
      if (query.trim()) return renderSearch(list, query.trim(), isEvents ? null : top, renderList);
      if (isInbox) return renderUnsorted(list, renderList);
      if (isWaiting) return renderWaiting(list, renderList);
      if (isTaste) return renderTaste(list);
      if (isEvents) return renderEvents(list, folder, renderList);
      if (folder) return renderTopic(list, folder, renderList);
      renderHome(list, renderList);
    }
    renderList();
  }

  function folderTile(f) {
    const n = countIn(f.id);
    const top = topOf(f.id);
    return h('button', { class: 'folder', onclick: () => go('#/folder/' + f.id) },
      h('span', { class: 'ico' }, line(topicIcon(top))),
      h('span', { style: 'min-width:0' }, h('div', { class: 'name', text: f.name }),
        h('div', { class: 'count', text: (f.parent_id ? pathLabel(f.parent_id) + ' · ' : '') + n + (n === 1 ? ' item' : ' items') })));
  }

  // Search Instagram from here: words, #hashtag or @account. The results open on Instagram, where Focus keeps the feed away.
  function igFind(q) {
    q = q.trim();
    const path = q[0] === '#' ? 'explore/tags/' + encodeURIComponent(q.slice(1).replace(/\s+/g, '')) + '/'
      : q[0] === '@' ? encodeURIComponent(q.slice(1).trim()) + '/' : 'explore/search/keyword/?q=' + encodeURIComponent(q);
    return igHref('https://www.instagram.com/' + path);
  }
  function instagramSearch() {
    const input = h('input', { type: 'search', placeholder: 'Search Instagram…', 'aria-label': 'Search Instagram', title: 'Words, #hashtag or @account', enterkeyhint: 'search', autocapitalize: 'off', autocomplete: 'off' });
    return h('form', { class: 'ig-search', role: 'search', onsubmit: (e) => {
      e.preventDefault();
      if (!input.value.replace(/^\s*[#@]/, '').trim()) return input.focus();
      const a = h('a', { href: igFind(input.value), target: '_blank', rel: 'noopener' });
      document.body.append(a); a.click(); a.remove(); input.blur();
    } }, line('focus'), input, h('button', { type: 'submit', text: 'Search' }));
  }

  // A topic on the overview, as a compact row: icon, name, its categories, how much is in it.
  function topicRow(t) {
    const subs = childrenOf(t.id);
    const n = countIn(t.id);
    return h('button', { class: 'topic', onclick: () => go('#/folder/' + t.id) },
      h('span', { class: 'ico' }, line(topicIcon(t))),
      h('span', { class: 'topic-meta' },
        h('span', { class: 'name', text: t.name }),
        h('span', { class: 'count', text: subs.length ? subs.map((s) => s.name).join(' · ') : n ? '' : 'Empty so far' })),
      h('span', { class: 'n', text: n || '' }),
      line('chevron', 'go'));
  }

  function renderHome(list, rerender) {
    const loose = unsorted();
    if (isDemo()) list.append(h('div', { class: 'demo-banner' }, h('span', { text: 'Demo with sample posts' }), h('button', { class: 'linkish', text: 'Leave', onclick: leaveDemo })));
    const fresh = items.filter(isNew).length;
    if (fresh) list.append(h('div', { class: 'panel claude' },
      h('p', { style: 'margin:0 0 10px' }, h('a', { href: '#/waiting', class: 'waiting-link' }, h('strong', { text: fresh + (fresh === 1 ? ' post isn’t' : ' posts aren’t') + ' analysed yet' }), ' – show them ›'), h('br'),
        inApp() ? 'The assistant sorts them, writes up recipes and adds the chef’s notes.' : 'Claude sorts them, writes up recipes and adds the chef’s notes – via the Claude app.'),
      inApp() ? analyseAllBtn() : askClaudeBtn('Analyse in Claude', ASK_ANALYSE)));
    else if (loose.length) list.append(h('a', { class: 'loose', href: '#/inbox' }, line('inbox'),
      h('span', { text: loose.length + (loose.length === 1 ? ' post has' : ' posts have') + ' no topic yet' }), line('chevron', 'go')));


    list.append(h('div', { class: 'section-title' }, h('span', { text: 'Topics' }), h('button', { class: 'link-btn', text: '+ New topic', onclick: () => createFolder(null) })));
    list.append(h('div', { class: 'topics' }, topics().map(topicRow)));

    list.append(tasteStrip());
    list.append(h('div', { class: 'section-title' }, h('span', { text: 'Recently saved' }), items.length ? viewToggle(rerender) : null));
    if (!items.length) {
      list.append(h('div', { class: 'empty' }, h('strong', { text: 'Nothing saved yet' }),
        'Tap + to save an Instagram post or any recipe link, or use the “Save to our library” shortcut from the Share menu.'));
    } else renderItems(list, items.slice(0, view === 'list' ? 10 : 12), '', true);
  }

  // Posts still waiting for the analysis – opened from the notice on the overview.
  function renderWaiting(list, rerender) {
    const waiting = items.filter(isNew);
    list.append(h('p', { class: 'hint', style: 'margin:4px 0 12px', text: waiting.length ? 'Open a post to analyse it alone, or analyse all of them at once.' : 'Everything is analysed.' }));
    if (waiting.length) list.append(h('div', { style: 'margin-bottom:12px' }, inApp() ? analyseAllBtn() : askClaudeBtn('Analyse in Claude', ASK_ANALYSE)));
    list.append(h('div', { class: 'section-title' }, h('span', { text: waiting.length + (waiting.length === 1 ? ' post' : ' posts') }), waiting.length ? viewToggle(rerender) : null));
    renderItems(list, waiting, 'Nothing waiting.', false);
  }

  // Posts the AI hasn't put anywhere yet – reachable from the overview, not a tab of its own.
  function renderUnsorted(list, rerender) {
    const loose = unsorted();
    list.append(h('p', { class: 'hint', style: 'margin:4px 0 12px', text: 'Open a post and choose “Move” to put it into a topic – or let the assistant sort them.' }));
    if (loose.length && items.some(isNew)) list.append(h('div', { style: 'margin-bottom:12px' }, inApp() ? analyseAllBtn() : askClaudeBtn('Sort in Claude', ASK_ANALYSE)));
    list.append(h('div', { class: 'section-title' }, h('span', { text: loose.length + (loose.length === 1 ? ' post' : ' posts') }), loose.length ? viewToggle(rerender) : null));
    renderItems(list, loose, 'Everything has a topic.', false);
  }

  function subChip(label, on, onclick, count) {
    return h('button', { class: 'subchip' + (on ? ' on' : '') + (count === 0 ? ' quiet' : ''), type: 'button', 'aria-pressed': on ? 'true' : 'false', onclick },
      label, count ? h('span', { class: 'n', text: count }) : null);
  }

  function renderTopic(list, folder, rerender) {
    const path = pathOf(folder.id); // [topic, …, this folder]
    if (path.length > 1) list.append(h('nav', { class: 'crumbs', 'aria-label': 'You are here' },
      path.slice(0, -1).map((f) => [h('a', { href: '#/folder/' + f.id, text: f.name }), h('span', { 'aria-hidden': 'true', text: ' › ' })]), h('strong', { text: folder.name })));
    // One row of category chips per level, so you always see where you are and what's next to it.
    path.forEach((parent, lvl) => {
      const kids = childrenOf(parent.id);
      const next = path[lvl + 1];
      if (!kids.length && lvl > 0) return;
      const row = h('div', { class: 'subnav' + (lvl ? ' deeper' : ''), role: 'navigation', 'aria-label': lvl ? 'Categories in ' + parent.name : 'Categories' },
        kids.length ? subChip(lvl ? 'All ' + parent.name : 'All', !next, () => go('#/folder/' + parent.id)) : null,
        kids.map((k) => subChip(k.name, next && next.id === k.id, () => go('#/folder/' + k.id), countIn(k.id))),
        h('button', { class: 'subchip add', type: 'button', onclick: () => createFolder(parent.id) }, kids.length ? '+ New category' : '+ Add a category'));
      list.append(row); centerActive(row);
    });

    if (path.length === 1 && topicIcon(folder) === 'travel') {
      const n = allPlaces().length;
      if (n) list.append(h('a', { class: 'loose places-link', href: '#/places' }, line('travel'),
        h('span', { text: 'All ' + n + ' places by country' }), line('chevron', 'go')));
    }

    const ids = descendantIds(folder.id);
    let scope = items.filter((i) => i.folder_id && ids.has(i.folder_id));

    // Recipes: narrow by course (starter, main, dessert…), whichever folder they sit in.
    const courses = {};
    scope.forEach((i) => { const c = i.chef && i.chef.course; if (c) courses[c] = (courses[c] || 0) + 1; });
    const names = Object.keys(courses).sort((a, b) => (COURSE_ORDER.indexOf(a) + 1 || 99) - (COURSE_ORDER.indexOf(b) + 1 || 99));
    if (courseFilter && !courses[courseFilter]) courseFilter = '';
    if (names.length >= 2) {
      const row = h('div', { class: 'facets', role: 'group', 'aria-label': 'Course' },
        h('span', { class: 'facet-label', text: 'Course' }),
        subChip('Any', !courseFilter, () => { courseFilter = ''; rerender(); }),
        names.map((c) => subChip(c, courseFilter === c, () => { courseFilter = courseFilter === c ? '' : c; rerender(); }, courses[c])));
      list.append(row); centerActive(row);
    }
    if (courseFilter) scope = scope.filter((i) => i.chef && i.chef.course === courseFilter);

    if (!scope.length) {
      list.append(h('div', { class: 'empty' }, h('strong', { text: courseFilter ? 'No ' + courseFilter + ' here yet' : 'Nothing in ' + folder.name + ' yet' }),
        courseFilter ? '' : 'Tap + to save something here, or let the AI sort new posts in.'));
      return;
    }
    list.append(h('div', { class: 'toolbar' }, h('span', { class: 'hint', style: 'margin:0', text: scope.length + (scope.length === 1 ? ' saved' : ' saved') }), viewToggle(rerender)));
    const kids = childrenOf(folder.id);
    if (!kids.length) return renderItems(list, scope, '');
    // With categories inside: one group per category, then what isn't in one yet.
    kids.forEach((k) => {
      const kIds = descendantIds(k.id);
      const its = scope.filter((i) => kIds.has(i.folder_id));
      if (its.length) renderShelf(list, its, k.name, () => go('#/folder/' + k.id));
    });
    const direct = scope.filter((i) => i.folder_id === folder.id);
    if (direct.length) renderShelf(list, direct, 'Not in a category yet');
  }

  /* ---------- Places by country ----------
   * Every place from every post (a hiking post abroad included), grouped by country, then city. */
  function travelTopic() { return topics().find((t) => topicIcon(t) === 'travel') || null; }
  const COUNTRY_ALIAS = { 'österreich': 'Austria', 'wien': 'Austria', 'vienna': 'Austria', 'deutschland': 'Germany', 'schweiz': 'Switzerland',
    'italien': 'Italy', 'spanien': 'Spain', 'frankreich': 'France', 'brasilien': 'Brazil', 'mexiko': 'Mexico', 'argentinien': 'Argentina',
    'südkorea': 'South Korea', 'korea': 'South Korea', 'kambodscha': 'Cambodia', 'kirgistan': 'Kyrgyzstan', 'griechenland': 'Greece',
    'ägypten': 'Egypt', 'kroatien': 'Croatia', 'niederlande': 'Netherlands', 'vereinigte staaten': 'USA', 'united states': 'USA', 'us': 'USA',
    'vereinigtes königreich': 'United Kingdom', 'uk': 'United Kingdom', 'england': 'United Kingdom', 'schottland': 'United Kingdom', 'scotland': 'United Kingdom',
    'georgien': 'Georgia', 'türkei': 'Turkey', 'tschechien': 'Czechia', 'slowenien': 'Slovenia', 'ungarn': 'Hungary', 'polen': 'Poland', 'dänemark': 'Denmark',
    'schweden': 'Sweden', 'norwegen': 'Norway', 'marokko': 'Morocco', 'indonesien': 'Indonesia', 'kolumbien': 'Colombia' };
  const CITY_COUNTRY = { 'wien': 'Austria', 'vienna': 'Austria', 'buenos aires': 'Argentina', 'paris': 'France', 'tokio': 'Japan', 'tokyo': 'Japan', 'kyoto': 'Japan',
    'osaka': 'Japan', 'rio de janeiro': 'Brazil', 'são paulo': 'Brazil', 'mexico city': 'Mexico', 'mexiko-stadt': 'Mexico', 'cdmx': 'Mexico', 'madrid': 'Spain',
    'barcelona': 'Spain', 'berlin': 'Germany', 'münchen': 'Germany', 'london': 'United Kingdom', 'new york': 'USA', 'rom': 'Italy', 'rome': 'Italy', 'mailand': 'Italy',
    'milan': 'Italy', 'lissabon': 'Portugal', 'lisbon': 'Portugal', 'porto': 'Portugal', 'seoul': 'South Korea', 'tiflis': 'Georgia', 'tbilisi': 'Georgia' };
  function countryName(c) { if (!c) return null; const t = String(c).trim(); return COUNTRY_ALIAS[t.toLowerCase()] || t; }
  function placeCountry(p, i) {
    if (p.country) return countryName(p.country);
    const byCity = p.city && CITY_COUNTRY[String(p.city).trim().toLowerCase()];
    if (byCity) return byCity;
    // A post filed under Travel › <Country> tells us where it is.
    const path = i.folder_id ? pathOf(i.folder_id) : [];
    if (path.length > 1 && topicIcon(path[0]) === 'travel') return countryName(path[1].name);
    return null;
  }
  function allPlaces() {
    const seen = new Map();
    items.forEach((i) => (i.places || []).forEach((p) => {
      if (!p || !p.name) return;
      const country = placeCountry(p, i) || 'Somewhere else';
      const key = [p.name, p.city || '', country].join('|').toLowerCase();
      const had = seen.get(key);
      if (had) { if (!had.from.some((x) => x.id === i.id)) had.from.push(i); if (!had.note && p.note) had.note = p.note; return; }
      seen.set(key, { ...p, country, from: [i] });
    }));
    return [...seen.values()];
  }
  function renderPlaces(list, only) {
    const q = query.trim().toLowerCase();
    const all = allPlaces().filter((p) => !q || [p.name, p.city, p.area, p.kind, p.note, p.country].join(' ').toLowerCase().includes(q));
    const byCountry = new Map();
    all.forEach((p) => { if (!byCountry.has(p.country)) byCountry.set(p.country, []); byCountry.get(p.country).push(p); });
    const countries = [...byCountry.keys()].sort((a, b) => (a === 'Somewhere else') - (b === 'Somewhere else') || a.localeCompare(b));
    if (only && !byCountry.has(only)) only = null;
    const row = h('div', { class: 'subnav', role: 'navigation', 'aria-label': 'Countries' },
      subChip('All', !only, () => go('#/places')),
      countries.map((c) => subChip(c, only === c, () => go('#/places/' + encodeURIComponent(c)), byCountry.get(c).length)));
    list.append(row); centerActive(row);
    if (!all.length) {
      list.append(h('div', { class: 'empty' }, h('strong', { text: q ? 'No place matches' : 'No places yet' }),
        q ? '' : 'Places appear here once posts with restaurants, bars, shops or sights are analysed.'));
      return;
    }
    (only ? [only] : countries).forEach((c) => {
      const ps = byCountry.get(c);
      list.append(h('div', { class: 'section-title shelf-title' }, h('span', null, c, h('span', { class: 'n', text: ' · ' + ps.length }))));
      const byCity = new Map();
      ps.forEach((p) => { const k = p.city || ''; if (!byCity.has(k)) byCity.set(k, []); byCity.get(k).push(p); });
      const cities = [...byCity.keys()].sort((a, b) => (a === '') - (b === '') || byCity.get(b).length - byCity.get(a).length || a.localeCompare(b));
      const panel = h('div', { class: 'panel place-panel' });
      cities.forEach((city) => {
        if (cities.length > 1 || city) panel.append(h('div', { class: 'group-name', text: city || 'Other places' }));
        panel.append(h('ul', { class: 'places' }, byCity.get(city).sort((a, b) => a.name.localeCompare(b.name)).map((p) => {
          const mq = [p.name, p.area, p.city, p.country !== 'Somewhere else' ? p.country : ''].filter(Boolean).join(', ');
          return h('li', null,
            h('div', { class: 'pname' }, h('a', { href: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(mq), target: '_blank', rel: 'noopener', text: p.name })),
            h('div', { class: 'pmeta', text: [p.kind, p.area].filter(Boolean).join(' · ') }),
            p.note ? h('div', { text: p.note, style: 'font-size:14px;margin-top:2px' }) : null,
            h('div', { class: 'pfrom' }, 'From ', p.from.map((i, n) => [n ? ', ' : '', h('a', { href: '#/item/' + i.id, text: i.title || 'a saved post' })])));
        })));
      });
      list.append(panel);
    });
  }

  // A group of posts under a heading: a few rows (list view) or a swipeable row of tiles.
  function renderShelf(list, arr, title, seeAll) {
    const max = view === 'list' ? 5 : 15;
    if (title) list.append(h('div', { class: 'section-title shelf-title' },
      h('span', null, title, h('span', { class: 'n', text: ' · ' + arr.length })),
      seeAll && (view === 'grid' || arr.length > max) ? h('button', { class: 'link-btn', onclick: seeAll }, 'See all ›') : null));
    if (view === 'list') {
      const rows = h('div', { class: 'rows' });
      arr.slice(0, max).forEach((i) => rows.append(itemCard(i, !title)));
      if (seeAll && arr.length > max) rows.append(h('button', { class: 'rows-more', onclick: seeAll }, 'Show all ' + arr.length));
      list.append(rows);
      return;
    }
    const row = h('div', { class: 'shelf' });
    arr.slice(0, max).forEach((i) => row.append(itemCard(i, !title)));
    if (seeAll && arr.length > max) row.append(h('button', { class: 'card more', onclick: seeAll }, 'See all ' + arr.length));
    list.append(row);
  }

  /* ================================================================ *
   * Events: what's on – saved events by date and a live search when you ask for one
   * ================================================================ */
  const KIND = { club: ['club', 'Club'], party: ['party', 'Party'], concert: ['mic', 'Concert'], live_music: ['live', 'Live music'], food: ['food', 'Food pop-up'],
    market: ['market', 'Market'], festival: ['festival', 'Festival'], culture: ['culture', 'Culture'], other: ['pin', 'Event'] };
  const evKind = (e) => KIND[e && e.kind] || KIND.other;
  const KIND_FILTERS = [['food', 'Food', ['food']], ['clubs', 'Clubs & parties', ['club', 'party']], ['music', 'Concerts & live', ['concert', 'live_music', 'festival']],
    ['market', 'Markets', ['market']], ['culture', 'Culture', ['culture', 'other']]];
  const SEARCH_KINDS = [['food', 'Food pop-ups', 'Food-Pop-ups, Supper Clubs und besondere Essens-Events'], ['clubs', 'Clubs', 'Clubnächte und Partys'],
    ['concerts', 'Concerts', 'Konzerte'], ['live', 'Live music', 'Live-Musik in Bars und kleinen Locations'], ['listening', 'Listening bars & vinyl', 'Listening Bars und Hi-Fi-Bars, Vinyl-DJ-Abende (nur Platten), Album-Listening-Sessions und Events in Plattenläden'], ['markets', 'Markets', 'Märkte und Flohmärkte'], ['culture', 'Culture', 'Ausstellungen, Lesungen, Kino und Kultur']];
  let eventKind = '';
  const finder = { when: 'weekend', kinds: new Set(), text: '', busy: false, city: null, otherCity: false };
  function isEventsTopic(f) { return !!f && !f.parent_id && /^(events?|veranstaltungen)$/i.test(f.name); }
  const pad2 = (n) => String(n).padStart(2, '0');
  const dayStr = (d) => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  const todayStr = () => dayStr(new Date());
  function plusDays(day, n) { const d = new Date(day + 'T12:00:00'); d.setDate(d.getDate() + n); return dayStr(d); }
  const asDate = (v) => new Date(v.length === 10 ? v + 'T12:00:00' : v);
  const shortDate = (v) => asDate(v).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const timeOf = (v) => (v && v.length > 10 ? v.slice(11, 16) : '');
  function weekend(today) { // Friday to Sunday of this weekend, or today until Sunday when it's already the weekend
    const wd = asDate(today).getDay();
    if (wd === 5 || wd === 6) return [today, plusDays(today, 7 - wd)];
    if (wd === 0) return [today, today];
    return [plusDays(today, 5 - wd), plusDays(today, 7 - wd)];
  }
  function whenRange(key) {
    const t = todayStr();
    if (key === 'today') return [t, t];
    if (key === 'tomorrow') return [plusDays(t, 1), plusDays(t, 1)];
    if (key === 'week') return [t, plusDays(t, 6)];
    if (key === 'month') return [t, plusDays(t, 30)];
    if (key === 'next') { const wd = asDate(t).getDay(); const mon = plusDays(t, ((8 - wd) % 7) || 7); return [mon, plusDays(mon, 6)]; }
    return weekend(t);
  }
  const eventItems = () => items.filter((i) => i.event);
  const sameEvent = (a, b) => a && b && a.name === b.name && (a.starts || '') === (b.starts || '');
  const isSaved = (e) => items.some((i) => sameEvent(i.event, e));
  function bucketOf(e, today) {
    const day = e.starts ? e.starts.slice(0, 10) : null;
    if (!day) return 'nodate';
    const end = e.ends ? e.ends.slice(0, 10) : day;
    if (end < today) return 'past';
    if (day <= today) return 'today';
    if (day === plusDays(today, 1)) return 'tomorrow';
    const [wf, wt] = weekend(today);
    if (day >= wf && day <= wt) return 'weekend';
    if (day <= plusDays(today, 7)) return 'week';
    return 'later';
  }
  const BUCKETS = [['today', 'Today'], ['tomorrow', 'Tomorrow'], ['weekend', 'This weekend'], ['week', 'Next 7 days'], ['later', 'Later'], ['nodate', 'Date not known']];

  function dateBlock(e) {
    if (!e.starts) return h('div', { class: 'ev-date none', 'aria-hidden': 'true' }, line(evKind(e)[0]));
    const d = asDate(e.starts);
    return h('div', { class: 'ev-date' }, h('small', { text: d.toLocaleDateString('en-GB', { weekday: 'short' }) }), h('strong', { text: d.getDate() }), h('small', { text: d.toLocaleDateString('en-GB', { month: 'short' }) }));
  }
  function eventMeta(e) {
    return [evKind(e)[1], e.starts ? [shortDate(e.starts), timeOf(e.starts)].filter(Boolean).join(' · ') : e.date_text, e.venue, e.city].filter(Boolean).join(' · ');
  }
  // A saved event (opens the post) …
  function savedEventRow(i) {
    const e = i.event;
    return h('button', { class: 'ev', onclick: () => go('#/item/' + i.id) }, dateBlock(e),
      h('div', { class: 'ev-main' },
        h('div', { class: 'ev-name', text: e.name || i.title || 'Event' }),
        h('div', { class: 'ev-meta', text: eventMeta(e) }),
        e.recurring ? h('div', { class: 'ev-why' }, line('repeat', 'sm'), e.recurring) : null),
      line('chevron', 'go'));
  }
  // … and one the assistant found (keep it, or open its source).
  function foundEventRow(e) {
    const keep = h('button', { class: 'btn small' + (isSaved(e) ? ' secondary' : ''), text: isSaved(e) ? 'Kept' : 'Keep', disabled: isSaved(e), onclick: async () => {
      keep.disabled = true; keep.textContent = 'Saving…';
      try {
        const it = await api('POST', '/events/save', { event: e });
        if (!items.some((x) => x.id === it.id)) items.unshift(it);
        if (!folders.some((f) => f.id === it.folder_id)) await refresh(); else saveCache();
        toast('Kept in your Events');
        const y = window.scrollY; render(); window.scrollTo(0, y); // shows it under "Saved events" too
      } catch (err) { toast(err.message); keep.disabled = false; keep.textContent = 'Keep'; }
    } });
    return h('div', { class: 'ev found' }, dateBlock(e),
      h('div', { class: 'ev-main' },
        h('div', { class: 'ev-name', text: e.name }),
        h('div', { class: 'ev-meta', text: [eventMeta(e), e.price].filter(Boolean).join(' · ') }),
        e.summary ? h('div', { class: 'ev-why', text: e.summary }) : null,
        h('div', { class: 'row ev-actions' }, keep, e.url ? h('a', { class: 'btn small secondary', href: e.url, target: '_blank', rel: 'noopener' }, 'Details') : null)));
  }

  function findCard(f, title, onRefresh) {
    const box = h('div', { class: 'panel find' });
    const head = h('h3', null, h('span', { text: title }), onRefresh && f.status !== 'working' ? h('button', { class: 'link-btn', text: 'Refresh', onclick: onRefresh }) : null);
    box.append(head);
    const stale = f.status === 'working' && Date.now() - Date.parse(f.created_at) > 5 * 60000;
    if (f.status === 'working' && !stale) {
      box.append(h('div', { class: 'thinking' }, h('span', { class: 'spinner' }), 'Searching… this takes up to a minute.'));
      pollEvents();
    } else if (f.status === 'error' || stale) {
      box.append(h('div', { class: 'notice err', text: stale ? 'The search didn’t finish. Try again.' : f.error || 'The search failed.' }));
    } else if (!(f.events || []).length) {
      box.append(h('p', { class: 'hint', text: 'Nothing found for this time. Try a broader search or another day.' }));
    } else {
      const evs = f.events.slice().sort((a, b) => (a.starts || '9').localeCompare(b.starts || '9'));
      box.append(h('div', { class: 'ev-list' }, evs.map(foundEventRow)));
    }
    return box;
  }

  let eventsPoll = null;
  function pollEvents() {
    if (eventsPoll) return;
    eventsPoll = setTimeout(async () => {
      eventsPoll = null;
      const ev = await api('GET', '/events').catch(() => null);
      if (!ev) return;
      eventsData = ev; saveCache();
      if (route().kind === 'events' || isEventsTopic(topOf(route().id))) render();
    }, 6000);
  }

  function outsideLinks(q, city) {
    const text = (q + ' ' + city).trim();
    return h('div', { class: 'row', style: 'margin-top:10px' }, h('span', { class: 'hint', style: 'margin:0', text: 'Also look on' }),
      h('a', { class: 'btn small secondary', target: '_blank', rel: 'noopener', href: 'https://www.google.com/search?q=' + encodeURIComponent(text) }, 'Google'),
      h('a', { class: 'btn small secondary', target: '_blank', rel: 'noopener', href: igHref('https://www.instagram.com/explore/search/keyword/?q=' + encodeURIComponent(text)) }, 'Instagram'));
  }

  function eventFinder(prefs, rerender) {
    const ai = eventsData ? eventsData.ai : inApp();
    // Three plain pickers – what, where, when – instead of a wall of chips.
    const pick = (icon, label, value, options, onchange) => h('label', { class: 'pick' },
      h('span', { class: 'pick-ico', 'aria-hidden': 'true', text: icon }),
      h('span', { class: 'pick-label', text: label }),
      h('select', { onchange: (e) => onchange(e.target.value) }, options.map(([v, t]) => h('option', { value: v, text: t, selected: v === value }))));
    const cityNames = [...new Set([prefs.city || 'Wien', ...(prefs.cities || []).map((c) => c.name)].filter(Boolean))];
    if (finder.city == null) finder.city = prefs.city || 'Wien';
    const known = cityNames.some((n) => n.toLowerCase() === finder.city.toLowerCase());
    const city = h('input', { class: 'input city', value: finder.city, placeholder: 'Which city?', 'aria-label': 'City', enterkeyhint: 'search', hidden: known && !finder.otherCity });
    city.addEventListener('input', () => { finder.city = city.value; });
    const what = pick('✨', 'What', [...finder.kinds][0] || '', [['', 'Anything'], ...SEARCH_KINDS.map(([k, l]) => [k, l])], (v) => { finder.kinds = new Set(v ? [v] : []); });
    const where = pick('📍', 'Where', known && !finder.otherCity ? cityNames.find((n) => n.toLowerCase() === finder.city.toLowerCase()) : '*', [...cityNames.map((n) => [n, n]), ['*', 'Other city…']],
      (v) => { if (v === '*') { finder.otherCity = true; finder.city = ''; rerender(); setTimeout(() => { const i = document.querySelector('.finder input.city'); if (i) i.focus(); }, 0); } else { finder.otherCity = false; finder.city = v; rerender(); } });
    const when = pick('📅', 'When', finder.when, [['today', 'Today'], ['tomorrow', 'Tomorrow'], ['weekend', 'This weekend'], ['week', 'Next 7 days'], ['next', 'Next week'], ['month', 'Next 30 days']], (v) => { finder.when = v; });
    const text = h('input', { class: 'input', placeholder: 'Anything specific?', value: finder.text, enterkeyhint: 'search' });
    text.addEventListener('input', () => { finder.text = text.value; });
    const describe = () => {
      const what = SEARCH_KINDS.filter(([k]) => finder.kinds.has(k)).map(([, , q]) => q).join(', ');
      return [what, finder.text.trim()].filter(Boolean).join(' – ') || 'die interessantesten Veranstaltungen';
    };
    const plainWords = () => [SEARCH_KINDS.filter(([k]) => finder.kinds.has(k)).map(([, l]) => l).join(' '), finder.text.trim(), { today: 'today', tomorrow: 'tomorrow', weekend: 'this weekend', week: 'this week', next: 'next week', month: 'this month' }[finder.when]].filter(Boolean).join(' ') || 'events';
    const go1 = h('button', { class: 'btn', type: 'submit', disabled: finder.busy }, finder.busy ? 'Searching…' : 'Find');
    const form = h('form', { class: 'panel finder', onsubmit: async (ev) => {
      ev.preventDefault();
      if (!ai) return;
      const [from, to] = whenRange(finder.when);
      finder.busy = true; rerender();
      try {
        const f = await api('POST', '/events/find', { q: describe(), city: (finder.city || '').trim() || prefs.city || 'Wien', from, to });
        eventsData = eventsData || { finds: [], prefs };
        eventsData.finds = [f, ...(eventsData.finds || []).filter((x) => x.id !== f.id)];
        saveCache();
      } catch (err) { toast(err.message); }
      finder.busy = false; rerender();
    } },
      h('h3', null, h('span', { text: 'What’s on?' })),
      h('div', { class: 'picks' }, what, where, when),
      city,
      h('div', { class: 'row', style: 'flex-wrap:nowrap;margin-top:8px;gap:8px' }, text, go1),
      finder.busy ? h('div', { class: 'thinking' }, h('span', { class: 'spinner' }), 'Looking through your accounts and calendars for ' + (city.value || 'the city') + '… up to a minute.') : null,
      ai ? null : h('p', { class: 'hint', text: 'The live search runs with the Claude API key on the server. Until then, these open a search for you:' }),
      outsideLinks(plainWords(), finder.city || ''));
    return form;
  }

  function eventPrefsPanel(prefs) {
    const city = h('input', { class: 'input', value: prefs.city || 'Wien' });
    const likes = h('textarea', { class: 'input', rows: 3, placeholder: 'e.g. food pop-ups and supper clubs, house and disco, jazz bars, natural wine, small markets – no big mainstream parties' });
    likes.value = prefs.likes || '';
    const sources = h('textarea', { class: 'input', rows: 2, placeholder: '@club_name @food.popup.vienna …' });
    sources.value = sources.defaultValue = (prefs.sources || []).map((u) => '@' + u).join(' ');
    const tags = h('input', { class: 'input', placeholder: '#foodpopupwien #wienevents …', value: (prefs.hashtags || []).map((t) => '#' + t).join(' ') });
    tags.defaultValue = tags.value;
    const sites = h('textarea', { class: 'input', rows: 4, placeholder: 'https://www.esel.at/ …' });
    sites.value = sites.defaultValue = (prefs.sites || []).join('\n');
    const here = prefs.city || 'Wien';
    const others = (prefs.cities || []).filter((c) => c.name.toLowerCase() !== here.toLowerCase());
    const switchTo = async (name) => {
      try { const p = await api('PATCH', '/events/prefs', { city: name }); eventsData = Object.assign(eventsData || { finds: [] }, { prefs: p }); saveCache(); toast('Now: ' + name); render(); }
      catch (err) { toast(err.message); }
    };
    const save = h('button', { class: 'btn', type: 'submit', text: 'Save' });
    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault(); save.disabled = true;
      try {
        // Each city keeps its own sources: switching the city loads its list, unless you also edited the list.
        const body = { city: city.value.trim(), likes: likes.value.trim() };
        if (sources.value !== sources.defaultValue || city.value.trim() === (prefs.city || 'Wien')) body.sources = sources.value.split(/[\s,]+/).filter(Boolean);
        if (tags.value !== tags.defaultValue || city.value.trim() === (prefs.city || 'Wien')) body.hashtags = tags.value.split(/[\s,]+/).filter(Boolean);
        if (sites.value !== sites.defaultValue) body.sites = sites.value.split(/[\s,]+/).filter(Boolean);
        const p = await api('PATCH', '/events/prefs', body);
        eventsData = Object.assign(eventsData || { finds: [] }, { prefs: p }); saveCache(); toast('Saved – used for your event searches');
        render();
      } catch (err) { toast(err.message); save.disabled = false; }
    } },
      h('label', { class: 'field', text: 'City (home or trip – each city keeps its own sources)' }), city,
      others.length ? h('div', { class: 'chips', style: 'margin-top:8px' }, h('span', { class: 'hint', style: 'margin:0 6px 0 0', text: 'Switch to:' }),
        others.map((c) => h('button', { type: 'button', class: 'chip', text: c.name + (c.sources ? ' · ' + c.sources : ''), onclick: () => switchTo(c.name) }))) : null,
      h('label', { class: 'field', text: 'What we like at events' }), likes,
      h('label', { class: 'field', text: 'Event sources in ' + here + ' – clubs, venues, pop-ups you follow' }), sources,
      h('label', { class: 'field', text: 'Hashtags to check' }), tags,
      h('label', { class: 'field', text: 'Websites with calendars for ' + here + ' – read first by the event search' }), sites,
      h('div', { class: 'hint', text: 'The event search checks these first.' }),
      h('div', { style: 'margin-top:14px' }, save));
    return h('details', { class: 'panel' }, h('summary', { text: 'Our event taste & sources' }), form);
  }

  /* ================================================================ *
   * Map – every place we like, from Instagram accounts, Google Maps lists and city research in Claude.
   * The research runs in your own Claude account (no API cost); its answer is pasted back here.
   * ================================================================ */
  const MAP_CATS = [
    ['restaurant', 'Restaurants', '🍽', '#c2410c'], ['streetfood', 'Street food', '🌮', '#ea580c'], ['cafe', 'Cafés', '☕', '#92400e'],
    ['bakery', 'Bakeries', '🥐', '#b45309'], ['bar', 'Bars', '🍸', '#6d28d9'], ['wine', 'Wine bars', '🍷', '#9f1239'],
    ['listening', 'Listening bars', '🎧', '#1d4ed8'], ['club', 'Clubs', '🪩', '#a21caf'], ['live', 'Live music', '🎷', '#0e7490'],
    ['culture', 'Culture', '🖼', '#15803d'], ['market', 'Markets', '🧺', '#4d7c0f'], ['popup', 'Pop-ups', '✨', '#d97706'], ['other', 'Other', '📍', '#475569']];
  const MAP_SOURCES = [['', 'All sources'], ['instagram', 'Instagram'], ['google', 'Google Maps'], ['claude', 'Claude research']];
  const catOf = (k) => MAP_CATS.find((c) => c[0] === k) || MAP_CATS[MAP_CATS.length - 1];
  const mapState = { cats: new Set(), src: '', city: null, view: 'places' };
  let mapCrews = null; // [{name, users, sites}]
  const igPulse = new Map(); // username -> {u, name, last_at, error, img, text, permalink}
  const NEW_DAYS = 3;
  const isFresh = (a, days) => a && a.last_at && Date.now() - Date.parse(a.last_at) < (days || NEW_DAYS) * 86400000;
  function ago(iso) {
    if (!iso) return '';
    const d = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
    return d <= 0 ? 'today' : d === 1 ? 'yesterday' : d < 7 ? d + ' days ago' : d < 30 ? Math.floor(d / 7) + (d < 14 ? ' week ago' : ' weeks ago') : d < 365 ? Math.floor(d / 30) + (d < 60 ? ' month ago' : ' months ago') : 'over a year ago';
  }
  // Asks the server who posted when (free – Instagram's own data); it loads at most 20 new accounts per call, so keep asking until done.
  async function pulseUsers(users, onUpdate) {
    users = [...new Set(users.filter(Boolean))];
    if (!users.length || isDemo()) return;
    for (let round = 0; round < 12; round++) {
      let res;
      try { res = await api('POST', '/pulse', { users }); } catch (e) { return; }
      (res.accounts || []).forEach((a) => igPulse.set(a.u, a));
      onUpdate(res);
      if (!res.pending || res.slowed) return;
      await new Promise((ok) => setTimeout(ok, 1200));
    }
  }
  async function loadCrews(force) {
    if (mapCrews && !force) return mapCrews;
    if (isDemo()) return (mapCrews = []);
    try { mapCrews = (await api('GET', '/crews')).crews || []; } catch (e) { mapCrews = []; }
    return mapCrews;
  }
  let mapPlaces = null; // [{id, city, name, cat, area, address, lat, lng, instagram, website, source, list, note}]
  let leafletReady = null;
  let liveMap = null;
  const GEO_KEY = 'library-geo';
  const geoTried = new Set();

  function loadLeaflet() {
    if (window.L) return Promise.resolve();
    if (leafletReady) return leafletReady;
    const base = 'vendor/leaflet/'; // Leaflet 1.9.4, kept here so the map doesn't depend on another server
    document.head.append(h('link', { rel: 'stylesheet', href: base + 'leaflet.css' }));
    leafletReady = new Promise((ok, fail) => {
      const s = h('script', { src: base + 'leaflet.js' });
      s.onload = ok; s.onerror = () => { leafletReady = null; fail(new Error('The map couldn’t load – check the connection.')); };
      document.head.append(s);
    });
    return leafletReady;
  }

  // Addresses and cities to coordinates via OpenStreetMap (free, one request a second), remembered on the device.
  let geoLast = 0;
  async function geocode(q) {
    const key = q.trim().toLowerCase();
    const memo = store.get(GEO_KEY, {});
    if (key in memo) return memo[key];
    const wait = geoLast + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    geoLast = Date.now();
    let hit = null;
    try {
      const res = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q));
      const [r] = await res.json();
      if (r) hit = { lat: +r.lat, lng: +r.lon, box: r.boundingbox ? r.boundingbox.map(Number) : null };
    } catch (e) { return null; }
    const keys = Object.keys(memo); if (keys.length > 800) keys.slice(0, 200).forEach((k) => delete memo[k]);
    memo[key] = hit; store.set(GEO_KEY, memo);
    return hit;
  }

  let mapLibreReady = null;
  async function loadPlaces(force) {
    if (mapPlaces && !force) return mapPlaces;
    if (isDemo()) return (mapPlaces = []);
    const res = await api('GET', '/places');
    mapPlaces = res.places || [];
    return mapPlaces;
  }
  // MapLibre 4.7.1 (kept here like Leaflet) draws OpenFreeMap's vector map: sharp on every screen, free, no key.
  function loadMapLibre() {
    if (window.maplibregl) return Promise.resolve();
    if (mapLibreReady) return mapLibreReady;
    const base = 'vendor/maplibre/';
    document.head.append(h('link', { rel: 'stylesheet', href: base + 'maplibre-gl.css' }));
    mapLibreReady = new Promise((ok, fail) => {
      const s = h('script', { src: base + 'maplibre-gl.js' });
      s.onload = ok; s.onerror = () => { mapLibreReady = null; fail(new Error('The map couldn’t load – check the connection.')); };
      document.head.append(s);
    });
    return mapLibreReady;
  }
  const MAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
  // One small interface over both maps, so the rest of the page doesn't care which one runs.
  function leafletMap(el) {
    const L = window.L;
    const map = L.map(el, { zoomControl: true, attributionControl: true });
    // OpenStreetMap's own tiles: free, no key (CARTO now wants one). Dark mode dims them with a CSS filter.
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
    if (matchMedia('(prefers-color-scheme: dark)').matches) el.classList.add('map-dark');
    setTimeout(() => map.invalidateSize(), 50);
    return {
      setView: (lat, lng, z) => map.setView([lat, lng], z),
      fitPoints: (pts, maxZoom) => map.fitBounds(L.latLngBounds(pts), { padding: [30, 30], maxZoom }),
      fitBox: (s2, n, w, e) => map.fitBounds([[s2, w], [n, e]]),
      marker: (p, html, popup) => L.marker([p.lat, p.lng], { title: p.name, icon: L.divIcon({ className: 'mk', html, iconSize: [32, 32], iconAnchor: [16, 16], popupAnchor: [0, -14] }) })
        .addTo(map).bindPopup(popup, { maxWidth: 270, minWidth: 220, autoPanPadding: [56, 24] }),
      me: (lat, lng) => { map.setView([lat, lng], 15); L.circleMarker([lat, lng], { radius: 7, color: '#fff', weight: 2, fillColor: '#2563eb', fillOpacity: 1 }).addTo(map); },
      remove: () => map.remove(),
    };
  }
  function vectorMap(el) {
    const ml = window.maplibregl;
    const map = new ml.Map({ container: el, style: MAP_STYLE, center: [16.3738, 48.2082], zoom: 12, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false });
    map.touchZoomRotate.disableRotation();
    map.addControl(new ml.NavigationControl({ showCompass: false }), 'top-left');
    if (matchMedia('(prefers-color-scheme: dark)').matches) el.classList.add('map-dark');
    setTimeout(() => map.resize(), 50);
    return {
      gl: map,
      setView: (lat, lng, z) => map.jumpTo({ center: [lng, lat], zoom: z }),
      fitPoints: (pts, maxZoom) => {
        const b = new ml.LngLatBounds(); pts.forEach(([lat, lng]) => b.extend([lng, lat]));
        map.fitBounds(b, { padding: 30, maxZoom, duration: 0 });
      },
      fitBox: (s2, n, w, e) => map.fitBounds([[w, s2], [e, n]], { duration: 0 }),
      marker: (p, html, popup) => {
        const el2 = h('div', { class: 'mk', title: p.name, html });
        // The popup's content is made when it opens, so it's always current.
        const pop = new ml.Popup({ offset: 18, maxWidth: '290px', closeButton: true, focusAfterOpen: false });
        pop.on('open', () => pop.setDOMContent(popup()));
        return new ml.Marker({ element: el2 }).setLngLat([p.lng, p.lat]).setPopup(pop).addTo(map);
      },
      me: (lat, lng) => {
        map.jumpTo({ center: [lng, lat], zoom: 15 });
        new ml.Marker({ element: h('div', { class: 'me-dot' }) }).setLngLat([lng, lat]).addTo(map);
      },
      remove: () => map.remove(),
    };
  }

  const isPhone = () => matchMedia('(max-width: 700px)').matches;
  const sameCity = (a, b) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();

  // City chips: cities that have places or crews, plus home.
  function fillCityChips(list, prefs) {
    const chipRow = list.querySelector('.map-cities');
    if (!chipRow) return;
    chipRow.textContent = '';
    const counts = new Map();
    const bump = (c, n) => { if (!c) return; const k = [...counts.keys()].find((x) => sameCity(x, c)) || c.trim(); counts.set(k, (counts.get(k) || 0) + n); };
    (mapPlaces || []).forEach((p) => bump(p.city, 1));
    (mapCrews || []).forEach((c) => bump(c.name, 0));
    bump(prefs.city || 'Wien', 0);
    const all = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    // On a phone: one dropdown instead of a row of chips.
    if (isPhone()) {
      if (!all.some(([c]) => sameCity(c, mapState.city))) all.unshift([mapState.city, 0]);
      chipRow.append(h('label', { class: 'pick map-pick' }, h('span', { class: 'pick-ico', 'aria-hidden': 'true', text: '📍' }), h('span', { class: 'pick-label', text: 'City' }),
        h('select', { onchange: (e) => go('#/map/' + encodeURIComponent(e.target.value)) },
          all.map(([c, n]) => h('option', { value: c, selected: sameCity(c, mapState.city), text: c + (n ? ' · ' + n : '') })))));
      return;
    }
    const TOP = 8;
    const shown = mapState.allCities ? all : all.filter(([c], i) => i < TOP || sameCity(c, mapState.city));
    shown.forEach(([c, n]) => chipRow.append(
      h('button', { class: 'chip' + (sameCity(c, mapState.city) ? ' on' : ''), type: 'button', onclick: () => go('#/map/' + encodeURIComponent(c)) }, c, n ? h('span', { class: 'n', text: ' ' + n }) : null)));
    if (all.length > shown.length || mapState.allCities) chipRow.append(h('button', { class: 'chip', type: 'button',
      text: mapState.allCities ? 'Fewer' : '+' + (all.length - shown.length) + ' more',
      onclick: () => { mapState.allCities = !mapState.allCities; fillCityChips(list, prefs); } }));
  }

  function renderMap(list, cityParam) {
    if (liveMap) { liveMap.remove(); liveMap = null; }
    const prefs = (eventsData && eventsData.prefs) || { city: 'Wien' };
    if (cityParam) mapState.city = cityParam;
    if (!mapState.city) mapState.city = prefs.city || 'Wien';
    const rerender = () => renderMain({ kind: 'map', id: mapState.city });

    const cityInput = h('input', { class: 'input', type: 'search', value: mapState.city, placeholder: 'Go to a city…', 'aria-label': 'City', enterkeyhint: 'go' });
    const search = h('form', { class: 'map-search', onsubmit: (e) => {
      e.preventDefault(); const c = cityInput.value.trim(); if (!c) return;
      mapState.city = c; cityInput.blur(); go('#/map/' + encodeURIComponent(c));
    } }, cityInput, h('button', { class: 'btn', type: 'submit', text: 'Go' }),
      h('button', { class: 'icon-btn map-locate', type: 'button', 'aria-label': 'Where am I', title: 'Where am I', onclick: () => {
        if (!liveMap || !navigator.geolocation) return toast('Location isn’t available');
        navigator.geolocation.getCurrentPosition((p) => {
          liveMap.me(p.coords.latitude, p.coords.longitude);
        }, () => toast('Location isn’t allowed'), { enableHighAccuracy: true, timeout: 10000 });
      } }, line('pin')));
    list.append(h('div', { class: 'panel map-top' }, search, h('div', { class: 'chips map-cities' })));

    const seg = (v, label) => h('button', { type: 'button', class: 'seg-btn' + (mapState.view === v ? ' on' : ''), 'aria-pressed': mapState.view === v ? 'true' : 'false', text: label, onclick: () => { mapState.view = v; rerender(); } });
    list.append(h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, seg('places', 'Places'), seg('crews', 'Crews')));
    if (mapState.view === 'crews') {
      loadPlaces().catch(() => (mapPlaces = [])).then(() => loadCrews()).then(() => fillCityChips(list, prefs));
      return renderCrews(list, rerender);
    }

    const filters = h('div', { class: 'map-filters' });
    const box = h('div', { class: 'map-box' }, h('div', { class: 'map-msg', text: 'Loading the map…' }));
    const info = h('p', { class: 'hint map-info' });
    const recent = h('div', { class: 'map-recent' });
    const acct = h('div', { class: 'acct-posts', hidden: true });
    list.append(filters, box, info, acct, recent);
    try { list.append(mapActions(rerender)); } catch (e) { console.error(e); }

    Promise.all([loadPlaces().catch((e) => { toast(/not found/i.test(e.message) ? 'Places need the new server code – copy it again in Setup' : e.message); return (mapPlaces = []); })]).then(async () => {
      if (!box.isConnected) return;
      // The sharp vector map; the plain OpenStreetMap map if it can't run (no WebGL) or load.
      let useVector = false;
      try { await loadMapLibre(); useVector = !!(window.maplibregl && (!window.maplibregl.supported || window.maplibregl.supported())); } catch (_) { /* fall back below */ }
      if (!useVector) await loadLeaflet();
      if (!box.isConnected) return;
      const all = mapPlaces || [];
      await loadCrews();
      fillCityChips(list, prefs);
      const here = all.filter((p) => sameCity(p.city, mapState.city));
      const srcOk = (p) => !mapState.src || p.source === mapState.src;
      const catOk = (p) => !mapState.cats.size || mapState.cats.has(p.cat);
      // Category chips with counts (for the chosen source), then the source picker.
      const catCount = (k) => here.filter((p) => srcOk(p) && p.cat === k).length;
      const catChips = h('div', { class: 'chips map-cats' },
        h('button', { class: 'chip' + (mapState.cats.size ? '' : ' on'), type: 'button', onclick: () => { mapState.cats.clear(); rerender(); } }, 'All'),
        MAP_CATS.filter(([k]) => catCount(k) || mapState.cats.has(k)).map(([k, label, emo]) => h('button', { class: 'chip' + (mapState.cats.has(k) ? ' on' : ''), type: 'button', onclick: () => {
          if (mapState.cats.has(k)) mapState.cats.delete(k); else mapState.cats.add(k); rerender();
        } }, emo + ' ' + label, h('span', { class: 'n', text: ' ' + catCount(k) }))));
      const srcPick = h('label', { class: 'pick map-src' }, h('span', { class: 'pick-ico', 'aria-hidden': 'true', text: '🗂' }), h('span', { class: 'pick-label', text: 'Source' }),
        h('select', { onchange: (e) => { mapState.src = e.target.value; rerender(); } },
          MAP_SOURCES.map(([v, t]) => h('option', { value: v, selected: v === mapState.src, text: t + (v ? ' · ' + here.filter((p) => p.source === v).length : '') }))));
      // On a phone the categories are a dropdown too (one at a time).
      const catPick = h('label', { class: 'pick map-pick' }, h('span', { class: 'pick-ico', 'aria-hidden': 'true', text: '🏷' }), h('span', { class: 'pick-label', text: 'Category' }),
        h('select', { onchange: (e) => { mapState.cats.clear(); if (e.target.value) mapState.cats.add(e.target.value); rerender(); } },
          h('option', { value: '', text: 'All · ' + here.filter(srcOk).length }),
          MAP_CATS.filter(([k]) => catCount(k) || mapState.cats.has(k)).map(([k, label, emo]) => h('option', { value: k, selected: mapState.cats.size === 1 && mapState.cats.has(k), text: emo + ' ' + label + ' · ' + catCount(k) }))));
      if (here.length) {
        if (isPhone()) filters.append(h('div', { class: 'panel map-picks' }, catPick, srcPick));
        else filters.append(catChips, srcPick);
      }

      const shown = here.filter((p) => srcOk(p) && catOk(p));
      const placed = shown.filter((p) => p.lat != null && p.lng != null);
      box.textContent = '';
      const el = h('div', { class: 'map' });
      box.append(el);
      let map;
      try { map = useVector ? vectorMap(el) : leafletMap(el); }
      catch (e) { console.warn('vector map', e); await loadLeaflet(); el.textContent = ''; map = leafletMap(el); }
      liveMap = map;
      const markers = new Map();
      placed.forEach((p) => {
        const [, , emo, color] = catOf(p.cat);
        // Tapping a place also shows its newest posts under the map, like in a feed.
        const mk = map.marker(p, '<span style="background:' + color + '">' + emo + '</span>', () => { if (p.instagram && !isDemo()) accountPosts(acct, p.instagram, p.name); return placePopup(p, rerender); });
        if (p.instagram) markers.set(p.instagram, [...(markers.get(p.instagram) || []), mk]);
      });
      // Who posted lately: a dot on the pin, and a short list under the map.
      const drawPulse = () => {
        markers.forEach((mks, u) => mks.forEach((mk) => { const el2 = mk.getElement(); if (el2) el2.classList.toggle('mk-new', isFresh(igPulse.get(u))); }));
        recent.textContent = '';
        const rows = shown.filter((p) => p.instagram && isFresh(igPulse.get(p.instagram), 7))
          .sort((a, b) => Date.parse(igPulse.get(b.instagram).last_at) - Date.parse(igPulse.get(a.instagram).last_at)).slice(0, 12);
        if (!rows.length) return;
        recent.append(h('div', { class: 'section-title', text: 'Posted lately' }),
          h('div', { class: 'panel crew-list' }, rows.map((p) => igRow(igPulse.get(p.instagram), p.name, catOf(p.cat)[2], null, () => accountPosts(acct, p.instagram, p.name)))));
      };
      drawPulse();
      pulseUsers(shown.map((p) => p.instagram), drawPulse);
      if (placed.length) map.fitPoints(placed.map((p) => [p.lat, p.lng]), 15);
      else {
        map.setView(48.2082, 16.3738, 12);
        const g = await geocode(mapState.city);
        if (g && liveMap === map) { if (g.box) map.fitBox(g.box[0], g.box[1], g.box[2], g.box[3]); else map.setView(g.lat, g.lng, 12); }
        else if (!g) toast('Couldn’t find “' + mapState.city + '”');
      }
      const missing = shown.length - placed.length;
      info.textContent = here.length
        ? placed.length + (placed.length === 1 ? ' place' : ' places') + ' on the map' + (missing ? ' · ' + missing + ' without an address' : '')
        : 'No places in ' + mapState.city + ' yet. Let Claude research the city, or import your Google Maps lists.';
      // Places without coordinates are looked up on their own (OpenStreetMap, one a second), once per city and visit.
      const findMissing = async (btn) => {
        if (btn) btn.disabled = true;
        const fixed = [];
        for (const p of shown.filter((x) => x.lat == null)) {
          if (!info.isConnected) return;
          info.firstChild.textContent = 'Putting ' + p.name + ' on the map…';
          const g = (p.address && await geocode(p.address)) || await geocode([p.name, p.area, p.city].filter(Boolean).join(', '));
          if (g) fixed.push({ ...p, category: p.cat, why: p.note, lat: g.lat, lng: g.lng });
        }
        if (fixed.length) {
          const byCity = new Map(); fixed.forEach((p) => { if (!byCity.has(p.city)) byCity.set(p.city, []); byCity.get(p.city).push(p); });
          try { for (const [c, ps] of byCity) await api('POST', '/places/import', { city: c, places: ps }); await loadPlaces(true); } catch (e) { toast(e.message); return; }
        }
        if (btn || fixed.length) toast(fixed.length + (fixed.length === 1 ? ' place' : ' places') + ' found');
        if (info.isConnected && fixed.length) rerender();
      };
      if (missing) {
        info.append(' ', h('button', { class: 'linkish', type: 'button', text: 'Find them', onclick: (e) => findMissing(e.target) }));
        const tried = 'geo:' + mapState.city.toLowerCase() + ':' + missing;
        if (!isDemo() && !geoTried.has(tried)) { geoTried.add(tried); findMissing(); }
      }
    }).catch((e) => { console.error(e); box.textContent = ''; box.append(h('div', { class: 'map-msg', text: 'The map couldn’t start: ' + (e && e.message || e) })); });
  }

  // The newest posts of one account, shown like in a feed (under the map, or under a crew).
  const accountPostsCache = new Map();
  function accountPosts(panel, u, title) {
    panel.textContent = '';
    panel.hidden = false;
    delete panel.dataset.closed;
    const posts = h('div', { class: 'feed-posts' });
    const status = h('p', { class: 'hint', text: 'Loading the posts…' });
    panel.append(h('div', { class: 'acct-head' },
      h('div', { class: 'section-title', text: 'Latest from ' + (title || '@' + u) }),
      h('button', { type: 'button', class: 'icon-btn acct-close', 'aria-label': 'Close', text: '✕', onclick: () => { panel.hidden = true; panel.textContent = ''; panel.dataset.closed = '1'; } })), status, posts);
    const draw = (res) => {
      posts.textContent = '';
      const ps = (res.posts || []).filter((x) => x.u === u && !isGone(x)).sort((a, b) => b.at - a.at).slice(0, 12);
      const vids = ps.filter((x) => x.video && !(x.slides && x.slides.length > 1));
      ps.forEach((x) => { const vi = vids.indexOf(x); posts.append(feedPostCard(x, '', null, false, vi >= 0 ? () => openReels(vids, vi) : null)); });
      const miss = (res.missing || []).find((m) => m.u === u);
      status.textContent = miss ? 'Can’t be read – private or not a professional account.' : ps.length ? '' : res.pending ? 'Loading the posts…' : 'No posts lately.';
      if (!ps.length || miss) status.append(' ', h('a', { href: igHref('https://www.instagram.com/' + u + '/'), target: '_blank', rel: 'noopener', text: 'Open @' + u + ' on Instagram ↗' }));
    };
    const kept = accountPostsCache.get(u);
    if (kept) draw(kept);
    // Below the map on a phone: bring the start of the posts into view.
    setTimeout(() => { const r = panel.getBoundingClientRect(); if (r.top > window.innerHeight * 0.85) window.scrollBy({ top: r.top - window.innerHeight * 0.55, behavior: 'smooth' }); }, 60);
    if (kept && Date.now() - kept.at < 5 * 60000) return;
    (async () => {
      for (let round = 0; round < 6; round++) {
        let res;
        try { res = await api('POST', '/feed', { users: [u] }); } catch (e) { if (!kept) status.textContent = 'Couldn’t load the posts: ' + e.message; return; }
        if (!panel.isConnected || panel.hidden) return;
        accountPostsCache.set(u, { ...res, at: Date.now() });
        draw(res);
        if (!res.pending || res.slowed) return;
        await new Promise((ok) => setTimeout(ok, 1500));
      }
    })();
  }

  // One account row: picture of the newest post, name, when it last posted, the start of the caption.
  // Tap = its posts right here (onOpen), else Instagram.
  function igRow(a, title, emo, onRemove, onOpen) {
    const fresh = !a.error && isFresh(a);
    const href = igHref('https://www.instagram.com/' + a.u + '/');
    return h('div', { class: 'crew' + (fresh ? ' fresh' : '') },
      h('a', { class: 'crew-main', href, target: '_blank', rel: 'noopener', onclick: onOpen && !a.error ? (e) => { e.preventDefault(); onOpen(); } : null },
        a.img ? h('img', { class: 'crew-img', src: a.img, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : h('span', { class: 'crew-img crew-ph', text: emo || '📷' }),
        h('span', { class: 'crew-meta' },
          h('strong', null, title || a.name || '@' + a.u, fresh ? h('span', { class: 'crew-dot', title: 'Posted in the last ' + NEW_DAYS + ' days' }) : null),
          h('small', { text: a.error ? 'Can’t be read – private or not a professional account' : '@' + a.u + (a.last_at ? ' · ' + ago(a.last_at) : ' · nothing posted yet') }),
          a.text && !a.error ? h('span', { class: 'crew-text', text: a.text }) : null)),
      onRemove ? h('button', { type: 'button', class: 'feed-x', 'aria-label': 'Remove @' + a.u, text: '✕', onclick: onRemove }) : null);
  }

  function renderCrews(list, rerender) {
    const city = mapState.city;
    const box = h('div', { class: 'crews' }, h('p', { class: 'hint', text: 'Loading…' }));
    list.append(box);
    const crewOf = () => (mapCrews || []).find((c) => sameCity(c.name, city));
    const save = async (users) => {
      try { mapCrews = (await api('PATCH', '/crews', { city: (crewOf() || {}).name || city, users })).crews || []; draw(); }
      catch (e) { toast(/not found/i.test(e.message) ? 'Crews need the new server code – copy it again in Setup' : e.message); }
    };
    const addIn = h('input', { type: 'text', placeholder: 'Add a collective, e.g. @someone', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
    const add = h('form', { class: 'feed-add', onsubmit: async (e) => {
      e.preventDefault();
      const u = addIn.value.trim().toLowerCase().replace(/^@/, '').replace(/^https?:\/\/(www\.)?instagram\.com\//, '').replace(/\/.*$/, '');
      if (!/^[a-z0-9._]{1,30}$/.test(u)) return toast('That isn’t an Instagram name');
      const users = (crewOf() || { users: [] }).users;
      if (users.includes(u)) return toast('@' + u + ' is already here');
      addIn.value = ''; await save([u, ...users]); pulseUsers([u], draw);
    } }, addIn, h('button', { type: 'submit', text: '＋ Add' }));
    const status = h('p', { class: 'hint' });
    let openU = null, lastAcct = null; // the crew whose posts are open (stays open while the list refreshes)
    function draw() {
      if (lastAcct && lastAcct.dataset.closed) openU = null;
      box.textContent = '';
      const c = crewOf();
      const users = (c && c.users) || [];
      box.append(h('p', { class: 'hint', text: 'Collectives, promoters and magazines in ' + city + ' – accounts without a fixed place. Whoever posted last is on top.' }), add, status);
      if (!users.length) {
        box.append(h('div', { class: 'empty' }, h('strong', { text: 'No crews in ' + city + ' yet' }),
          'Add them above, or let Claude research the city under “Places” – the collectives it finds land here.'));
        return;
      }
      const rows = users.map((u) => igPulse.get(u) || { u, last_at: null })
        .sort((a, b) => (!!a.error - !!b.error) || (Date.parse(b.last_at || 0) || 0) - (Date.parse(a.last_at || 0) || 0));
      const acct = h('div', { class: 'acct-posts', hidden: true });
      lastAcct = acct;
      box.append(h('div', { class: 'panel crew-list' }, rows.map((a) => {
        const row = igRow(a, null, null, () => {
          if (confirm('Remove @' + a.u + ' from the crews of ' + city + '?')) save(users.filter((x) => x !== a.u));
        }, () => {
          // Tap again = close; another crew = move the posts under it.
          if (!acct.hidden && openU === a.u) { acct.hidden = true; acct.textContent = ''; openU = null; return; }
          openU = a.u; row.after(acct); accountPosts(acct, a.u, a.name || '@' + a.u);
        });
        if (openU === a.u) setTimeout(() => { row.after(acct); accountPosts(acct, a.u, a.name || '@' + a.u); }, 0);
        return row;
      })));
      if (c.sites && c.sites.length) box.append(h('div', { class: 'section-title', text: 'Calendars' }),
        h('div', { class: 'chips map-cities' }, c.sites.map((u) => h('a', { class: 'chip', href: u, target: '_blank', rel: 'noopener', text: u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') }))));
    }
    loadCrews().then(() => {
      if (!box.isConnected) return;
      draw();
      const users = (crewOf() || { users: [] }).users;
      if (users.length) { status.textContent = 'Checking who posted…'; pulseUsers(users, (res) => { if (!box.isConnected) return; draw(); status.textContent = res.pending ? res.pending + ' accounts still loading' + (res.slowed ? ' · Instagram asked to slow down, more later' : '') : ''; }); }
    });
  }

  function placePopup(p, rerender) {
    const [, label, emo] = catOf(p.cat);
    const route = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent([p.name, p.address || p.area, p.city].filter(Boolean).join(', '));
    const src = { instagram: 'Instagram', google: 'Google Maps' + (p.list ? ' · ' + p.list : ''), claude: 'Claude research' }[p.source] || p.source;
    return h('div', { class: 'mpop' },
      h('strong', { text: p.name }),
      h('div', { class: 'mpop-meta', text: emo + ' ' + [label, p.area].filter(Boolean).join(' · ') }),
      p.address ? h('div', { class: 'mpop-addr', text: p.address }) : null,
      p.note ? h('p', { text: p.note }) : null,
      h('div', { class: 'mpop-btns' },
        p.instagram ? h('a', { class: 'btn small', href: igHref('https://www.instagram.com/' + p.instagram + '/'), target: '_blank', rel: 'noopener', text: '@' + p.instagram }) : null,
        h('a', { class: 'btn small secondary', href: route, target: '_blank', rel: 'noopener', text: 'Route' }),
        p.website ? h('a', { class: 'btn small secondary', href: p.website, target: '_blank', rel: 'noopener', text: 'Website' }) : null),
      h('div', { class: 'mpop-foot' }, h('span', { text: src }),
        h('button', { class: 'linkish', type: 'button', text: 'Remove', onclick: async () => {
          if (!confirm('Remove ' + p.name + ' from the map?')) return;
          try { await api('DELETE', '/places/' + p.id); mapPlaces = (mapPlaces || []).filter((x) => x.id !== p.id); rerender(); } catch (e) { toast(e.message); }
        } })));
  }

  /* ---------- the prompts for your Claude account ---------- */
  const PLACE_JSON = '{\n  "city": "…", "country": "…", "source": "%SRC%",\n  "places": [\n    { "name": "…", "category": "restaurant | streetfood | cafe | bakery | bar | wine | listening | club | live | culture | market | popup | other",\n      "area": "Viertel", "address": "Straße Nr, PLZ Stadt", "lat": 0.0, "lng": 0.0,\n      "instagram": "handle ohne @", "website": "https://…", "why": "ein kurzer Satz auf Deutsch" }\n  ],\n  "sources": [ { "instagram": "handle", "name": "…", "why": "…" } ],\n  "sites": [ "https://…" ]\n}';
  function tasteExamples() {
    const feeds = (taste && taste.feeds) || [];
    const home = ((eventsData && eventsData.prefs && eventsData.prefs.city) || 'Wien');
    const mine = feeds.filter((f) => !f.city || sameCity(f.city, home)).filter((f) => !/news/i.test(f.topic));
    return mine.map((f) => f.topic + ': ' + (f.users || []).slice(0, 14).map((u) => '@' + u).join(' ')).join('\n');
  }
  function researchPrompt(city) {
    const ex = tasteExamples();
    return 'Recherchiere für mich ' + city + ': Orte und Instagram-Accounts, die zu meinem Geschmack passen. Das Ergebnis importiere ich in meine eigene Karte.\n\n'
      + 'Mein Geschmack:\n'
      + '- Gutes, ehrliches Essen: kleine unabhängige Restaurants und Bistros, Street Food, Taquerías, Pizza, Bäckereien, Specialty Coffee\n'
      + '- Naturwein- und kleine Weinbars, gute Cocktailbars ohne Schickimicki\n'
      + '- Echte Pop-ups: Gastköche, Takeovers, Supper Clubs, Food Trucks, Märkte\n'
      + '- Listening Bars mit Hi-Fi-Anlage, Vinyl-DJ-Abende, Plattenläden\n'
      + '- Clubs und Kollektive mit gutem Sound, Live-Musik und Jazz in kleinen Locations\n'
      + '- Galerien, Off-Spaces und Kulturorte mit Programm\n'
      + '- Nicht: Luxushotels, Fine Dining, Ketten, Touristenfallen, teure Brunches\n'
      + (ex ? '\nZur Orientierung – denen folge ich zu Hause auf Instagram:\n' + ex + '\n' : '')
      + '\nSo gehst du vor:\n'
      + '1. Nutze die Websuche: lokale Stadtmagazine, Food-Blogs, Listen von Einheimischen, Resident Advisor, Time Out (nur als Ausgangspunkt).\n'
      + '2. Prüfe jeden Ort: gibt es ihn noch, Adresse, Viertel. Instagram-Handle nur, wenn du ihn wirklich gefunden hast – sonst leer lassen, nicht raten.\n'
      + '3. Ziel: 40–80 Orte, gut über die Kategorien verteilt. Koordinaten nur, wenn du sie sicher weißt – sonst weglassen, meine Karte sucht die Adresse selbst.\n'
      + '4. Unter "sources": Instagram-Accounts ohne festen Ort, die Events und Pop-ups in ' + city + ' ankündigen (Stadtmagazine, Kollektive, Food-Creator). Unter "sites": Websites mit Veranstaltungskalendern.\n\n'
      + 'Schreib eine kurze Zusammenfassung und gib am Ende genau einen ```json-Block in diesem Format aus:\n' + PLACE_JSON.replace('%SRC%', 'claude');
  }
  function instagramPrompt(city) {
    // Feeds are per topic now (no city): take the accounts of the place-like feeds and the city's crews;
    // Claude keeps only the ones that are a fixed place in this city. Places already on the map are left out.
    const onMap = new Set((mapPlaces || []).filter((p) => p.instagram).map((p) => p.instagram));
    const placeFeeds = ((taste && taste.feeds) || []).filter((f) => /restaurant|bar|food|essen|kunst|kultur|culture|art|musik|music|club/i.test(f.topic));
    const crew = (mapCrews || []).find((c) => sameCity(c.name, city));
    const users = [...new Set([...placeFeeds.flatMap((f) => f.users || []), ...((crew && crew.users) || [])])].filter((u) => !onMap.has(u));
    if (!users.length) return null;
    return 'Hier sind Instagram-Accounts, denen ich folge – aus verschiedenen Städten:\n' + users.map((u) => '@' + u).join(' ') + '\n\n'
      + 'Finde heraus, welche davon feste Orte in ' + city + ' sind (Restaurant, Bar, Café, Club, Galerie, Laden …) – alle anderen Städte lass weg. Such für jeden die Adresse und das Viertel heraus. '
      + 'Accounts ohne festen Ort (Creator, Magazine, Kollektive) lass weg. Erfinde nichts – wenn du einen Ort nicht sicher zuordnen kannst, lass ihn weg.\n\n'
      + 'Gib am Ende genau einen ```json-Block in diesem Format aus (instagram = der Handle aus meiner Liste, "sources" und "sites" leer lassen):\n' + PLACE_JSON.replace('%SRC%', 'instagram');
  }
  async function openInClaude(prompt) {
    try { await navigator.clipboard.writeText(prompt); toast('Prompt copied – paste it in Claude if it isn’t there'); } catch (e) { /* the link carries it */ }
    window.open(prompt.length < 6000 ? claudeLink(prompt) : 'https://claude.ai/new', '_blank', 'noopener');
  }

  function mapActions(rerender) {
    const city = mapState.city;
    return h('div', { class: 'panel map-actions' },
      h('h3', { text: 'Add places' }),
      h('button', { class: 'map-act', type: 'button', onclick: () => openInClaude(researchPrompt(city)) },
        h('span', { class: 'map-act-ico', text: '🔎' }), h('span', null, h('strong', { text: 'Research ' + city + ' in Claude' }),
          h('small', { text: 'Opens your Claude account with a prepared prompt – no API cost. Then copy the answer back here.' }))),
      (taste && taste.feeds || []).length ? h('button', { class: 'map-act', type: 'button', onclick: () => { const pr = instagramPrompt(city); if (pr) openInClaude(pr); else toast('All your place accounts are already on the map'); } },
        h('span', { class: 'map-act-ico', text: '📸' }), h('span', null, h('strong', { text: 'Put my Instagram accounts on the map' }),
          h('small', { text: 'Claude finds the addresses of the places you follow in ' + city + '.' }))) : null,
      h('button', { class: 'map-act', type: 'button', onclick: () => openImport(rerender) },
        h('span', { class: 'map-act-ico', text: '📥' }), h('span', null, h('strong', { text: 'Import' }),
          h('small', { text: 'Claude’s answer, or your Google Maps lists (Google Takeout).' }))));
  }

  /* ---------- import: Claude's JSON, Google Takeout "Saved Places.json", list CSVs ---------- */
  function parseJsonLoose(text) {
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fence ? fence[1] : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    return JSON.parse(body);
  }
  function parseCsv(text) {
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
      else if (ch === '"') q = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    const head = (rows.shift() || []).map((x) => x.trim().toLowerCase());
    return rows.filter((r) => r.some((x) => x.trim())).map((r) => Object.fromEntries(head.map((k, i) => [k, (r[i] || '').trim()])));
  }
  function guessCat(text) {
    const t = (text || '').toLowerCase();
    const rules = [['listening', /listening|hi-?fi|vinyl|record bar|kissa/], ['wine', /wein|wine|vino|vinos|natural/], ['bakery', /bäck|bakery|panader|boulang|croissant/],
      ['cafe', /caf[eé]|coffee|kaffee|tostador|espresso/], ['club', /club|disco/], ['live', /jazz|live|konzert|concert/], ['market', /markt|market|mercado|feria/],
      ['culture', /galer|gallery|museum|theater|teatro|kunst|art space/], ['streetfood', /taco|taquer|burger|kebab|dumpling|street|empanad|pizza al taglio|sandwich/],
      ['bar', /\bbar\b|cocktail|pub|bier|beer|cervec/], ['restaurant', /restaur|bistro|trattoria|osteria|beisl|wirtshaus|parrilla|ramen|sushi|pizza|kitchen|küche|cocina|comedor/]];
    const hit = rules.find(([, re]) => re.test(t));
    return hit ? hit[0] : 'other';
  }
  const cityFromAddress = (a) => {
    const parts = (a || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (parts.length < 2) return null;
    const c = parts[parts.length - 2].replace(/^[A-Z]?\d[\d\s-]*\s*/, '').replace(/\s*\d{4,5}$/, '').trim();
    return c || null;
  };
  function fromTakeout(geo, fallbackCity) {
    return (geo.features || []).map((f) => {
      const pr = f.properties || {};
      const loc = pr.location || pr.Location || {};
      const c = (f.geometry && f.geometry.coordinates) || [];
      const gc = loc['Geo Coordinates'] || {};
      const lat = c[1] || +gc.Latitude || null, lng = c[0] || +gc.Longitude || null;
      const name = loc.name || loc['Business Name'] || pr.Title || pr.name;
      const address = loc.address || loc.Address || '';
      return name ? { name, address, lat: lat || null, lng: lng || null, city: cityFromAddress(address) || fallbackCity, category: guessCat(name), website: null, why: pr.Comment || pr.comment || null } : null;
    }).filter((p) => p && (p.lat || p.address));
  }
  function coordsFromUrl(u) {
    const m = (u || '').match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || (u || '').match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
    return m ? { lat: +m[1], lng: +m[2] } : null;
  }

  function openImport(rerender) {
    const ta = h('textarea', { class: 'input', rows: '8', placeholder: 'Paste Claude’s answer here (the ```json block, or the whole answer)' });
    const file = h('input', { type: 'file', accept: '.json,.csv,.geojson,application/json,text/csv', multiple: true, class: 'map-file' });
    const listCity = h('input', { class: 'input', value: mapState.city, placeholder: 'City of the Google list' });
    const status = h('p', { class: 'hint', 'aria-live': 'polite' });
    const btn = h('button', { class: 'btn block', type: 'button', text: 'Import' });
    const body = h('div', { class: 'map-import' },
      h('p', { class: 'hint', text: 'From Claude: copy the answer to “Research … in Claude” and paste it here.' }), ta,
      h('div', { class: 'section-title', text: 'Google Maps lists' }),
      h('p', { class: 'hint', html: 'In Google Takeout (takeout.google.com) choose only <b>Saved</b> and <b>Maps (your places)</b>. In the download you’ll find <b>Saved Places.json</b> (starred places) and one <b>.csv</b> per list. Pick them here – several at once is fine.' }),
      file, h('label', { class: 'hint', text: 'City for the lists (when a place has no address):' }), listCity, status, btn);
    const s = sheet('Import places', body);

    const send = async (city, places, extra) => {
      for (let i = 0; i < places.length; i += 300) await api('POST', '/places/import', Object.assign({ city, places: places.slice(i, i + 300) }, extra || {}));
    };
    const fillCoords = async (places, city) => {
      let n = 0;
      for (const p of places) {
        if (p.lat != null && p.lng != null) continue;
        n++; status.textContent = 'Looking up addresses… ' + n + ' (' + p.name + ')';
        const g = (p.address && await geocode(p.address)) || await geocode([p.name, p.area || p.neighborhood, p.city || city].filter(Boolean).join(', '));
        if (g) { p.lat = g.lat; p.lng = g.lng; }
        if (!s.el.isConnected) throw new Error('Stopped');
      }
    };

    btn.addEventListener('click', async () => {
      if (isDemo()) return toast('Not in the demo');
      btn.disabled = true;
      let total = 0, extraSources = 0;
      try {
        if (ta.value.trim()) {
          let data;
          try { data = parseJsonLoose(ta.value); } catch (e) { throw new Error('That doesn’t look like Claude’s ```json block – copy the whole answer and try again.'); }
          const city = String(data.city || mapState.city).trim();
          const places = (Array.isArray(data.places) ? data.places : []).filter((p) => p && p.name);
          await fillCoords(places, city);
          status.textContent = 'Saving…';
          const res = await api('POST', '/places/import', { city, source: data.source === 'instagram' ? 'instagram' : 'claude', places, sources: data.sources || [], sites: data.sites || [] });
          total += res.places; extraSources += res.sources || 0;
          mapState.city = city;
        }
        for (const f of file.files || []) {
          const text = await f.text();
          const listName = f.name.replace(/\.(csv|json|geojson)$/i, '');
          let places = [];
          if (/\.csv$/i.test(f.name)) {
            places = parseCsv(text).map((r) => {
              const name = r.title || r.name || r['titel'];
              const c = coordsFromUrl(r.url);
              return name ? { name, city: listCity.value.trim() || mapState.city, lat: c && c.lat, lng: c && c.lng, category: guessCat(name + ' ' + (r.note || '') + ' ' + (r.tags || '')), why: r.note || r.comment || null, list: listName } : null;
            }).filter(Boolean);
          } else {
            const data = JSON.parse(text);
            if (data.type === 'FeatureCollection') places = fromTakeout(data, listCity.value.trim() || mapState.city).map((p) => ({ ...p, list: listName === 'Saved Places' ? 'Starred' : listName }));
            else if (Array.isArray(data.places)) { places = data.places; }
          }
          await fillCoords(places, listCity.value.trim() || mapState.city);
          status.textContent = 'Saving ' + f.name + '…';
          const byCity = new Map();
          places.forEach((p) => { const c = p.city || listCity.value.trim() || mapState.city; if (!byCity.has(c)) byCity.set(c, []); byCity.get(c).push(p); });
          for (const [c, ps] of byCity) await send(c, ps, { source: 'google', list: listName });
          total += places.length;
        }
        if (!ta.value.trim() && !(file.files || []).length) throw new Error('Paste Claude’s answer or pick a file first.');
        await loadPlaces(true);
        s.close();
        toast(total + (total === 1 ? ' place' : ' places') + ' imported' + (extraSources ? ' · ' + extraSources + ' new crews' : ''));
        go('#/map/' + encodeURIComponent(mapState.city)); rerender();
      } catch (e) { status.textContent = ''; toast(e.message); btn.disabled = false; }
    });
  }

  function renderEvents(list, folder, rerender) {
    const prefs = (eventsData && eventsData.prefs) || { city: 'Wien', likes: '', sources: [], hashtags: [] };
    const today = todayStr();
    list.append(eventFinder(prefs, rerender));
    if (!isDemo()) list.append(h('a', { class: 'loose places-link', href: '#/map/' + encodeURIComponent(finder.city || prefs.city || 'Wien') }, line('pin'),
      h('span', { text: 'Map – all our places, by kind' }), line('chevron', 'go')));

    const finds = (eventsData && eventsData.finds) || [];
    const lastSearch = finds.find((f) => (f.kind === 'search' || f.kind === 'websearch') && f.date_to >= today);
    if (lastSearch) {
      const card = findCard(lastSearch, 'Found: ' + shortDate(lastSearch.date_from) + (lastSearch.date_to !== lastSearch.date_from ? ' – ' + shortDate(lastSearch.date_to) : '') + (lastSearch.city ? ' · ' + lastSearch.city : ''));
      // The quick search reads your accounts' posts and a few calendars; the whole web costs more, so it's a second step.
      if (lastSearch.kind === 'search' && lastSearch.status === 'ready' && !finder.busy) {
        const none = !(lastSearch.events || []).length;
        card.append(h('p', { class: 'hint', style: 'margin:10px 0 6px', text: none ? 'Nothing fitting in your accounts’ posts and your calendars.' : 'From your accounts’ Instagram posts and your calendars. Missing something?' }),
          h('button', { class: 'btn secondary small', type: 'button', text: 'Search the whole web too · ~3 ct', onclick: async () => {
            finder.busy = true; rerender();
            try {
              const f = await api('POST', '/events/find', { q: lastSearch.query, city: lastSearch.city, from: lastSearch.date_from, to: lastSearch.date_to, web: true });
              eventsData.finds = [f, ...(eventsData.finds || []).filter((x) => x.id !== f.id)]; saveCache();
            } catch (err) { toast(err.message); }
            finder.busy = false; rerender();
          } }));
      }
      list.append(card);
    }

    // Saved events, by date
    let saved = eventItems();
    if (folder && !isEventsTopic(folder)) { const ids = descendantIds(folder.id); saved = saved.filter((i) => ids.has(i.folder_id)); }
    else { const evTop = childrenOf(null).find(isEventsTopic); if (evTop) { const ids = descendantIds(evTop.id); saved = saved.concat(items.filter((i) => !i.event && i.folder_id && ids.has(i.folder_id))); } }
    const kinds = new Set(saved.map((i) => i.event && i.event.kind));
    const filters = KIND_FILTERS.filter(([, , ks]) => ks.some((k) => kinds.has(k)));
    list.append(h('div', { class: 'section-title' }, 'Saved events'));
    if (filters.length >= 2) {
      const row = h('div', { class: 'facets', role: 'group', 'aria-label': 'Kind' },
        subChip('All', !eventKind, () => { eventKind = ''; rerender(); }),
        filters.map(([k, label]) => subChip(label, eventKind === k, () => { eventKind = eventKind === k ? '' : k; rerender(); })));
      list.append(row);
    }
    const want = eventKind && (KIND_FILTERS.find(([k]) => k === eventKind) || [])[2];
    if (want) saved = saved.filter((i) => i.event && want.includes(i.event.kind));
    if (!saved.length) {
      list.append(h('div', { class: 'empty' }, h('strong', { text: 'No events saved yet' }),
        'Keep events from a search above, or save an Instagram post of a party, concert or food pop-up – the AI reads date, time and place.'));
    }
    const groups = {};
    saved.forEach((i) => { const b = i.event ? bucketOf(i.event, today) : 'nodate'; (groups[b] = groups[b] || []).push(i); });
    const byStart = (a, b) => ((a.event && a.event.starts) || '9').localeCompare((b.event && b.event.starts) || '9');
    BUCKETS.forEach(([b, label]) => {
      if (!groups[b]) return;
      list.append(h('div', { class: 'mini-title', text: label }));
      list.append(h('div', { class: 'ev-list' }, groups[b].sort(byStart).map((i) => i.event ? savedEventRow(i) : itemCard(i))));
    });
    if (groups.past) list.append(h('details', { class: 'past' }, h('summary', { text: 'Past events (' + groups.past.length + ')' }),
      h('div', { class: 'ev-list' }, groups.past.sort(byStart).reverse().map(savedEventRow))));

    list.append(eventPrefsPanel(prefs));
  }

  function eventPanel(i) {
    const e = i.event;
    const where = [e.venue, e.address, e.address && e.city && e.address.includes(e.city) ? null : e.city].filter(Boolean).join(', ');
    const mapHref = where ? (isIOS ? 'https://maps.apple.com/?q=' : 'https://www.google.com/maps/search/?api=1&query=') + encodeURIComponent(where) : null;
    const whenText = e.starts
      ? asDate(e.starts).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + (timeOf(e.starts) ? ', ' + timeOf(e.starts) : '') + (e.ends ? ' – ' + (e.ends.slice(0, 10) !== e.starts.slice(0, 10) ? shortDate(e.ends) + ' ' : '') + timeOf(e.ends) : '')
      : e.date_text || 'Date not known';
    return h('div', { class: 'panel event' },
      h('h3', null, h('span', { class: 'with-ico' }, line(evKind(e)[0]), evKind(e)[1]), e.starts && bucketOf(e, todayStr()) === 'past' ? h('span', { class: 'chef-course', text: 'Over' }) : null),
      h('div', { class: 'facts' }, h('span', { class: 'with-ico' }, line('clock', 'sm'), whenText), e.price ? h('span', { class: 'with-ico' }, line('ticket', 'sm'), e.price) : null),
      where ? h('div', { class: 'with-ico' }, line('pin', 'sm'), mapHref ? h('a', { href: mapHref, target: '_blank', rel: 'noopener', text: where }) : where) : null,
      e.recurring ? h('div', { class: 'hint with-ico' }, line('repeat', 'sm'), e.recurring) : null,
      h('div', { class: 'row', style: 'margin-top:12px' },
        e.starts ? h('button', { class: 'btn small', onclick: () => addToCalendar(i) }, 'Add to calendar') : null,
        e.url && e.url !== i.url ? h('a', { class: 'btn small secondary', href: e.url, target: '_blank', rel: 'noopener' }, 'Tickets & info') : null));
  }

  // A calendar file (.ics) – on the iPhone this opens “Add to Calendar”.
  function addToCalendar(i) {
    const e = i.event;
    const esc = (t) => String(t || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/[,;]/g, (c) => '\\' + c);
    const stamp = (v) => v.replace(/[-:]/g, '') + (v.length === 10 ? '' : '00');
    const allDay = e.starts.length === 10;
    let end = e.ends || null;
    if (!end && allDay) end = plusDays(e.starts, 1);
    if (!end) { const t = new Date(asDate(e.starts).getTime() + 3 * 3600000); end = dayStr(t) + 'T' + pad2(t.getHours()) + ':' + pad2(t.getMinutes()); } // unknown end: 3 hours
    if (allDay && end.length > 10) end = end.slice(0, 10);
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Our Library//Events//EN', 'BEGIN:VEVENT',
      'UID:' + i.id + '@our-library', 'DTSTAMP:' + new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'),
      (allDay ? 'DTSTART;VALUE=DATE:' : 'DTSTART:') + stamp(e.starts), (allDay ? 'DTEND;VALUE=DATE:' : 'DTEND:') + stamp(end),
      'SUMMARY:' + esc(e.name || i.title), 'LOCATION:' + esc([e.venue, e.address, e.city].filter(Boolean).join(', ')),
      'DESCRIPTION:' + esc([e.summary, e.price, e.url || i.url].filter(Boolean).join('\n')), 'URL:' + (e.url || i.url),
      'END:VEVENT', 'END:VCALENDAR'];
    const a = h('a', { href: 'data:text/calendar;charset=utf-8,' + encodeURIComponent(lines.join('\r\n')), download: (e.name || 'event').replace(/[^\w\- ]+/g, '').slice(0, 40) + '.ics' });
    document.body.appendChild(a); a.click(); a.remove();
  }

  function matches(i, q) {
    const hay = [i.title, i.summary, i.caption, i.note, i.author, pathLabel(i.folder_id),
      (i.tags || []).join(' '),
      i.recipe ? (i.recipe.ingredients || []).map((x) => x.item).join(' ') : '',
      (i.places || []).map((p) => [p.name, p.city, p.area, p.kind, p.note].join(' ')).join(' '),
      (i.tips || []).join(' '),
      i.event ? [i.event.name, i.event.venue, i.event.address, i.event.city, i.event.date_text, evKind(i.event)[1]].join(' ') : '',
      i.chef ? [i.chef.course, i.chef.difficulty, i.chef.refinement, i.chef.season_note, (i.chef.upgrades || []).join(' '),
        (i.chef.local_seasonal || []).map((x) => x.ingredient + ' ' + x.suggestion).join(' ')].join(' ') : ''].join(' ').toLowerCase();
    return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
  }

  function renderSearch(list, q, top, rerender) {
    const inTop = top ? descendantIds(top.id) : null;
    if (top) list.append(h('div', { class: 'scope' }, h('span', { text: 'Searching in ' + top.name }),
      h('button', { class: 'linkish', text: 'Search everywhere', onclick: () => { keepQuery = true; go('#/'); } })));
    const folderHits = folders.filter((f) => f.name.toLowerCase().includes(q.toLowerCase()) && (!inTop || inTop.has(f.id)));
    if (folderHits.length) {
      list.append(h('div', { class: 'section-title' }, 'Folders'));
      const g = h('div', { class: 'folders' }); folderHits.forEach((f) => g.append(folderTile(f))); list.append(g);
    }
    list.append(h('div', { class: 'section-title' }, h('span', { text: 'In your library' }), viewToggle(rerender)));
    renderItems(list, items.filter((i) => matches(i, q) && (!inTop || (i.folder_id && inTop.has(i.folder_id)))), 'Nothing saved matches “' + q + '”' + (top ? ' in ' + top.name : '') + '.', true);

    const short = '“' + (q.length > 40 ? q.slice(0, 40) + '…' : q) + '”';
    list.append(h('div', { class: 'panel claude' },
      h('p', { style: 'margin:0 0 10px', text: 'Got a question? The assistant reads through everything you saved and answers it.' }),
      inApp() ? h('button', { class: 'btn', onclick: () => openAsk(q) }, 'Ask: ' + short)
        : askClaudeBtn('Ask Claude: ' + short, 'Schau in unserer Library nach und beantworte: ' + q)));

    list.append(h('div', { class: 'section-title' }, 'Find something new'));
    list.append(h('div', { class: 'panel', style: 'margin-top:0' },
      h('p', { style: 'margin:0 0 12px', text: 'Look for Instagram posts and reels about “' + q + '” – with Instagram Focus there’s no feed, off-topic results are dimmed and every post you open has a Save button for this library.' }),
      h('div', { class: 'row' },
        h('a', { class: 'btn', target: '_blank', rel: 'noopener', href: igFind(q) }, 'Search on Instagram'),
        h('a', { class: 'btn secondary', target: '_blank', rel: 'noopener', href: 'https://www.google.com/search?q=' + encodeURIComponent(q) }, 'Whole web'))));
    const favs = creatorsFor(q).slice(0, 8);
    if (favs.length) {
      list.append(h('div', { class: 'section-title' }, 'Your creators for this'));
      list.append(h('div', { class: 'chips' }, favs.map(creatorChip)));
    }
  }

  function renderItems(list, arr, emptyText, showPath) {
    if (!arr.length) { list.append(h('div', { class: 'empty', text: emptyText })); return; }
    const box = h('div', { class: view === 'list' ? 'rows' : 'grid' });
    arr.forEach((i) => box.append(itemCard(i, showPath)));
    list.append(box);
  }

  function statusBadge(i) {
    if (isBusy(i)) return h('span', { class: 'badge' }, h('span', { class: 'spinner' }), i.status === 'processing' ? 'AI…' : 'Reading…');
    if (isNew(i)) return h('span', { class: 'badge new', text: 'New' });
    if (i.status === 'needs_caption') return h('span', { class: 'badge warn', text: 'Needs caption' });
    if (i.status === 'error') return h('span', { class: 'badge err', text: 'Problem' });
    if (i.event && (i.event.starts || i.event.date_text)) return h('span', { class: 'badge', text: i.event.starts ? shortDate(i.event.starts) : i.event.date_text });
    if (i.content_type === 'recipe' && i.recipe) return h('span', { class: 'badge', text: 'Recipe' });
    if (i.places && i.places.length) return h('span', { class: 'badge', text: i.places.length + (i.places.length === 1 ? ' place' : ' places') });
    return null;
  }

  // A saved post: a compact row in the list view (more fits on the screen), a tile in the tile view.
  function itemCard(i, showPath) {
    // Lists and grids use the small preview when there is one for this cover (30 KB instead of 300).
    const src = thumbOf(i) || coverUrl(i.cover_path);
    const title = i.title || (isBusy(i) ? 'Reading the post…' : hostOf(i.url));
    const who = i.author ? '@' + i.author.replace(/^@/, '') : hostOf(i.url);
    const where = i.folder_id ? pathLabel(i.folder_id) + (i.auto_filed ? ' · sorted by AI' : '') : 'No topic yet';
    if (view === 'list') {
      return h('button', { class: 'card line', 'data-item': i.id, onclick: () => go('#/item/' + i.id) },
        h('span', { class: 'thumb' }, src ? h('img', { src, alt: '', loading: 'lazy', decoding: 'async' }) : line(i.event ? evKind(i.event)[0] : i.folder_id ? topicIcon(topOf(i.folder_id)) : 'folder'),
          i.source === 'instagram' && src ? h('span', { class: 'play' }, icon('play')) : null),
        h('span', { class: 'meta' },
          h('span', { class: 'title', text: title }),
          h('span', { class: 'sub', text: showPath ? who + ' · ' + where : who + (i.summary ? ' · ' + i.summary : '') })),
        statusBadge(i));
    }
    return h('button', { class: 'card', 'data-item': i.id, onclick: () => go('#/item/' + i.id) },
      h('div', { class: 'cover' },
        src ? h('img', { src, alt: '', loading: 'lazy', decoding: 'async' }) : h('div', { class: 'ph', text: hostOf(i.url) }),
        statusBadge(i),
        i.source === 'instagram' ? h('span', { class: 'play' }, icon('play')) : null),
      h('div', { class: 'meta' },
        h('div', { class: 'title', text: title }),
        h('div', { class: 'sub', text: showPath ? where : who })));
  }

  function thumbOf(i) { return i.extra && i.extra.thumb_path && i.extra.thumb_of === i.cover_path ? coverUrl(i.extra.thumb_path) : null; }
  function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return u; } }

  /* ================================================================ *
   * Sheets
   * ================================================================ */
  // On a computer: Esc closes the top panel, “/” jumps to the search.
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    if (e.key === 'Escape') {
      const open = [...document.querySelectorAll('.sheet')].pop();
      if (open) { e.preventDefault(); const b = open.querySelector('.topbar .icon-btn[aria-label=Close]'); if (b) b.click(); else { open.remove(); if (!document.querySelector('.sheet')) document.body.style.overflow = ''; } }
      else if (typing) e.target.blur();
    } else if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !document.querySelector('.sheet')) {
      const q = document.querySelector('.search input'); if (q) { e.preventDefault(); q.focus(); }
    }
  });
  function closeSheets() { document.querySelectorAll('.sheet').forEach((s) => s.remove()); document.body.style.overflow = ''; }
  function sheet(title, body, opts) {
    opts = opts || {};
    const close = opts.onClose || (() => { s.remove(); if (!document.querySelector('.sheet')) document.body.style.overflow = ''; });
    const s = h('div', { class: 'sheet', role: 'dialog', 'aria-label': title },
      h('header', { class: 'topbar' }, h('div', { class: 'topbar-row' },
        h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: close }, icon('back')),
        h('h1', { text: title, style: 'font-size:18px' }),
        opts.action || null)),
      h('div', { class: 'sheet-body' }, body));
    document.body.appendChild(s);
    document.body.style.overflow = 'hidden';
    return { el: s, close };
  }

  /* ---------- add a link ---------- */
  function folderOptions(selected, includeAuto) {
    const opts = [];
    if (includeAuto) opts.push(h('option', { value: '__auto', text: 'Let the AI choose' }));
    opts.push(h('option', { value: '', text: 'No topic yet' }));
    const walk = (parent, depth) => childrenOf(parent).forEach((f) => {
      opts.push(h('option', { value: f.id, text: '  '.repeat(depth) + f.name, selected: f.id === selected }));
      walk(f.id, depth + 1);
    });
    walk(null, 0);
    return opts;
  }

  function openAdd(folderId) {
    const url = h('input', { class: 'input', type: 'text', inputmode: 'url', placeholder: 'https://www.instagram.com/reel/…', autocomplete: 'off', autocapitalize: 'off' });
    const folder = h('select', { class: 'input' }, folderOptions(folderId, true));
    if (!folderId) folder.value = '__auto';
    const note = h('textarea', { class: 'input', placeholder: 'Optional note, e.g. “for Sunday dinner”', rows: 3 });
    const save = h('button', { class: 'btn block', type: 'submit', text: 'Save' });

    const paste = h('button', { class: 'btn secondary', type: 'button', text: 'Paste', onclick: async () => {
      try { url.value = (await navigator.clipboard.readText()).trim(); } catch (e) { url.focus(); toast('Long-press the field and choose Paste'); }
    } });

    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault();
      if (!url.value.trim()) return url.focus();
      save.disabled = true; save.textContent = 'Saving…';
      try {
        const body = { url: url.value.trim(), note: note.value.trim() };
        if (folder.value !== '__auto') body.folder_id = folder.value || null;
        const item = await api('POST', '/items', body);
        items.unshift(item); saveCache();
        s.close(); render(); startPolling();
        toast(folder.value === '__auto' ? 'Saved – the AI is reading and sorting it' : 'Saved – reading the post…');
      } catch (err) { toast(err.message); save.disabled = false; save.textContent = 'Save'; }
    } },
      h('label', { class: 'field', text: 'Link to a post, reel or recipe page' }),
      h('div', { class: 'row', style: 'flex-wrap:nowrap' }, url, paste),
      h('label', { class: 'field', text: 'Topic & category' }), folder,
      h('div', { class: 'hint', text: 'With “Let the AI choose”, it goes into the best matching topic and category.' }),
      h('label', { class: 'field', text: 'Note' }), note,
      h('div', { style: 'margin-top:20px' }, save));
    const s = sheet('Save a link', form);
    setTimeout(() => url.focus(), 250);
  }

  /* ---------- folders ---------- */
  async function createFolder(parentId) {
    const parent = parentId ? byId().get(parentId) : null;
    const name = prompt(parent ? 'New category in “' + parent.name + '”, e.g. “Desserts” or “Italian”' : 'New topic – it shows up in the menu, e.g. “Cooking”, “Travel” or “AI & Tech”');
    if (!name || !name.trim()) return;
    try {
      const body = { name: name.trim(), parent_id: parentId };
      if (!parentId) body.position = childrenOf(null).reduce((m, t) => Math.max(m, t.position || 0), 0) + 1;
      const f = await api('POST', '/folders', body);
      folders.push(f); saveCache();
      if (!parentId) go('#/folder/' + f.id); else render();
      toast(parentId ? 'Category added' : 'Topic added – pick an icon for it under •••');
    } catch (e) { toast(e.message); }
  }

  function folderMenu(folder) {
    const isTopic = !folder.parent_id;
    const kind = isTopic ? 'topic' : 'category';
    const s = sheet(folder.name, h('div', null,
      h('div', { class: 'row', style: 'flex-direction:column;align-items:stretch' },
        h('button', { class: 'btn secondary', text: 'Rename', onclick: async () => {
          const name = prompt('Rename ' + kind, folder.name);
          if (!name || !name.trim()) return;
          try { await api('PATCH', '/folders/' + folder.id, { name: name.trim() }); s.close(); await refresh(); } catch (e) { toast(e.message); }
        } }),
        isTopic ? h('button', { class: 'btn secondary with-ico', onclick: () => { s.close(); iconPicker(folder); } }, line(topicIcon(folder)), 'Change icon') : null,
        isTopic ? h('div', { class: 'row', style: 'flex-wrap:nowrap' },
          h('button', { class: 'btn secondary', style: 'flex:1', text: 'Move up in the menu', onclick: () => { s.close(); moveTopic(folder, -1); } }),
          h('button', { class: 'btn secondary', style: 'flex:1', text: 'Move down', onclick: () => { s.close(); moveTopic(folder, 1); } })) : null,
        h('button', { class: 'btn secondary', text: 'Add a category inside', onclick: () => { s.close(); createFolder(folder.id); } }),
        h('button', { class: 'btn secondary', text: isTopic ? 'Move into another topic' : 'Move to another topic or category', onclick: () => { s.close(); pickFolder('Move “' + folder.name + '” into…', folder.parent_id, async (target) => {
          try { await api('PATCH', '/folders/' + folder.id, { parent_id: target }); await refresh(); } catch (e) { toast(e.message); }
        }, descendantIds(folder.id)); } }),
        h('button', { class: 'btn danger', text: 'Delete ' + kind, onclick: async () => {
          if (!confirm('Delete “' + folder.name + '”? Its posts and categories move up one level, nothing is lost.')) return;
          try { await api('DELETE', '/folders/' + folder.id); s.close(); go(folder.parent_id ? '#/folder/' + folder.parent_id : '#/'); await refresh(); } catch (e) { toast(e.message); }
        } }))));
  }

  function iconPicker(folder) {
    const current = topicIcon(folder);
    const s = sheet('Icon for ' + folder.name, h('div', { class: 'icon-pick' }, TOPIC_ICONS.map(([key, label]) =>
      h('button', { type: 'button', class: key === current ? 'on' : '', 'aria-label': label, 'aria-pressed': key === current ? 'true' : 'false', title: label, onclick: async () => {
        try { await api('PATCH', '/folders/' + folder.id, { icon: key }); s.close(); await refresh(); } catch (e) { toast(e.message); }
      } }, line(key), h('span', { text: label })))));
  }

  // Menu order: swap with the neighbour, then save the positions that changed.
  async function moveTopic(topic, dir) {
    const order = topics(); // Events has its own place at the top of the menu
    const i = order.findIndex((t) => t.id === topic.id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return toast(dir < 0 ? 'Already at the top' : 'Already at the bottom');
    [order[i], order[j]] = [order[j], order[i]];
    const changed = order.map((t, k) => ({ t, pos: k + 1 })).filter(({ t, pos }) => t.position !== pos);
    changed.forEach(({ t, pos }) => { t.position = pos; });
    render();
    try { await Promise.all(changed.map(({ t, pos }) => api('PATCH', '/folders/' + t.id, { position: pos }))); }
    catch (e) { toast(e.message); refresh(); }
  }

  function pickFolder(title, current, onPick, exclude) {
    const list = h('ul', { class: 'pick' });
    const add = (id, label, depth) => list.append(h('li', null, h('button', {
      class: (id || null) === (current || null) ? 'current' : '', style: 'padding-left:' + (12 + depth * 18) + 'px',
      onclick: () => { s.close(); onPick(id); },
    }, label)));
    add(null, 'Top level (own topic) / no topic', 0);
    const walk = (parent, depth) => childrenOf(parent).forEach((f) => { if (exclude && exclude.has(f.id)) return; add(f.id, f.name, depth); walk(f.id, depth + 1); });
    walk(null, 1);
    const s = sheet(title, list);
  }

  /* ---------- item detail ---------- */
  function openItem(id) {
    const i = items.find((x) => x.id === id);
    if (!i) { if (items.length) go('#/'); return; }
    closeSheets();
    const body = h('div');
    const s = sheet(i.title || 'Saved post', body, {
      onClose: () => { history.length > 1 && route().kind === 'item' ? history.back() : go(i.folder_id ? '#/folder/' + i.folder_id : '#/'); },
      action: h('button', { class: 'icon-btn', 'aria-label': 'More', onclick: () => itemMenu(i) }, icon('more')),
    });
    fillItem(body, i);
    if (isBusy(i)) {
      const t = setInterval(async () => {
        if (!document.body.contains(s.el)) return clearInterval(t);
        await refresh();
        const fresh = items.find((x) => x.id === id);
        if (fresh && !isBusy(fresh)) { clearInterval(t); body.textContent = ''; fillItem(body, fresh); s.el.querySelector('h1').textContent = fresh.title || 'Saved post'; }
      }, 3000);
    }
  }

  function fillItem(sheetBody, i) {
    // Picture on the left and the text on the right on a wide screen; one column on the phone.
    const body = h('div', { class: 'detail-main' });
    const src = coverUrl(i.cover_path);
    // An Instagram post looks like in the feed: profile, the picture or video right here, likes, the caption.
    if (i.source === 'instagram' && i.ig_code && !isDemo()) {
      const u = String(i.author || '').replace(/^@/, '') || 'instagram';
      const base = { u, code: i.ig_code, permalink: i.url, at: Date.parse(i.created_at) || Date.now(), img: src || null, thumb: thumbOf(i), video: null, poster: null,
        reel: /\/reels?\//.test(i.url || ''), text: i.caption || '', pic: null, likes: null, comments: null };
      const side = h('div', { class: 'detail-side detail-post' });
      const show = (x) => { side.textContent = ''; const c = feedPostCard(x, '', null, false, x.video ? () => openReels([x], 0) : null); c.querySelector('.fp-who small').textContent = 'Saved post';
        // A saved post shows its whole caption.
        const t = c.querySelector('.fp-text'); if (t) t.classList.add('open'); const mo = c.querySelector('.fp-more'); if (mo) mo.remove();
        side.append(c); };
      show(base);
      sheetBody.append(h('div', { class: 'detail' }, side, body));
      // Fresh links from Instagram's API (professional accounts): the video plays here, likes and profile picture show.
      itemMediaOf(i.id).then((m) => {
        if (!side.isConnected) return;
        // Nothing from Instagram: keep our own picture (no Instagram frame); its player only when there is no picture at all.
        // A carousel we couldn't read picture by picture also uses Instagram's player, so it can still be swiped.
        // A reel Instagram hands out no file for (licensed music): it only plays on Instagram – say so on our picture.
        if (m && m.found && !m.video && !m.slides && (base.reel || m.reel)) { show({ ...base, img: base.img || m.image || null, pic: m.pic || null, likes: m.likes, comments: m.comments, note: 'Instagram only plays this reel in its own app (licensed music) – tap to watch it there.' }); return; }
        if (!m || !m.found) { show(base.img && !base.reel && m && 'carousel' in m && !m.carousel ? { ...base, pic: (m && m.pic) || null } : { ...base, img: null, poster: base.img || 'x', reel: base.reel, pic: (m && m.pic) || null }); return; }
        show({ ...base, img: m.slides ? null : (m.video ? null : (base.img || m.image)), video: m.video || null, poster: m.poster || base.img,
          reel: base.reel || !!m.reel, pic: m.pic || null, likes: m.likes, comments: m.comments, slides: m.slides || undefined });
      }).catch(() => {});
    }
    const media = h('div', { class: 'media' });
    const showPlayer = () => {
      media.textContent = '';
      if (isDemo()) { media.append(h('div', { class: 'demo-video', text: 'In the real app, the Instagram video plays right here.' })); return; }
      media.append(h('iframe', { src: 'https://www.instagram.com/p/' + encodeURIComponent(i.ig_code) + '/embed/', allow: 'autoplay; encrypted-media; picture-in-picture', allowfullscreen: true, loading: 'lazy', title: 'Instagram post' }));
    };
    if (i.source === 'instagram' && i.ig_code && !isDemo()) { /* shown above, like in the feed */ }
    else if (i.source === 'instagram' && i.ig_code) {
      if (src) media.append(h('img', { src, alt: '' }), h('button', { class: 'bigplay', 'aria-label': 'Play', onclick: showPlayer }, h('span', null, icon('play'))));
      else showPlayer();
    } else if (src) {
      media.append(h('img', { src, alt: '' }));
    }
    if (!(i.source === 'instagram' && i.ig_code && !isDemo())) sheetBody.append(h('div', { class: 'detail' }, h('div', { class: 'detail-side' }, media), body));

    body.append(h('div', { class: 'detail-title', text: i.title || (isBusy(i) ? 'Reading the post…' : hostOf(i.url)) }));
    body.append(h('div', { class: 'detail-sub' },
      i.author ? '@' + i.author.replace(/^@/, '') + ' · ' : '',
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); moveItem(i); } }, pathLabel(i.folder_id)),
      i.auto_filed && i.folder_id ? ' (sorted by AI – tap to change)' : ''));
    if (i.summary) body.append(h('p', { text: i.summary, style: 'margin:10px 0 0' }));
    if (i.tags && i.tags.length) body.append(h('div', { class: 'chips' }, i.tags.map((t) => h('button', { class: 'chip', text: t, onclick: () => { query = t; keepQuery = true; go('#/'); } }))));

    if (isBusy(i)) body.append(h('div', { class: 'notice', text: 'Reading the caption and picture… this takes a few seconds.' }));
    if (isNew(i)) body.append(h('div', { class: 'panel claude' },
      h('p', { style: 'margin:0 0 10px', text: 'Not analysed yet. The assistant sorts it, writes up the recipe and adds the chef’s notes.' }),
      inApp() ? h('button', { class: 'btn', onclick: async (e) => {
          e.currentTarget.disabled = true;
          try { await api('POST', '/items/' + i.id + '/reprocess', {}); toast('Analysing…'); await refresh(); startPolling(); openItem(i.id); } catch (err) { toast(err.message); e.currentTarget.disabled = false; }
        } }, 'Analyse now')
        : askClaudeBtn('Analyse in Claude', 'Werte diesen Eintrag in unserer Library aus (id ' + i.id + '): sortieren, Rezept aufbereiten, Küchenchef-Auswertung.')));
    if (i.error) body.append(h('div', { class: 'notice' + (i.status === 'error' ? ' err' : ''), text: i.error }));
    // Recipes are often only in the video: read its pictures (and what is said) once.
    if (inApp() && i.source === 'instagram' && i.ig_code && !isBusy(i)) {
      const done = i.extra && i.extra.frames_at;
      body.append(h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn secondary small', type: 'button', text: done ? 'Read the video again' : 'Read the video too', onclick: async (e) => {
        const b = e.currentTarget; b.disabled = true; b.textContent = 'Reading the video…';
        if (await readVideo(i)) { await refresh(); startPolling(); openItem(i.id); } else { b.disabled = false; b.textContent = 'Read the video too'; }
      } })));
    }
    if (i.status === 'needs_caption' || i.status === 'error') body.append(captionPaster(i, true));

    if (i.event) body.append(eventPanel(i));
    if (i.recipe) body.append(recipePanel(i));
    if (i.recipe && i.chef) body.append(chefPanel(i.chef));
    if (i.places && i.places.length) body.append(placesPanel(i.places));
    if (i.tips && i.tips.length) body.append(h('div', { class: 'panel' }, h('h3', { text: 'Tips' }), h('ul', { class: 'tips' }, i.tips.map((t) => h('li', { text: t })))));
    if (!isBusy(i) && !isNew(i)) body.append(h('div', { class: 'row', style: 'margin-top:14px' },
      inApp() ? h('button', { class: 'btn secondary', onclick: () => openAsk('', i) }, icon('ask'), 'Ask about this')
        : askClaudeBtn('Ask Claude about this', 'Zu unserem Library-Eintrag „' + (i.title || i.url) + '“ (id ' + i.id + '): ', 'secondary')));

    // Note
    const note = h('textarea', { class: 'input', placeholder: 'Add a note…', rows: 3 });
    note.value = i.note || '';
    note.addEventListener('blur', async () => {
      if (note.value === (i.note || '')) return;
      try { const u = await api('PATCH', '/items/' + i.id, { note: note.value }); Object.assign(i, u); saveCache(); toast('Note saved'); } catch (e) { toast(e.message); }
    });
    body.append(h('div', { class: 'panel' }, h('h3', { text: 'Our note' }), note));

    if (i.caption && !(i.source === 'instagram' && i.ig_code && !isDemo())) body.append(h('div', { class: 'panel' }, h('details', null, h('summary', { text: i.source === 'instagram' ? 'Original caption' : 'Page text' }), h('div', { class: 'caption', text: i.caption.slice(0, 6000) }))));

    body.append(h('div', { class: 'row', style: 'margin-top:20px' },
      h('a', { class: 'btn secondary', href: i.source === 'instagram' && /^https:\/\/(www\.)?instagram\.com\//.test(i.url) ? igHref(i.url) : i.url, target: '_blank', rel: 'noopener' }, i.source === 'instagram' ? 'Open on Instagram' : 'Open website'),
      h('button', { class: 'btn secondary', text: 'Move', onclick: () => moveItem(i) })));
  }

  function recipePanel(i) {
    const r = i.recipe;
    const panel = h('div', { class: 'panel' });
    panel.append(h('h3', null, 'Recipe', h('button', { class: 'link-btn', text: 'Edit', onclick: () => editRecipe(i) })));
    const facts = [r.servings && 'Serves ' + r.servings, r.total_time].filter(Boolean);
    if (facts.length) panel.append(h('div', { class: 'facts' }, facts.map((f) => h('span', { text: f }))));
    if (r.ingredients && r.ingredients.length) {
      panel.append(h('div', { class: 'group-name', text: 'Ingredients' }));
      let group = null; let ul = null;
      r.ingredients.forEach((ing) => {
        if (!ul || (ing.group || null) !== group) {
          group = ing.group || null;
          if (group) panel.append(h('div', { class: 'group-name', style: 'text-transform:none;letter-spacing:0', text: group }));
          ul = h('ul', { class: 'ingredients' }); panel.append(ul);
        }
        const li = h('li');
        const cb = h('input', { type: 'checkbox', 'aria-label': ing.item, onchange: () => li.classList.toggle('done', cb.checked) });
        li.append(cb, h('span', null, ing.quantity ? h('span', { class: 'qty', text: ing.quantity + ' ' }) : null, ing.item));
        ul.append(li);
      });
    }
    if (r.steps && r.steps.length) {
      panel.append(h('div', { class: 'group-name', style: 'margin-top:18px', text: 'Steps' }));
      panel.append(h('ol', { class: 'steps' }, r.steps.map((st) => h('li', { text: st }))));
    }
    if (r.notes) panel.append(h('p', { class: 'hint', text: r.notes }));
    return panel;
  }

  function chefPanel(c) {
    // Short and to the point: one line per idea, at most three per topic, the rest folded away.
    const brief = (t) => { t = String(t || '').trim(); if (t.length <= 120) return t; const m = t.match(/^.{40,120}?[.!?;](\s|$)/); return m ? m[0].trim() : t.slice(0, 117).replace(/\s+\S*$/, '') + '…'; };
    const sec = (title, arr, fn, n = 3) => (arr && arr.length)
      ? h('div', { class: 'chef-sec' }, h('div', { class: 'chef-h', text: title }), h('ul', null, arr.slice(0, n).map((x) => h('li', null, fn ? fn(x) : brief(x)))))
      : null;
    const meta = [c.refinement, c.difficulty + (c.active_time ? ' · ' + c.active_time + ' aktiv' : '')].filter(Boolean).join(' · ');
    const more = [
      sec('Lagerung & Sicherheit', c.storage_safety),
      sec('Reste verwerten', c.leftovers),
      c.season_note ? h('p', { class: 'chef-note', text: brief(c.season_note) }) : null,
    ].filter(Boolean);
    return h('div', { class: 'panel chef' },
      h('div', { class: 'chef-top' },
        h('h3', null, 'Küchenchef'),
        h('span', { class: 'chef-meta' }, meta, ' · ', h('span', { class: c.in_season_now ? 'ok' : 'warn', text: c.in_season_now ? 'Saison' : 'nicht Saison' })),
        c.course ? h('span', { class: 'chef-course', text: c.course }) : null),
      c.verdict ? h('p', { class: 'chef-verdict', text: brief(c.verdict) }) : null,
      (c.warnings && c.warnings.length) ? h('div', { class: 'chef-warn' }, c.warnings.slice(0, 2).map((w) => h('div', { class: 'with-ico' }, line('warn', 'sm'), brief(w)))) : null,
      h('div', { class: 'chef-grid' },
        sec('Verfeinern', c.upgrades),
        sec('Regional & saisonal', c.local_seasonal, (x) => [h('b', { text: x.ingredient + ': ' }), brief(x.suggestion)]),
        sec('Vorbereiten', c.prep_ahead, (x) => [h('b', { text: x.when + ': ' }), brief(x.what)]),
        c.pairing ? h('div', { class: 'chef-sec' }, h('div', { class: 'chef-h', text: 'Dazu trinken' }), h('p', { text: brief(c.pairing) })) : null),
      more.length ? h('details', { class: 'chef-more' }, h('summary', { text: 'Mehr vom Küchenchef' }), ...more) : null);
  }

  function placesPanel(places) {
    return h('div', { class: 'panel' }, h('h3', { text: 'Places' }), h('ul', { class: 'places' }, places.map((p) => {
      const q = [p.name, p.area, p.city].filter(Boolean).join(', ');
      return h('li', null,
        h('div', { class: 'pname' }, h('a', { href: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(q), target: '_blank', rel: 'noopener', text: p.name })),
        h('div', { class: 'pmeta', text: [p.kind, p.area, p.city].filter(Boolean).join(' · ') }),
        p.note ? h('div', { text: p.note, style: 'font-size:14px;margin-top:2px' }) : null);
    })));
  }

  function captionPaster(i, prominent) {
    const ta = h('textarea', { class: 'input', placeholder: 'Paste the caption (or type the recipe) here…', rows: 5 });
    const btn = h('button', { class: 'btn', text: 'Extract from this text', onclick: async () => {
      if (!ta.value.trim()) return ta.focus();
      btn.disabled = true; btn.textContent = 'Working…';
      try { const u = await api('POST', '/items/' + i.id + '/reprocess', { caption: ta.value.trim() }); Object.assign(i, u); startPolling(); openItem(i.id); }
      catch (e) { toast(e.message); btn.disabled = false; btn.textContent = 'Extract from this text'; }
    } });
    return h('div', { class: 'panel' }, h('h3', { text: prominent ? 'Add the caption' : 'Use different text' }),
      h('p', { class: 'hint', style: 'margin-top:0', text: 'On Instagram: tap “…more” under the post, select the caption text and copy it.' }), ta, h('div', { style: 'margin-top:10px' }, btn));
  }

  function editRecipe(i) {
    const r = i.recipe || { ingredients: [], steps: [] };
    const ing = h('textarea', { class: 'input', rows: 10 });
    ing.value = (r.ingredients || []).map((x) => (x.group ? '[' + x.group + '] ' : '') + (x.quantity ? x.quantity + ' | ' : '') + x.item).join('\n');
    const steps = h('textarea', { class: 'input', rows: 10 });
    steps.value = (r.steps || []).join('\n');
    const servings = h('input', { class: 'input', value: r.servings || '' });
    const time = h('input', { class: 'input', value: r.total_time || '' });
    const save = h('button', { class: 'btn block', text: 'Save recipe', onclick: async () => {
      const ingredients = ing.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
        const g = l.match(/^\[([^\]]+)\]\s*/); let rest = g ? l.slice(g[0].length) : l;
        const parts = rest.split('|');
        return parts.length > 1 ? { group: g ? g[1] : null, quantity: parts[0].trim() || null, item: parts.slice(1).join('|').trim() }
          : { group: g ? g[1] : null, quantity: null, item: rest };
      });
      const recipe = Object.assign({}, r, { ingredients, steps: steps.value.split('\n').map((l) => l.trim()).filter(Boolean), servings: servings.value.trim() || null, total_time: time.value.trim() || null, complete: true });
      try { const u = await api('PATCH', '/items/' + i.id, { recipe }); Object.assign(i, u); s.close(); openItem(i.id); toast('Recipe saved'); } catch (e) { toast(e.message); }
    } });
    const s = sheet('Edit recipe', h('div', null,
      h('div', { class: 'row', style: 'flex-wrap:nowrap' },
        h('div', { style: 'flex:1' }, h('label', { class: 'field', text: 'Servings' }), servings),
        h('div', { style: 'flex:1' }, h('label', { class: 'field', text: 'Total time' }), time)),
      h('label', { class: 'field', text: 'Ingredients – one per line' }), ing,
      h('div', { class: 'hint', text: 'Format: “200 g | spaghetti”. Optional section: “[Sauce] 2 tbsp | soy sauce”.' }),
      h('label', { class: 'field', text: 'Steps – one per line' }), steps,
      h('div', { style: 'margin-top:20px' }, save)));
  }

  function moveItem(i) {
    pickFolder('Move to…', i.folder_id, async (target) => {
      try { const u = await api('PATCH', '/items/' + i.id, { folder_id: target }); Object.assign(i, u); saveCache(); toast('Moved to ' + pathLabel(target)); openItem(i.id); }
      catch (e) { toast(e.message); }
    });
  }

  function itemMenu(i) {
    const s = sheet('Options', h('div', { class: 'row', style: 'flex-direction:column;align-items:stretch' },
      h('button', { class: 'btn secondary', text: 'Rename', onclick: async () => {
        const t = prompt('Title', i.title || ''); if (t == null) return;
        try { const u = await api('PATCH', '/items/' + i.id, { title: t.trim() || null }); Object.assign(i, u); s.close(); openItem(i.id); } catch (e) { toast(e.message); }
      } }),
      h('button', { class: 'btn secondary', text: 'Move to another folder', onclick: () => { s.close(); moveItem(i); } }),
      h('button', { class: 'btn secondary', text: 'Read the post again', onclick: async () => {
        try { const u = await api('POST', '/items/' + i.id + '/reprocess', {}); Object.assign(i, u); s.close(); startPolling(); openItem(i.id); } catch (e) { toast(e.message); }
      } }),
      captionPaster(i, false),
      h('button', { class: 'btn danger', text: 'Delete', style: 'margin-top:16px', onclick: async () => {
        if (!confirm('Delete this saved post for both of you?')) return;
        try { await api('DELETE', '/items/' + i.id); items = items.filter((x) => x.id !== i.id); saveCache(); closeSheets(); go(i.folder_id ? '#/folder/' + i.folder_id : '#/'); toast('Deleted'); }
        catch (e) { toast(e.message); }
      } })));
  }

  /* ---------- setup & settings ---------- */
  // A link that connects another device in one go: …/library/#connect=<setup code>
  const connectLink = (code) => location.origin + location.pathname + '#connect=' + encodeURIComponent(code);
  function encodeSetup(c) { return btoa(unescape(encodeURIComponent(JSON.stringify({ a: c.api, c: c.code })))); }
  function decodeSetup(s) {
    const o = JSON.parse(decodeURIComponent(escape(atob(s.trim()))));
    if (!o.a || !o.c) throw new Error('bad');
    return { api: o.a, code: o.c };
  }

  async function testAndSave(c, btn) {
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Connecting…';
    const prev = config; config = c;
    try { await api('GET', '/library'); store.set(CACHE_KEY, { folders: [], items: [] }); store.set(CFG_KEY, c); closeSheets(); go('#/'); await refresh(); toast('Connected'); }
    catch (e) { config = prev; toast(e.message === 'Failed to fetch' ? 'Could not reach the server – check the address' : e.message); btn.disabled = false; btn.textContent = label; }
  }

  function setupForm(onDone) {
    const setupCode = h('textarea', { class: 'input', rows: 3, placeholder: 'Paste the setup code from your partner…', autocapitalize: 'off', autocomplete: 'off' });
    const apiIn = h('input', { class: 'input', type: 'url', placeholder: 'https://xxxx.supabase.co/functions/v1/api', autocapitalize: 'off', value: config ? config.api : '' });
    const codeIn = h('input', { class: 'input', type: 'password', placeholder: 'Personal code', autocapitalize: 'off', value: config ? config.code : '' });
    const b1 = h('button', { class: 'btn block', text: 'Connect with setup code', onclick: () => {
      let c; try { c = decodeSetup(setupCode.value); } catch (e) { return toast('That setup code doesn’t look right'); }
      testAndSave(c, b1).then(onDone);
    } });
    const b2 = h('button', { class: 'btn block secondary', text: 'Connect', onclick: () => {
      if (!apiIn.value.trim() || !codeIn.value.trim()) return toast('Fill in both fields');
      testAndSave({ api: apiIn.value.trim(), code: codeIn.value.trim() }, b2).then(onDone);
    } });
    return h('div', null,
      h('div', { class: 'panel' }, h('h3', { text: 'Got a setup code?' }), setupCode, h('div', { style: 'margin-top:10px' }, b1)),
      h('div', { class: 'panel' }, h('h3', { text: 'Or enter the details' }),
        h('label', { class: 'field', style: 'margin-top:0', text: 'Server address' }), apiIn,
        h('label', { class: 'field', text: 'Your personal code' }), codeIn,
        h('div', { style: 'margin-top:14px' }, b2)),
      h('p', { class: 'hint' }, 'First time? Follow the ', h('a', { href: 'setup.html', target: '_blank' }, 'setup guide'), '.'),
      window.LibraryDemo && !onDone ? h('div', { class: 'panel claude' }, h('h3', { text: 'Just looking?' }),
        h('p', { class: 'hint', style: 'margin-top:0', text: 'Try the app with sample posts – recipes, travel, AI tips. Nothing is saved online.' }),
        h('button', { class: 'btn block', text: 'Try the demo', onclick: startDemo })) : null);
  }

  async function startDemo() {
    window.LibraryDemo.reset();
    config = { demo: true, api: 'demo', code: 'demo' };
    store.set(CFG_KEY, config);
    go('#/'); await refresh(); toast('Demo with sample posts');
  }
  function leaveDemo() {
    window.LibraryDemo.reset();
    localStorage.removeItem(CFG_KEY); localStorage.removeItem(CACHE_KEY);
    config = null; folders = []; items = []; asks = []; closeSheets(); go('#/'); render();
  }

  function renderSetup() {
    app.textContent = '';
    app.append(
      h('header', { class: 'topbar' }, h('div', { class: 'topbar-row' }, h('h1', { text: 'Our Library' }))),
      h('main', null,
        h('p', { style: 'margin:4px 0 14px;color:var(--muted)', text: 'A calm, shared place for the recipes, travel tips and ideas you save – no feed, no reels rabbit hole.' }),
        instagramSearch(),
        setupForm()));
  }

  function browserChoice() {
    const sel = h('select', { class: 'input', 'aria-label': 'Open Instagram in' },
      [['safari', 'Safari – with Instagram Focus'], ['chrome', 'Chrome – no Focus (no feed blocking, no Save button)'], ['default', 'Default browser']]
        .map(([v, t]) => h('option', { value: v, text: t })));
    sel.value = store.get(IG_BROWSER_KEY, 'safari');
    sel.addEventListener('change', () => { store.set(IG_BROWSER_KEY, sel.value); toast('Saved'); render(); });
    return h('div', { style: 'margin-top:14px' }, h('label', { class: 'hint', text: 'Open Instagram links in' }), sel);
  }

  function openSettings() {
    if (isDemo()) {
      return sheet('Settings', h('div', null,
        h('div', { class: 'panel' }, h('h3', { text: 'This is the demo' }),
          h('p', { class: 'hint', style: 'margin-top:0', text: 'Sample posts only, stored just on this device. In the real app you’d see the invite code for your partner, the Share-menu shortcut values and the Instagram import here.' }),
          h('button', { class: 'btn block', text: 'Leave the demo', onclick: leaveDemo })),
        isIOS ? h('div', { class: 'panel' }, h('h3', { text: 'Instagram' }), browserChoice()) : null));
    }
    const code = encodeSetup(config);
    const s = sheet('Settings', h('div', null,
      h('div', { class: 'panel' }, h('h3', { text: 'Add a phone or computer' }),
        h('p', { class: 'hint', style: 'margin-top:0', text: 'For your partner’s phone or your laptop: send yourself this link (AirDrop, message, email) and open it there – it connects straight away. Keep it private, it works like a password.' }),
        h('input', { class: 'input', readonly: true, value: connectLink(code) }),
        h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn', text: 'Copy link', onclick: async () => {
          try { await navigator.clipboard.writeText(connectLink(code)); toast('Copied'); } catch (e) { toast('Select the text and copy it'); }
        } })),
        h('p', { class: 'hint', text: 'Or paste this setup code into the app on the other device:' }),
        h('textarea', { class: 'input', rows: 3, readonly: true, text: code }),
        h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn secondary', text: 'Copy setup code', onclick: async () => {
          try { await navigator.clipboard.writeText(code); toast('Copied'); } catch (e) { toast('Select the text and copy it'); }
        } }))),
      h('div', { class: 'panel' }, h('h3', { text: 'Instagram Focus' }),
        h('p', { class: 'hint', style: 'margin-top:0' }, isIOS ? 'Search Instagram in Safari without the feed and save posts here with one tap. Install it once with the ' : 'Works on the computer too: install the free Tampermonkey extension for your browser (on a Mac with Safari: the Userscripts app), add the script with the ', h('a', { href: '../instagram-focus/', target: '_blank' }, 'Instagram Focus guide'), ', then connect it:'),
        h('a', { class: 'btn', href: igHref('https://www.instagram.com/#igf-setup=' + encodeURIComponent(code), true), target: '_blank', rel: 'noopener' }, 'Connect Instagram Focus'),
        isIOS ? browserChoice() : null),
      h('div', { class: 'panel' }, h('h3', { text: 'Save from the Share menu' }),
        h('p', { class: 'hint', style: 'margin-top:0' }, 'Build the “Save to our library” shortcut once using the ', h('a', { href: 'setup.html#shortcut', target: '_blank' }, 'shortcut guide'), '. You need these two values:'),
        h('label', { class: 'field', text: 'URL' }), h('input', { class: 'input', readonly: true, value: apiBase() + '/items' }),
        h('label', { class: 'field', text: 'Header x-space-code' }), h('input', { class: 'input', readonly: true, value: config.code })),
      h('details', { class: 'panel' }, h('summary', { text: 'Optional: Claude app connector' }),
        h('p', { class: 'hint', style: 'margin-top:0' }, 'Add this once in the Claude app (Settings → Connectors → Add custom connector). Then Claude can sort, analyse and answer questions about your library. ', h('a', { href: 'setup.html#claude', target: '_blank' }, 'Guide'), '. Keep this link private – it contains your personal code.'),
        h('input', { class: 'input', readonly: true, value: apiBase() + '/mcp/' + encodeURIComponent(config.code) }),
        h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn secondary', text: 'Copy connector link', onclick: async () => {
          try { await navigator.clipboard.writeText(apiBase() + '/mcp/' + encodeURIComponent(config.code)); toast('Copied'); } catch (e) { toast('Select the text and copy it'); }
        } }))),
      usagePanel(),
      importPanel(false),
      h('details', { class: 'panel' }, h('summary', { text: 'Change connection' }), setupForm(() => s.close())),
      h('button', { class: 'btn danger block', style: 'margin-top:16px', text: 'Disconnect this device', onclick: () => {
        if (!confirm('Disconnect this device? Your library stays saved online.')) return;
        localStorage.removeItem(CFG_KEY); localStorage.removeItem(CACHE_KEY); config = null; folders = []; items = []; closeSheets(); render();
      } })));
  }

  // What the AI cost this month (estimated from the tokens) and the daily limit.
  const KIND_LABEL = { analyse: 'Posts analysed', ask: 'Questions', filter: 'Instagram Focus filter', events: 'Event searches', interest: 'Interests' };
  function usagePanel() {
    const body = h('div', null, h('p', { class: 'hint', style: 'margin-top:0', text: 'Loading…' }));
    const usd = (n) => '$' + (n < 0.1 ? n.toFixed(3) : n.toFixed(2));
    const show = (u) => {
      body.textContent = '';
      if (!u.ai) { body.append(h('p', { class: 'hint', style: 'margin-top:0', text: 'No Claude API key on the server yet, so nothing is spent.' })); return; }
      body.append(h('div', { class: 'usage' },
        h('div', null, h('strong', { text: usd(u.month) }), h('span', { text: 'this month' })),
        h('div', null, h('strong', { text: usd(u.today) }), h('span', { text: 'today' + (u.limit ? ' of ' + usd(u.limit) : '') }))));
      const kinds = Object.entries(u.by_kind || {}).sort((a, b) => b[1].usd - a[1].usd);
      if (kinds.length) body.append(h('ul', { class: 'usage-list' }, kinds.map(([k, v]) =>
        h('li', null, h('span', { text: (KIND_LABEL[k] || k) + ' · ' + v.calls + '×' }), h('span', { text: usd(v.usd) })))));
      const limit = h('input', { class: 'input', type: 'number', min: '0', max: '100', step: '0.1', inputmode: 'decimal', value: String(u.limit), 'aria-label': 'Daily limit in dollars' });
      const save = h('button', { class: 'btn secondary', type: 'submit', text: 'Save' });
      body.append(h('form', { onsubmit: async (e) => {
        e.preventDefault(); save.disabled = true;
        try { show(await api('PATCH', '/usage', { daily_usd: Number(limit.value) })); toast('Daily limit saved'); } catch (err) { toast(err.message); save.disabled = false; }
      } },
        h('label', { class: 'field', text: 'Daily limit in $ (0 = no limit)' }),
        h('div', { class: 'row', style: 'flex-wrap:nowrap' }, limit, save),
        h('p', { class: 'hint', text: 'When today’s costs reach the limit, the AI pauses until tomorrow. Instagram Focus then simply shows all results. Amounts are estimates from the tokens used – the exact bill is on platform.claude.com.' })));
    };
    api('GET', '/usage').then(show).catch((e) => { body.textContent = ''; body.append(h('p', { class: 'hint', style: 'margin-top:0', text: /not found|404/i.test(e.message) ? 'Update the server code to see the costs here.' : e.message })); });
    return h('div', { class: 'panel' }, h('h3', { text: 'AI costs' }), body);
  }

  /* ---------- In-app assistant ---------- */
  async function analyseLoop(onProgress) {
    for (let guard = 0; guard < 400; guard++) {
      const r = await api('POST', '/queue/analyse');
      onProgress(r.remaining);
      if (!r.remaining || !r.done) break;
      if (guard % 3 === 2) refresh();
    }
  }
  function analyseAllBtn() {
    return h('button', { class: 'btn', onclick: async (e) => {
      const b = e.currentTarget; b.disabled = true;
      try { await analyseLoop((left) => { b.textContent = 'Analysing… ' + left + ' left'; }); toast('All analysed'); }
      catch (err) { toast(err.message); }
      refresh();
    } }, 'Analyse now');
  }

  function askBar() {
    const input = h('input', { class: 'input', id: 'askbar', type: 'text', placeholder: 'Ask your library… e.g. “What can we cook with carrots?”', enterkeyhint: 'send', autocomplete: 'off' });
    return h('form', { class: 'askbar', onsubmit: (e) => { e.preventDefault(); openAsk(input.value.trim()); } },
      icon('ask'), input, h('button', { class: 'btn', type: 'submit', text: 'Ask' }));
  }

  // Tiny, safe formatter for answers: paragraphs, "- " lists and **bold**. Text only, never HTML.
  function richText(text) {
    const wrap = h('div', { class: 'answer' });
    let list = null;
    const inline = (line) => {
      const out = h('span');
      line.split(/(\*\*[^*]+\*\*)/g).forEach((part) => {
        if (/^\*\*[^*]+\*\*$/.test(part)) out.append(h('strong', { text: part.slice(2, -2) }));
        else if (part) out.append(document.createTextNode(part));
      });
      return out;
    };
    String(text || '').split('\n').forEach((raw) => {
      const line = raw.trim();
      if (!line) { list = null; return; }
      const m = line.match(/^(?:[-•*]|\d+[.)])\s+(.*)$/);
      if (m) { if (!list) { list = h('ul'); wrap.append(list); } list.append(h('li', null, inline(m[1]))); }
      else { list = null; wrap.append(h('p', null, inline(line.replace(/^#+\s*/, '')))); }
    });
    return wrap;
  }

  function askEntry(a) {
    return h('div', { class: 'qa' },
      h('div', { class: 'q', text: a.question }),
      a.answer ? richText(a.answer) : null,
      (a.sources || []).length ? h('div', { class: 'chips' }, a.sources.filter((src) => items.some((x) => x.id === src.id)).map((src) =>
        h('button', { class: 'chip', text: src.title || 'Saved post', onclick: () => { closeSheets(); go('#/item/' + src.id); } }))) : null);
  }

  function openAsk(question, item) {
    const thread = h('div', { class: 'thread' });
    const relevant = asks.filter((a) => !item || a.item_id === item.id).slice(0, 12).reverse();
    if (!relevant.length) thread.append(h('div', { class: 'empty', style: 'padding:24px 8px' },
      h('strong', { text: item ? 'Ask anything about this post' : 'Ask your library' }),
      item ? 'For example: “Can we prepare this the day before?” or “What wine goes with it?”'
        : 'For example: “What can we cook with carrots and tomatoes?”, “Which restaurants did we save for Buenos Aires?” or “Give me an autumn menu for guests that we can prepare ahead.”'));
    else relevant.forEach((a) => thread.append(askEntry(a)));

    const ta = h('textarea', { class: 'input', id: 'askinput', rows: 2, placeholder: item ? 'Ask about “' + (item.title || 'this post') + '”…' : 'Ask a question…', enterkeyhint: 'send' });
    const send = h('button', { class: 'btn', type: 'submit', text: 'Ask' });
    const form = h('form', { class: 'askform', onsubmit: (e) => { e.preventDefault(); submit(); } }, ta, send);
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });

    async function submit() {
      const q = ta.value.trim();
      if (!q || send.disabled) return ta.focus();
      const empty = thread.querySelector('.empty'); if (empty) empty.remove();
      const pending = h('div', { class: 'qa' }, h('div', { class: 'q', text: q }), h('div', { class: 'thinking' }, h('span', { class: 'spinner' }), 'Looking through your library…'));
      thread.append(pending); pending.scrollIntoView({ block: 'end', behavior: 'smooth' });
      ta.value = ''; send.disabled = true;
      try {
        const a = await api('POST', '/ask', { question: q, item_id: item ? item.id : undefined });
        asks.unshift(a); saveCache();
        pending.replaceWith(askEntry(a));
      } catch (err) {
        pending.querySelector('.thinking').replaceWith(h('div', { class: 'notice err', text: err.message }));
        ta.value = q;
      }
      send.disabled = false;
    }

    sheet(item ? 'Ask about this post' : 'Ask your library', h('div', { class: 'askwrap' }, thread, form));
    if (question) { ta.value = question; submit(); } else setTimeout(() => ta.focus(), 50);
    setTimeout(() => { const last = thread.lastElementChild; if (last) last.scrollIntoView({ block: 'end' }); }, 30);
  }

  /* ---------- Instagram data export import ---------- */
  // Reads saved_collections.json / saved_posts.json from Instagram's "Download your information".
  // The format changes now and then, so we walk the whole file: a collection title is a
  // "Name"/"title" entry without a link, every instagram.com link after it belongs to it.
  function parseInstagramExport(data, fileName) {
    const out = [];
    let current = null;
    const isIg = (u) => typeof u === 'string' && /instagram\.com\/(?:[\w.]+\/)?(p|reel|reels|tv)\//i.test(u);
    function walk(node) {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const sm = node.string_map_data || {};
      const nameEntry = sm.Name || sm.name || sm.Collection || sm.Sammlung;
      if (nameEntry && !nameEntry.href && nameEntry.value && !Object.values(sm).some((v) => v && isIg(v.href))) current = nameEntry.value;
      if (typeof node.title === 'string' && node.title && !node.href && !node.string_map_data && !node.string_list_data) current = node.title;
      for (const k in node) {
        const v = node[k];
        if (k === 'href' && isIg(v)) out.push({ url: v, collection: current });
        else if (v && typeof v === 'object') walk(v);
      }
    }
    walk(data);
    // saved_posts.json (no collections): everything lands in the Inbox for Claude to sort.
    if (/saved_posts/i.test(fileName || '')) out.forEach((e) => { e.collection = null; });
    const seen = new Set();
    return out.filter((e) => { const k = e.url.replace(/[?#].*$/, ''); if (seen.has(k)) return false; seen.add(k); return true; })
      .map((e) => ({ url: e.url, collection: fixMojibake(e.collection) }));
  }
  // Instagram exports write non-ASCII as Latin-1-escaped UTF-8 ("Ã¤" instead of "ä").
  function fixMojibake(s) {
    if (!s || !/[\u00c2-\u00f4][\u0080-\u00bf]/.test(s)) return s;
    try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
  }

  // Newer downloads come as HTML pages only. We read them with a few patterns (no DOM, the likes page
  // can be 60 MB) and turn them into the same shape as the JSON files, plus the saved posts with their captions.
  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  function exportTime(s) {
    const m = String(s || '').match(/([A-Za-z]{3})\w*\.? (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2}) ?(am|pm)?/i);
    if (!m || !(m[1].toLowerCase() in MONTHS)) return 0;
    let hr = +m[4] % 12; if (/pm/i.test(m[6] || '')) hr += 12; else if (!m[6]) hr = +m[4];
    return Math.round(Date.UTC(+m[3], MONTHS[m[1].toLowerCase()], +m[2], hr, +m[5]) / 1000);
  }
  const unhtml = (s) => String(s || '').replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (all, e) => {
    const n = e.toLowerCase();
    if (n[0] === '#') return String.fromCodePoint(n[1] === 'x' ? parseInt(n.slice(2), 16) : parseInt(n.slice(1), 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[n];
  }).trim();
  const SKIP_COLLECTION = /\b(humou?r|memes?|funny|lustig)\b/i;
  function htmlExport(name, text) {
    const n = name.toLowerCase();
    const row = (label) => '_a6_q">' + label + '</td><td class="_2piu _a6_r">([^<]*)</td>';
    if (/saved_|liked_posts/.test(n)) {
      // One post: its link, a caption, the owner's username, then the time. Collections start with a Name/Type header.
      const re = new RegExp(row('Name') + '</tr><tr><td class="_a6_q">Type<|_a6_q">URL<div><a[^>]*href="([^"]+)"|' + row('Caption') + '|' + row('Username') + '|<div class="_3-94 _a6-o">([^<]+)</div>', 'g');
      const posts = []; let collection = null, cur = null, m;
      while ((m = re.exec(text))) {
        if (m[1] != null) { collection = unhtml(m[1]); cur = null; posts.push({ header: collection }); }
        else if (m[2] != null) { cur = { url: unhtml(m[2]), collection, caption: null, author: null, ts: 0 }; posts.push(cur); }
        else if (cur && m[3] != null && cur.caption == null) cur.caption = unhtml(m[3]);
        else if (cur && m[4] != null && cur.author == null) cur.author = unhtml(m[4]).toLowerCase();
        else if (cur && m[5] != null && !cur.ts) cur.ts = exportTime(m[5]);
      }
      const data = posts.map((p) => p.header != null ? { string_map_data: { Name: { value: p.header } } }
        : { string_map_data: { Name: { href: p.url, value: p.author || '' }, Username: { value: p.author || '' }, Time: { timestamp: p.ts } } });
      const entries = /saved_/.test(n) ? posts.filter((p) => p.header == null && /instagram\.com/i.test(p.url))
        .map((p) => ({ url: p.url, collection: /saved_posts/.test(n) ? null : p.collection, caption: p.caption, author: p.author })) : null;
      return { name, data, entries };
    }
    if (/following|profile_searches/.test(n)) {
      // A list of accounts: the username as heading, maybe a link, then the date.
      const re = /<h2 class="[^"]*">([^<]+)<\/h2><div class="_a6-p"><div><div>(?:<a[^>]*>[^<]*<\/a>)?<\/div><div>([^<]+)<\/div>/g;
      const data = []; let m;
      while ((m = re.exec(text))) data.push({ title: unhtml(m[1]), string_list_data: [{ timestamp: exportTime(m[2]) }] });
      return { name, data };
    }
    if (/searches/.test(n)) {
      const re = /_a6_q">Search(?: query)?(?:<div><div>([^<]*)<\/div><\/div><\/td>|<\/td><td[^>]*>([^<]*)<\/td>)[\s\S]*?_a6_r">([^<]*)<\/td>/g;
      const data = []; let m;
      while ((m = re.exec(text))) data.push({ string_map_data: { Search: { value: unhtml(m[1] != null ? m[1] : m[2]) }, Time: { timestamp: exportTime(m[3]) } } });
      return { name, data };
    }
    return null;
  }

  /* ================================================================ *
   * Taste: the creators and topics you like
   * ================================================================ */
  const igProfile = (u) => igHref('https://www.instagram.com/' + encodeURIComponent(u) + '/');
  const visibleCreators = () => (taste && taste.creators || []).filter((c) => !c.hidden);
  function creatorChip(c) {
    return h('a', { class: 'chip' + (c.pinned ? ' pinned' : ''), href: igProfile(c.u), target: '_blank', rel: 'noopener' }, (c.pinned ? '★ ' : '') + '@' + c.u);
  }
  // Creators that fit a search: their area, or saved posts of theirs that match the words.
  function creatorsFor(q) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const fromItems = new Map();
    items.filter((i) => i.author && matches(i, q)).forEach((i) => { const u = String(i.author).toLowerCase().replace(/^@/, ''); fromItems.set(u, (fromItems.get(u) || 0) + 1); });
    const areaHit = (c) => c.area && words.some((w) => c.area.toLowerCase().includes(w));
    const recipeQuery = items.some((i) => i.content_type === 'recipe' && matches(i, q)) || /rezept|recipe|kochen|cook/i.test(q);
    return visibleCreators().filter((c) => fromItems.has(c.u) || areaHit(c) || (recipeQuery && /recipe|rezept|kochen|cook|food/i.test(c.area || '')))
      .sort((a, b) => (fromItems.get(b.u) || 0) - (fromItems.get(a.u) || 0) || b.score - a.score);
  }
  function tasteStrip() {
    const top = visibleCreators().slice(0, 10);
    const wrap = h('div', { class: 'taste-strip' });
    const ints = (taste && taste.interests || []).filter((i) => i.status !== 'paused');
    if (ints.length) {
      wrap.append(h('div', { class: 'section-title row-title' }, h('span', { text: 'Our interests' }), h('a', { href: '#/taste', class: 'linkish', text: 'Add' })));
      wrap.append(h('div', { class: 'chips scroll' }, ints.map((i) => h('a', { class: 'chip pinned', href: '#/taste', text: i.name }))));
    }
    // Creators live under “What we like”; here only a nudge while there are none yet.
    if (!top.length) wrap.append(h('p', { class: 'hint', style: 'margin:0' }, 'Import your old Instagram account and the app learns which creators and topics you like. ', h('a', { href: '#/taste', text: 'How it works' })));
    return wrap;
  }
  function reasons(c) {
    const r = [];
    if (c.saved) r.push(c.saved + ' saved');
    if (c.library) r.push(c.library + ' in library');
    if (c.commented) r.push(c.commented + (c.commented === 1 ? ' comment' : ' comments'));
    if (c.liked) r.push(c.liked + (c.liked === 1 ? ' like' : ' likes'));
    if (c.searched) r.push('searched');
    if (c.following) r.push('followed');
    return r.join(' · ');
  }
  async function setPref(c, change) {
    try {
      await api('POST', '/taste/creator', Object.assign({ u: c.u }, change));
      Object.assign(c, change); if (change.pinned) c.hidden = false; if (change.hidden) c.pinned = false;
      renderMain(route());
    } catch (e) { toast(e.message); }
  }
  /* ---------------- Interests (phases of life) ---------------- */
  const igSearch = (q) => igHref('https://www.instagram.com/explore/search/keyword/?q=' + encodeURIComponent(q));
  const igTag = (t) => igHref('https://www.instagram.com/explore/tags/' + encodeURIComponent(t) + '/');
  const linkChip = (href, text, title) => h('a', { class: 'chip', href, target: '_blank', rel: 'noopener', title: title || null, text });
  function newInterestForm() {
    const ta = h('textarea', { class: 'input', rows: '3', placeholder: 'What do you want to get into? e.g. “I’m starting road cycling and want to get fitter.” Mention a place if it’s about one: “…while we’re in Mallorca in May.”' });
    const btn = h('button', { class: 'btn', type: 'submit', text: 'Add interest' });
    const form = h('form', { class: 'panel interest-new' }, h('h3', { text: 'Something new?' }), ta,
      h('p', { class: 'hint', style: 'margin:8px 0 0', text: inApp() ? 'The assistant turns it into Instagram searches, hashtags, creators to check, web guides and first tips – and makes a folder for it.' : 'Without the Claude API key you get a plain search for it; with the key, a full plan with searches, hashtags and creators.' }),
      h('div', { style: 'margin-top:10px' }, btn));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ta.value.trim()) return ta.focus();
      btn.disabled = true; btn.textContent = 'Thinking about it…';
      try {
        const it = await api('POST', '/interests', { text: ta.value.trim() });
        taste = Object.assign({}, taste || { creators: [], topics: [], searches: [] });
        taste.interests = [it].concat(taste.interests || []);
        refresh(); renderMain(route());
        toast('Added: ' + it.name);
      } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = 'Add interest'; }
    });
    return form;
  }
  async function interestAction(it, method, path, body, done) {
    try {
      const r = await api(method, path, body);
      taste.interests = (taste.interests || []).map((x) => (x.id === it.id ? r : x)).filter((x) => x && x.id && !(method === 'DELETE' && x.id === it.id));
      if (done) done(r);
      renderMain(route());
    } catch (e) { toast(e.message); }
  }
  function interestCard(it) {
    const p = it.plan || {};
    const paused = it.status === 'paused';
    const more = h('button', { class: 'btn secondary small', text: 'More ideas' });
    more.addEventListener('click', async () => { more.disabled = true; more.textContent = 'Thinking…'; await interestAction(it, 'POST', '/interests/' + it.id + '/more'); });
    const body = [
      (p.starter || []).length ? h('ul', { class: 'starter' }, p.starter.map((t) => h('li', { text: t }))) : null,
      (p.searches || []).length ? h('div', { class: 'mini-title', text: 'Search on Instagram' }) : null,
      (p.searches || []).length ? h('div', { class: 'chips' }, p.searches.map((x) => linkChip(igSearch(x.q), x.q, x.why))) : null,
      (p.hashtags || []).length ? h('div', { class: 'chips' }, p.hashtags.map((t) => linkChip(igTag(t), '#' + t))) : null,
      (p.creators || []).length ? h('div', { class: 'mini-title', text: 'Creators to check' }) : null,
      (p.creators || []).length ? h('div', { class: 'chips' }, p.creators.map((c) => linkChip(igProfile(c.u), '@' + c.u, c.why))) : null,
      (p.web || []).length ? h('div', { class: 'mini-title', text: 'Guides on the web' }) : null,
      (p.web || []).length ? h('div', { class: 'chips' }, p.web.map((x) => linkChip('https://www.youtube.com/results?search_query=' + encodeURIComponent(x.q), '▶ ' + x.q, x.why))) : null,
      h('div', { class: 'row', style: 'margin-top:12px' },
        inApp() ? more : null,
        it.folder_id && byId().get(it.folder_id) ? h('a', { class: 'btn secondary small', href: '#/folder/' + it.folder_id, text: 'Folder' }) : null,
        h('button', { class: 'btn secondary small', text: 'Ask about it', onclick: () => openAsk('Ich möchte mit ' + it.name + ' anfangen. Was hilft mir aus unserer Library, und was sollte ich als Nächstes tun?') }),
        h('button', { class: 'btn secondary small', text: paused ? 'Resume' : 'Pause', onclick: () => interestAction(it, 'PATCH', '/interests/' + it.id, { status: paused ? 'active' : 'paused' }) }),
        h('button', { class: 'btn secondary small', text: 'Remove', onclick: () => { if (confirm('Remove “' + it.name + '”?')) interestAction(it, 'DELETE', '/interests/' + it.id); } })),
    ];
    return h('details', { class: 'panel interest' + (paused ? ' paused' : ''), open: !paused },
      h('summary', null, h('strong', { text: it.name }), paused ? h('span', { class: 'badge', text: 'Paused' }) : null),
      it.goal && it.goal !== it.name ? h('p', { class: 'hint', style: 'margin:6px 0 0', text: '“' + it.goal + '”' }) : null,
      ...body);
  }

  /* Feeds: a creator list per topic (and city) – their newest posts as one calm feed, right here. */
  const usersText = (us) => (us || []).map((u) => '@' + u).join(' ');
  const splitUsers = (v) => v.split(/[\s,]+/).filter(Boolean);
  async function saveFeed(topic, city, users) {
    const feeds = await api('PATCH', '/feeds', { topic, city: city || null, users });
    taste = Object.assign(taste || {}, { feeds }); saveCache();
    if (/^(events?|veranstaltungen)$/i.test(topic)) api('GET', '/events').then((ev) => { if (ev) { eventsData = ev; saveCache(); } }).catch(() => {});
    return feeds;
  }
  function feedCard(f) {
    const ta = h('textarea', { class: 'input', rows: 3 });
    ta.value = usersText(f.users);
    const title = f.topic + (f.city ? ' · ' + f.city : '');
    return h('details', { class: 'panel feed-card' },
      h('summary', null, h('strong', { text: title }), h('span', { class: 'hint', style: 'margin:0 0 0 8px', text: f.users.length + (f.users.length === 1 ? ' account' : ' accounts') })),
      ta,
      h('div', { class: 'row-btns', style: 'margin-top:10px;display:flex;gap:8px' },
        h('button', { class: 'btn small', type: 'button', text: 'Save', onclick: async (e) => {
          e.target.disabled = true;
          try { await saveFeed(f.topic, f.city, splitUsers(ta.value)); toast('Saved: ' + title); render(); } catch (err) { toast(err.message); e.target.disabled = false; }
        } }),
        h('button', { class: 'btn small secondary', type: 'button', text: 'Remove', onclick: async () => {
          if (!confirm('Remove the feed “' + title + '”?')) return;
          try { await saveFeed(f.topic, f.city, []); render(); } catch (err) { toast(err.message); }
        } })));
  }
  function newFeedForm() {
    const topic = h('input', { class: 'input', placeholder: 'Topic, e.g. Food', list: 'feed-topics' });
    const city = h('input', { class: 'input', placeholder: 'City – empty for everywhere' });
    const users = h('textarea', { class: 'input', rows: 2, placeholder: '@account @another …' });
    const names = ['Events', ...topics().map((t) => t.name)];
    return h('details', { class: 'panel' }, h('summary', { text: '+ New feed' }),
      h('form', { onsubmit: async (e) => {
        e.preventDefault();
        if (!topic.value.trim() || !users.value.trim()) return toast('Add a topic and some accounts');
        try { await saveFeed(topic.value.trim(), city.value.trim(), splitUsers(users.value)); toast('Feed added'); render(); } catch (err) { toast(err.message); }
      } },
        h('datalist', { id: 'feed-topics' }, names.map((n) => h('option', { value: n }))),
        h('label', { class: 'field', text: 'Topic' }), topic,
        h('label', { class: 'field', text: 'City (optional)' }), city,
        h('label', { class: 'field', text: 'Instagram accounts' }), users,
        h('div', { style: 'margin-top:12px' }, h('button', { class: 'btn', type: 'submit', text: 'Add feed' }))));
  }
  function feedTopicIcon(t) { const m = ICON_GUESS.find(([re]) => re.test(t)); return m ? m[1] : 'feed'; }
  let feedArrange = false, feedOrderDirty = false;
  const keyOf = (f) => f.topic + '@' + (f.city || '');
  // Drag to reorder (mouse and touch). The dragged item swaps places with the one under the pointer; drop saves.
  function makeSortable(box, sel, onDrop) {
    let drag = null, moved = false;
    box.addEventListener('pointerdown', (e) => {
      const t = e.target.closest(sel); if (!t || t.parentNode !== box) return;
      drag = t; moved = false; t.classList.add('dragging'); t.setPointerCapture(e.pointerId); e.preventDefault();
    });
    box.addEventListener('pointermove', (e) => {
      if (!drag) return;
      if (e.clientY < 70) window.scrollBy(0, -14); else if (e.clientY > innerHeight - 70) window.scrollBy(0, 14);
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      const over = hit && hit.closest(sel);
      if (!over || over === drag || over.parentNode !== box) return;
      const kids = [...box.children];
      box.insertBefore(drag, kids.indexOf(over) > kids.indexOf(drag) ? over.nextSibling : over);
      moved = true;
    });
    const end = () => { if (!drag) return; drag.classList.remove('dragging'); drag = null; if (moved) onDrop(); };
    box.addEventListener('pointerup', end); box.addEventListener('pointercancel', end);
  }
  function renderFeeds(list) {
    list.append(instagramSearch());
    const feeds = (taste && taste.feeds) || [];
    if (taste && !Array.isArray(taste.feeds)) {
      list.append(h('div', { class: 'empty' }, h('strong', { text: 'Server update needed' }),
        'Your feeds are already prepared, but your server still runs the old code and does not send them. On the setup page (library/setup.html) tap “Copy server code”, paste it into the Supabase function “api” and deploy – then reload.'));
      return;
    }
    if (!feeds.length) list.append(h('div', { class: 'empty' }, h('strong', { text: 'No feeds yet' }), 'Add one below – e.g. Food · Wien with the accounts of your favourite places.'));
    // Tiles in your own order (drag them in "Arrange"); grouped by city only if a feed has one.
    const groups = new Map();
    feeds.forEach((f) => { const k = f.city || 'Everywhere'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(f); });
    if (feeds.length > 1) list.append(h('div', { class: 'feeds-head' },
      feedArrange ? h('span', { class: 'hint', text: 'Drag the tiles into the order you like.' }) : h('span'),
      h('button', { type: 'button', class: 'link-btn', text: feedArrange ? 'Done' : 'Arrange', onclick: () => {
        if (feedArrange && feedOrderDirty) {
          feedOrderDirty = false;
          const order = ((taste && taste.feeds) || []).map(keyOf);
          store.set(FEED_ORDER_KEY, order);
          api('PUT', '/feeds/order', { order }).then((res) => { if (Array.isArray(res)) { taste = { ...taste, feeds: applyFeedOrder(res) }; saveCache(); } toast('Order saved'); })
            .catch((e) => toast(/not found/i.test(e.message) ? 'Arranging needs the new server code – copy it again in Setup' : e.message));
        }
        feedArrange = !feedArrange; render();
      } })));
    groups.forEach((fs, city) => {
      if (groups.size > 1 || city !== 'Everywhere') list.append(h('div', { class: 'section-title' }, h('span', null, line('pin'), ' ' + city)));
      const tile = (f) => {
        const inner = [h('span', { class: 'feed-ico' }, line(feedTopicIcon(f.topic))),
          h('span', { class: 'feed-name' }, h('strong', { text: f.topic }), h('span', { text: f.users.length + (f.users.length === 1 ? ' account' : ' accounts') })),
          feedArrange ? h('span', { class: 'feed-grip', 'aria-hidden': 'true', text: '⠿' }) : h('span', { class: 'feed-open', text: 'Read ›' })];
        return feedArrange ? h('div', { class: 'feed-tile', 'data-key': keyOf(f) }, inner)
          : h('a', { class: 'feed-tile', href: '#/feeds/' + encodeURIComponent(keyOf(f)) }, inner);
      };
      const grid = h('div', { class: 'feed-tiles' + (feedArrange ? ' arranging' : '') }, fs.map(tile));
      list.append(grid);
      // Keep the new order right away (no waiting for the server); it is sent once on "Done".
      if (feedArrange) makeSortable(grid, '.feed-tile', () => {
        const order = [...list.querySelectorAll('.feed-tiles [data-key]')].map((t) => t.dataset.key);
        const all = (taste && taste.feeds) || [];
        const pos = (f) => { const i = order.indexOf(keyOf(f)); return i < 0 ? order.length + all.indexOf(f) : i; };
        taste = { ...taste, feeds: [...all].sort((a, b) => pos(a) - pos(b)) };
        feedOrderDirty = true; saveCache();
      });
    });
    // Editing is rarely needed – folded away until you open it.
    list.append(h('details', { class: 'feed-edit-all' },
      h('summary', { class: 'section-title' }, h('span', { text: 'Edit the lists' })),
      feeds.map(feedCard), newFeedForm()));
  }

  // One post of a feed: who and when, the picture on its own, the caption below, clear actions.
  function todayISO() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function dayLabel(iso) {
    const d = new Date(iso + 'T12:00:00'); const t = new Date(todayISO() + 'T12:00:00');
    const diff = Math.round((d - t) / 86400000);
    const name = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
    return diff === 0 ? 'Today · ' + name : diff === 1 ? 'Tomorrow · ' + name : name;
  }
  // A carousel post: swipe (or use the arrows) through all its pictures and videos.
  function carousel(slides, open) {
    const track = h('div', { class: 'fp-track' }, slides.map((sl) => h('div', { class: 'fp-slide' },
      sl.video ? autoVideo(sl.video, sl.poster, 'fp-svid', (box) => box.replaceWith(h('a', { class: 'fp-svid-off', href: open, target: '_blank', rel: 'noopener', text: '▶ Watch on Instagram' })))
        : h('a', { href: open, target: '_blank', rel: 'noopener', draggable: 'false' }, aheadImg(sl.img, { referrerpolicy: 'no-referrer', draggable: 'false' }, true)))));
    const count = h('span', { class: 'fp-count', text: '1/' + slides.length });
    const dots = h('div', { class: 'fp-dots' }, slides.map((_, i) => h('span', { class: i ? '' : 'on' })));
    const at = () => Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    const goTo = (i) => track.scrollTo({ left: Math.max(0, Math.min(slides.length - 1, i)) * track.clientWidth, behavior: 'smooth' });
    const prev = h('button', { type: 'button', class: 'fp-nav prev', 'aria-label': 'Previous picture', text: '‹', onclick: (e) => { e.preventDefault(); goTo(at() - 1); } });
    const next = h('button', { type: 'button', class: 'fp-nav next', 'aria-label': 'Next picture', text: '›', onclick: (e) => { e.preventDefault(); goTo(at() + 1); } });
    const sync = () => {
      const i = at();
      count.textContent = (i + 1) + '/' + slides.length;
      [...dots.children].forEach((d, k) => d.classList.toggle('on', k === i));
      prev.hidden = i === 0; next.hidden = i === slides.length - 1;
      track.querySelectorAll('video').forEach((v, k) => { if (!v.paused && !track.children[i].contains(v)) v.pause(); });
    };
    let t; track.addEventListener('scroll', () => { clearTimeout(t); t = setTimeout(sync, 60); }, { passive: true });
    prev.hidden = true;
    if (aheadIO) aheadIO.observe(track); else track.querySelectorAll('img[data-src]').forEach((im) => { im.src = im.dataset.src; });
    return h('div', { class: 'fp-media fp-car' }, track, count, prev, next, dots);
  }

  // Videos in the feed play muted while they're on screen and pause when you scroll on – tap for sound.
  let feedSound = false, reelsOpen = false;
  const autoVids = new Set();
  // Only one video plays at a time: the iPhone stalls (or runs out of memory) with several at once.
  const playV = (v, loud) => {
    autoVids.forEach((o) => { if (o !== v && !o.paused && !(reelsOpen && !o.closest('.rl-slide'))) o.pause(); });
    if (v.dataset.src) { v.src = v.dataset.src; delete v.dataset.src; }
    v.muted = !loud; const p = v.play(); if (p) p.catch(() => { if (!v.muted) { v.muted = true; v.play().catch(() => {}); } });
  };
  const autoIO = 'IntersectionObserver' in window ? new IntersectionObserver((es) => es.forEach((e) => {
    const v = e.target;
    if (!v.isConnected) { autoIO.unobserve(v); autoVids.delete(v); v.pause(); return; }
    // A video you paused yourself stays paused until you tap it again.
    // Plays once most of it is in view – or, for a reel taller than the screen, once it fills most of the screen.
    const screen = (e.rootBounds && e.rootBounds.height) || window.innerHeight;
    const seen = e.isIntersecting && (e.intersectionRatio >= 0.6 || e.intersectionRect.height >= screen * 0.5);
    if (seen) v.dataset.onscreen = '1'; else delete v.dataset.onscreen;
    if (seen && !reelsOpen && !v.dataset.held) playV(v, feedSound); else if (!v.paused) v.pause();
  }), { threshold: [0, 0.15, 0.3, 0.45, 0.6, 0.8] }) : null;
  // Leaving the page: stop what's still playing.
  window.addEventListener('hashchange', () => setTimeout(() => autoVids.forEach((v) => { if (!v.isConnected) { v.pause(); autoIO && autoIO.unobserve(v); autoVids.delete(v); } }), 0));
  // Loading ahead: pictures and videos start loading while they're still a screen or two away (below, or the next
  // slides of a carousel to the right), so they're there when you get to them – Safari's own "lazy" waits too long.
  let warming = 0;
  const warm = (v) => {
    if (v.dataset.src) { v.src = v.dataset.src; delete v.dataset.src; }
    v.preload = 'auto';
    // Safari on the iPhone ignores preload: play it muted for a moment, which fills the buffer, then stop.
    if (warming >= 1 || !v.paused || v.dataset.warm || v.closest('.fp-track')) return;
    v.dataset.warm = '1'; warming++;
    const done = () => { warming = Math.max(0, warming - 1); };
    const p = v.play();
    const stop = () => { if (!v.dataset.onscreen) v.pause(); done(); };
    if (p && p.then) p.then(() => setTimeout(stop, 400), done); else done();
  };
  const aheadIO = 'IntersectionObserver' in window ? new IntersectionObserver((es) => es.forEach((e) => {
    if (!e.isIntersecting) return;
    const el = e.target;
    aheadIO.unobserve(el);
    if (el.classList.contains('fp-track')) el.querySelectorAll('img[data-src]').forEach((im) => { im.src = im.dataset.src; delete im.dataset.src; });
    else if (el.tagName === 'IMG' && el.dataset.src) { el.src = el.dataset.src; delete el.dataset.src; }
    else if (el.tagName === 'VIDEO') warm(el);
  }), { rootMargin: '0px 0px 180% 0px' }) : null;
  function aheadImg(src, attrs, inCarousel) {
    if (!aheadIO) return h('img', { src, alt: '', decoding: 'async', ...attrs });
    const img = h('img', { 'data-src': src, alt: '', decoding: 'async', ...attrs });
    if (!inCarousel) aheadIO.observe(img);
    return img;
  }
  // Videos far away (2–3 screens) give back their memory and load again when you come near:
  // dozens of loaded videos make the iPhone drop the page (black or white screen).
  const farIO = 'IntersectionObserver' in window ? new IntersectionObserver((es) => es.forEach((e) => {
    const v = e.target;
    if (!v.isConnected) { farIO.unobserve(v); return; }
    if (e.isIntersecting) { if (v.dataset.src) { v.src = v.dataset.src; delete v.dataset.src; } }
    else if (v.getAttribute('src')) { v.pause(); v.dataset.src = v.getAttribute('src'); v.removeAttribute('src'); v.load(); delete v.dataset.warm; }
  }), { rootMargin: '250% 100% 250% 100%' }) : null;
  function autoVideo(src, poster, cls, onFail) {
    const v = h('video', { class: 'fp-auto', src, poster: poster || undefined, muted: true, loop: true, playsinline: true, 'webkit-playsinline': true, preload: 'metadata', referrerpolicy: 'no-referrer' });
    v.muted = true; v.defaultMuted = true;
    // Tap the speaker for sound on/off; tap the video itself to pause and tap again to go on.
    const snd = h('button', { type: 'button', class: 'fp-snd', 'aria-label': 'Sound on or off' });
    const paused = h('span', { class: 'fp-paused', 'aria-hidden': 'true', html: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>' });
    const sync = () => { snd.innerHTML = v.muted ? SND_OFF : SND_ON; };
    sync();
    v.addEventListener('volumechange', sync);
    const showState = () => box.classList.toggle('held', !!v.dataset.held);
    snd.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      feedSound = v.muted;
      autoVids.forEach((o) => { if (o !== v) o.muted = true; });
      delete v.dataset.held; showState();
      playV(v, feedSound);
    });
    const box = h('span', { class: cls, role: 'button', tabindex: '0', 'aria-label': 'Pause or play' }, v, paused, snd);
    const toggle = (e) => {
      e.preventDefault(); e.stopPropagation();
      if (v.paused) { delete v.dataset.held; autoVids.forEach((o) => { if (o !== v && !o.paused) o.pause(); }); playV(v, feedSound); }
      else { v.dataset.held = '1'; v.pause(); }
      showState();
    };
    box.addEventListener('click', toggle);
    box.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') toggle(e); });
    v.addEventListener('error', () => { if (!v.getAttribute('src')) return; autoIO && autoIO.unobserve(v); autoVids.delete(v); if (onFail) onFail(box); });
    // Stuck while playing (the phone's network hiccuped): nudge it once it's been waiting a few seconds.
    let stuck;
    v.addEventListener('waiting', () => { clearTimeout(stuck); stuck = setTimeout(() => { if (v.isConnected && !v.paused && v.readyState < 3) { const t = v.currentTime; v.addEventListener('loadedmetadata', () => { try { v.currentTime = t; } catch (_) { /* ignore */ } }, { once: true }); v.load(); v.play().catch(() => {}); } }, 4000); });
    v.addEventListener('playing', () => clearTimeout(stuck));
    autoVids.add(v);
    if (autoIO) autoIO.observe(v); else v.controls = true;
    if (aheadIO) aheadIO.observe(v);
    if (farIO) farIO.observe(v);
    return box;
  }
  const SND_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/></svg>';
  const SND_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>';
  const IC_REELS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="5"/><path d="M3 8.5h18M8 3l3 5.5M14 3l3 5.5"/><path d="M10 12v5l4.5-2.5z" fill="currentColor"/></svg>';
  const fmtN = (n) => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'K' : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' : String(n);
  const hueOf = (u) => { let hue = 0; for (const ch of u) hue = (hue * 31 + ch.charCodeAt(0)) % 360; return hue; };
  // The round profile picture (a coloured letter when there is none or it doesn't load).
  function avatar(x, cls) {
    const letter = () => h('span', { class: cls, style: '--h:' + hueOf(x.u), text: (x.u.replace(/[^a-z0-9]/gi, '')[0] || '@').toUpperCase() });
    if (!x.pic) return letter();
    const img = h('img', { class: cls + ' pic', src: x.pic, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.replaceWith(letter()), { once: true });
    return img;
  }
  // Instagram's own player, for reels it doesn't hand out as a file (music rights) or whose link has run out.
  // Reels Instagram doesn't hand out as a file (licensed music): its own player, cut down to just the video –
  // no header, no like bar. It loads when it comes near the screen and starts with one tap (Instagram allows no autoplay there).
  // Posts Instagram has removed (its embed says “may have been removed”): found once, hidden from then on.
  const GONE_KEY = 'library-gone';
  const goneCodes = new Set(Object.keys(store.get(GONE_KEY, {})));
  const isGone = (x) => !!(x && x.code && goneCodes.has(x.code));
  const embedAsk = new Map(); let embedTimer = 0;
  function checkEmbed(code, box) {
    if (!code || isDemo()) return;
    (embedAsk.get(code) || embedAsk.set(code, []).get(code)).push(box);
    clearTimeout(embedTimer);
    embedTimer = setTimeout(flushEmbeds, 400);
  }
  async function flushEmbeds() {
      const batch = [...embedAsk.entries()].slice(0, 12); batch.forEach(([c]) => embedAsk.delete(c));
      if (embedAsk.size) embedTimer = setTimeout(flushEmbeds, 50);
      let res; try { res = await api('POST', '/feed/check', { codes: batch.map(([c]) => c) }); } catch (_) { return; }
      const got = (res && res.checked) || {};
      const kept = store.get(GONE_KEY, {});
      for (const [c, boxes] of batch) {
        if (!got[c] || !got[c].broken) continue;
        goneCodes.add(c); kept[c] = Date.now();
        boxes.forEach((b) => { const card = b.closest('.fp-card'); if (card) card.remove(); });
      }
      // Keep the list short: a removed post drops out of the feed within three weeks anyway.
      for (const c of Object.keys(kept)) if (Date.now() - kept[c] > 30 * 86400000) delete kept[c];
      store.set(GONE_KEY, kept);
  }
  function igPlayer(x) {
    const box = h('div', { class: 'fp-media fp-igv' },
      h('iframe', { src: 'https://www.instagram.com/' + (x.reel ? 'reel' : 'p') + '/' + x.code + '/embed/', loading: 'lazy', scrolling: 'no',
        allow: 'autoplay; encrypted-media; fullscreen; picture-in-picture', allowfullscreen: true, title: 'Reel by @' + x.u }));
    // The embed shows the post at its own shape (at most a bit taller than 4:5): measure it from the cover picture.
    const shape = x.poster || x.img;
    if (shape && shape !== 'x') {
      const im = new Image();
      im.referrerPolicy = 'no-referrer';
      im.onload = () => { if (im.naturalWidth) box.style.paddingBottom = 'calc(' + Math.min(124, (im.naturalHeight / im.naturalWidth) * 100).toFixed(2) + '% - 6px)'; };
      im.src = shape;
    }
    checkEmbed(x.code, box);
    return box;
  }
  function embedPh(x, open) {
    if (!x.code) return h('a', { class: 'fp-media fp-ph', style: '--h:' + hueOf(x.u), href: open, target: '_blank', rel: 'noopener' },
      h('span', { class: 'fp-play', text: '▶' }), h('span', { class: 'fp-ph-text', text: 'Watch on Instagram' }));
    return h('button', { type: 'button', class: 'fp-media fp-ph', style: '--h:' + hueOf(x.u), onclick: (e) => {
      const f = h('iframe', { class: 'fp-embed', src: 'https://www.instagram.com/' + (x.reel ? 'reel' : 'p') + '/' + x.code + '/embed/', loading: 'lazy', allow: 'autoplay; encrypted-media; fullscreen', allowfullscreen: true, title: 'Post by @' + x.u });
      e.currentTarget.replaceWith(h('span', { class: 'fp-media fp-embed-wrap' }, f));
    } }, h('span', { class: 'fp-play', text: '▶' }), h('span', { class: 'fp-ph-text', text: x.reel ? 'Play reel here' : 'Show post here' }));
  }

  // Reels: every video of the feed full screen, one under the other – swipe up for the next.
  function openReels(items, start) {
    if (!items.length) return;
    reelsOpen = true;
    autoVids.forEach((v) => v.pause());
    const was = document.body.style.overflow; document.body.style.overflow = 'hidden';
    const track = h('div', { class: 'rl-track' });
    let io = null;
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const close = () => {
      if (!ov.isConnected) return;
      reelsOpen = false;
      window.removeEventListener('hashchange', close);
      if (io) io.disconnect();
      track.querySelectorAll('video').forEach((v) => { v.pause(); v.removeAttribute('src'); v.load(); });
      ov.remove(); document.body.style.overflow = was; document.removeEventListener('keydown', onKey);
    };
    const ov = h('div', { class: 'rl-ov', role: 'dialog', 'aria-label': 'Reels' }, track,
      h('button', { type: 'button', class: 'rl-close', 'aria-label': 'Close reels', text: '✕', onclick: close }));
    items.forEach((x) => {
      const open = igHref(x.permalink);
      const v = h('video', { src: x.video, poster: x.poster || undefined, muted: true, loop: true, playsinline: true, 'webkit-playsinline': true, preload: 'none', referrerpolicy: 'no-referrer' });
      v.muted = true;
      const snd = h('span', { class: 'rl-snd', 'aria-hidden': 'true', html: feedSound ? SND_ON : SND_OFF });
      v.addEventListener('volumechange', () => { snd.innerHTML = v.muted ? SND_OFF : SND_ON; });
      const text = (x.text || '').trim();
      const cap = text ? h('p', { class: 'rl-cap', text, onclick: (e) => { e.stopPropagation(); cap.classList.toggle('open'); } }) : null;
      const act = (icon, n, label, attrs) => h(attrs.href ? 'a' : 'button', { class: 'rl-act', 'aria-label': label, ...(attrs.href ? { target: '_blank', rel: 'noopener' } : { type: 'button' }), ...attrs },
        h('span', { class: 'rl-ic', html: icon }), n != null ? h('small', { text: fmtN(n) }) : null);
      const slide = h('section', { class: 'rl-slide' }, v, snd,
        h('div', { class: 'rl-side' },
          null),
        h('div', { class: 'rl-info' },
          h('a', { class: 'rl-who', href: igProfile(x.u), target: '_blank', rel: 'noopener' }, avatar(x, 'rl-ava'), h('strong', { text: x.u })),
          cap));
      slide.addEventListener('click', () => { feedSound = v.muted; playV(v, feedSound); });
      v.addEventListener('error', () => { slide.classList.add('broken'); }, { once: true });
      track.append(slide);
    });
    document.body.append(ov);
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    track.scrollTop = start * track.clientHeight;
    io = 'IntersectionObserver' in window ? new IntersectionObserver((es) => es.forEach((e) => {
      const v = e.target;
      if (e.isIntersecting && e.intersectionRatio >= 0.6) {
        v.preload = 'auto'; playV(v, feedSound);
        const next = v.closest('.rl-slide') && v.closest('.rl-slide').nextElementSibling;
        const nv = next && next.querySelector('video');
        if (nv) nv.preload = 'auto';
      } else { v.pause(); }
    }), { root: track, threshold: [0, 0.6] }) : null;
    track.querySelectorAll('video').forEach((v) => io ? io.observe(v) : (v.controls = true));
  }

  // Shows a caption's “more” once it's laid out and turns out longer than its 4 lines.
  const capIO = 'ResizeObserver' in window ? new ResizeObserver((es) => es.forEach((e) => {
    const cap = e.target, more = cap.nextElementSibling;
    if (!more || !more.classList.contains('fp-more') || cap.classList.contains('open')) return;
    more.hidden = cap.scrollHeight <= cap.clientHeight + 2;
  })) : { observe: (cap) => setTimeout(() => { const more = cap.nextElementSibling; if (more) more.hidden = cap.scrollHeight <= cap.clientHeight + 2; }, 0) };
  function feedPostCard(x, topic, onRemove, offTopic, onReels) {
    const ago = (ms) => { const hh = Math.max(1, Math.round((Date.now() - ms) / 3600000)); return hh < 24 ? hh + ' h ago' : Math.round(hh / 24) + (Math.round(hh / 24) === 1 ? ' day ago' : ' days ago'); };
    const open = igHref(x.permalink);
    // Videos and reels play right here (muted until you tap); a reel without a file plays in Instagram's own embed.
    const fail = (box) => box.replaceWith(x.code ? igPlayer(x) : embedPh(x, open));
    const media = (x.slides && x.slides.length > 1) ? carousel(x.slides, open)
      : x.img
      ? h('a', { class: 'fp-media', href: open, target: '_blank', rel: 'noopener' }, (x.thumb ? (a) => h('img', { src: x.img, alt: '', decoding: 'async', ...a }) : (a) => aheadImg(x.img, a))({ referrerpolicy: 'no-referrer',
          // The small preview shows at once; the sharp picture replaces it as soon as it's there.
          style: x.thumb ? 'background:center/cover no-repeat url("' + x.thumb + '")' : null }),
        x.note ? h('span', { class: 'fp-note', text: x.note }) : null)
      : x.video
        ? autoVideo(x.video, x.poster, 'fp-media fp-vid', fail)
        : (x.code && (x.reel || x.poster)) ? igPlayer(x) : embedPh(x, open);
    // A picture whose Instagram link has run out: Instagram's own view of the post instead of an empty box.
    const pic = media.tagName === 'A' && media.querySelector('img');
    if (pic && x.code) pic.addEventListener('error', () => { if (media.isConnected) media.replaceWith(igPlayer({ ...x, poster: null, img: null })); }, { once: true });
    const text = (x.text || '').trim();
    const cap = text ? h('p', { class: 'fp-text' }, h('a', { class: 'fp-cap-u', href: igProfile(x.u), target: '_blank', rel: 'noopener', text: x.u }), ' ', text) : null;
    // “more” whenever the caption is cut off (long text or many short lines), like on Instagram.
    const more = text ? h('button', { type: 'button', class: 'fp-more', text: 'more', hidden: true, onclick: (e) => { e.preventDefault(); e.stopPropagation(); cap.classList.toggle('open'); more.textContent = cap.classList.contains('open') ? 'less' : 'more'; } }) : null;
    if (cap) capIO.observe(cap);
    const whenTxt = x.when && x.when >= todayISO() ? new Date(x.when + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : null;
    const act = (icon, n, label, attrs) => h(attrs.href ? 'a' : 'button', { class: 'fp-act', 'aria-label': label, title: label, ...(attrs.href ? { target: '_blank', rel: 'noopener' } : { type: 'button' }), ...attrs },
      h('span', { class: 'fp-ic', html: icon }), n != null ? h('span', { text: fmtN(n) }) : null);
    // Just the caption: no likes, comments, sharing or Instagram link (the picture itself still opens the post there).
    const bar = (x.video && onReels) ? h('div', { class: 'fp-bar' }, act(IC_REELS, null, 'Watch as reels', { onclick: onReels })) : null;
    return h('article', { class: 'fp-card' + (offTopic ? ' off' : '') },
      h('header', { class: 'fp-head' },
        h('a', { class: 'fp-prof', href: igProfile(x.u), target: '_blank', rel: 'noopener', title: 'Open @' + x.u + ' on Instagram' },
          avatar(x, 'fp-ava'),
          h('span', { class: 'fp-who' }, h('strong', { text: x.u }), h('small', { text: (x.reel ? 'Reel · ' : x.video ? 'Video · ' : '') + ago(x.at) }))),
        whenTxt ? h('span', { class: 'fp-when', text: '📅 ' + whenTxt }) : null,
        onRemove ? h('button', { type: 'button', class: 'fp-x', title: 'Remove @' + x.u + ' from ' + topic, 'aria-label': 'Remove @' + x.u + ' from ' + topic, onclick: onRemove }, '✕') : null),
      (x.sum || offTopic) ? h('a', { class: 'fp-open fp-top', href: open, target: '_blank', rel: 'noopener' },
        x.sum ? h('p', { class: 'fp-sum', text: x.sum }) : null,
        offTopic ? h('p', { class: 'fp-off', text: 'Doesn’t fit ' + topic }) : null) : null,
      media,
      bar,
      text ? h('div', { class: 'fp-body' }, cap, more) : h('div', { class: 'fp-gap' }));
  }

  // Read a feed right here: the server fetches the newest posts through Instagram's official API.
  const FEED_CACHE_KEY = 'library-feeds-kept';
  function renderFeedRead(list, key) {
    const at = key.lastIndexOf('@');
    const topic = at >= 0 ? key.slice(0, at) : key, city = at >= 0 ? key.slice(at + 1) : '';
    const feeds = ((taste && taste.feeds) || []).filter((f) => f.topic === topic && (!city ? !f.city : String(f.city || '').toLowerCase() === city.toLowerCase()));
    const users = [...new Set(feeds.flatMap((f) => f.users))];
    list.append(h('div', { class: 'feed-head' },
      h('a', { class: 'feed-back', href: '#/feeds', text: '‹ All feeds' })));
    const addBtn = h('button', { type: 'button', class: 'icon-btn feed-add-open', 'aria-label': 'Add an account', title: 'Add an account', 'aria-expanded': String(!users.length), onclick: () => showAdd(addForm.hidden) }, icon('plus'));
    list.append(h('div', { class: 'feed-title' }, h('span', { class: 'feed-ico' }, line(feedTopicIcon(topic))),
      h('span', null, h('strong', { text: topic }), h('small', { text: (city || 'Everywhere') + ' · ' + users.length + (users.length === 1 ? ' account' : ' accounts') })), addBtn));
    // Change the list right here: ✕ on a post takes its account out, the ＋ next to the title opens a field to add one.
    const editUser = async (u, add) => {
      const mine = ((taste && taste.feeds) || []).filter((f) => f.topic === topic && (!city ? !f.city : String(f.city || '').toLowerCase() === city.toLowerCase()));
      let res = null;
      if (add) { const f = mine[0] || { topic, city: city || null, users: [] }; if (f.users.includes(u)) return toast('@' + u + ' is already in this feed'); res = await api('PATCH', '/feeds', { topic, city: f.city, users: [...f.users, u] }); }
      else for (const f of mine.filter((x) => x.users.includes(u))) res = await api('PATCH', '/feeds', { topic, city: f.city, users: f.users.filter((x) => x !== u) });
      if (Array.isArray(res)) taste = { ...taste, feeds: res };
      toast(add ? '@' + u + ' added' : '@' + u + ' removed');
      render();
    };
    const addIn = h('input', { type: 'text', placeholder: '@account', 'aria-label': 'Instagram account to add', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
    const addBtn2 = h('button', { type: 'submit', text: '＋ Add' });
    const addForm = h('form', { class: 'feed-add', onkeydown: (e) => { if (e.key === 'Escape') { showAdd(false); addBtn.focus(); } }, onsubmit: async (e) => {
      e.preventDefault();
      const u = addIn.value.trim().toLowerCase().replace(/^@/, '').replace(/^https?:\/\/(www\.)?instagram\.com\//, '').replace(/\/.*$/, '');
      if (!/^[a-z0-9._]{1,30}$/.test(u)) return toast('That isn’t an Instagram name');
      if (addBtn2.disabled) return;
      addBtn2.disabled = true; addIn.disabled = true; addBtn2.textContent = 'Adding…';
      try { await editUser(u, true); } catch (err) { toast(err.message); addBtn2.disabled = false; addIn.disabled = false; addBtn2.textContent = '＋ Add'; }
    } }, addIn, addBtn2);
    addForm.hidden = !!users.length;
    const showAdd = (on) => { addForm.hidden = !on; addBtn.setAttribute('aria-expanded', String(on)); if (on) addIn.focus(); };
    list.append(addForm);
    // Only says something while accounts are loading or when something went wrong.
    const status = h('p', { class: 'hint', text: users.length ? 'Loading ' + users.length + ' accounts…' : 'No accounts in this feed yet.' });
    const posts = h('div', { class: 'feed-posts' });
    const miss = h('div');
    const chipsBox = h('div'); // where the “new posts” pill goes
    list.append(chipsBox, status, posts, miss);
    if (!users.length) return;
    const since = Date.now() - 21 * 86400000;
    const startHash = location.hash;
    // No filter chips: the feed is simply every post of the last three weeks, newest first.
    let showHidden = false, lastRes = null;
    // Feeds have no AI any more: every post of the accounts you picked is shown.
    const fits = () => true;
    const draw = () => {
      const res = lastRes; if (!res) return;
      const recent = (res.posts || []).filter((x) => (x.at >= since || (x.when && x.when >= todayISO())) && !isGone(x));
      const shown = recent.filter((x) => showHidden || fits(x));
      const hiddenN = recent.length - recent.filter(fits).length;
      const ps = shown;
      posts.textContent = '';
      // Every video of this view, newest first, for the full-screen reels.
      const vids = ps.filter((x) => x.video && !(x.slides && x.slides.length > 1));
      ps.forEach((x) => {
        const vi = vids.indexOf(x);
        posts.append(feedPostCard(x, topic, async () => {
          if (!confirm('Remove @' + x.u + ' from ' + topic + (city ? ' · ' + city : '') + '?')) return;
          try { await editUser(x.u, false); } catch (err) { toast(err.message); }
        }, !fits(x), vi >= 0 ? () => openReels(vids, vi) : null));
      });
      status.textContent = '';
      if (!ps.length && !res.pending) posts.append(h('div', { class: 'empty' }, h('strong', { text: 'Nothing here' }), 'No posts in the last 21 days.'));
      if (hiddenN) posts.append(h('button', { type: 'button', class: 'feed-hidden', text: showHidden ? 'Hide the ' + hiddenN + ' posts that don’t fit ' + topic : hiddenN + ' posts didn’t fit ' + topic + ' – show them', onclick: () => { showHidden = !showHidden; draw(); } }));
    };
    // The feed is kept on this device: it shows at once, and is refreshed quietly at most every 30 minutes.
    // New posts don't push the page around – a button at the top shows them when you want.
    const cacheKey = key.toLowerCase();
    const all = store.get(FEED_CACHE_KEY, {});
    const kept = all[cacheKey];
    const sameUsers = kept && kept.users === users.join(',');
    const remember = (res) => {
      const c = store.get(FEED_CACHE_KEY, {});
      c[cacheKey] = { at: Date.now(), users: users.join(','), res: { ...res, posts: (res.posts || []).filter((x) => x.at >= since).slice(0, 60) } };
      const keys = Object.keys(c).sort((a, b) => c[b].at - c[a].at); keys.slice(8).forEach((k) => delete c[k]);
      store.set(FEED_CACHE_KEY, c);
    };
    const showMissing = (res) => {
        miss.textContent = '';
        if ((res.missing || []).length) {
          miss.append(h('div', { class: 'section-title' }, 'Can’t be read – private or not a professional account'));
          miss.append(h('div', { class: 'chips' }, res.missing.map((m) => h('span', { class: 'chip miss-chip' },
            h('a', { href: igHref('https://www.instagram.com/' + m.u + '/'), target: '_blank', rel: 'noopener', title: m.reason, text: '@' + m.u }),
            h('button', { type: 'button', class: 'feed-x', 'aria-label': 'Remove @' + m.u + ' from this feed', text: '✕', onclick: async () => { try { await editUser(m.u, false); } catch (err) { toast(err.message); } } })))));
        }
    };
    const fresh = h('button', { type: 'button', class: 'feed-new', hidden: true });
    list.insertBefore(fresh, chipsBox);
    // Show what's kept right away (minus accounts you removed since); accounts you added come with the refresh.
    if (kept) { const on = new Set(users); lastRes = { ...kept.res, posts: (kept.res.posts || []).filter((x) => on.has(x.u)) }; draw(); showMissing(kept.res); }
    // Asking is cheap (the server answers from its cache), so a feed checks for new posts each time you open it.
    // Pull down at the very top to load everything again, like on Instagram.
    const pull = h('div', { class: 'feed-pull', 'aria-hidden': 'true' }, h('span', { class: 'feed-pull-ico', text: '↻' }));
    list.insertBefore(pull, chipsBox);
    let pullY = null, pullD = 0, pulling = false;
    const PULL_AT = 70;
    const setPull = (d) => { pull.style.height = Math.min(d, 90) + 'px'; pull.classList.toggle('ready', d >= PULL_AT); pull.firstChild.style.transform = 'rotate(' + Math.round(d * 3) + 'deg)'; };
    const onStart = (e) => { if (!list.isConnected) return stopPull(); pullY = (!pulling && window.scrollY <= 0 && e.touches.length === 1 && !document.body.classList.contains('nav-open')) ? e.touches[0].clientY : null; pullD = 0; };
    const onMove = (e) => { if (pullY === null) return; const d = (e.touches[0].clientY - pullY) * 0.5; if (d <= 0 || window.scrollY > 0) { pullD = 0; setPull(0); return; } pullD = d; pull.style.transition = 'none'; setPull(d); };
    const onEnd = async () => {
      if (pullY === null) return; pullY = null; pull.style.transition = '';
      if (pullD < PULL_AT) { setPull(0); return; }
      pulling = true; pull.classList.add('busy'); pull.style.height = '48px';
      try { await load(true); } finally { pulling = false; pull.classList.remove('busy', 'ready'); setPull(0); }
    };
    const stopPull = () => { window.removeEventListener('touchstart', onStart); window.removeEventListener('touchmove', onMove); window.removeEventListener('touchend', onEnd); window.removeEventListener('touchcancel', onEnd); };
    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchmove', onMove, { passive: true });
    window.addEventListener('touchend', onEnd, { passive: true });
    window.addEventListener('touchcancel', onEnd, { passive: true });
    const load = async (force) => {
      if (force) { fresh.hidden = true; status.textContent = ''; }
      for (let round = 0; round < 8; round++) {
        let res;
        // The first ask of a pull also asks Instagram again for accounts not checked in the last minutes.
        try { res = await api('POST', '/feed', { users, topic, city, ...(force && round === 0 ? { fresh: true } : {}) }); }
        catch (e) { status.textContent = lastRes && !force ? '' : 'Couldn’t load the feed: ' + e.message; return; }
        if (location.hash !== startHash) return;
        if (force && round === 0) { remember(res); lastRes = res; draw(); showMissing(res); if ((!res.pending && !res.stale) || res.slowed) return; await new Promise((ok) => setTimeout(ok, 1500)); continue; }
        if (res.configured === false) { status.textContent = 'The Instagram connection isn’t set up on the server yet (IG_TOKEN).'; return; }
        remember(res);
        // Still at the top (just came in): simply show the newest. The button is only for posts that arrive while you scroll.
        if (!lastRes || !lastRes.posts.length || (window.scrollY < 120 && fresh.hidden)) {
          const same = lastRes && lastRes.posts.length === (res.posts || []).length && lastRes.posts.every((x, n) => res.posts[n].permalink === x.permalink && !(!x.pic && res.posts[n].pic) && (res.posts[n].text || '').length === (x.text || '').length);
          lastRes = res; if (!same) draw(); showMissing(res);
        } else {
          // Already showing the kept feed: offer the new posts instead of redrawing under your finger.
          const seen = new Set(lastRes.posts.map((x) => x.permalink));
          const n = (res.posts || []).filter((x) => x.at >= since && !seen.has(x.permalink)).length;
          const next = res;
          if (n) {
            fresh.hidden = false; fresh.textContent = '↑ ' + (n === 1 ? '1 new post' : n + ' new posts');
            const take = () => { lastRes = next; fresh.hidden = true; window.removeEventListener('scroll', atTop); draw(); showMissing(next); };
            // Like Instagram: tap it to jump up to them; scrolling back to the top yourself shows them too.
            const atTop = () => { if (!fresh.isConnected) return window.removeEventListener('scroll', atTop); if (window.scrollY < 60) take(); };
            window.addEventListener('scroll', atTop, { passive: true });
            fresh.onclick = () => { window.scrollTo({ top: 0, behavior: 'smooth' }); setTimeout(take, 350); };
          }
          else {
            // Same posts: take the newer details (profile pictures, likes) and redraw only if something gained a picture.
            const byLink = new Map((next.posts || []).map((y) => [y.permalink, y]));
            const gained = lastRes.posts.some((x) => { const y = byLink.get(x.permalink); return y && ((!x.pic && y.pic) || (y.text || '').length > (x.text || '').length); });
            lastRes = { ...next, posts: lastRes.posts.map((x) => byLink.get(x.permalink) || x) };
            if (gained) draw();
          }
        }
        status.textContent = res.slowed ? 'Instagram asked to slow down – more posts later.' : res.pending && round < 7 ? res.pending + (res.pending === 1 ? ' account' : ' accounts') + ' still loading…' : '';
        // Keep going while accounts are new to the server or due for a refresh.
        if ((!res.pending && !res.stale) || res.slowed) return;
        await new Promise((ok) => setTimeout(ok, 1500));
      }
    };
    if (sameUsers && !(kept.res.pending && !lastRes.posts.length) && Date.now() - kept.at < 2 * 60000) return;
    load(false);
  }

  function renderTaste(list) {
    const all = taste && taste.creators || [];
    const ints = taste && taste.interests || [];
    if (!isDemo()) list.append(h('a', { class: 'loose places-link', href: '#/feeds' }, line('feed'),
      h('span', { text: 'Feeds – the accounts you follow per topic and city' }), line('chevron', 'go')));
    list.append(h('div', { class: 'section-title' }, 'Our interests'));
    const active = ints.filter((i) => i.status !== 'paused'), paused = ints.filter((i) => i.status === 'paused');
    active.forEach((it) => list.append(interestCard(it)));
    list.append(newInterestForm());
    if (paused.length) { list.append(h('div', { class: 'section-title' }, 'Paused – earlier phases')); paused.forEach((it) => list.append(interestCard(it))); }

    list.append(h('div', { class: 'section-title' }, 'From your Instagram history'));
    list.append(h('p', { class: 'hint', style: 'margin:0 0 14px' }, 'Built from your old Instagram account (saved posts, likes, comments, who you followed, searches) and from everything you save here. Instagram Focus never dims posts by these creators, and the assistant uses this list for recommendations.'));
    if (!all.length) {
      list.append(importPanel(true));
      return;
    }
    const pinnedOrTop = all.filter((c) => !c.hidden);
    const byArea = new Map();
    pinnedOrTop.slice(0, 150).forEach((c) => { const a = c.area || 'Other'; if (!byArea.has(a)) byArea.set(a, []); byArea.get(a).push(c); });
    const areas = [...byArea.entries()].sort((a, b) => (a[0] === 'Other') - (b[0] === 'Other') || b[1].length - a[1].length);
    areas.forEach(([area, cs]) => {
      list.append(h('div', { class: 'section-title' }, area));
      const box = h('div', { class: 'creator-list' });
      cs.slice(0, 15).forEach((c) => box.append(h('div', { class: 'creator' },
        h('a', { class: 'who', href: igProfile(c.u), target: '_blank', rel: 'noopener' },
          h('strong', { text: (c.pinned ? '★ ' : '') + '@' + c.u }), h('span', { class: 'why', text: reasons(c) })),
        h('button', { class: 'icon-btn small', 'aria-label': c.pinned ? 'Unpin ' + c.u : 'Pin ' + c.u, title: c.pinned ? 'Unpin' : 'Pin as favourite', onclick: () => setPref(c, { pinned: !c.pinned }) }, c.pinned ? '★' : '☆'),
        h('button', { class: 'icon-btn small', 'aria-label': 'Hide ' + c.u, title: 'Not interested', onclick: () => setPref(c, { hidden: true }) }, line('close')))));
      list.append(box);
    });
    const t = taste.topics || [];
    if (t.length) {
      list.append(h('div', { class: 'section-title' }, 'Topics'));
      list.append(h('div', { class: 'chips' }, t.slice(0, 40).map((x) => h('span', { class: 'chip plain', text: x.name }))));
    }
    const sr = taste.searches || [];
    if (sr.length) {
      list.append(h('div', { class: 'section-title' }, 'You used to search for'));
      list.append(h('div', { class: 'chips' }, sr.slice(0, 30).map((q) => h('a', { class: 'chip', target: '_blank', rel: 'noopener', href: igSearch(q), text: q }))));
    }
    const hidden = all.filter((c) => c.hidden);
    if (hidden.length) list.append(h('details', { class: 'panel' }, h('summary', { text: hidden.length + ' hidden' }),
      h('div', { class: 'chips' }, hidden.map((c) => h('button', { class: 'chip', onclick: () => setPref(c, { hidden: false }) }, '↺ @' + c.u)))));
    list.append(importPanel(false));
  }

  /* ---------------- Reading the Instagram download ---------------- */
  // A small ZIP reader, so you can pick the downloaded .zip as it is. Only the JSON files we need are unpacked.
  async function readZip(file, want) {
    const tailLen = Math.min(file.size, 65557);
    const tailStart = file.size - tailLen;
    const tail = new DataView(await file.slice(tailStart).arrayBuffer());
    let eocd = -1;
    for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('This isn’t a ZIP file.');
    let count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
    const loc = eocd - 20;
    if ((cdOff === 0xffffffff || count === 0xffff) && loc >= 0 && tail.getUint32(loc, true) === 0x07064b50) {
      const off = Number(tail.getBigUint64(loc + 8, true));
      const z = new DataView(await file.slice(off, off + 56).arrayBuffer());
      count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
    }
    const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
    const dec = new TextDecoder();
    const wanted = [];
    let p = 0;
    for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
      if (cd.getUint32(p, true) !== 0x02014b50) break;
      const method = cd.getUint16(p + 10, true);
      let csize = cd.getUint32(p + 20, true), usize = cd.getUint32(p + 24, true), lho = cd.getUint32(p + 42, true);
      const nlen = cd.getUint16(p + 28, true), elen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
      const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen));
      if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) {
        for (let e = p + 46 + nlen, end = e + elen; e + 4 <= end;) {
          const id = cd.getUint16(e, true), sz = cd.getUint16(e + 2, true);
          if (id === 1) {
            let q = e + 4;
            if (usize === 0xffffffff) { usize = Number(cd.getBigUint64(q, true)); q += 8; }
            if (csize === 0xffffffff) { csize = Number(cd.getBigUint64(q, true)); q += 8; }
            if (lho === 0xffffffff) lho = Number(cd.getBigUint64(q, true));
          }
          e += 4 + sz;
        }
      }
      p += 46 + nlen + elen + clen;
      if (want(name)) wanted.push({ name, method, csize, lho });
    }
    const out = [];
    for (const f of wanted) {
      const lh = new DataView(await file.slice(f.lho, f.lho + 30).arrayBuffer());
      const start = f.lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
      const blob = file.slice(start, start + f.csize);
      if (f.method === 0) out.push({ name: f.name, text: await blob.text() });
      else if (f.method === 8) out.push({ name: f.name, text: await new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).text() });
    }
    return out;
  }
  const USEFUL = /(saved_collections|saved_posts|liked_posts|likes|liked|comments|following|searches|your_topics|recommended_topics)[^/]*\.(json|html)$/i;
  const SKIP = /(^|\/)(messages|inbox|media|followers_\d|pending|recently_unfollowed|blocked|restricted|removed_suggestions)/i;
  async function readExportFiles(fileList) {
    const out = [];
    for (const f of fileList) {
      if (/\.zip$/i.test(f.name) || f.type === 'application/zip') {
        const parts = await readZip(f, (n) => USEFUL.test(n) && !SKIP.test(n));
        parts.forEach((x) => out.push(x));
      } else out.push({ name: f.name, text: await f.text() });
    }
    return out.map((x) => {
      if (/\.html?$/i.test(x.name)) return htmlExport(x.name, x.text);
      try { return { name: x.name, data: JSON.parse(x.text) }; } catch (e) { return null; }
    }).filter(Boolean);
  }

  // Every Instagram download names its parts a little differently, so we look at the file
  // name for the kind of signal and search each record for a username.
  const USERNAME = /^[a-z0-9._]{1,30}$/;
  const NOT_USERS = new Set(['p', 'reel', 'reels', 'tv', 'explore', 'stories', 'accounts', 'direct', 'about', 'legal', '_u', 'www', 'instagram']);
  function kindOf(name) {
    const n = name.toLowerCase();
    if (/saved_(collections|posts)/.test(n)) return 'saved';
    if (/your_topics|recommended_topics/.test(n)) return 'topics';
    if (/word_or_phrase|keyword|tag_searches|hashtag_searches|recent_searches/.test(n)) return 'keywords';
    if (/account_searches|profile_searches|user_searches/.test(n)) return 'searched';
    if (/following/.test(n) && !/hashtag/.test(n)) return 'following';
    if (/comment/.test(n) && !/liked_comments/.test(n)) return 'commented';
    if (/like/.test(n) && !/liked_comments/.test(n)) return 'liked';
    return null;
  }
  function recordsOf(data) {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') {
      const arrays = Object.values(data).filter(Array.isArray);
      if (arrays.length) return [].concat(...arrays);
    }
    return [];
  }
  function deepValues(node, fn, depth) {
    if (depth > 8 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach((x) => deepValues(x, fn, depth + 1));
    fn(node);
    for (const k in node) if (node[k] && typeof node[k] === 'object') deepValues(node[k], fn, depth + 1);
  }
  const userOf = (v) => { const u = String(v || '').trim().toLowerCase().replace(/^@/, ''); return USERNAME.test(u) && !NOT_USERS.has(u) ? u : null; };
  const profileFromHref = (href) => { const m = String(href || '').match(/instagram\.com\/(?:_u\/)?([\w.]+)\/?(?:[?#].*)?$/i); return m ? userOf(m[1]) : null; };
  const OWNER_LABELS = /^(media owner|owner|username|user name|benutzername|author|autor|account|nombre de usuario)$/i;
  function recordInfo(rec) {
    const users = []; const texts = []; let ts = 0;
    if (typeof rec.title === 'string' && rec.title) users.push(userOf(fixMojibake(rec.title)));
    deepValues(rec, (o) => {
      if (typeof o.timestamp === 'number') ts = Math.max(ts, o.timestamp);
      if (o.href) users.push(profileFromHref(o.href));
      const label = o.label || o.title;
      if (typeof o.value === 'string') {
        if (!/^https?:/i.test(o.value)) texts.push(fixMojibake(o.value));
        if (typeof label === 'string' && OWNER_LABELS.test(label)) users.push(userOf(o.value));
      }
      if (o.string_map_data) for (const k in o.string_map_data) {
        const v = o.string_map_data[k] || {};
        if (typeof v.timestamp === 'number') ts = Math.max(ts, v.timestamp);
        if (OWNER_LABELS.test(k) && v.value) users.push(userOf(v.value));
        if (typeof v.value === 'string' && !/^https?:/i.test(v.value)) texts.push(fixMojibake(v.value));
      }
    }, 0);
    if (ts > 1e12) ts = Math.round(ts / 1000);
    return { user: users.find(Boolean) || null, texts, ts };
  }
  function buildTaste(files) {
    const creators = new Map(); const topics = new Set(); const searches = [];
    const bump = (u, kind, ts, col) => {
      if (!u) return;
      let c = creators.get(u);
      if (!c) creators.set(u, c = { u, saved: 0, liked: 0, commented: 0, searched: 0, following: 0, last: 0, cols: {} });
      c[kind] = kind === 'following' ? 1 : c[kind] + 1;
      if (ts > c.last) c.last = ts;
      if (col) c.cols[col] = (c.cols[col] || 0) + 1;
    };
    const counts = { saved: 0, liked: 0, commented: 0, following: 0, searched: 0, keywords: 0, topics: 0 };
    for (const f of files) {
      const kind = kindOf(f.name);
      if (!kind) continue;
      let collection = null;
      const isCollections = /saved_collections/i.test(f.name);
      for (const rec of recordsOf(f.data)) {
        if (!rec || typeof rec !== 'object') continue;
        const info = recordInfo(rec);
        if (kind === 'topics') { info.texts.filter((t) => t && t.length < 80).forEach((t) => topics.add(t)); counts.topics++; continue; }
        if (kind === 'keywords') { const q = info.texts.find((t) => t && t.length < 120 && !/^\d+$/.test(t)); if (q) { searches.push({ q, ts: info.ts }); counts.keywords++; } continue; }
        if (isCollections) {
          // A collection header has a name but no post link; the posts after it belong to it.
          const sm = rec.string_map_data || {};
          const nameEntry = sm.Name || sm.name || sm.Collection || sm.Sammlung;
          const hasPost = JSON.stringify(rec).match(/instagram\.com\\?\/(?:[\w.]+\\?\/)?(p|reel|reels|tv)\\?\//i);
          if (!hasPost) { const t = nameEntry && nameEntry.value || rec.title; if (t) collection = fixMojibake(String(t)); continue; }
          if (collection && SKIP_COLLECTION.test(collection)) continue;
          const u = (nameEntry && userOf(nameEntry.value)) || info.user;
          bump(u, 'saved', info.ts, collection); counts.saved++;
          continue;
        }
        if (info.user) { bump(info.user, kind, info.ts, null); counts[kind]++; }
      }
    }
    searches.sort((a, b) => b.ts - a.ts);
    const list = [...creators.values()].map((c) => Object.assign(c, { last: c.last || null }));
    return { creators: list, topics: [...topics], searches: [...new Set(searches.map((s) => s.q))], counts };
  }

  function importPanel(open) {
    const status = h('p', { class: 'hint', style: 'margin:10px 0 0' });
    const file = h('input', { type: 'file', accept: '.zip,.json,.html,application/zip,application/json,text/html', multiple: true, class: 'input' });
    const alsoSaved = h('input', { type: 'checkbox', checked: '' });
    const run = async () => {
      if (!file.files.length) return toast('Choose the file first');
      // A prepared import (already analysed, e.g. by Claude in a chat): add it directly.
      const chosen = [...file.files];
      const preparedFiles = chosen.filter((f) => /\.json$/i.test(f.name) && f.size < 30e6);
      for (const f of preparedFiles) {
        let data = null;
        try { data = JSON.parse(await f.text()); } catch { data = null; }
        if (!data || data.format !== 'library-import' || !Array.isArray(data.entries)) continue;
        try {
          let imported = 0, skipped = 0;
          for (let n = 0; n < data.entries.length; n += 100) {
            status.textContent = 'Adding prepared posts ' + Math.min(n + 100, data.entries.length) + ' / ' + data.entries.length + '…';
            const r = await api('POST', '/import', { entries: data.entries.slice(n, n + 100) });
            imported += r.imported; skipped += r.skipped;
          }
          await refresh();
          for (let guard = 0; guard < 400; guard++) {
            const r = await api('POST', '/queue/scrape');
            status.textContent = imported + ' added, ' + skipped + ' already there. Fetching pictures… ' + r.remaining + ' left';
            if (!r.remaining || !r.done) break;
            if (guard % 4 === 3) refresh();
          }
          await refresh(); render();
          status.textContent = imported + ' posts added, ' + skipped + ' already there. Posts that still need the AI wait for “Analyse now” on the home screen.';
          toast('Prepared import done');
        } catch (e) { status.textContent = 'Stopped: ' + e.message + ' – you can run it again, nothing gets doubled.'; }
        return;
      }
      let files;
      try {
        status.textContent = 'Reading the download…';
        files = await readExportFiles(file.files);
      } catch (e) { status.textContent = ''; return toast('Couldn’t read that file: ' + e.message); }
      if (!files.length) { status.textContent = ''; return toast('No Instagram data found in that file. Pick the .zip from “Export your information”.'); }
      try {
        const t = buildTaste(files);
        const c = t.counts;
        if (t.creators.length || t.topics.length || t.searches.length) {
          status.textContent = 'Learning what you like…';
          await api('POST', '/taste/import', { creators: t.creators, topics: t.topics, searches: t.searches });
        }
        let entries = [];
        // Collections first, so a post in both files keeps its collection. Funny stuff stays out.
        if (alsoSaved.checked) files.filter((f) => /saved_(collections|posts)/i.test(f.name)).sort((a, b) => /collections/i.test(b.name) - /collections/i.test(a.name))
          .forEach((f) => { entries = entries.concat(f.entries || parseInstagramExport(f.data, f.name)); });
        entries = entries.filter((e) => !(e.collection && SKIP_COLLECTION.test(e.collection)));
        const seen = new Set(); entries = entries.filter((e) => { const k = e.url.replace(/[?#].*$/, ''); if (seen.has(k)) return false; seen.add(k); return true; });
        const n = (k, one, many) => k ? k + ' ' + (k === 1 ? one : many) : null;
        const learned = n(t.creators.length, 'creator', 'creators') + ' (' + [n(c.saved, 'saved post', 'saved posts'), n(c.liked, 'like', 'likes'), n(c.commented, 'comment', 'comments'), c.following && c.following + ' followed', n(c.searched, 'profile search', 'profile searches')].filter(Boolean).join(', ') + ')' + (t.topics.length ? ', ' + n(t.topics.length, 'topic', 'topics') : '') + (t.searches.length ? ', ' + n(t.searches.length, 'search', 'searches') : '');
        status.textContent = 'Learned: ' + learned + '.';
        const finish = async (msg) => { await refresh(); if (route().kind === 'taste') render(); status.textContent = msg; toast('Done – learned ' + t.creators.length + ' creators'); };
        if (!entries.length) return finish('Done. Learned ' + learned + '.');
        let imported = 0, skipped = 0;
        for (let n = 0; n < entries.length; n += 200) {
          status.textContent = 'Learned: ' + learned + '. Adding saved posts ' + Math.min(n + 200, entries.length) + ' / ' + entries.length + '…';
          const r = await api('POST', '/import', { entries: entries.slice(n, n + 200) });
          imported += r.imported; skipped += r.skipped;
        }
        status.textContent = imported + ' saved posts added, ' + skipped + ' already there. Fetching pictures and captions…';
        await refresh();
        for (let guard = 0; guard < 400; guard++) {
          const r = await api('POST', '/queue/scrape');
          status.textContent = 'Fetching pictures and captions… ' + r.remaining + ' left';
          if (!r.remaining || !r.done) break;
          if (guard % 4 === 3) refresh();
        }
        if (inApp()) await analyseLoop((left) => { status.textContent = 'Analysing… ' + left + ' left. You can keep the app open or come back later.'; });
        await finish(inApp() ? 'Done. Learned ' + learned + ', and your saved posts are sorted.' : 'Done. Learned ' + learned + '. Now tap “Analyse in Claude” on the home screen.');
      } catch (e) { status.textContent = 'Stopped: ' + e.message + ' – you can run the import again, nothing gets doubled.'; }
    };
    const body = [
      h('p', { class: 'hint' }, 'On your old account: Instagram → Settings → Accounts Center → Your information and permissions → Export your information → Create export → Export to device. Under “Customise information” pick ',
        h('b', { text: 'Saved, Likes, Comments, Followers and following, Recent searches' }), ' and, if offered, ', h('b', { text: 'Your topics' }), '. Format ', h('b', { text: 'JSON' }), ' or HTML, date range ', h('b', { text: 'All time' }), '. Instagram emails you when it’s ready (minutes to a day). Then choose the downloaded ', h('b', { text: '.zip' }), ' here – no need to unpack it.'),
      file,
      h('label', { class: 'check' }, alsoSaved, ' Also add my saved posts to the library'),
      h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn', text: 'Import', onclick: run })), status];
    if (open) return h('div', { class: 'panel' }, h('h3', { text: 'Import from your old account' }), ...body);
    return h('details', { class: 'panel' }, h('summary', { text: 'Import from Instagram' }), ...body);
  }

  /* ================================================================ *
   * Boot
   * ================================================================ */
  const connectCode = (location.hash.match(/^#connect=(.+)$/) || [])[1];
  if (connectCode) {
    history.replaceState(null, '', location.pathname + '#/');
    let c = null; try { c = decodeSetup(decodeURIComponent(connectCode)); } catch (e) { toast('That link doesn’t look right'); }
    if (c && !(config && config.api === c.api && config.code === c.code)) { if (isDemo()) leaveDemo(); testAndSave(c, h('button')); }
  }
  render();
  refresh();
  // Back in the app: load the newest data quietly, the page stays where you were.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') autoVids.forEach((v) => { if (!v.paused) v.pause(); });
    if (document.visibilityState === 'visible') refresh(true);
    else try { sessionStorage.setItem('library-place', JSON.stringify({ hash: location.hash, y: window.scrollY, at: Date.now() })); } catch (e) { /* ignore */ }
  });
  // If the phone threw the page away meanwhile and it loads again: back to where you were.
  try {
    const p = JSON.parse(sessionStorage.getItem('library-place') || 'null');
    if (p && p.hash === location.hash && p.y > 0 && Date.now() - p.at < 3 * 3600000) setTimeout(() => window.scrollTo(0, p.y), 300);
  } catch (e) { /* ignore */ }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
