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
    try { return new URL(apiBase()).origin + '/storage/v1/object/public/covers/' + encodeURIComponent(path); } catch (e) { return null; }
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
  function pathLabel(id) { return id ? pathOf(id).map((f) => f.name).join(' › ') : 'To sort'; }
  function descendantIds(id) {
    const out = new Set([id]); let added = true;
    while (added) { added = false; folders.forEach((f) => { if (f.parent_id && out.has(f.parent_id) && !out.has(f.id)) { out.add(f.id); added = true; } }); }
    return out;
  }
  function saveCache() { store.set(CACHE_KEY, { folders, items, asks, ai: aiMode, taste, events: eventsData }); }
  function countIn(id) { const ids = descendantIds(id); return items.filter((i) => i.folder_id && ids.has(i.folder_id)).length; }

  async function refresh() {
    if (!config) return;
    try {
      const data = await api('GET', '/library');
      folders = data.folders; items = data.items; asks = data.asks || []; aiMode = data.ai || aiMode;
      const [t, ev] = await Promise.all([api('GET', '/taste').catch(() => null), api('GET', '/events').catch(() => null)]);
      if (t) taste = t;
      if (ev) eventsData = ev;
      saveCache();
      // Don't rebuild an open post (it would jump back to the top); only refresh the list behind it.
      if (route().kind === 'item' && document.querySelector('.sheet')) renderMain({ kind: 'home' });
      else render();
      schedulePoll();
    } catch (e) {
      toast(e.message === 'Failed to fetch' ? 'Offline – showing saved copy' : e.message);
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

  function render() {
    if (!config) return renderSetup();
    const r = route();
    if (r.kind === 'item') { renderMain({ kind: 'home' }); return openItem(r.id); }
    renderMain(r);
  }

  /* ---------- topics (tabs) and categories ----------
   * Top-level folders are topics and get a tab each, like the sections of a news app.
   * Folders inside a topic are its categories (chips under the tabs, like boards → sections
   * on Pinterest); recipes can also be narrowed by course, like in recipe apps. */
  const ICON_GUESS = [
    [/^(events?|veranstaltungen)$/i, '🎉'],
    [/cook|kitchen|cuisine|recipe|rezept|koch|küche|food|essen|backen|baking/i, '🍳'],
    [/travel|reise|places|trip|urlaub/i, '✈️'],
    [/\bai\b|\bki\b|tech|\bit\b|cod(e|ing)|develop|software|programm/i, '🤖'],
    [/home|interior|wohn|deko|garden|garten/i, '🏡'],
    [/sport|fitness|training|cycl|bike|\brad|hik|wander|running|outdoor/i, '🚴'],
    [/style|fashion|mode\b|groom/i, '👔'],
    [/work|business|job|career|arbeit|beruf/i, '💼'],
    [/music|musik|\bart\b|kunst|film|cultur|kultur|book|bücher/i, '🎨'],
    [/news|nachricht/i, '📰'],
    [/kid|kinder|family|familie|baby/i, '🧸'],
    [/money|finanz|financ|invest/i, '💶'],
    [/health|gesund/i, '🌿'],
  ];
  function topicIcon(f) {
    if (f && f.icon) return f.icon;
    const m = f && ICON_GUESS.find(([re]) => re.test(f.name));
    return m ? m[1] : '📁';
  }
  function topOf(id) { return id ? pathOf(id)[0] || null : null; }
  const COURSE_ORDER = ['Frühstück', 'Vorspeise', 'Suppe', 'Zwischengang', 'Hauptgang', 'Beilage', 'Snack', 'Dessert', 'Getränk'];
  let courseFilter = ''; // recipes in a topic narrowed to one course; reset when you switch page

  function centerActive(row) {
    requestAnimationFrame(() => {
      const on = row.querySelector('.on');
      if (on) row.scrollLeft = on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2;
    });
  }

  function topicTabs(active) {
    const inbox = items.filter((i) => !i.folder_id).length;
    const tab = (href, ico, label, on, count) => h('a', { class: 'tab' + (on ? ' on' : ''), href, 'aria-current': on ? 'page' : null },
      h('span', { class: 'tab-ico', 'aria-hidden': 'true', text: ico }), h('span', { text: label }),
      count ? h('span', { class: 'tab-count', text: count }) : null);
    const row = h('nav', { class: 'tabs', 'aria-label': 'Topics' },
      tab('#/', '🏠', 'Overview', active === 'home'),
      inbox ? tab('#/inbox', '📥', 'To sort', active === 'inbox', inbox) : null,
      childrenOf(null).map((t) => tab('#/folder/' + t.id, topicIcon(t), t.name, active === t.id)),
      childrenOf(null).some(isEventsTopic) ? null : tab('#/events', '🎉', 'Events', active === 'events'),
      h('button', { class: 'tab add', type: 'button', 'aria-label': 'New topic', onclick: () => createFolder(null) }, '+'));
    centerActive(row);
    return row;
  }

  function renderMain(r) {
    app.textContent = '';
    const folder = r.kind === 'folder' && r.id ? byId().get(r.id) : null;
    const isInbox = r.kind === 'inbox';
    const isTaste = r.kind === 'taste';
    const top = folder ? topOf(folder.id) : null;
    const isEvents = r.kind === 'events' || isEventsTopic(top);
    const title = top ? top.name : isInbox ? 'To sort' : isTaste ? 'What we like' : isEvents ? 'Events' : 'Our Library';
    const searchInput = h('input', { type: 'search', placeholder: top ? 'Search in ' + top.name + '…' : 'Search your library…', value: query, 'aria-label': 'Search your library', enterkeyhint: 'search' });
    searchInput.addEventListener('input', () => { query = searchInput.value; renderList(); });

    const header = h('header', { class: 'topbar' + (isTaste ? '' : ' with-tabs') },
      h('div', { class: 'topbar-row' },
        isTaste ? h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => go('#/') }, icon('back')) : null,
        h('h1', null, top || isEvents ? h('span', { class: 'h-ico', 'aria-hidden': 'true', text: top ? topicIcon(top) : '🎉' }) : null, title),
        folder ? h('button', { class: 'icon-btn', 'aria-label': 'Options for ' + folder.name, onclick: () => folderMenu(folder) }, icon('more')) : null,
        !isTaste && inApp() ? h('button', { class: 'icon-btn', 'aria-label': 'Ask the assistant', onclick: () => openAsk() }, icon('ask')) : null,
        !isTaste ? h('button', { class: 'icon-btn', 'aria-label': 'Settings', onclick: openSettings }, icon('gear')) : null),
      h('div', { class: 'search' }, icon('search'), searchInput),
      isTaste ? null : topicTabs(top ? top.id : isInbox ? 'inbox' : isEvents ? 'events' : 'home'));

    const list = h('main', { id: 'list' });
    app.append(header, list, h('button', { class: 'fab', 'aria-label': 'Save a link', onclick: () => openAdd(folder ? folder.id : null) }, icon('plus')));

    function renderList() {
      list.textContent = '';
      if (query.trim()) return renderSearch(list, query.trim(), top);
      if (isInbox) return renderItems(list, items.filter((i) => !i.folder_id), 'Nothing waiting to be sorted.');
      if (isTaste) return renderTaste(list);
      if (isEvents) return renderEvents(list, folder, renderList);
      if (folder) return renderTopic(list, folder, renderList);
      renderHome(list);
    }
    renderList();
  }

  function folderTile(f) {
    const n = countIn(f.id);
    const top = topOf(f.id);
    return h('button', { class: 'folder', onclick: () => go('#/folder/' + f.id) },
      h('span', { class: 'ico emoji', 'aria-hidden': 'true', text: topicIcon(top) }),
      h('span', { style: 'min-width:0' }, h('div', { class: 'name', text: f.name }),
        h('div', { class: 'count', text: (f.parent_id ? pathLabel(f.parent_id) + ' · ' : '') + n + (n === 1 ? ' item' : ' items') })));
  }

  function instagramButton() {
    const chrome = isIOS && store.get(IG_BROWSER_KEY, 'safari') === 'chrome';
    return h('a', { class: 'ig-launch', href: igHref('https://www.instagram.com/'), target: '_blank', rel: 'noopener' },
      h('span', { class: 'ig-logo', 'aria-hidden': 'true' }),
      h('span', null, h('strong', { text: 'Instagram' }), h('small', { text: chrome ? 'Opens in Chrome – without Focus' : 'Search without the feed · Instagram Focus' })));
  }

  // A topic on the overview: a little mosaic of its latest covers, like a board.
  function topicCard(t) {
    const ids = descendantIds(t.id);
    const inside = items.filter((i) => i.folder_id && ids.has(i.folder_id));
    const subs = childrenOf(t.id);
    const covers = inside.map((i) => coverUrl(i.cover_path)).filter(Boolean).slice(0, 3);
    const mosaic = h('div', { class: 'mosaic' + (covers.length ? '' : ' none') });
    if (covers.length) for (let k = 0; k < 3; k++) mosaic.append(covers[k] ? h('img', { src: covers[k], alt: '', loading: 'lazy' }) : h('span'));
    else mosaic.append(h('span', { class: 'big-ico', 'aria-hidden': 'true', text: topicIcon(t) }));
    return h('button', { class: 'topic', onclick: () => go('#/folder/' + t.id) }, mosaic,
      h('div', { class: 'topic-meta' },
        h('div', { class: 'name' }, h('span', { 'aria-hidden': 'true', text: topicIcon(t) + ' ' }), t.name),
        h('div', { class: 'count', text: inside.length + ' saved' + (subs.length ? ' · ' + subs.length + (subs.length === 1 ? ' category' : ' categories') : '') })));
  }

  function renderHome(list) {
    const inbox = items.filter((i) => !i.folder_id);
    if (isDemo()) list.append(h('div', { class: 'demo-banner' }, h('span', { text: 'Demo with sample posts' }), h('button', { class: 'linkish', text: 'Leave', onclick: leaveDemo })));
    const fresh = items.filter(isNew).length;
    if (fresh) list.append(h('div', { class: 'panel claude' },
      h('p', { style: 'margin:0 0 10px' }, h('strong', { text: fresh + (fresh === 1 ? ' post isn’t' : ' posts aren’t') + ' analysed yet.' }),
        inApp() ? ' The assistant sorts them, writes up recipes and adds the chef’s notes.' : ' Claude sorts them, writes up recipes and adds the chef’s notes – via the Claude app.'),
      inApp() ? analyseAllBtn() : askClaudeBtn('Analyse in Claude', ASK_ANALYSE)));

    list.append(h('div', { class: 'section-title' }, 'Topics'));
    const grid = h('div', { class: 'topics' });
    if (inbox.length) grid.append(h('button', { class: 'topic inbox', onclick: () => go('#/inbox') },
      h('div', { class: 'mosaic none' }, h('span', { class: 'big-ico', 'aria-hidden': 'true', text: '📥' })),
      h('div', { class: 'topic-meta' }, h('div', { class: 'name', text: 'To sort' }), h('div', { class: 'count', text: inbox.length + ' not in a topic yet' }))));
    childrenOf(null).forEach((t) => grid.append(topicCard(t)));
    grid.append(h('button', { class: 'topic add', onclick: () => createFolder(null) },
      h('div', { class: 'mosaic none' }, h('span', { class: 'big-ico', html: ICON.plus })),
      h('div', { class: 'topic-meta' }, h('div', { class: 'name', text: 'New topic' }), h('div', { class: 'count', text: 'Gets its own tab' }))));
    list.append(grid);

    list.append(instagramButton());
    if (inApp()) list.append(askBar());
    list.append(comingUp());
    list.append(tasteStrip());
    list.append(h('div', { class: 'section-title' }, 'Recently saved'));
    if (!items.length) {
      list.append(h('div', { class: 'empty' }, h('strong', { text: 'Nothing saved yet' }),
        'Tap + to save an Instagram post or any recipe link, or use the “Save to our library” shortcut from the Share menu.'));
    } else renderShelf(list, items.slice(0, 12));
  }

  function subChip(label, on, onclick, count) {
    return h('button', { class: 'subchip' + (on ? ' on' : '') + (count === 0 ? ' quiet' : ''), type: 'button', 'aria-pressed': on ? 'true' : 'false', onclick },
      label, count ? h('span', { class: 'n', text: count }) : null);
  }

  function renderTopic(list, folder, rerender) {
    const path = pathOf(folder.id); // [topic, …, this folder]
    // One row of category chips per level, so you always see where you are and what's next to it.
    path.forEach((parent, lvl) => {
      const kids = childrenOf(parent.id);
      const next = path[lvl + 1];
      if (!kids.length && lvl > 0) return;
      const row = h('div', { class: 'subnav' + (lvl ? ' deeper' : ''), role: 'navigation', 'aria-label': lvl ? 'Categories in ' + parent.name : 'Categories' },
        kids.length ? subChip(lvl ? 'All ' + parent.name : 'All', !next, () => go('#/folder/' + parent.id)) : null,
        kids.map((k) => subChip(k.name, next && next.id === k.id, () => go('#/folder/' + k.id), countIn(k.id))),
        h('button', { class: 'subchip add', type: 'button', onclick: () => createFolder(parent.id) }, kids.length ? '+ New' : '+ Add a category'));
      list.append(row); centerActive(row);
    });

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
    const kids = childrenOf(folder.id);
    if (!kids.length) return renderItems(list, scope, '');
    // With categories inside: one shelf per category (swipe sideways), then what isn't in one yet.
    kids.forEach((k) => {
      const kIds = descendantIds(k.id);
      const its = scope.filter((i) => kIds.has(i.folder_id));
      if (its.length) renderShelf(list, its, k.name, () => go('#/folder/' + k.id));
    });
    const direct = scope.filter((i) => i.folder_id === folder.id);
    if (direct.length) renderShelf(list, direct, 'Not in a category yet');
  }

  function renderShelf(list, arr, title, seeAll) {
    if (title) list.append(h('div', { class: 'section-title shelf-title' },
      h('span', null, title, h('span', { class: 'n', text: ' · ' + arr.length })),
      seeAll ? h('button', { class: 'link-btn', onclick: seeAll }, 'See all ›') : null));
    const row = h('div', { class: 'shelf' });
    arr.slice(0, 15).forEach((i) => row.append(itemCard(i, !title)));
    if (seeAll && arr.length > 15) row.append(h('button', { class: 'card more', onclick: seeAll }, 'See all ' + arr.length));
    list.append(row);
  }

  /* ================================================================ *
   * Events: what's on – saved events by date, a live search and the weekend preview
   * ================================================================ */
  const KIND = { club: ['🪩', 'Club'], party: ['🎉', 'Party'], concert: ['🎤', 'Concert'], live_music: ['🎷', 'Live music'], food: ['🍜', 'Food pop-up'],
    market: ['🧺', 'Market'], festival: ['🎪', 'Festival'], culture: ['🖼️', 'Culture'], other: ['📍', 'Event'] };
  const KIND_FILTERS = [['food', '🍜 Food', ['food']], ['clubs', '🪩 Clubs & parties', ['club', 'party']], ['music', '🎤 Concerts & live', ['concert', 'live_music', 'festival']],
    ['market', '🧺 Markets', ['market']], ['culture', '🖼️ Culture', ['culture', 'other']]];
  const SEARCH_KINDS = [['food', '🍜 Food pop-ups', 'Food-Pop-ups, Supper Clubs und besondere Essens-Events'], ['clubs', '🪩 Clubs', 'Clubnächte und Partys'],
    ['concerts', '🎤 Concerts', 'Konzerte'], ['live', '🎷 Live music', 'Live-Musik in Bars und kleinen Locations'], ['markets', '🧺 Markets', 'Märkte und Flohmärkte'], ['culture', '🖼️ Culture', 'Ausstellungen, Lesungen, Kino und Kultur']];
  let eventKind = '';
  const finder = { when: 'weekend', kinds: new Set(), text: '', busy: false };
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
    if (!e.starts) return h('div', { class: 'ev-date none', 'aria-hidden': 'true' }, h('span', { text: (KIND[e.kind] || KIND.other)[0] }));
    const d = asDate(e.starts);
    return h('div', { class: 'ev-date' }, h('small', { text: d.toLocaleDateString('en-GB', { weekday: 'short' }) }), h('strong', { text: d.getDate() }), h('small', { text: d.toLocaleDateString('en-GB', { month: 'short' }) }));
  }
  function eventMeta(e) {
    return [e.starts ? [shortDate(e.starts), timeOf(e.starts)].filter(Boolean).join(' · ') : e.date_text, e.venue, e.city].filter(Boolean).join(' · ');
  }
  // A saved event (opens the post) …
  function savedEventRow(i) {
    const e = i.event;
    return h('button', { class: 'ev', onclick: () => go('#/item/' + i.id) }, dateBlock(e),
      h('div', { class: 'ev-main' },
        h('div', { class: 'ev-name' }, (KIND[e.kind] || KIND.other)[0] + ' ' + (e.name || i.title || 'Event')),
        h('div', { class: 'ev-meta', text: eventMeta(e) }),
        e.recurring ? h('div', { class: 'ev-why', text: '↻ ' + e.recurring }) : null));
  }
  // … and one the assistant found (keep it, or open its source).
  function foundEventRow(e) {
    const keep = h('button', { class: 'btn small' + (isSaved(e) ? ' secondary' : ''), text: isSaved(e) ? '✓ Kept' : '＋ Keep', disabled: isSaved(e), onclick: async () => {
      keep.disabled = true; keep.textContent = 'Saving…';
      try {
        const it = await api('POST', '/events/save', { event: e });
        if (!items.some((x) => x.id === it.id)) items.unshift(it);
        if (!folders.some((f) => f.id === it.folder_id)) await refresh(); else saveCache();
        toast('Kept in your Events');
        const y = window.scrollY; render(); window.scrollTo(0, y); // shows it under "Saved events" too
      } catch (err) { toast(err.message); keep.disabled = false; keep.textContent = '＋ Keep'; }
    } });
    return h('div', { class: 'ev found' }, dateBlock(e),
      h('div', { class: 'ev-main' },
        h('div', { class: 'ev-name' }, (KIND[e.kind] || KIND.other)[0] + ' ' + e.name),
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
      box.append(h('div', { class: 'thinking' }, h('span', { class: 'spinner' }), 'The assistant is searching the web… this takes up to a minute.'));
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
    const city = h('input', { class: 'input city', value: finder.city || prefs.city || 'Wien', 'aria-label': 'City', enterkeyhint: 'search' });
    const text = h('input', { class: 'input', placeholder: 'Anything specific? e.g. techno, natural wine, jazz', value: finder.text, enterkeyhint: 'search' });
    text.addEventListener('input', () => { finder.text = text.value; });
    city.addEventListener('input', () => { finder.city = city.value; });
    const whenRow = h('div', { class: 'facets', role: 'group', 'aria-label': 'When' },
      [['today', 'Today'], ['tomorrow', 'Tomorrow'], ['weekend', 'This weekend'], ['week', 'Next 7 days'], ['next', 'Next week']].map(([k, label]) =>
        subChip(label, finder.when === k, () => { finder.when = k; rerender(); })));
    const kindRow = h('div', { class: 'facets', role: 'group', 'aria-label': 'What' },
      SEARCH_KINDS.map(([k, label]) => subChip(label, finder.kinds.has(k), () => { finder.kinds.has(k) ? finder.kinds.delete(k) : finder.kinds.add(k); rerender(); })));
    const describe = () => {
      const what = SEARCH_KINDS.filter(([k]) => finder.kinds.has(k)).map(([, , q]) => q).join(', ');
      return [what, finder.text.trim()].filter(Boolean).join(' – ') || 'die interessantesten Veranstaltungen';
    };
    const plainWords = () => [SEARCH_KINDS.filter(([k]) => finder.kinds.has(k)).map(([, l]) => l.replace(/^\S+\s/, '')).join(' '), finder.text.trim(), { today: 'today', tomorrow: 'tomorrow', weekend: 'this weekend', week: 'this week', next: 'next week' }[finder.when]].filter(Boolean).join(' ') || 'events';
    const go1 = h('button', { class: 'btn', type: 'submit', disabled: finder.busy }, finder.busy ? 'Searching…' : 'Find events');
    const form = h('form', { class: 'panel finder', onsubmit: async (ev) => {
      ev.preventDefault();
      if (!ai) return;
      const [from, to] = whenRange(finder.when);
      finder.busy = true; rerender();
      try {
        const f = await api('POST', '/events/find', { q: describe(), city: city.value.trim() || 'Wien', from, to });
        eventsData = eventsData || { finds: [], prefs };
        eventsData.finds = [f, ...(eventsData.finds || []).filter((x) => x.id !== f.id)];
        saveCache();
      } catch (err) { toast(err.message); }
      finder.busy = false; rerender();
    } },
      h('h3', null, h('span', { text: 'What’s on?' })),
      whenRow, kindRow,
      h('div', { class: 'row', style: 'flex-wrap:nowrap;margin-top:8px' }, text),
      h('div', { class: 'row', style: 'flex-wrap:nowrap;margin-top:8px' }, h('span', { class: 'hint', style: 'margin:0', text: 'in' }), city, go1),
      finder.busy ? h('div', { class: 'thinking' }, h('span', { class: 'spinner' }), 'Searching the web for ' + city.value + '… up to a minute.') : null,
      ai ? null : h('p', { class: 'hint', text: 'The live search runs with the Claude API key on the server. Until then, these open a search for you:' }),
      outsideLinks(plainWords(), city.value));
    return form;
  }

  function eventPrefsPanel(prefs) {
    const city = h('input', { class: 'input', value: prefs.city || 'Wien' });
    const likes = h('textarea', { class: 'input', rows: 3, placeholder: 'e.g. food pop-ups and supper clubs, house and disco, jazz bars, natural wine, small markets – no big mainstream parties' });
    likes.value = prefs.likes || '';
    const sources = h('textarea', { class: 'input', rows: 2, placeholder: '@club_name @food.popup.vienna …' });
    sources.value = (prefs.sources || []).map((u) => '@' + u).join(' ');
    const tags = h('input', { class: 'input', placeholder: '#foodpopupwien #wienevents …', value: (prefs.hashtags || []).map((t) => '#' + t).join(' ') });
    const save = h('button', { class: 'btn', type: 'submit', text: 'Save' });
    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault(); save.disabled = true;
      try {
        const p = await api('PATCH', '/events/prefs', {
          city: city.value.trim(), likes: likes.value.trim(),
          sources: sources.value.split(/[\s,]+/).filter(Boolean), hashtags: tags.value.split(/[\s,]+/).filter(Boolean),
        });
        eventsData = Object.assign(eventsData || { finds: [] }, { prefs: p }); saveCache(); toast('Saved – used for searches and the weekend preview');
        render();
      } catch (err) { toast(err.message); save.disabled = false; }
    } },
      h('label', { class: 'field', text: 'Home city (for searches – on trips, just type another one)' }), city,
      h('label', { class: 'field', text: 'What we like at events' }), likes,
      h('label', { class: 'field', text: 'Event sources on Instagram – clubs, venues, pop-ups you trust' }), sources,
      h('label', { class: 'field', text: 'Hashtags to check' }), tags,
      h('div', { class: 'hint', text: 'Sources and hashtags also show up in Instagram Focus under “Events”.' }),
      h('div', { style: 'margin-top:14px' }, save));
    return h('details', { class: 'panel' }, h('summary', { text: 'Our event taste & sources' }), form);
  }

  function renderEvents(list, folder, rerender) {
    const prefs = (eventsData && eventsData.prefs) || { city: 'Wien', likes: '', sources: [], hashtags: [] };
    const today = todayStr();
    list.append(eventFinder(prefs, rerender));

    const finds = (eventsData && eventsData.finds) || [];
    const lastSearch = finds.find((f) => f.kind === 'search' && f.date_to >= today);
    if (lastSearch) list.append(findCard(lastSearch, 'Found: ' + shortDate(lastSearch.date_from) + (lastSearch.date_to !== lastSearch.date_from ? ' – ' + shortDate(lastSearch.date_to) : '') + (lastSearch.city ? ' · ' + lastSearch.city : '')));
    const weekly = finds.find((f) => f.kind === 'weekly' && f.date_to >= today);
    if (weekly) list.append(findCard(weekly, 'Weekend preview · ' + shortDate(weekly.date_from) + (weekly.date_to !== weekly.date_from ? ' – ' + shortDate(weekly.date_to) : ''), async () => {
      try { const f = await api('POST', '/events/weekly'); eventsData.finds = [f, ...finds.filter((x) => x.id !== f.id)]; saveCache(); rerender(); } catch (e) { toast(e.message); }
    }));
    else if (eventsData && eventsData.ai) list.append(h('p', { class: 'hint', text: 'Every Thursday the assistant puts together a weekend preview for you here.' }));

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

  // On the overview: what's coming up in the next days, and the weekend preview.
  function comingUp() {
    const today = todayStr();
    const soon = eventItems().filter((i) => i.event.starts && ['today', 'tomorrow', 'weekend', 'week'].includes(bucketOf(i.event, today)))
      .sort((a, b) => a.event.starts.localeCompare(b.event.starts)).slice(0, 8);
    const weekly = eventsData && (eventsData.finds || []).find((f) => f.kind === 'weekly' && f.status === 'ready' && f.date_to >= today && (f.events || []).length);
    if (!soon.length && !weekly) return null;
    const evTop = childrenOf(null).find(isEventsTopic);
    const href = evTop ? '#/folder/' + evTop.id : '#/events';
    return h('div', null,
      h('div', { class: 'section-title' }, h('span', { text: 'Coming up' }), h('button', { class: 'link-btn', text: 'All events ›', onclick: () => go(href) })),
      weekly ? h('button', { class: 'weekly-teaser', onclick: () => go(href) }, '🎉 Weekend preview: ' + weekly.events.length + ' tips for ' + shortDate(weekly.date_from) + (weekly.date_to !== weekly.date_from ? ' – ' + shortDate(weekly.date_to) : '') + ' ›') : null,
      soon.length ? h('div', { class: 'ev-list' }, soon.map(savedEventRow)) : null);
  }

  function eventPanel(i) {
    const e = i.event;
    const where = [e.venue, e.address, e.address && e.city && e.address.includes(e.city) ? null : e.city].filter(Boolean).join(', ');
    const mapHref = where ? (isIOS ? 'https://maps.apple.com/?q=' : 'https://www.google.com/maps/search/?api=1&query=') + encodeURIComponent(where) : null;
    const whenText = e.starts
      ? asDate(e.starts).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + (timeOf(e.starts) ? ', ' + timeOf(e.starts) : '') + (e.ends ? ' – ' + (e.ends.slice(0, 10) !== e.starts.slice(0, 10) ? shortDate(e.ends) + ' ' : '') + timeOf(e.ends) : '')
      : e.date_text || 'Date not known';
    return h('div', { class: 'panel event' },
      h('h3', null, h('span', { text: (KIND[e.kind] || KIND.other)[0] + ' ' + (KIND[e.kind] || KIND.other)[1] }), e.starts && bucketOf(e, todayStr()) === 'past' ? h('span', { class: 'chef-course', text: 'Over' }) : null),
      h('div', { class: 'facts' }, h('span', { text: '🗓 ' + whenText }), e.price ? h('span', { text: '🎟 ' + e.price }) : null),
      where ? h('div', null, '📍 ', mapHref ? h('a', { href: mapHref, target: '_blank', rel: 'noopener', text: where }) : where) : null,
      e.recurring ? h('div', { class: 'hint', text: '↻ ' + e.recurring }) : null,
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
      i.event ? [i.event.name, i.event.venue, i.event.address, i.event.city, i.event.date_text, (KIND[i.event.kind] || KIND.other)[1]].join(' ') : '',
      i.chef ? [i.chef.course, i.chef.difficulty, i.chef.refinement, i.chef.season_note, (i.chef.upgrades || []).join(' '),
        (i.chef.local_seasonal || []).map((x) => x.ingredient + ' ' + x.suggestion).join(' ')].join(' ') : ''].join(' ').toLowerCase();
    return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
  }

  function renderSearch(list, q, top) {
    const inTop = top ? descendantIds(top.id) : null;
    if (top) list.append(h('div', { class: 'scope' }, h('span', { text: 'Searching in ' + topicIcon(top) + ' ' + top.name }),
      h('button', { class: 'linkish', text: 'Search everywhere', onclick: () => { keepQuery = true; go('#/'); } })));
    const folderHits = folders.filter((f) => f.name.toLowerCase().includes(q.toLowerCase()) && (!inTop || inTop.has(f.id)));
    if (folderHits.length) {
      list.append(h('div', { class: 'section-title' }, 'Folders'));
      const g = h('div', { class: 'folders' }); folderHits.forEach((f) => g.append(folderTile(f))); list.append(g);
    }
    list.append(h('div', { class: 'section-title' }, 'In your library'));
    renderItems(list, items.filter((i) => matches(i, q) && (!inTop || (i.folder_id && inTop.has(i.folder_id)))), 'Nothing saved matches “' + q + '”' + (top ? ' in ' + top.name : '') + '.', true);

    const short = '“' + (q.length > 40 ? q.slice(0, 40) + '…' : q) + '”';
    list.append(h('div', { class: 'panel claude' },
      h('p', { style: 'margin:0 0 10px', text: 'Got a question? The assistant reads through everything you saved and answers it.' }),
      inApp() ? h('button', { class: 'btn', onclick: () => openAsk(q) }, 'Ask: ' + short)
        : askClaudeBtn('Ask Claude: ' + short, 'Schau in unserer Library nach und beantworte: ' + q)));

    list.append(h('div', { class: 'section-title' }, 'Find something new'));
    list.append(h('div', { class: 'panel', style: 'margin-top:0' },
      h('p', { style: 'margin:0 0 12px', text: 'Look for Instagram posts and reels about “' + q + '” – with Instagram Focus there’s no feed, off-topic results are dimmed and every post has a + to save it here.' }),
      h('div', { class: 'row' },
        h('a', { class: 'btn', target: '_blank', rel: 'noopener', href: igHref('https://www.instagram.com/explore/search/keyword/?q=' + encodeURIComponent(q)) }, 'Search on Instagram'),
        h('a', { class: 'btn secondary', target: '_blank', rel: 'noopener', href: 'https://www.google.com/search?q=' + encodeURIComponent(q) }, 'Whole web'))));
    const favs = creatorsFor(q).slice(0, 8);
    if (favs.length) {
      list.append(h('div', { class: 'section-title' }, 'Your creators for this'));
      list.append(h('div', { class: 'chips' }, favs.map(creatorChip)));
    }
  }

  function renderItems(list, arr, emptyText, showPath) {
    if (!arr.length) { list.append(h('div', { class: 'empty', text: emptyText })); return; }
    const grid = h('div', { class: 'grid' });
    arr.forEach((i) => grid.append(itemCard(i, showPath)));
    list.append(grid);
  }

  function statusBadge(i) {
    if (isBusy(i)) return h('span', { class: 'badge' }, h('span', { class: 'spinner' }), i.status === 'processing' ? 'AI…' : 'Reading…');
    if (isNew(i)) return h('span', { class: 'badge new', text: 'New' });
    if (i.status === 'needs_caption') return h('span', { class: 'badge warn', text: 'Needs caption' });
    if (i.status === 'error') return h('span', { class: 'badge err', text: 'Problem' });
    if (i.event && (i.event.starts || i.event.date_text)) return h('span', { class: 'badge', text: (KIND[i.event.kind] || KIND.other)[0] + ' ' + (i.event.starts ? shortDate(i.event.starts) : i.event.date_text) });
    if (i.content_type === 'recipe' && i.recipe) return h('span', { class: 'badge', text: 'Recipe' });
    if (i.places && i.places.length) return h('span', { class: 'badge', text: i.places.length + (i.places.length === 1 ? ' place' : ' places') });
    return null;
  }

  function itemCard(i, showPath) {
    const src = coverUrl(i.cover_path);
    return h('button', { class: 'card', onclick: () => go('#/item/' + i.id) },
      h('div', { class: 'cover' },
        src ? h('img', { src, alt: '', loading: 'lazy' }) : h('div', { class: 'ph', text: hostOf(i.url) }),
        statusBadge(i),
        i.source === 'instagram' ? h('span', { class: 'play' }, icon('play')) : null),
      h('div', { class: 'meta' },
        h('div', { class: 'title', text: i.title || (isBusy(i) ? 'Reading the post…' : hostOf(i.url)) }),
        h('div', { class: 'sub', text: showPath ? (i.folder_id ? topicIcon(topOf(i.folder_id)) + ' ' : '') + pathLabel(i.folder_id) + (i.auto_filed && i.folder_id ? ' · sorted by AI' : '') : (i.author ? '@' + i.author.replace(/^@/, '') : hostOf(i.url)) })));
  }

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
    opts.push(h('option', { value: '', text: 'To sort (no topic yet)' }));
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
        items.unshift(item); store.set(CACHE_KEY, { folders, items });
        s.close(); render(); startPolling();
        toast(folder.value === '__auto' ? 'Saved – the AI is reading and sorting it' : 'Saved – reading the post…');
      } catch (err) { toast(err.message); save.disabled = false; save.textContent = 'Save'; }
    } },
      h('label', { class: 'field', text: 'Link to a post, reel or recipe page' }),
      h('div', { class: 'row', style: 'flex-wrap:nowrap' }, url, paste),
      h('label', { class: 'field', text: 'Topic & category' }), folder,
      h('div', { class: 'hint', text: 'With “Let the AI choose”, it goes into the best matching topic and category (or “To sort”).' }),
      h('label', { class: 'field', text: 'Note' }), note,
      h('div', { style: 'margin-top:20px' }, save));
    const s = sheet('Save a link', form);
    setTimeout(() => url.focus(), 250);
  }

  /* ---------- folders ---------- */
  async function createFolder(parentId) {
    const parent = parentId ? byId().get(parentId) : null;
    const name = prompt(parent ? 'New category in “' + parent.name + '”, e.g. “Desserts” or “Italian”' : 'New topic – it gets its own tab, e.g. “Cooking”, “Travel” or “AI & Tech”');
    if (!name || !name.trim()) return;
    try {
      const body = { name: name.trim(), parent_id: parentId };
      if (!parentId) body.position = childrenOf(null).reduce((m, t) => Math.max(m, t.position || 0), 0) + 1;
      const f = await api('POST', '/folders', body);
      folders.push(f); saveCache();
      if (!parentId) go('#/folder/' + f.id); else render();
      toast(parentId ? 'Category added' : 'Topic added – change its icon under •••');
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
        isTopic ? h('button', { class: 'btn secondary', text: 'Change icon (' + topicIcon(folder) + ')', onclick: async () => {
          const ico = prompt('Icon for “' + folder.name + '” – type or paste one emoji', topicIcon(folder));
          if (ico == null) return;
          try { await api('PATCH', '/folders/' + folder.id, { icon: ico.trim() || null }); s.close(); await refresh(); } catch (e) { toast(e.message); }
        } }) : null,
        isTopic ? h('div', { class: 'row', style: 'flex-wrap:nowrap' },
          h('button', { class: 'btn secondary', style: 'flex:1', text: '‹ Tab further left', onclick: () => { s.close(); moveTopic(folder, -1); } }),
          h('button', { class: 'btn secondary', style: 'flex:1', text: 'Tab further right ›', onclick: () => { s.close(); moveTopic(folder, 1); } })) : null,
        h('button', { class: 'btn secondary', text: 'Add a category inside', onclick: () => { s.close(); createFolder(folder.id); } }),
        h('button', { class: 'btn secondary', text: isTopic ? 'Move into another topic' : 'Move to another topic or category', onclick: () => { s.close(); pickFolder('Move “' + folder.name + '” into…', folder.parent_id, async (target) => {
          try { await api('PATCH', '/folders/' + folder.id, { parent_id: target }); await refresh(); } catch (e) { toast(e.message); }
        }, descendantIds(folder.id)); } }),
        h('button', { class: 'btn danger', text: 'Delete ' + kind, onclick: async () => {
          if (!confirm('Delete “' + folder.name + '”? Its posts and categories move up one level, nothing is lost.')) return;
          try { await api('DELETE', '/folders/' + folder.id); s.close(); go(folder.parent_id ? '#/folder/' + folder.parent_id : '#/'); await refresh(); } catch (e) { toast(e.message); }
        } }))));
  }

  // Tab order: swap with the neighbour, then save the positions that changed.
  async function moveTopic(topic, dir) {
    const order = childrenOf(null);
    const i = order.findIndex((t) => t.id === topic.id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return toast(dir < 0 ? 'Already the first tab' : 'Already the last tab');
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
    add(null, 'Top level (own tab) / To sort', 0);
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
    const media = h('div', { class: 'media' });
    const showPlayer = () => {
      media.textContent = '';
      if (isDemo()) { media.append(h('div', { class: 'demo-video', text: 'In the real app, the Instagram video plays right here.' })); return; }
      media.append(h('iframe', { src: 'https://www.instagram.com/p/' + encodeURIComponent(i.ig_code) + '/embed/', allow: 'autoplay; encrypted-media; picture-in-picture', allowfullscreen: true, loading: 'lazy', title: 'Instagram post' }));
    };
    if (i.source === 'instagram' && i.ig_code) {
      if (src) media.append(h('img', { src, alt: '' }), h('button', { class: 'bigplay', 'aria-label': 'Play', onclick: showPlayer }, h('span', null, icon('play'))));
      else showPlayer();
    } else if (src) {
      media.append(h('img', { src, alt: '' }));
    }
    sheetBody.append(h('div', { class: 'detail' }, h('div', { class: 'detail-side' }, media), body));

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
      try { const u = await api('PATCH', '/items/' + i.id, { note: note.value }); Object.assign(i, u); store.set(CACHE_KEY, { folders, items }); toast('Note saved'); } catch (e) { toast(e.message); }
    });
    body.append(h('div', { class: 'panel' }, h('h3', { text: 'Our note' }), note));

    if (i.caption) body.append(h('div', { class: 'panel' }, h('details', null, h('summary', { text: i.source === 'instagram' ? 'Original caption' : 'Page text' }), h('div', { class: 'caption', text: i.caption.slice(0, 6000) }))));

    body.append(h('div', { class: 'row', style: 'margin-top:20px' },
      h('a', { class: 'btn secondary', href: i.source === 'instagram' && /^https:\/\/(www\.)?instagram\.com\//.test(i.url) ? igHref(i.url) : i.url, target: '_blank', rel: 'noopener' }, i.source === 'instagram' ? 'Open on Instagram' : 'Open website'),
      h('button', { class: 'btn secondary', text: 'Move', onclick: () => moveItem(i) })));
  }

  function recipePanel(i) {
    const r = i.recipe;
    const panel = h('div', { class: 'panel' });
    panel.append(h('h3', null, 'Recipe', h('button', { class: 'link-btn', text: 'Edit', onclick: () => editRecipe(i) })));
    const facts = [r.servings && 'Serves ' + r.servings, r.total_time && '⏱ ' + r.total_time].filter(Boolean);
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
    const list = (title, arr, fn) => (arr && arr.length)
      ? [h('div', { class: 'group-name', style: 'margin-top:14px', text: title }), h('ul', { class: 'tips' }, arr.map((x) => h('li', null, fn ? fn(x) : x)))]
      : null;
    return h('div', { class: 'panel chef' },
      h('h3', null, 'Küchenchef', h('span', { class: 'chef-course', text: c.course })),
      h('div', { class: 'chips', style: 'margin:0 0 10px' },
        h('span', { class: 'chip', text: c.refinement }),
        h('span', { class: 'chip', text: 'Aufwand: ' + c.difficulty + (c.active_time ? ' · ' + c.active_time + ' aktiv' : '') }),
        h('span', { class: 'chip' + (c.in_season_now ? ' ok' : ' warn'), text: c.in_season_now ? 'Passt zur Saison' : 'Gerade nicht Saison' })),
      h('p', { style: 'margin:0', text: c.verdict }),
      (c.warnings && c.warnings.length) ? h('div', { class: 'notice', style: 'margin-bottom:0' }, c.warnings.map((w) => h('div', { text: '⚠︎ ' + w }))) : null,
      list('Verfeinern', c.upgrades),
      list('Regional & saisonal', c.local_seasonal, (x) => [h('b', { text: x.ingredient + ': ' }), x.suggestion]),
      c.season_note ? h('p', { class: 'hint', text: c.season_note }) : null,
      list('Vorbereiten', c.prep_ahead, (x) => [h('b', { text: x.when + ': ' }), x.what, x.how ? ' (' + x.how + ')' : '']),
      list('Lagerung & Sicherheit', c.storage_safety),
      list('Reste verwerten', c.leftovers),
      c.pairing ? [h('div', { class: 'group-name', style: 'margin-top:14px', text: 'Dazu trinken' }), h('p', { style: 'margin:0', text: c.pairing })] : null);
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
      try { const u = await api('PATCH', '/items/' + i.id, { folder_id: target }); Object.assign(i, u); store.set(CACHE_KEY, { folders, items }); toast('Moved to ' + pathLabel(target)); openItem(i.id); }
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
        try { await api('DELETE', '/items/' + i.id); items = items.filter((x) => x.id !== i.id); store.set(CACHE_KEY, { folders, items }); closeSheets(); go(i.folder_id ? '#/folder/' + i.folder_id : '#/'); toast('Deleted'); }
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
    const codeIn = h('input', { class: 'input', type: 'password', placeholder: 'Space code', autocapitalize: 'off', value: config ? config.code : '' });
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
        h('label', { class: 'field', text: 'Space code (your shared password)' }), codeIn,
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
        instagramButton(),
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
        h('p', { class: 'hint', style: 'margin-top:0' }, 'Add this once in the Claude app (Settings → Connectors → Add custom connector). Then Claude can sort, analyse and answer questions about your library. ', h('a', { href: 'setup.html#claude', target: '_blank' }, 'Guide'), '. Keep this link private – it contains your space code.'),
        h('input', { class: 'input', readonly: true, value: apiBase() + '/mcp/' + encodeURIComponent(config.code) }),
        h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn secondary', text: 'Copy connector link', onclick: async () => {
          try { await navigator.clipboard.writeText(apiBase() + '/mcp/' + encodeURIComponent(config.code)); toast('Copied'); } catch (e) { toast('Select the text and copy it'); }
        } }))),
      importPanel(false),
      h('details', { class: 'panel' }, h('summary', { text: 'Change connection' }), setupForm(() => s.close())),
      h('button', { class: 'btn danger block', style: 'margin-top:16px', text: 'Disconnect this device', onclick: () => {
        if (!confirm('Disconnect this device? Your library stays saved online.')) return;
        localStorage.removeItem(CFG_KEY); localStorage.removeItem(CACHE_KEY); config = null; folders = []; items = []; closeSheets(); render();
      } })));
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
        asks.unshift(a); store.set(CACHE_KEY, { folders, items, asks, ai: aiMode });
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
    wrap.append(h('div', { class: 'section-title row-title' }, h('span', { text: 'Your creators' }), h('a', { href: '#/taste', class: 'linkish', text: top.length ? 'See all' : 'Set up' })));
    if (top.length) wrap.append(h('div', { class: 'chips scroll' }, top.map(creatorChip)));
    else wrap.append(h('p', { class: 'hint', style: 'margin:0' }, 'Import your old Instagram account and the app learns which creators and topics you like. ', h('a', { href: '#/taste', text: 'How it works' })));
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

  function renderTaste(list) {
    const all = taste && taste.creators || [];
    const ints = taste && taste.interests || [];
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
        h('button', { class: 'icon-btn small', 'aria-label': 'Hide ' + c.u, title: 'Not interested', onclick: () => setPref(c, { hidden: true }) }, '✕'))));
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
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
