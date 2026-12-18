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
  let aiMode = cached.ai || 'claude-api'; // 'claude-api' = assistant in the app; 'claude-app' = via the Claude connector
  let pollTimer = null;
  let pollUntil = 0;

  const byId = () => new Map(folders.map((f) => [f.id, f]));
  function childrenOf(id) { return folders.filter((f) => (f.parent_id || null) === (id || null)).sort((a, b) => a.name.localeCompare(b.name)); }
  function pathOf(id) {
    const map = byId(); const out = [];
    let cur = id ? map.get(id) : null; let guard = 0;
    while (cur && guard++ < 50) { out.unshift(cur); cur = cur.parent_id ? map.get(cur.parent_id) : null; }
    return out;
  }
  function pathLabel(id) { return id ? pathOf(id).map((f) => f.name).join(' › ') : 'Inbox'; }
  function descendantIds(id) {
    const out = new Set([id]); let added = true;
    while (added) { added = false; folders.forEach((f) => { if (f.parent_id && out.has(f.parent_id) && !out.has(f.id)) { out.add(f.id); added = true; } }); }
    return out;
  }
  function countIn(id) { const ids = descendantIds(id); return items.filter((i) => i.folder_id && ids.has(i.folder_id)).length; }

  async function refresh() {
    if (!config) return;
    try {
      const data = await api('GET', '/library');
      folders = data.folders; items = data.items; asks = data.asks || []; aiMode = data.ai || aiMode;
      store.set(CACHE_KEY, { folders, items, asks, ai: aiMode });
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
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 13l2.5-7h11L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M4 13h5l1 2h4l1-2h5"/></svg>',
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

  function renderMain(r) {
    app.textContent = '';
    const inFolder = r.kind === 'folder' && r.id && byId().get(r.id);
    const isInbox = r.kind === 'inbox';
    const folder = inFolder ? byId().get(r.id) : null;

    const title = folder ? folder.name : isInbox ? 'Inbox' : 'Our Library';
    const parentHash = folder ? (folder.parent_id ? '#/folder/' + folder.parent_id : '#/') : '#/';
    const searchInput = h('input', { type: 'search', placeholder: 'Search your library…', value: query, 'aria-label': 'Search your library', enterkeyhint: 'search' });
    searchInput.addEventListener('input', () => { query = searchInput.value; renderList(); });

    const header = h('header', { class: 'topbar' },
      h('div', { class: 'topbar-row' },
        (folder || isInbox) ? h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => go(parentHash) }, icon('back')) : null,
        h('div', { style: 'flex:1;min-width:0' },
          h('h1', { text: title }),
          folder && folder.parent_id ? h('div', { class: 'crumbs', text: pathLabel(folder.parent_id) }) : null),
        folder ? h('button', { class: 'icon-btn', 'aria-label': 'Folder options', onclick: () => folderMenu(folder) }, icon('more')) : null,
        !folder && !isInbox && inApp() ? h('button', { class: 'icon-btn', 'aria-label': 'Ask the assistant', onclick: () => openAsk() }, icon('ask')) : null,
        !folder && !isInbox ? h('button', { class: 'icon-btn', 'aria-label': 'Settings', onclick: openSettings }, icon('gear')) : null),
      h('div', { class: 'search' }, icon('search'), searchInput));

    const list = h('main', { id: 'list' });
    app.append(header, list, h('button', { class: 'fab', 'aria-label': 'Save a link', onclick: () => openAdd(folder ? folder.id : null) }, icon('plus')));

    function renderList() {
      list.textContent = '';
      if (query.trim()) return renderSearch(list, query.trim());
      if (isInbox) return renderItems(list, items.filter((i) => !i.folder_id), 'Nothing waiting to be sorted.');
      if (folder) return renderFolder(list, folder);
      renderHome(list);
    }
    renderList();
  }

  function folderTile(f) {
    const n = countIn(f.id);
    return h('button', { class: 'folder', onclick: () => go('#/folder/' + f.id) },
      h('span', { class: 'ico' }, icon('folder')),
      h('span', { style: 'min-width:0' }, h('div', { class: 'name', text: f.name }), h('div', { class: 'count', text: n + (n === 1 ? ' item' : ' items') })));
  }
  function addFolderTile(parentId) {
    return h('button', { class: 'folder add', onclick: () => createFolder(parentId) },
      h('span', { class: 'ico' }, icon('plus')), h('span', { class: 'name', text: 'New folder' }));
  }

  function renderHome(list) {
    const inbox = items.filter((i) => !i.folder_id);
    list.append(h('div', { class: 'section-title' }, 'Folders'));
    const grid = h('div', { class: 'folders' });
    if (inbox.length) grid.append(h('button', { class: 'folder inbox', onclick: () => go('#/inbox') },
      h('span', { class: 'ico' }, icon('inbox')),
      h('span', null, h('div', { class: 'name', text: 'Inbox' }), h('div', { class: 'count', text: inbox.length + ' to sort' }))));
    childrenOf(null).forEach((f) => grid.append(folderTile(f)));
    grid.append(addFolderTile(null));
    list.append(grid);

    if (isDemo()) list.prepend(h('div', { class: 'demo-banner' }, h('span', { text: 'Demo with sample posts' }), h('button', { class: 'linkish', text: 'Leave', onclick: leaveDemo })));
    const fresh = items.filter(isNew).length;
    if (fresh) list.append(h('div', { class: 'panel claude' },
      h('p', { style: 'margin:0 0 10px' }, h('strong', { text: fresh + (fresh === 1 ? ' post isn’t' : ' posts aren’t') + ' analysed yet.' }),
        inApp() ? ' The assistant sorts them, writes up recipes and adds the chef’s notes.' : ' Claude sorts them, writes up recipes and adds the chef’s notes – via the Claude app.'),
      inApp() ? analyseAllBtn() : askClaudeBtn('Analyse in Claude', ASK_ANALYSE)));
    if (inApp()) list.append(askBar());

    list.append(h('div', { class: 'section-title' }, 'Recently saved'));
    if (!items.length) {
      list.append(h('div', { class: 'empty' }, h('strong', { text: 'Nothing saved yet' }),
        'Tap + to save an Instagram post or any recipe link, or use the “Save to our library” shortcut from the Share menu.'));
    } else renderItems(list, items.slice(0, 12), '', true);
  }

  function renderFolder(list, folder) {
    const subs = childrenOf(folder.id);
    list.append(h('div', { class: 'section-title' }, 'Folders'));
    const grid = h('div', { class: 'folders' });
    subs.forEach((f) => grid.append(folderTile(f)));
    grid.append(addFolderTile(folder.id));
    list.append(grid);
    const own = items.filter((i) => i.folder_id === folder.id);
    const nested = subs.length ? items.filter((i) => i.folder_id && i.folder_id !== folder.id && descendantIds(folder.id).has(i.folder_id)) : [];
    list.append(h('div', { class: 'section-title' }, 'Saved here'));
    renderItems(list, own, nested.length ? 'Nothing directly in this folder – open a sub-folder above.' : 'Empty. Tap + to save something here.');
  }

  function matches(i, q) {
    const hay = [i.title, i.summary, i.caption, i.note, i.author, pathLabel(i.folder_id),
      (i.tags || []).join(' '),
      i.recipe ? (i.recipe.ingredients || []).map((x) => x.item).join(' ') : '',
      (i.places || []).map((p) => [p.name, p.city, p.area, p.kind, p.note].join(' ')).join(' '),
      (i.tips || []).join(' '),
      i.chef ? [i.chef.course, i.chef.difficulty, i.chef.refinement, i.chef.season_note, (i.chef.upgrades || []).join(' '),
        (i.chef.local_seasonal || []).map((x) => x.ingredient + ' ' + x.suggestion).join(' ')].join(' ') : ''].join(' ').toLowerCase();
    return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
  }

  function renderSearch(list, q) {
    const folderHits = folders.filter((f) => f.name.toLowerCase().includes(q.toLowerCase()));
    if (folderHits.length) {
      list.append(h('div', { class: 'section-title' }, 'Folders'));
      const g = h('div', { class: 'folders' }); folderHits.forEach((f) => g.append(folderTile(f))); list.append(g);
    }
    list.append(h('div', { class: 'section-title' }, 'In your library'));
    renderItems(list, items.filter((i) => matches(i, q)), 'Nothing saved matches “' + q + '”.', true);

    const short = '“' + (q.length > 40 ? q.slice(0, 40) + '…' : q) + '”';
    list.append(h('div', { class: 'panel claude' },
      h('p', { style: 'margin:0 0 10px', text: 'Got a question? The assistant reads through everything you saved and answers it.' }),
      inApp() ? h('button', { class: 'btn', onclick: () => openAsk(q) }, 'Ask: ' + short)
        : askClaudeBtn('Ask Claude: ' + short, 'Schau in unserer Library nach und beantworte: ' + q)));

    list.append(h('div', { class: 'section-title' }, 'Find something new'));
    list.append(h('div', { class: 'panel', style: 'margin-top:0' },
      h('p', { style: 'margin:0 0 12px', text: 'Look for Instagram posts and reels about “' + q + '” – with Instagram Focus there’s no feed, off-topic results are dimmed and every post has a + to save it here.' }),
      h('div', { class: 'row' },
        h('a', { class: 'btn', target: '_blank', rel: 'noopener', href: 'https://www.instagram.com/explore/search/keyword/?q=' + encodeURIComponent(q) }, 'Search on Instagram'),
        h('a', { class: 'btn secondary', target: '_blank', rel: 'noopener', href: 'https://www.google.com/search?q=' + encodeURIComponent(q) }, 'Whole web'))));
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
        h('div', { class: 'sub', text: showPath ? pathLabel(i.folder_id) + (i.auto_filed && i.folder_id ? ' · sorted by AI' : '') : (i.author ? '@' + i.author.replace(/^@/, '') : hostOf(i.url)) })));
  }

  function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return u; } }

  /* ================================================================ *
   * Sheets
   * ================================================================ */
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
    opts.push(h('option', { value: '', text: 'Inbox' }));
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
      h('label', { class: 'field', text: 'Folder' }), folder,
      h('div', { class: 'hint', text: 'With “Let the AI choose”, it goes into the best matching folder (or the Inbox).' }),
      h('label', { class: 'field', text: 'Note' }), note,
      h('div', { style: 'margin-top:20px' }, save));
    const s = sheet('Save a link', form);
    setTimeout(() => url.focus(), 250);
  }

  /* ---------- folders ---------- */
  async function createFolder(parentId) {
    const name = prompt(parentId ? 'New folder inside “' + byId().get(parentId).name + '”' : 'New folder name');
    if (!name || !name.trim()) return;
    try { const f = await api('POST', '/folders', { name: name.trim(), parent_id: parentId }); folders.push(f); render(); }
    catch (e) { toast(e.message); }
  }

  function folderMenu(folder) {
    const s = sheet(folder.name, h('div', null,
      h('div', { class: 'row', style: 'flex-direction:column;align-items:stretch' },
        h('button', { class: 'btn secondary', text: 'Rename', onclick: async () => {
          const name = prompt('Rename folder', folder.name);
          if (!name || !name.trim()) return;
          try { await api('PATCH', '/folders/' + folder.id, { name: name.trim() }); s.close(); await refresh(); } catch (e) { toast(e.message); }
        } }),
        h('button', { class: 'btn secondary', text: 'Add a sub-folder', onclick: () => { s.close(); createFolder(folder.id); } }),
        h('button', { class: 'btn secondary', text: 'Move into another folder', onclick: () => { s.close(); pickFolder('Move “' + folder.name + '” into…', folder.parent_id, async (target) => {
          try { await api('PATCH', '/folders/' + folder.id, { parent_id: target }); await refresh(); } catch (e) { toast(e.message); }
        }, descendantIds(folder.id)); } }),
        h('button', { class: 'btn danger', text: 'Delete folder', onclick: async () => {
          if (!confirm('Delete “' + folder.name + '”? Its posts and sub-folders move up one level, nothing is lost.')) return;
          try { await api('DELETE', '/folders/' + folder.id); s.close(); go(folder.parent_id ? '#/folder/' + folder.parent_id : '#/'); await refresh(); } catch (e) { toast(e.message); }
        } }))));
  }

  function pickFolder(title, current, onPick, exclude) {
    const list = h('ul', { class: 'pick' });
    const add = (id, label, depth) => list.append(h('li', null, h('button', {
      class: (id || null) === (current || null) ? 'current' : '', style: 'padding-left:' + (12 + depth * 18) + 'px',
      onclick: () => { s.close(); onPick(id); },
    }, label)));
    add(null, 'Top level / Inbox', 0);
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

  function fillItem(body, i) {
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
    body.append(media);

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
      h('a', { class: 'btn secondary', href: i.url, target: '_blank', rel: 'noopener' }, i.source === 'instagram' ? 'Open on Instagram' : 'Open website'),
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
        h('p', { style: 'margin:4px 0 0;color:var(--muted)', text: 'A calm, shared place for the recipes, travel tips and ideas you save – no feed, no reels rabbit hole.' }),
        setupForm()));
  }

  function openSettings() {
    if (isDemo()) {
      return sheet('Settings', h('div', null,
        h('div', { class: 'panel' }, h('h3', { text: 'This is the demo' }),
          h('p', { class: 'hint', style: 'margin-top:0', text: 'Sample posts only, stored just on this device. In the real app you’d see the invite code for your partner, the Share-menu shortcut values and the Instagram import here.' }),
          h('button', { class: 'btn block', text: 'Leave the demo', onclick: leaveDemo }))));
    }
    const code = encodeSetup(config);
    const s = sheet('Settings', h('div', null,
      h('div', { class: 'panel' }, h('h3', { text: 'Invite your partner' }),
        h('p', { class: 'hint', style: 'margin-top:0', text: 'Send this setup code (e.g. via AirDrop or a message). On their phone: open the app → paste it.' }),
        h('textarea', { class: 'input', rows: 3, readonly: true, text: code }),
        h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn', text: 'Copy setup code', onclick: async () => {
          try { await navigator.clipboard.writeText(code); toast('Copied'); } catch (e) { toast('Select the text and copy it'); }
        } }))),
      h('div', { class: 'panel' }, h('h3', { text: 'Instagram Focus' }),
        h('p', { class: 'hint', style: 'margin-top:0' }, 'Search Instagram in Safari without the feed and save posts here with one tap. Install it once with the ', h('a', { href: '../instagram-focus/', target: '_blank' }, 'Instagram Focus guide'), ', then connect it:'),
        h('a', { class: 'btn', href: 'https://www.instagram.com/#igf-setup=' + encodeURIComponent(code), target: '_blank', rel: 'noopener' }, 'Connect Instagram Focus')),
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
      importPanel(),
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

  function importPanel() {
    const status = h('p', { class: 'hint', style: 'margin:10px 0 0' });
    const file = h('input', { type: 'file', accept: '.json,application/json', multiple: true, class: 'input' });
    const run = async () => {
      if (!file.files.length) return toast('Choose the file first');
      let entries = [];
      try {
        for (const f of file.files) entries = entries.concat(parseInstagramExport(JSON.parse(await f.text()), f.name));
      } catch (e) { return toast('That file isn’t valid JSON. Choose “JSON” when you request the download.'); }
      if (!entries.length) return toast('No Instagram posts found in that file');
      let imported = 0, skipped = 0;
      try {
        for (let n = 0; n < entries.length; n += 200) {
          status.textContent = 'Importing ' + Math.min(n + 200, entries.length) + ' / ' + entries.length + '…';
          const r = await api('POST', '/import', { entries: entries.slice(n, n + 200) });
          imported += r.imported; skipped += r.skipped;
        }
        status.textContent = imported + ' imported, ' + skipped + ' already there. Fetching pictures and captions…';
        await refresh();
        for (let guard = 0; guard < 400; guard++) {
          const r = await api('POST', '/queue/scrape');
          status.textContent = 'Fetching pictures and captions… ' + r.remaining + ' left';
          if (!r.remaining || !r.done) break;
          if (guard % 4 === 3) refresh();
        }
        if (inApp()) await analyseLoop((left) => { status.textContent = 'Analysing… ' + left + ' left. You can keep the app open or come back later.'; });
        status.textContent = inApp() ? 'Done. Everything is sorted.' : 'Done. Now tap “Analyse in Claude” on the home screen.';
        refresh();
      } catch (e) { status.textContent = 'Stopped: ' + e.message + ' – you can run the import again, nothing gets doubled.'; }
    };
    return h('details', { class: 'panel' }, h('summary', { text: 'Import from Instagram' }),
      h('p', { class: 'hint' }, 'Instagram → Settings → Accounts Center → Your information and permissions → Download your information → Some of your information → “Saved” → Format JSON. Then choose ', h('b', { text: 'saved_collections.json' }), ' (keeps your collections as folders) and optionally saved_posts.json.'),
      file, h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn', text: 'Import', onclick: run })), status);
  }

  /* ================================================================ *
   * Boot
   * ================================================================ */
  render();
  refresh();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
