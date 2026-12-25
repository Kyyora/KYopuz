// Kopuz Mod Host in-page runtime. Injected by `kmh` into the official Kopuz
// WebView (or the playground). Plugins never touch this file directly: each
// one receives a `kopuz` API object (see sdk/kopuz.d.ts) whose every side
// effect is recorded so disabling a plugin undoes it exactly.
(() => {
  if (window.__kmh) return;
  const VERSION = '__KMH_VERSION__';
  // The host's own build (0.4.0-dev.12); the SDK version when no host filled it in.
  const BUILD = /^__/.test('__KMH_BUILD__') ? VERSION : '__KMH_BUILD__';
  // Capture intrinsics before any plugin can patch them.
  const host = window.__kmhHost;
  try { delete window.__kmhHost; } catch (_) { /* binding may be non-configurable */ }
  const stringify = JSON.stringify.bind(JSON);
  const P = Promise;
  const doc = document;
  const nativeSetTimeout = setTimeout.bind(window), nativeClearTimeout = clearTimeout.bind(window);
  const nativeSetInterval = setInterval.bind(window), nativeClearInterval = clearInterval.bind(window);
  const nativeRaf = requestAnimationFrame.bind(window), nativeCaf = cancelAnimationFrame.bind(window);

  let seq = 0;
  const pending = new Map();
  const plugins = new Map(); // id -> record
  const eventListeners = new Map(); // event name -> Set<{id, fn}>
  // `ui.onOpenSettings` handlers, one per plugin (cleared on unload). The Plugin
  // Manager's Settings button calls the handler instead of scrolling.
  const openSettingsHandlers = new Map(); // plugin id -> fn
  const uiWatchers = new Set();
  let uiObserver = null, uiQueued = false;
  function watchUi(scan) {
    uiWatchers.add(scan);
    if (!uiObserver) {
      uiObserver = new MutationObserver(() => {
        if (uiQueued) return;
        uiQueued = true;
        nativeRaf(() => {
          uiQueued = false;
          for (const fn of [...uiWatchers]) if (uiWatchers.has(fn)) { try { fn(); } catch (e) { console.error('[kmh] ui.observe scan failed:', e); } }
        });
      });
      uiObserver.observe(doc.documentElement, { childList: true, subtree: true });
    }
    return () => {
      uiWatchers.delete(scan);
      if (uiWatchers.size === 0 && uiObserver) { uiObserver.disconnect(); uiObserver = null; }
    };
  }
  const ready = (f) => (doc.readyState === 'loading' ? doc.addEventListener('DOMContentLoaded', f, { once: true }) : f());

  function call(rec, method, params) {
    if (!host) return P.reject(new Error('kmh host bridge unavailable'));
    // Keep the caller's stack so a rejection points at (and is attributed to) plugin code.
    const site = new Error();
    return new P((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject, method, site });
      // Null prototype: stringify would call an inherited toJSON (a plugin can
      // define Object.prototype.toJSON) with this object, token included. A
      // literal __proto__ is syntax, so unlike Object.create it can't be patched.
      const msg = { __proto__: null, id, plugin: rec.id, token: rec.token, method, params: params === undefined ? null : params };
      host(stringify(msg));
    });
  }

  // ---- Built-in UI bridge (Plugin Studio, Plugin Manager) --------------------
  // The token is injected per page and lives only in this closure: plugin code
  // cannot read it, so only this runtime reaches the privileged host methods.
  const studioToken = '__KMH_STUDIO_TOKEN__';
  const studioCall = (method, params) => call({ id: 'kmh.studio', token: studioToken }, method, params);
  // The lyrics panel's own chrome (the KYopuz version card in the settings): its token,
  // like the Studio's, lives only in this closure and is empty in every other page. The
  // card binds the function once, at page load and before any plugin exists (see below
  // and `_panelBind` in `window.__kmh`).
  const panelToken = '__KMH_PANEL_TOKEN__';
  const panelCall = (method, params) => call({ id: 'kmh.panel', token: panelToken }, method, params);
  // Handed out once, to the chrome, and never again (see the hook at the end and
  // `_panelBind`); a plugin unloading later must not make it available again.
  let panelBound = false;
  const takePanel = () => {
    if (panelBound || !panelToken) return null;
    panelBound = true;
    return panelCall;
  };
  let studioApp = null; // the Studio, once its code has been evaluated (see _studioOpen)
  // Ctrl+Shift+E opens the Plugin Studio. Nothing else loads until it opens.
  const onStudioKey = (e) => {
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey || (e.key || '').toLowerCase() !== 'e') return;
    e.preventDefault();
    e.stopPropagation();
    studioCall('studio.open', {}).catch((err) => console.error('[kmh] Plugin Studio:', err));
  };
  window.addEventListener('keydown', onStudioKey, true);

  // Selectors the SDK keeps working across Kopuz releases (verified by `kmh compat`).
  // The anchor table: one selector list per place, matching every look Kopuz has (Normal, Vaxry).
  // Keys marked "Normal only" have no Vaxry counterpart. Mirrored in kmh/src/update.rs (STABLE_SELECTORS).
  const BAR = '#app-root > div:has(> div > .playback-controls)';
  const selectors = Object.freeze({
    app: '#app-root', main: '#main', scroll: '#main-scroll-area', content: '.app-content',
    sidebar: '.app-sidebar, .app-content > div[style*="--vaxry-sidebar-fg"]',
    sidebarNav: '.app-sidebar-nav', sidebarLink: '.app-sidebar-link', // Normal only
    heading: '#main h1', // Normal only
    playerBar: `.player-bar, ${BAR}`,
    playerTrack: `.player-track, ${BAR}:not(.player-bar) > div.flex-1.flex-col`,
    rightbar: '#rightbar-root',
    rightbarToggle: `:is(.player-bar, ${BAR}) button:has(> i.fa-list)`,
    fullscreen: '#app-root > div.fixed.inset-0.z-50',
    fullscreenToggle: `:is(.player-bar, ${BAR}) button:has(> i.fa-up-right-and-down-left-from-center)`,
    lyricsRightbar: '#rightbar-lyrics-content',
    lyricsFullscreen: '#fullscreen-lyrics-content',
  });

  const MOD_KEYS = ['ctrl', 'alt', 'shift', 'meta'];
  const KEY_ALIASES = {
    plus: ['+', '=', 'add'], minus: ['-', '_', 'subtract'], zero: ['0'], equal: ['='],
    esc: ['escape'], space: [' ', 'spacebar'], up: ['arrowup'], down: ['arrowdown'], left: ['arrowleft'], right: ['arrowright'],
  };
  function parseCombo(combo) {
    const parts = combo.toLowerCase().split('+').map((s) => s.trim());
    // "Ctrl++" splits into ['ctrl','','']: the key is a literal plus.
    let key = parts.pop();
    if (key === '' ) { key = 'plus'; while (parts.length && parts[parts.length - 1] === '') parts.pop(); }
    const mods = new Set(parts.filter(Boolean).map((m) => (m === 'control' ? 'ctrl' : m === 'cmd' ? 'meta' : m)));
    for (const m of mods) if (!MOD_KEYS.includes(m)) throw new Error(`unknown modifier '${m}' in '${combo}'`);
    const keys = KEY_ALIASES[key] || [key];
    return { mods, keys, combo };
  }
  // Bound combos that name Shift: they win over the same combo without Shift.
  const shiftCombos = new Set();
  function comboMatches(c, e) {
    if (!exactMatch(c, e)) return false;
    if (e.shiftKey && !c.mods.has('shift')) for (const s of shiftCombos) if (exactMatch(s, e)) return false;
    return true;
  }
  function exactMatch(c, e) {
    for (const m of MOD_KEYS) {
      const want = c.mods.has(m);
      const have = m === 'ctrl' ? e.ctrlKey : m === 'alt' ? e.altKey : m === 'shift' ? e.shiftKey : e.metaKey;
      // Shift is implied by some keys ("+" on US layouts); ignore it unless the combo names it.
      if (m === 'shift' && !want) continue;
      if (want !== have) return false;
    }
    const k = (e.key || '').toLowerCase();
    const code = (e.code || '').toLowerCase().replace(/^numpad/, '').replace(/^digit/, '');
    return c.keys.includes(k) || c.keys.includes(code);
  }

  function h(tag, props, ...children) {
    const el = doc.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'class' || k === 'className') el.className = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : doc.createTextNode(String(c)));
    return el;
  }

  function report(rec, level, args) {
    const text = args.map((a) => (a instanceof Error ? (a.stack || a.message) : typeof a === 'string' ? a : (() => { try { return stringify(a); } catch (_) { return String(a); } })())).join(' ');
    if (level === 'error') rec.errors.push(text);
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    fn.call(console, `[${rec.id}]`, ...args);
    if (host) host(stringify({ id: 0, plugin: rec.id, token: rec.token, method: 'log', params: { level, text } }));
  }

  function makeApi(rec) {
    // After unload nothing new may outlive the plugin: a late timer or frame (from an observer the
    // plugin forgot to disconnect, say) is undone at once instead of running forever untracked.
    const track = (undo) => {
      if (rec.unloaded) { try { undo(); } catch (_) { /* already gone */ } return undo; }
      rec.disposers.push(undo);
      return undo;
    };
    const tagNode = (el) => { el.setAttribute('data-kmh-plugin', rec.id); return el; };
    const settingsValues = rec.settings;
    const settingsCbs = new Set();
    rec.onSettings = (values) => {
      Object.keys(settingsValues).forEach((k) => delete settingsValues[k]);
      Object.assign(settingsValues, values);
      for (const cb of settingsCbs) { try { cb({ ...settingsValues }); } catch (e) { report(rec, 'error', ['settings.onChange handler failed:', e]); } }
      settingsUi.sync(rec);
    };
    // Listeners are attached only after the host grants the event (permission check).
    const on = (name, fn) => {
      const entry = { id: rec.id, fn };
      let live = true;
      call(rec, 'events.subscribe', { events: [name] }).then(() => {
        if (!live || !plugins.has(rec.id)) return;
        if (!eventListeners.has(name)) eventListeners.set(name, new Set());
        eventListeners.get(name).add(entry);
      }).catch((e) => report(rec, 'error', [`events.on('${name}'):`, e]));
      return track(() => { live = false; eventListeners.get(name)?.delete(entry); });
    };
    const api = (method, request) => call(rec, 'api.call', { method, request: request || {} });
    const observed = [];

    const kopuz = {
      sdkVersion: VERSION,
      plugin: Object.freeze({
        id: rec.id, name: rec.name, version: rec.version,
        // Absolute paths of this plugin's own files, for "copy path" buttons. Reads
        // paths only, creates nothing, needs no permission.
        paths: () => call(rec, 'plugin.paths'),
      }),
      selectors,
      log: (...a) => report(rec, 'info', a),
      warn: (...a) => report(rec, 'warn', a),
      error: (...a) => report(rec, 'error', a),

      onDispose(fn) { track(fn); },
      setTimeout(fn, ms) { const t = nativeSetTimeout(() => { try { fn(); } catch (e) { report(rec, 'error', [e]); } }, ms); track(() => nativeClearTimeout(t)); return t; },
      setInterval(fn, ms) { const t = nativeSetInterval(() => { try { fn(); } catch (e) { report(rec, 'error', [e]); } }, ms); track(() => nativeClearInterval(t)); return t; },
      clearTimer(t) { nativeClearTimeout(t); nativeClearInterval(t); },
      // The cleanup entry is dropped when the frame runs, so a loop does not grow the list each frame.
      requestAnimationFrame(fn) {
        let t = 0;
        const undo = () => nativeCaf(t);
        t = nativeRaf((ts) => { const i = rec.disposers.indexOf(undo); if (i >= 0) rec.disposers.splice(i, 1); fn(ts); });
        track(undo);
        return t;
      },

      dom: {
        on(target, type, fn, opts) {
          const t = typeof target === 'string' ? doc.querySelector(target) : target;
          if (!t) throw new Error(`dom.on: no element for ${target}`);
          const wrapped = (e) => { try { return fn(e); } catch (err) { report(rec, 'error', [`${type} handler failed:`, err]); } };
          t.addEventListener(type, wrapped, opts);
          return track(() => t.removeEventListener(type, wrapped, opts));
        },
        css(text) { return kopuz.ui.addStyle(text); },
      },

      ui: {
        h,
        addStyle(text) {
          const s = tagNode(h('style', { 'data-kmh-style': rec.id }));
          s.textContent = text;
          doc.head.appendChild(s);
          const undo = track(() => s.remove());
          return { update: (t) => { s.textContent = t; }, remove: undo };
        },
        mount(el, opts = {}) {
          tagNode(el);
          const parent = opts.target ? (typeof opts.target === 'string' ? doc.querySelector(opts.target) : opts.target) : doc.body;
          if (!parent) throw new Error(`ui.mount: target ${opts.target} not found`);
          if (opts.prepend) parent.prepend(el); else parent.appendChild(el);
          track(() => el.remove());
          return el;
        },
        toast(message, { timeout = 3000 } = {}) {
          const el = kopuz.ui.mount(h('div', { class: 'kmh-toast', role: 'status' }, message));
          kopuz.setTimeout(() => el.remove(), timeout);
          return el;
        },
        // Installed Windows font family names; reads names only, needs no permission.
        fonts: () => call(rec, 'ui.fonts'),
        panel({ title, content, width = 320 } = {}) {
          const body = h('div', { class: 'kmh-panel-body' }, content || []);
          const close = h('button', { class: 'kmh-panel-close', title: 'Close', 'aria-label': 'Close' }, '×');
          const el = h('div', { class: 'kmh-panel', role: 'dialog', style: { width: width + 'px' } },
            h('div', { class: 'kmh-panel-head' }, h('span', {}, title || rec.name), close), body);
          close.addEventListener('click', () => el.remove());
          kopuz.ui.mount(el);
          return { el, body, close: () => el.remove() };
        },
        waitFor(selector, { timeout = 10000 } = {}) {
          return new P((resolve, reject) => {
            const found = doc.querySelector(selector);
            if (found) return resolve(found);
            const mo = new MutationObserver(() => { const el = doc.querySelector(selector); if (el) { mo.disconnect(); nativeClearTimeout(t); resolve(el); } });
            const t = nativeSetTimeout(() => { mo.disconnect(); reject(new Error(`ui.waitFor: '${selector}' did not appear within ${timeout}ms`)); }, timeout);
            mo.observe(doc.documentElement, { childList: true, subtree: true });
            track(() => { mo.disconnect(); nativeClearTimeout(t); });
          });
        },
        // Run `fn(el)` for every current and future element matching `selector`
        // (Kopuz re-renders views, so injected UI must re-attach itself).
        observe(selector, fn) {
          const seen = new WeakSet();
          const scan = () => doc.querySelectorAll(selector).forEach((el) => {
            if (seen.has(el)) return; seen.add(el);
            try { const undo = fn(el); if (typeof undo === 'function') track(undo); } catch (e) { report(rec, 'error', [`ui.observe('${selector}') callback failed:`, e]); }
          });
          scan();
          const unwatch = watchUi(scan);
          return track(unwatch);
        },
        addSidebarButton({ label, icon, title, onClick }) {
          return kopuz.ui.observe(selectors.sidebarNav, (nav) => {
            // Native rows are `div.group > button.app-sidebar-link`. Borrow the classes of a link that
            // is not the current page (the current one carries the highlight), and build the icon and
            // label the way Kopuz does, so spacing and hover match.
            const links = [...nav.querySelectorAll(selectors.sidebarLink)];
            const idle = links.find((l) => !l.classList.contains('bg-white/10')) || links[0];
            const linkClass = idle ? [...idle.classList].filter((c) => !['bg-white/10', 'text-white'].includes(c)).join(' ') : 'app-sidebar-link';
            const btn = tagNode(h('button', { class: linkClass, title: title || label, type: 'button', onclick: (e) => { e.preventDefault(); onClick?.(e); } },
              h('div', { class: 'app-sidebar-icon kmh-icon flex items-center justify-center w-6 h-6 shrink-0 text-lg' }, icon),
              h('span', { class: 'app-sidebar-label ml-4 text-sm font-medium tracking-tight opacity-70 group-hover:opacity-100 transition-opacity' }, label),
              h('div', { class: 'app-sidebar-indicator absolute left-0 w-0.5 rounded-r-full transition-all duration-300 h-0 bg-white/40 group-hover:h-4' })));
            const row = tagNode(h('div', { class: 'flex items-center group' }, btn));
            // Primary links come first; the divider and Settings group follow them. Insert after the
            // last primary link, else before the divider, else at the end (the old placement).
            const divider = [...nav.children].find((c) => c.classList.contains('h-px'));
            const primary = links.filter((l) => !divider || (divider.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_PRECEDING));
            const rowOf = (el) => { let n = el; while (n.parentElement && n.parentElement !== nav) n = n.parentElement; return n; };
            if (primary.length) nav.insertBefore(row, rowOf(primary[primary.length - 1]).nextSibling);
            else if (divider) nav.insertBefore(row, divider);
            else nav.appendChild(row);
            return () => row.remove();
          });
        },
        // Take over the Plugin Manager's Settings button: it calls `fn` (open your
        // own settings window) instead of scrolling to a section on Kopuz's page.
        // Useful with a manifest "settingsPage" of "none", which draws no section.
        onOpenSettings(fn) {
          if (typeof fn !== 'function') throw new TypeError('ui.onOpenSettings: expected a function');
          openSettingsHandlers.set(rec.id, fn);
          return track(() => { if (openSettingsHandlers.get(rec.id) === fn) openSettingsHandlers.delete(rec.id); });
        },
      },

      keys: {
        // kopuz.keys.bind('Ctrl+Plus', handler). Handlers run in the capture phase
        // before Kopuz sees the key; return false to let Kopuz handle it too.
        bind(combo, fn, { preventDefault = true, allowInInputs = false } = {}) {
          const c = parseCombo(combo);
          const handler = (e) => {
            if (!allowInInputs && e.target && (e.target.isContentEditable || /^(input|textarea|select)$/i.test(e.target.tagName))) return;
            if (!comboMatches(c, e)) return;
            let r;
            try { r = fn(e); } catch (err) { report(rec, 'error', [`key ${combo} handler failed:`, err]); }
            if (r !== false && preventDefault) { e.preventDefault(); e.stopPropagation(); }
          };
          if (c.mods.has('shift')) shiftCombos.add(c);
          window.addEventListener('keydown', handler, true);
          return track(() => { shiftCombos.delete(c); window.removeEventListener('keydown', handler, true); });
        },
      },

      settings: {
        get: (key) => settingsValues[key],
        all: () => ({ ...settingsValues }),
        // Own writes apply locally at once and do not fire this plugin's onChange.
        set: (key, value) => {
          const had = key in settingsValues, prev = settingsValues[key];
          settingsValues[key] = value;
          return call(rec, 'settings.set', { key, value }).then((all) => {
            Object.keys(settingsValues).forEach((k) => delete settingsValues[k]);
            Object.assign(settingsValues, all);
            settingsUi.sync(rec);
            return all;
          }, (e) => {
            if (settingsValues[key] === value) { if (had) settingsValues[key] = prev; else delete settingsValues[key]; }
            throw e;
          });
        },
        onChange(cb) { settingsCbs.add(cb); return track(() => settingsCbs.delete(cb)); },
      },
      storage: {
        get: (key) => call(rec, 'storage.get', { key }),
        set: (key, value) => call(rec, 'storage.set', { key, value }),
        delete: (key) => call(rec, 'storage.delete', { key }),
      },
      // Per-plugin SQLite key-value store. Tables are namespaces, not SQL, and
      // values are any JSON. Keys are arbitrary strings; a value is limited to
      // 16 MiB and the whole file to 1 GiB (see docs/plugin-api.md §5.16).
      db: {
        get: (table, key) => call(rec, 'db.get', { table, key }),
        getMany: (table, keys) => call(rec, 'db.getMany', { table, keys }),
        set: (table, key, value, { pinned } = {}) => call(rec, 'db.set', { table, key, value, pinned }),
        setMany: (table, entries) => call(rec, 'db.setMany', { table, entries }),
        delete: (table, key) => call(rec, 'db.delete', { table, key }),
        clear: (table) => call(rec, 'db.clear', { table }),
        stats: () => call(rec, 'db.stats'),
        trim: (maxBytes) => call(rec, 'db.trim', { maxBytes }),
      },
      events: { on },
      api: { call: api },
      player: {
        getState: () => api('GetPlayerState'),
        async nowPlaying() { const s = await api('GetPlayerState'); return s.row || null; },
        play: () => api('Play'), pause: () => api('Pause'), toggle: () => api('Toggle'),
        next: () => api('Next'), previous: () => api('Previous'), stop: () => api('Stop'),
        seek: (positionMs) => api('Seek', { positionMs }),
        setVolume: (volume) => api('SetVolume', { volume }),
        setMuted: (muted) => api('SetMuted', { muted }),
        setShuffle: (shuffle) => api('SetMode', { shuffle }),
        setRepeat: (mode) => api('SetMode', { loop: 'LOOP_MODE_' + String(mode).toUpperCase() }),
        onState: (fn) => on('playerState', fn),
        onPosition: (fn) => on('position', fn),
      },
      queue: {
        get: (offset = 0, limit = 0) => api('GetQueue', { offset, limit }),
        playAlbum: (albumId, startIndex = 0) => api('SetQueue', { mode: 'QUEUE_MODE_REPLACE', context: { album: { id: albumId } }, startIndex }),
        playTracks: (keys, startIndex = 0) => api('SetQueue', { mode: 'QUEUE_MODE_REPLACE', context: { tracks: { keys } }, startIndex }),
        add: (keys, { next = false } = {}) => api('SetQueue', { mode: next ? 'QUEUE_MODE_PLAY_NEXT' : 'QUEUE_MODE_APPEND', context: { tracks: { keys } } }),
        onChange: (fn) => on('queueChanged', fn),
      },
      library: {
        search: (query) => api('Search', { query }),
        albums: (offset = 0, limit = 0) => api('GetAlbums', { page: { offset, limit } }),
        artists: (offset = 0, limit = 0) => api('GetArtists', { page: { offset, limit } }),
        album: (id) => api('GetAlbum', { id }),
        favorites: () => api('GetFavorites'),
        // Dates from Kopuz's own library DB, read-only by the host (see docs/plugin-api.md).
        // rows: [{ title, artist, album?, duration }] in seconds; max 200.
        dates: (rows) => call(rec, 'library.dates', { rows }),
        // Lyric files beside a local song, read by the host inside the library
        // folders (see docs/plugin-api.md).
        // files: [{ name, ext, text }] — name is the bare file name, ext has no
        // dot, text is decoded (UTF-8, UTF-16 by BOM, else lossy). Local keys only.
        lyricFiles: (key) => call(rec, 'library.lyricFiles', { key }),
        // The small cover of a song as { url } (a data: URL), or null. Needs library.read.
        artwork: (key) => call(rec, 'library.artwork', { key }),
        setFavorite: (key, favorite = true) => api('SetFavorite', { key, favorite }),
        lyrics: (key) => api('GetLyrics', { key }),
        onInvalidated: (fn) => on('libraryInvalidated', fn),
      },
      // What Windows plays, for a sound visualizer: listen(true) starts it (needs player.read), listen(false)
      // stops it; onLevels gets { b: 24 bands 0 to 1, low: the lows } about 30 times a second meanwhile.
      audio: {
        listen: (on, opts) => call(rec, 'audio.listen', { on: !!on, detail: !!(on && opts && opts.detail) }),
        onLevels: (fn) => on('audioLevels', fn),
      },
      config: {
        get: () => api('GetConfig'),
        onChange: (fn) => on('configChanged', fn),
      },
      view: {
        getZoom: () => call(rec, 'view.getZoom'),
        setZoom: (factor) => call(rec, 'view.setZoom', { factor }),
        getTextScale: () => call(rec, 'view.getTextScale'),
        setTextScale: (factor) => call(rec, 'view.setTextScale', { factor }),
      },
      system: {
        notify: (title, body) => call(rec, 'system.notify', { title, body }),
      },
      // HTTPS request made by the host (see docs/plugins.md). Resolves for any HTTP status.
      net: {
        fetch: (req) => call(rec, 'net.fetch', req),
      },
    };
    rec.observers = observed;
    return Object.freeze(kopuz);
  }

  function compile(rec, code) {
    if (/^\s*import\s[^(]/m.test(code)) throw new Error('`import` statements are not supported; plugins are a single file (main.js). Inline helpers or bundle first.');
    let body = code.replace(/^\s*export\s+default\s+/m, '__kmh_exports.default = ');
    if (/^\s*export\s/m.test(body)) throw new Error('only `export default function activate(kopuz) {...}` is supported');
    // Same-line prefix keeps the plugin's line numbers exact in stack traces.
    const factory = (0, eval)(`(function(__kmh_exports, kopuz){${body}\n})\n//# sourceURL=kmh://${rec.id}/main.js`);
    const exports = {};
    return { factory, exports };
  }

  function unload(id) {
    const rec = plugins.get(id);
    if (!rec) return false;
    plugins.delete(id);
    rec.unloaded = true;
    for (const undo of rec.disposers.splice(0).reverse()) { try { undo(); } catch (e) { console.error(`[${id}] dispose failed`, e); } }
    for (const set of eventListeners.values()) for (const entry of [...set]) if (entry.id === id) set.delete(entry);
    openSettingsHandlers.delete(id);
    doc.querySelectorAll(`[data-kmh-plugin="${CSS.escape(id)}"]`).forEach((n) => n.remove());
    doc.querySelectorAll(`[data-kmh-settings="${CSS.escape(id)}"]`).forEach((n) => n.remove());
    return true;
  }

  async function load(spec) {
    unload(spec.id);
    const rec = { id: spec.id, name: spec.name, version: spec.version, token: spec.token, settings: { ...(spec.settings || {}) },
      schema: Array.isArray(spec.schema) ? spec.schema : [], settingsPage: spec.settingsPage || 'general',
      disposers: [], errors: [], state: 'loading', loadedAt: Date.now() };
    plugins.set(spec.id, rec);
    await new P((r) => ready(r));
    try {
      if (spec.css) {
        const s = h('style', { 'data-kmh-plugin': rec.id, 'data-kmh-style': 'main' });
        s.textContent = spec.css + `\n/*# sourceURL=kmh://${rec.id}/style.css */`;
        doc.head.appendChild(s);
        rec.disposers.push(() => s.remove());
      }
      if (spec.js) {
        const { factory, exports } = compile(rec, spec.js);
        const kopuz = makeApi(rec);
        factory(exports, kopuz);
        const activate = exports.default;
        if (typeof activate !== 'function') throw new Error('main.js must `export default function activate(kopuz) { ... }`');
        const result = await activate(kopuz);
        if (typeof result === 'function') rec.disposers.push(result);
      }
      rec.state = 'active';
      settingsUi.refresh();
    } catch (e) {
      rec.state = 'failed';
      report(rec, 'error', ['activation failed:', e]);
      // A plugin that failed half-way must not leave anything behind.
      const errs = rec.errors;
      unload(rec.id);
      plugins.set(rec.id, { ...rec, disposers: [], errors: errs, state: 'failed' });
    }
    return { id: rec.id, state: rec.state, errors: rec.errors };
  }

  // ---- Interface zoom (view.setZoom) -----------------------------------------
  // CSS `zoom` on <html> makes Chromium lay out and hit-test at the new scale
  // (no clipping, real clicks land correctly, resizes are followed natively).
  // Three corrections make it behave like browser zoom:
  //  1. viewport units (vh/vw/...) in Kopuz's stylesheets and inline styles are
  //     divided by the zoom, otherwise `h-screen` grows past the window;
  //  2. width/height media queries are scaled, so breakpoints see the zoomed width;
  //  3. JS-visible coordinates (mouse events, getBoundingClientRect, innerWidth,
  //     elementFromPoint, matchMedia) are reported in the zoomed layout's px, so
  //     Kopuz's own positioning code (e.g. context menus at the pointer) stays right.
  // Everything is undone exactly at zoom 1.
  const zoom = (() => {
    const VU = /(-?(?:\d+\.?\d*|\.\d+))(dvh|svh|lvh|vh|dvw|svw|lvw|vw|dvmin|svmin|lvmin|vmin|dvmax|svmax|lvmax|vmax)\b/g;
    const MARK = 'var(--kmh-zoom';
    const MQ = /\b((?:min-|max-)?(?:width|height|device-width|device-height))\s*:\s*(-?\d*\.?\d+)px/g;
    const MQR = /(width|height)\s*(<=|>=|<|>)\s*(-?\d*\.?\d+)px|(-?\d*\.?\d+)px\s*(<=|>=|<|>)\s*(width|height)/g;
    let z = 1;
    let active = false;
    let undo = [];          // reverts for patched globals and stylesheet edits
    const mqs = [];         // [media rule, original text]; re-scaled on every factor change
    let sheets = new WeakSet();
    const inline = new Map(); // element -> original style attribute
    const written = new WeakMap(); // element -> style attribute we wrote
    let mo = null;
    const scaleMq = (t, k) => t.replace(MQ, (_, f, n) => `${f}: ${+(n * k).toFixed(3)}px`)
      .replace(MQR, (m, f1, op1, n1, n2, op2, f2) => (f1 ? `${f1} ${op1} ${+(n1 * k).toFixed(3)}px` : `${+(n2 * k).toFixed(3)}px ${op2} ${f2}`));
    const fixVu = (v) => {
      if (!v || v.includes(MARK)) return null;
      VU.lastIndex = 0;
      if (!VU.test(v)) return null;
      VU.lastIndex = 0;
      return v.replace(VU, 'calc($1$2 / var(--kmh-zoom, 1))');
    };
    function patchGlobals() {
      const div = (v) => v / z;
      const getter = (obj, key, f) => {
        const d = Object.getOwnPropertyDescriptor(obj, key);
        if (!d || !d.get) return;
        Object.defineProperty(obj, key, { ...d, get() { return f(d.get.call(this)); } });
        undo.push(() => Object.defineProperty(obj, key, d));
      };
      const method = (obj, key, wrap) => {
        const orig = obj[key];
        obj[key] = wrap(orig);
        undo.push(() => { obj[key] = orig; });
      };
      for (const k of ['clientX', 'clientY', 'pageX', 'pageY', 'x', 'y', 'offsetX', 'offsetY']) getter(MouseEvent.prototype, k, div);
      if (window.Touch) for (const k of ['clientX', 'clientY', 'pageX', 'pageY']) getter(Touch.prototype, k, div);
      const rect = (r) => new DOMRect(r.x / z, r.y / z, r.width / z, r.height / z);
      method(Element.prototype, 'getBoundingClientRect', (o) => function () { return rect(o.call(this)); });
      method(Range.prototype, 'getBoundingClientRect', (o) => function () { return rect(o.call(this)); });
      method(Element.prototype, 'getClientRects', (o) => function () { const a = [...o.call(this)].map(rect); a.item = (i) => a[i] ?? null; return a; });
      method(Document.prototype, 'elementFromPoint', (o) => function (x, y) { return o.call(this, x * z, y * z); });
      method(Document.prototype, 'elementsFromPoint', (o) => function (x, y) { return o.call(this, x * z, y * z); });
      for (const k of ['innerWidth', 'innerHeight']) getter(window, k, div);
      method(window, 'matchMedia', (o) => function (q) { return o.call(window, scaleMq(String(q), z)); });
    }
    function rewriteSheet(sheet) {
      if (sheets.has(sheet)) return;
      sheets.add(sheet);
      const walk = (rules) => {
        for (const r of rules) {
          if (r instanceof CSSStyleRule) {
            for (let i = 0; i < r.style.length; i++) {
              const p = r.style[i], v = r.style.getPropertyValue(p), nv = fixVu(v);
              if (!nv) continue;
              const pr = r.style.getPropertyPriority(p);
              r.style.setProperty(p, nv, pr);
              // Restore only if nobody (e.g. the text engine) rewrote it since; a
              // leftover rewrite is inert once --kmh-zoom is gone.
              const mine = r.style.getPropertyValue(p);
              undo.push(() => { if (r.style.getPropertyValue(p) === mine) r.style.setProperty(p, v, pr); });
            }
            if (r.cssRules && r.cssRules.length) walk(r.cssRules);
          } else if (r instanceof CSSMediaRule) {
            const orig = r.media.mediaText, nt = scaleMq(orig, z);
            if (nt !== orig) { r.media.mediaText = nt; mqs.push([r, orig]); }
            walk(r.cssRules);
          } else if (r.cssRules) walk(r.cssRules);
        }
      };
      try { walk(sheet.cssRules); } catch (_) { /* cross-origin sheet */ }
    }
    function fixInline(el) {
      const s = el.getAttribute('style');
      if (!s || written.get(el) === s) return;
      if (s.indexOf('v') === -1 && s.indexOf('V') === -1) return;
      const nv = fixVu(s);
      if (!nv) return;
      if (!inline.has(el)) inline.set(el, s);
      written.set(el, nv);
      el.setAttribute('style', nv);
    }
    function reset() {
      if (mo) { mo.disconnect(); mo = null; }
      for (const u of undo.splice(0).reverse()) { try { u(); } catch (_) { /* rule removed */ } }
      for (const [r, orig] of mqs.splice(0)) { try { r.media.mediaText = orig; } catch (_) { /* rule removed */ } }
      for (const [el, s] of inline) if (el.isConnected && el.getAttribute('style') === written.get(el)) el.setAttribute('style', s);
      inline.clear();
      sheets = new WeakSet();
      doc.documentElement.style.removeProperty('zoom');
      doc.documentElement.style.removeProperty('--kmh-zoom');
      z = 1;
      active = false;
    }
    function apply(f) {
      doc.documentElement.style.setProperty('--kmh-zoom', String(f));
      doc.documentElement.style.zoom = String(f);
      return f;
    }
    function set(factor) {
      const f = Math.round(Number(factor) * 1000) / 1000;
      if (!(f >= 0.25 && f <= 5)) throw new Error(`zoom ${factor} out of range (0.25 to 5)`);
      if (f === 1) { reset(); return 1; }
      if (active) {
        // Viewport units and patched globals read the factor live; only media queries need re-scaling.
        z = f;
        for (const [r, orig] of mqs) { try { r.media.mediaText = scaleMq(orig, f); } catch (_) { /* rule removed */ } }
        return apply(f);
      }
      active = true;
      z = f;
      patchGlobals();
      for (const s of doc.styleSheets) rewriteSheet(s);
      doc.querySelectorAll('[style]').forEach(fixInline);
      mo = new MutationObserver((records) => {
        for (const m of records) {
          if (m.type === 'attributes') fixInline(m.target);
          else for (const n of m.addedNodes) {
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'STYLE' || n.tagName === 'LINK') { const s = n.sheet; if (s) rewriteSheet(s); else n.addEventListener('load', () => n.sheet && z !== 1 && rewriteSheet(n.sheet), { once: true }); }
            if (n.hasAttribute('style')) fixInline(n);
            n.querySelectorAll('[style]').forEach(fixInline);
          }
        }
      });
      mo.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] });
      return apply(f);
    }
    return { set, reset, get factor() { return z; } };
  })();

  // Text size: font sizes and length line-heights become calc(X * var(--kmh-text)).
  // Only absolute sizes are rewritten; em/% sizes already follow their parent,
  // so scaling them too would compound. Stylesheet rewrites are kept after
  // reset because they are exact no-ops without --kmh-text; inline ones are restored.
  const text = (() => {
    const MARK = 'var(--kmh-text';
    const ABS = /\d(?:px|rem|pt|pc|in|cm|mm|q|vw|vh|vmin|vmax|dvh|svh|lvh|dvw|svw|lvw)\b/i;
    const PROPS = ['font-size', 'line-height'];
    // Tailwind's type scale (--text-sm: 0.875rem, ...) is scaled at the variable,
    // so `font-size: var(--text-sm)` follows. Its --line-height companions are
    // unitless ratios and already follow the font size.
    const THEME_VAR = /^--text-[\w-]+$/;
    const isThemeVar = (n) => THEME_VAR.test(n) && !n.endsWith('--line-height');
    const USES_THEME = /var\(\s*--text-/;
    const WRAPPED = /^calc\(\((.*)\) \* (?:var\(--kmh-text, 1\)|\(1 \+ \(var\(--kmh-text, 1\) - 1\) \* [\d.]+\))\)$/;
    // Like Android's non-linear font scaling: body text follows the factor fully,
    // headings less (a 48px title gets 35 % of the change), so large sizes do not
    // crowd the fixed-size layout around them. Sizes that are not a plain px/rem
    // length (clamp(), vh, ...) scale fully.
    const weight = (v) => {
      const m = /^(\d*\.?\d+)(px|rem)$/.exec(v.trim());
      if (!m) return 1;
      const px = m[2] === 'rem' ? m[1] * 16 : Number(m[1]);
      return px <= 18 ? 1 : px >= 48 ? 0.35 : Math.round((1 - (0.65 * (px - 18)) / 30) * 1000) / 1000;
    };
    const wrap = (v) => {
      if (!v || v.includes(MARK) || USES_THEME.test(v) || !ABS.test(v)) return null;
      const k = weight(v);
      return k === 1 ? `calc((${v}) * var(--kmh-text, 1))` : `calc((${v}) * (1 + (var(--kmh-text, 1) - 1) * ${k}))`;
    };
    // Boxes whose inline fixed height cannot hold larger text: the height becomes a minimum.
    const GROW = 'section.rounded-xl.overflow-hidden';
    let z = 1;
    let mo = null;
    const sheets = new WeakSet();
    const inline = new Map(); // element -> { prop: [original, written] }
    // Elements with no font-size rule inherit the browser default; :where() keeps this below any real rule.
    // Font Awesome glyphs are drawn by ::before: undoing the factor there keeps icons
    // at their normal size whatever font size their element ended up with.
    const base = h('style', { 'data-kmh-text': '' });
    base.textContent = ':where(body){font-size:calc(1rem * var(--kmh-text, 1))}'
      + ':is(.fa,.fas,.far,.fab,.fa-solid,.fa-regular,.fa-brands,.fa-light,.fa-thin,.fa-duotone)::before{font-size:calc(1em / var(--kmh-text, 1))}'
      // Two-way toggles are a fixed 12rem x 2.5rem with two equal halves: let them widen
      // to the longer label, and grow taller when the row has no room, instead of
      // spilling the label over the border. Equal columns keep the 50 % sliding
      // highlight aligned; it is stretched to the new height.
      + '.settings-toggle{width:auto;min-width:12rem;height:auto;min-height:2.5rem;display:grid;grid-auto-flow:column;grid-auto-columns:1fr;align-items:stretch}'
      + '.settings-toggle>button{padding:.2em .75em;line-height:1.15}'
      + '.settings-toggle>.absolute{top:4px;bottom:4px;height:auto}'
      // A grown box (GROW below) keeps its full-height content centred.
      + `${GROW}[style*="min-height"]>.h-full{min-height:inherit}`;
    function rewriteSheet(sheet) {
      if (sheets.has(sheet) || sheet.ownerNode === base) return;
      sheets.add(sheet);
      const walk = (rules) => {
        for (const r of rules) {
          if (r instanceof CSSStyleRule) {
            // The root font size is the rem unit for all spacing: scaling it would zoom the layout.
            if (!/(^|,)\s*(html|:root)\s*(,|$)/i.test(r.selectorText)) {
              for (const p of PROPS) {
                let v = r.style.getPropertyValue(p);
                // Wrapped by an older runtime: start from the original value, so a
                // type-scale value is not scaled twice and the current curve applies.
                const old = WRAPPED.exec(v);
                if (old) v = old[1];
                const nv = USES_THEME.test(v) ? v : wrap(v);
                if (nv && nv !== r.style.getPropertyValue(p)) r.style.setProperty(p, nv, r.style.getPropertyPriority(p));
              }
            }
            for (let i = 0; i < r.style.length; i++) {
              const n = r.style[i];
              if (!isThemeVar(n)) continue;
              const v = r.style.getPropertyValue(n).trim(), nv = wrap(v);
              if (nv) r.style.setProperty(n, nv, r.style.getPropertyPriority(n));
            }
          }
          if (r.cssRules && r.cssRules.length) walk(r.cssRules);
        }
      };
      try { walk(sheet.cssRules); } catch (_) { /* cross-origin sheet */ }
    }
    function fixInline(el) {
      if (!el.style) return;
      const raw = el.getAttribute('style');
      if (!raw || (raw.indexOf('font') === -1 && raw.indexOf('line') === -1 && raw.indexOf('height') === -1)) return;
      for (const p of PROPS) {
        const v = el.style.getPropertyValue(p), nv = wrap(v);
        if (!nv) continue;
        el.style.setProperty(p, nv, el.style.getPropertyPriority(p));
        const rec = inline.get(el) || {};
        rec[p] = [v, el.style.getPropertyValue(p)];
        inline.set(el, rec);
      }
      const hgt = el.style.getPropertyValue('height');
      if (/^\d*\.?\d+px$/.test(hgt) && el.matches(GROW)) {
        const rec = inline.get(el) || {};
        rec['min-height'] = [el.style.getPropertyValue('min-height'), hgt];
        el.style.setProperty('min-height', hgt);
        rec.height = [hgt, 'auto'];
        el.style.setProperty('height', 'auto');
        inline.set(el, rec);
      }
    }
    function reset() {
      if (mo) { mo.disconnect(); mo = null; }
      for (const [el, rec] of inline) {
        for (const p in rec) if (el.style.getPropertyValue(p) === rec[p][1]) el.style.setProperty(p, rec[p][0]);
      }
      inline.clear();
      base.remove();
      doc.documentElement.style.removeProperty('--kmh-text');
      z = 1;
    }
    function set(factor) {
      const f = Math.round(Number(factor) * 1000) / 1000;
      if (!(f >= 0.25 && f <= 5)) throw new Error(`text scale ${factor} out of range (0.25 to 5)`);
      if (f === 1) { reset(); return 1; }
      if (!mo) {
        for (const s of doc.styleSheets) rewriteSheet(s);
        doc.querySelectorAll('[style]').forEach(fixInline);
        mo = new MutationObserver((records) => {
          for (const m of records) {
            if (m.type === 'attributes') fixInline(m.target);
            else for (const n of m.addedNodes) {
              if (n.nodeType !== 1) continue;
              if (n.tagName === 'STYLE' || n.tagName === 'LINK') { if (n.sheet) rewriteSheet(n.sheet); else n.addEventListener('load', () => n.sheet && z !== 1 && rewriteSheet(n.sheet), { once: true }); }
              if (n.hasAttribute('style')) fixInline(n);
              n.querySelectorAll('[style]').forEach(fixInline);
            }
          }
        });
        mo.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] });
        doc.head.appendChild(base);
      }
      z = f;
      doc.documentElement.style.setProperty('--kmh-text', String(f));
      return f;
    }
    return { set, reset, get factor() { return z; } };
  })();

  // ---- Plugin Manager (Kopuz Settings page, General) --------------------------
  // One section listing every installed and linked plugin with its switch,
  // status and actions. It exists only while the Settings page shows it; the
  // host refreshes it after loads and reloads, and it never polls.
  const manager = (() => {
    let sec = null, rows = [], confirming = null;
    // Kopuz updater state (see kmh/src/update.rs). `upd` is the last update.check
    // plan, `updStatus` the last update.status, `updErr` a failed check. Polling
    // runs ONLY while an update is in progress.
    let kopuzEl = null, upd = null, updErr = '', updStatus = null, updPoll = null;
    const errText = (e) => String((e && e.message) || e);
    const note = (text) => { const n = sec && sec.querySelector('.kmh-mgr-note'); if (n) n.textContent = text || ''; };
    const btn = (label, fn) => h('button', { type: 'button', class: 'kmh-mgr-btn', onclick: fn }, label);
    // The Settings button opens a plugin's own window when it registered
    // `ui.onOpenSettings`; a "settingsPage": "none" plugin without one has no
    // settings to show here, so the button is left out.
    const settingsButton = (p) => {
      const open = openSettingsHandlers.get(p.id);
      if (open) return btn('Settings', async () => { try { await open(); } catch (e) { console.error(`[${p.id}] onOpenSettings handler failed`, e); } });
      if (p.settingsPage === 'none') return null;
      return btn('Settings', () => document.querySelector(`section[data-kmh-settings="${CSS.escape(p.id)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    };

    function stopPoll() { if (updPoll != null) { nativeClearInterval(updPoll); updPoll = null; } }
    function startPoll() {
      if (updPoll != null) return;
      const tick = () => studioCall('update.status').then((s) => {
        updStatus = s;
        paintKopuz();
        if (s.state !== 'running') stopPoll();
      }, () => stopPoll());
      tick();
      updPoll = nativeSetInterval(tick, 1000);
    }

    function paintKopuz() {
      if (!kopuzEl) return;
      const inst = upd && upd.install ? upd.install.version : null;
      const line = h('p', { class: 'text-xs truncate text-white/45' });
      const actions = h('div', { class: 'kmh-mgr-actions' });
      const check = () => {
        updErr = ''; upd = null; updStatus = null;
        paintKopuz();
        studioCall('update.check', {}).then((p) => { upd = p; paintKopuz(); },
          (e) => { updErr = errText(e); paintKopuz(); });
      };
      const running = updStatus && updStatus.state === 'running';
      if (running) {
        line.textContent = 'Updating: ' + (updStatus.message || 'working');
      } else if (updStatus && updStatus.state === 'done') {
        line.textContent = 'Update finished; Kopuz is restarting.';
      } else if (updStatus && updStatus.state === 'failed') {
        line.textContent = 'Update failed: ' + (updStatus.message || 'unknown error');
      } else if (updErr) {
        line.textContent = 'Update check unavailable: ' + updErr;
      } else if (upd) {
        if (upd.upToDate) {
          line.textContent = 'Up to date.';
        } else {
          const off = (upd.plugins || []).filter((p) => !p.compatible).map((p) => p.id);
          line.textContent = 'Update to ' + upd.target + ' available. ' +
            (off.length ? 'Will disable: ' + off.join(', ') : 'No plugins will be disabled.');
        }
      } else {
        line.textContent = 'Check the official Kopuz release for updates.';
      }
      if (running) {
        actions.append(btn('Updating...', () => {}));
        actions.firstChild.disabled = true;
      } else if (upd && !upd.upToDate) {
        actions.append(btn('Update to ' + upd.target, () => {
          updStatus = { state: 'running', message: 'starting' };
          paintKopuz();
          startPoll();
          studioCall('update.apply', { yes: true }).then(() => {}, (e) => {
            updStatus = { state: 'failed', message: errText(e) };
            stopPoll();
            paintKopuz();
          });
        }));
      } else {
        actions.append(btn('Check for updates', check));
      }
      kopuzEl.replaceChildren(
        h('div', { class: 'flex items-center gap-3' },
          h('div', { class: 'min-w-0 flex-1' },
            h('p', { class: 'text-sm text-white/90 font-medium truncate' }, 'Kopuz', inst ? h('span', { class: 'kmh-mgr-ver' }, inst) : null),
            line),
          actions));
    }

    function refresh() {
      if (!sec || !sec.isConnected) return;
      studioCall('manager.list').then((list) => { rows = list; render(); }, (e) => note(errText(e)));
    }
    // Run a privileged action, show its outcome, then re-list.
    function act(method, params, done) {
      return studioCall(method, params).then((v) => { note(done || ''); refresh(); return v; }, (e) => { note(errText(e)); refresh(); });
    }
    function rowEl(p) {
      const tone = { loaded: 'text-emerald-300', error: 'text-red-300', incompatible: 'text-amber-300' }[p.status] || 'text-white/45';
      const detail = p.status + (p.errors ? ` · ${p.errors} error${p.errors === 1 ? '' : 's'}` : '') + (p.firstError ? ` — ${p.firstError}` : '');
      const toggle = h('input', { type: 'checkbox', class: 'kmh-mgr-toggle', title: 'Enabled', checked: p.enabled,
        onchange: (e) => act('manager.setEnabled', { id: p.id, enabled: e.target.checked }, `${p.id} ${e.target.checked ? 'enabled' : 'disabled'}.`) });
      const row = h('div', { class: 'kmh-mgr-row' },
        h('div', { class: 'flex items-center gap-3' },
          h('div', { class: 'min-w-0 flex-1' },
            h('p', { class: 'text-sm text-white/90 font-medium truncate' }, p.name || p.id, h('span', { class: 'kmh-mgr-id' }, p.id + (p.version ? ' · v' + p.version : ''))),
            h('p', { class: 'text-xs truncate ' + tone, title: detail }, detail),
            p.network && p.network.length ? h('p', { class: 'text-xs truncate text-white/45', title: 'Hosts this plugin may call (kopuz.net.fetch)' }, 'network: ' + p.network.join(', ')) : null),
          toggle),
        h('div', { class: 'kmh-mgr-actions' },
          settingsButton(p),
          btn('Edit in Studio', () => studioCall('studio.open', { id: p.id }).catch((e) => note(errText(e)))),
          btn('Remove', () => { confirming = p.id; render(); })));
      if (confirming !== p.id) return row;
      const keep = h('input', { type: 'checkbox' });
      row.append(h('div', { class: 'kmh-mgr-confirm' },
        h('span', {}, p.linked ? 'Unlink this folder (your files stay on disk). ' : 'Delete the installed copy. '),
        h('label', { class: 'kmh-mgr-check' }, keep, ' also delete its settings and storage'),
        btn('Confirm remove', () => { confirming = null; act('manager.remove', { id: p.id, keepData: !keep.checked }, `${p.id} removed.`); }),
        btn('Cancel', () => { confirming = null; render(); })));
      return row;
    }
    function render() {
      if (!sec) return;
      const body = sec.querySelector('.kmh-mgr-body');
      body.replaceChildren(...(rows.length ? rows.map(rowEl) : [h('p', { class: 'kmh-mgr-empty' }, 'No plugins yet. Create one in the Plugin Studio (Ctrl+Shift+E).')]));
    }
    function build() {
      const path = h('input', { type: 'text', class: 'kmh-mgr-input', placeholder: 'path to a .kmhp file or a plugin folder' });
      const link = h('input', { type: 'checkbox' });
      kopuzEl = h('div', { class: 'kmh-mgr-kopuz', 'data-kmh-kopuz': '' });
      paintKopuz();
      sec = h('section', { class: 'settings-section rounded-xl overflow-visible mt-4', 'data-kmh-manager': '' },
        h('div', { class: 'settings-section-header w-full flex items-center px-5 py-3 rounded-t-xl' },
          h('h2', { class: 'text-xs font-semibold uppercase tracking-wider text-white/65' }, 'Plugins', h('span', { class: 'kmh-settings-badge' }, 'kmh'))),
        h('div', { class: 'settings-section-body divide-y divide-white/[0.07]' },
          kopuzEl,
          h('div', { class: 'kmh-mgr-body' }, h('p', { class: 'kmh-mgr-empty' }, 'Loading…')),
          h('div', { class: 'kmh-mgr-footer' },
            h('div', { class: 'kmh-mgr-install' }, path,
              h('label', { class: 'kmh-mgr-check' }, link, ' link folder (develop in place)'),
              btn('Install from file…', () => act('manager.install', { path: path.value, link: link.checked }, 'Installed.'))),
            btn('New plugin…', () => studioCall('studio.open', { new: true }).catch((e) => note(errText(e))))),
          h('p', { class: 'kmh-mgr-note' })));
      return sec;
    }
    return { build, refresh };
  })();

  // ---- Phone / Devices (Kopuz Settings page, General) --------------------------
  // The owner's side of the iPad bridge (`kmh bridge`): the switch that starts and
  // stops it, the listening address, the bridge's own Jellyfin sign-in, one-time
  // pairing by QR code, and revoking every paired device. Host side:
  // kmh/src/bridge/pair.rs; the calls go through studioCall like versions.*.
  // Status is fetched when the section is built and after each action. The only
  // timer is the QR countdown; it dies with the QR and with the section.
  const devices = (() => {
    const BTN = 'app-button-tonal bg-white/10 hover:bg-white/20 text-white px-3 py-2 rounded-xl text-sm transition-colors disabled:opacity-50 cursor-pointer';
    const BTN_GHOST = 'app-button-outlined px-4 py-2 rounded-lg text-sm font-medium text-slate-400 hover:text-white border border-white/10 hover:bg-white/5 transition-colors';
    const BTN_DANGER = 'app-button-tonal app-button-danger px-4 py-2 rounded-lg text-sm font-medium bg-red-500/20 hover:bg-red-500/30 text-red-300 transition-colors';
    const TOGGLE = 'flex-1 text-[11px] font-bold z-10 transition-colors duration-300 cursor-pointer ';
    const errText = (e) => String((e && e.message) || e);
    let sec = null, noteEl = null, statusP = null;
    let switchEl = null, thumbEl = null, onBtn = null, offBtn = null;
    let anonEl = null, anonThumb = null, anonOnBtn = null, anonOffBtn = null, anonWarn = null, anonBusy = false;
    let trayEl = null, trayThumb = null, trayOnBtn = null, trayOffBtn = null, trayNote = null, trayBusy = false;
    let jellyText = null, jellyErrEl = null, jellyCtl = null, userInput = null, passInput = null;
    let countEl = null, pairBtn = null, revokeBtn = null, confirmRow = null, confirmText = null;
    let deviceListEl = null;
    let qrRow = null, qrBox = null, qrText = null;
    let status = null, busy = false, pairBusy = false, jellyBusy = false, confirmRevoke = false;
    let confirmDeviceId = null;
    let err = '', jellyErr = '', qrTimer = null, qrBase = 0;

    const hostCall = (method, params) => studioCall(method, params);
    const section = () => sec;
    // `err` is the one line every failed call leaves in the section.
    function note(text) {
      err = text || '';
      if (noteEl) { noteEl.textContent = err; noteEl.hidden = !err; }
    }
    function stopQr() {
      if (qrTimer != null) { nativeClearTimeout(qrTimer); qrTimer = null; }
      if (qrBox) qrBox.replaceChildren();
      if (qrRow) qrRow.hidden = true;
    }

    function paintSwitch() {
      if (!switchEl) return;
      const enabled = !!(status && status.enabled);
      const cls = TOGGLE;
      thumbEl.style.setProperty('inset-inline-start', enabled ? '4px' : 'calc(50% + 2px)');
      thumbEl.style.setProperty('width', 'calc(50% - 4px)');
      onBtn.className = cls + (enabled ? 'text-white' : 'text-slate-500 hover:text-slate-300');
      offBtn.className = cls + (enabled ? 'text-slate-500 hover:text-slate-300' : 'text-white');
      // While the host starts or stops the listener, the switch takes no input.
      onBtn.disabled = busy; offBtn.disabled = busy;
      switchEl.style.opacity = busy ? '.6' : '';
    }

    function paintAnon() {
      if (!anonEl) return;
      const on = !!(status && status.allowUnauthenticated);
      const cls = TOGGLE;
      anonThumb.style.setProperty('inset-inline-start', on ? '4px' : 'calc(50% + 2px)');
      anonThumb.style.setProperty('width', 'calc(50% - 4px)');
      anonOnBtn.className = cls + (on ? 'text-white' : 'text-slate-500 hover:text-slate-300');
      anonOffBtn.className = cls + (on ? 'text-slate-500 hover:text-slate-300' : 'text-white');
      anonOnBtn.disabled = anonBusy; anonOffBtn.disabled = anonBusy;
      anonEl.style.opacity = anonBusy ? '.6' : '';
      anonWarn.hidden = !on;
    }

    function paintStatus() {
      if (!statusP) return;
      let text = 'Loading…';
      if (status) {
        text = status.running ? 'Listening on ' + (status.address || 'the Tailscale address')
          : status.enabled ? 'Not running: ' + (status.reason || 'the bridge could not start')
            : 'Off';
      }
      if (statusP.textContent !== text) statusP.textContent = text;
      statusP.title = text;
      statusP.className = 'min-w-0 text-right text-xs ' + (status && status.running ? 'text-emerald-300' : 'text-white/45');
    }

    function paintTray() {
      if (!trayEl) return;
      // `trayMode` is the saved switch; `tray` is a live tray process. The line
      // under the row only appears while one runs.
      const on = !!(status && status.trayMode);
      const cls = TOGGLE;
      trayThumb.style.setProperty('inset-inline-start', on ? '4px' : 'calc(50% + 2px)');
      trayThumb.style.setProperty('width', 'calc(50% - 4px)');
      trayOnBtn.className = cls + (on ? 'text-white' : 'text-slate-500 hover:text-slate-300');
      trayOffBtn.className = cls + (on ? 'text-slate-500 hover:text-slate-300' : 'text-white');
      trayOnBtn.disabled = trayBusy; trayOffBtn.disabled = trayBusy;
      trayEl.style.opacity = trayBusy ? '.6' : '';
      const tray = status && status.tray;
      trayNote.hidden = !tray;
      trayNote.textContent = tray ? 'Served by the tray \u00b7 ' + libraryLine(tray) : '';
    }

    // Who answers for the library, in the tray menu's words (bridge/tray.rs).
    function libraryLine(tray) {
      const who = tray.kopuz === 'service' ? 'Kopuz'
        : tray.kopuz === 'ownService' ? 'Kopuz service'
          : tray.kopuz === 'legacy' ? 'Kopuz Legacy' : '';
      if (!who) return 'Library: not connected';
      return 'Library: ' + who + (tray.kopuzVersion ? ' ' + tray.kopuzVersion : '');
    }

    function setTray(on) {
      if (trayBusy || !status || !!status.trayMode === on) return;
      trayBusy = true; note('');
      paint();
      hostCall('bridge.setTray', { on }).then((s) => {
        trayBusy = false;
        if (!sec) return;
        status = s; paint();
        refresh();
      }, (e) => {
        trayBusy = false;
        if (!sec) return;
        note(errText(e)); paint();
      });
    }

    function paintJelly() {
      if (!jellyText) return;
      const jelly = (status && status.jellyfin) || {};
      jellyErrEl.textContent = jellyErr;
      jellyErrEl.hidden = !jellyErr;
      jellyCtl.replaceChildren();
      if (!status) { jellyText.textContent = 'Jellyfin'; return; }
      if (jelly.signedIn) {
        jellyText.textContent = 'Signed in to ' + (jelly.url || 'Jellyfin');
        jellyCtl.append(h('button', { type: 'button', class: BTN, onclick: forgetJellyfin }, 'Forget'));
        return;
      }
      if (!status.sourceUrl) { jellyText.textContent = 'Switch Kopuz to your Jellyfin source to sign in.'; return; }
      jellyText.textContent = 'Jellyfin';
      if (!userInput) {
        userInput = h('input', { type: 'text', class: 'settings-select w-36', placeholder: 'user', autocomplete: 'off', 'aria-label': 'Jellyfin user' });
        passInput = h('input', { type: 'password', class: 'settings-select w-36', placeholder: 'password', autocomplete: 'off', 'aria-label': 'Jellyfin password' });
      }
      const signInBtn = h('button', { type: 'button', class: BTN, onclick: signIn }, 'Sign in');
      signInBtn.disabled = jellyBusy;
      jellyCtl.append(userInput, passInput, signInBtn);
    }

    function paintPair() {
      if (!pairBtn) return;
      const n = status ? Math.max(0, Number(status.devices) || 0) : 0;
      countEl.textContent = n + ' paired device' + (n === 1 ? '' : 's');
      pairBtn.disabled = !(status && status.running) || pairBusy;
      revokeBtn.disabled = n === 0 || !status;
      revokeBtn.hidden = confirmRevoke;
      confirmRow.hidden = !confirmRevoke;
      confirmText.textContent = 'Revoke all ' + n + ' paired device' + (n === 1 ? '' : 's') + '? Each device has to pair again.';
    }

    // The tray's words for how long ago a moment was (bridge/tray.rs `ago`), so both
    // places say the same thing.
    function ago(now, then) {
      const secs = Math.max(0, Math.floor(now - then));
      const plural = (n, unit) => n + ' ' + unit + (n === 1 ? '' : 's') + ' ago';
      if (secs < 60) return 'just now';
      if (secs < 3600) return Math.floor(secs / 60) + ' min ago';
      if (secs < 86400) return plural(Math.floor(secs / 3600), 'hour');
      if (secs < 2592000) return plural(Math.floor(secs / 86400), 'day');
      if (secs < 31536000) return plural(Math.floor(secs / 2592000), 'month');
      return plural(Math.floor(secs / 31536000), 'year');
    }

    // One row per paired device: what it is, when it was last here, and a Forget
    // button that asks once. Rebuilt from `status` each time the section paints; no
    // text from a phone ever goes in as HTML.
    function paintDeviceList() {
      if (!deviceListEl) return;
      const list = status && Array.isArray(status.deviceList) ? status.deviceList : [];
      deviceListEl.hidden = list.length === 0;
      deviceListEl.replaceChildren();
      if (confirmDeviceId != null && !list.some((d) => String(d.id) === confirmDeviceId)) confirmDeviceId = null;
      const now = Math.floor(Date.now() / 1000);
      for (const dev of list) {
        const id = String(dev.id || '');
        const name = String(dev.name || 'Device');
        if (confirmDeviceId != null && id === confirmDeviceId) {
          deviceListEl.append(h('div', { class: 'settings-row flex flex-wrap items-center justify-between gap-3 px-5 py-2.5' },
            h('p', { class: 'text-xs text-white/60' }, 'Forget ' + name + '? It has to pair again.'),
            h('div', { class: 'flex items-center gap-2' },
              h('button', { type: 'button', class: BTN_GHOST, onclick: () => { confirmDeviceId = null; paint(); } }, 'Cancel'),
              h('button', { type: 'button', class: BTN_DANGER, onclick: () => forgetDevice(id) }, 'Forget'))));
          continue;
        }
        const seen = dev.lastSeen == null
          ? 'Not connected since pairing'
          : 'Last connected ' + ago(now, Number(dev.lastSeen)) + (dev.lastAddress ? ' from ' + dev.lastAddress : '');
        const line = seen + ' \u00b7 Paired ' + ago(now, Number(dev.paired) || 0);
        deviceListEl.append(h('div', { class: 'settings-row flex flex-wrap items-center justify-between gap-3 px-5 py-2.5' },
          h('div', { class: 'min-w-0' },
            h('p', { class: 'min-w-0 text-sm text-white/90 font-medium' }, dev.client ? name + ' \u00b7 ' + dev.client : name),
            h('p', { class: 'text-xs text-white/45' }, line)),
          h('button', { type: 'button', class: BTN, onclick: () => { confirmRevoke = false; confirmDeviceId = id; paint(); } }, 'Forget')));
      }
    }

    function paint() {
      if (!sec) return;
      paintSwitch(); paintAnon(); paintTray(); paintStatus(); paintJelly(); paintPair(); paintDeviceList();
      noteEl.textContent = err; noteEl.hidden = !err;
    }

    // Status only ever comes from the host; no polling.
    function refresh() {
      return hostCall('bridge.status').then((s) => {
        if (!sec) return;
        status = s;
        // The QR goes once the iPad has used it (one more paired device) or the bridge stopped.
        if (qrTimer != null && (!s.running || (Number(s.devices) || 0) > qrBase)) stopQr();
        paint();
      }, (e) => {
        if (!sec) return;
        note(errText(e)); paint();
      });
    }

    function setEnabled(on) {
      if (busy || !status || !!status.enabled === on) return;
      busy = true; note('');
      paint();
      hostCall('bridge.setEnabled', { on }).then((s) => {
        busy = false;
        if (!sec) return;
        status = s; paint();
        refresh();
      }, (e) => {
        busy = false;
        if (!sec) return;
        note(errText(e)); paint();
      });
    }

    function setAllowUnauthenticated(on) {
      if (anonBusy || !status || !!status.allowUnauthenticated === on) return;
      anonBusy = true; note('');
      paint();
      hostCall('bridge.setAllowUnauthenticated', { on }).then((s) => {
        anonBusy = false;
        if (!sec) return;
        status = s; paint();
      }, (e) => {
        anonBusy = false;
        if (!sec) return;
        note(errText(e)); paint();
      });
    }

    function signIn() {
      if (jellyBusy || !userInput || !passInput) return;
      const user = userInput.value;
      const password = passInput.value;
      // The password never stays in the page after the call, whatever the result.
      passInput.value = '';
      jellyBusy = true; jellyErr = ''; note('');
      paint();
      hostCall('bridge.jellyfinLogin', { user, password }).then((r) => {
        jellyBusy = false;
        if (!sec) return;
        if (r && r.ok) { jellyErr = ''; refresh(); return; }
        jellyErr = String((r && r.error) || 'sign-in failed');
        paint();
      }, (e) => {
        jellyBusy = false;
        if (!sec) return;
        jellyErr = errText(e); paint();
      });
    }

    function forgetJellyfin() {
      if (!status) return;
      jellyErr = ''; note('');
      hostCall('bridge.jellyfinForget').then((s) => {
        if (!sec) return;
        status = s; paint();
      }, (e) => { if (!sec) return; note(errText(e)); paint(); });
    }

    // The SVG comes from kmh, but it is still parsed as SVG rather than injected as HTML.
    function showQr(svgText, seconds) {
      stopQr();
      const parsed = new DOMParser().parseFromString(String(svgText || ''), 'image/svg+xml');
      const root = parsed.documentElement;
      if (!root || root.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
        note('the bridge returned an unreadable QR code');
        paint();
        return;
      }
      const svg = doc.importNode(root, true);
      svg.style.width = '100%';
      svg.style.height = '100%';
      svg.style.display = 'block';
      qrBox.replaceChildren(svg);
      qrRow.hidden = false;
      let left = seconds;
      const drawTime = () => {
        const m = Math.floor(left / 60), s = left % 60;
        qrText.textContent = 'Scan with the KYopuz iPad app — ' + m + ':' + String(s).padStart(2, '0');
      };
      drawTime();
      const tick = () => {
        qrTimer = null;
        left -= 1;
        if (left <= 0) { stopQr(); refresh(); return; }
        drawTime();
        qrTimer = nativeSetTimeout(tick, 1000);
        if (left % 2 === 0) refresh();
      };
      qrTimer = nativeSetTimeout(tick, 1000);
    }

    function pairDevice() {
      if (pairBusy || !(status && status.running)) return;
      qrBase = Number(status.devices) || 0;
      pairBusy = true; note('');
      paint();
      hostCall('bridge.pair', {}).then((r) => {
        pairBusy = false;
        if (!sec) return;
        if (!r || typeof r.qrSvg !== 'string') { note('the bridge returned no QR code'); paint(); return; }
        const secs = Number(r.expiresInSec) > 0 ? Number(r.expiresInSec) : 300;
        showQr(r.qrSvg, Math.floor(secs));
        refresh();
      }, (e) => {
        pairBusy = false;
        if (!sec) return;
        note(errText(e)); paint();
      });
    }

    function revokeAll() {
      if (!status) return;
      confirmRevoke = false; confirmDeviceId = null; note('');
      paint();
      hostCall('bridge.revokeAll').then((s) => {
        if (!sec) return;
        status = s; paint();
      }, (e) => { if (!sec) return; note(errText(e)); paint(); });
    }

    function forgetDevice(id) {
      if (!status) return;
      confirmDeviceId = null; note('');
      paint();
      hostCall('bridge.revoke', { id }).then((s) => {
        if (!sec) return;
        status = s; paint();
      }, (e) => { if (!sec) return; note(errText(e)); paint(); });
    }

    function build() {
      if (sec) destroy();
      status = null; busy = false; pairBusy = false; jellyBusy = false; confirmRevoke = false;
      confirmDeviceId = null;
      err = ''; jellyErr = ''; userInput = null; passInput = null;

      thumbEl = h('div', { class: 'absolute h-8 bg-white/10 rounded-lg transition-all duration-300 ease-out' });
      const cls = TOGGLE;
      onBtn = h('button', { type: 'button', class: cls + 'text-white', 'data-kmh-svalue': 'true' }, 'Enabled');
      offBtn = h('button', { type: 'button', class: cls, 'data-kmh-svalue': 'false' }, 'Disabled');
      onBtn.addEventListener('click', () => setEnabled(true));
      offBtn.addEventListener('click', () => setEnabled(false));
      switchEl = h('div', { class: 'settings-toggle bg-white/5 p-1 rounded-xl flex relative h-10 items-center border border-white/5 w-48' }, thumbEl, onBtn, offBtn);

      anonBusy = false;
      anonThumb = h('div', { class: 'absolute h-8 bg-white/10 rounded-lg transition-all duration-300 ease-out' });
      anonOnBtn = h('button', { type: 'button', class: cls + 'text-white' }, 'On');
      anonOffBtn = h('button', { type: 'button', class: cls }, 'Off');
      anonOnBtn.addEventListener('click', () => setAllowUnauthenticated(true));
      anonOffBtn.addEventListener('click', () => setAllowUnauthenticated(false));
      anonEl = h('div', { class: 'settings-toggle bg-white/5 p-1 rounded-xl flex relative h-10 items-center border border-white/5 w-48' }, anonThumb, anonOnBtn, anonOffBtn);
      anonWarn = h('p', { class: 'px-5 py-2.5 text-xs text-amber-300 leading-relaxed', hidden: true },
        'Tokenless mode is on: anyone who can reach this PC over Tailscale can use the bridge — library, audio, lyrics and play reports. Valid paired tokens still work; wrong tokens are still refused.');

      trayBusy = false;
      trayThumb = h('div', { class: 'absolute h-8 bg-white/10 rounded-lg transition-all duration-300 ease-out' });
      trayOnBtn = h('button', { type: 'button', class: cls + 'text-white' }, 'On');
      trayOffBtn = h('button', { type: 'button', class: cls }, 'Off');
      trayOnBtn.addEventListener('click', () => setTray(true));
      trayOffBtn.addEventListener('click', () => setTray(false));
      trayEl = h('div', { class: 'settings-toggle bg-white/5 p-1 rounded-xl flex relative h-10 items-center border border-white/5 w-48' }, trayThumb, trayOnBtn, trayOffBtn);
      trayNote = h('p', { class: 'px-5 pb-2.5 text-xs text-white/45', hidden: true });

      statusP = h('p', { class: 'min-w-0 text-right text-xs text-white/45', 'data-kmh-bridge-status': '' }, 'Loading…');
      jellyText = h('p', { class: 'min-w-0 text-sm text-white/90 font-medium' });
      jellyErrEl = h('p', { class: 'text-xs text-red-300 mt-0.5', hidden: true });
      jellyCtl = h('div', { class: 'flex flex-wrap items-center justify-end gap-2' });
      countEl = h('p', { class: 'text-xs text-white/45' });
      pairBtn = h('button', { type: 'button', class: BTN, onclick: pairDevice }, 'Pair a device');
      revokeBtn = h('button', { type: 'button', class: BTN, onclick: () => { if (status && status.devices) { confirmDeviceId = null; confirmRevoke = true; paint(); } } }, 'Revoke all devices');
      confirmText = h('p', { class: 'text-xs text-white/60' });
      confirmRow = h('div', { class: 'settings-row flex flex-wrap items-center justify-between gap-3 px-5 py-2.5', hidden: true },
        confirmText,
        h('div', { class: 'flex items-center gap-2' },
          h('button', { type: 'button', class: BTN_GHOST, onclick: () => { confirmRevoke = false; paint(); } }, 'Cancel'),
          h('button', { type: 'button', class: BTN_DANGER, onclick: revokeAll }, 'Revoke all')));
      qrBox = h('div', { style: { background: '#fff', width: '220px', height: '220px', padding: '10px', borderRadius: '8px', boxSizing: 'border-box' } });
      qrText = h('p', { class: 'text-xs text-white/45 tabular-nums' });
      qrRow = h('div', { class: 'settings-row px-5 py-4', hidden: true },
        h('div', { class: 'flex items-start gap-4' }, qrBox, qrText));
      noteEl = h('p', { class: 'px-5 py-2 text-xs text-red-300', hidden: true });
      deviceListEl = h('div', { class: 'divide-y divide-white/[0.07]', hidden: true });

      const head = h('div', { class: 'settings-section-header w-full flex items-center px-5 py-3 rounded-t-xl' },
        h('div', { class: 'min-w-0' },
          h('h2', { class: 'text-xs font-semibold uppercase tracking-wider text-white/65' }, 'Phone / Devices',
            h('span', { class: 'kmh-settings-badge' }, 'kmh')),
          h('p', { class: 'text-xs text-white/45 mt-0.5' }, 'Use your music library on your iPad over Tailscale.')));
      sec = h('section', { class: 'settings-section rounded-xl overflow-visible mt-4' },
        head,
        h('div', { class: 'settings-section-body divide-y divide-white/[0.07]' },
          h('div', { class: 'settings-row flex items-center justify-between gap-5 px-5 py-2.5' },
            h('div', { class: 'min-w-0 flex items-center gap-2' },
              h('p', { class: 'min-w-0 text-sm text-white/90 font-medium' }, 'Allow iPad over Tailscale')),
            switchEl),
          h('div', { class: 'settings-row flex items-center justify-between gap-5 px-5 py-2.5' },
            h('div', { class: 'min-w-0 flex items-center gap-2' },
              h('p', { class: 'min-w-0 text-sm text-white/90 font-medium' }, 'Allow connections without a token')),
            anonEl),
          anonWarn,
          h('div', { class: 'settings-row flex items-center justify-between gap-5 px-5 py-2.5' },
            h('div', { class: 'min-w-0' },
              h('p', { class: 'min-w-0 text-sm text-white/90 font-medium' }, 'Run in the tray (works with Kopuz closed)')),
            trayEl),
          trayNote,
          h('div', { class: 'settings-row flex items-center justify-between gap-5 px-5 py-2.5' },
            h('div', { class: 'min-w-0 flex items-center gap-2' },
              h('p', { class: 'min-w-0 text-sm text-white/90 font-medium' }, 'Status')),
            statusP),
          h('div', { class: 'settings-row flex items-center justify-between gap-5 px-5 py-2.5' },
            h('div', { class: 'min-w-0' }, jellyText, jellyErrEl), jellyCtl),
          h('div', { class: 'settings-row flex items-center justify-between gap-5 px-5 py-2.5' },
            h('div', { class: 'min-w-0' },
              h('p', { class: 'text-sm text-white/90 font-medium' }, 'Paired devices'),
              countEl),
            h('div', { class: 'flex flex-wrap items-center justify-end gap-2' }, pairBtn, revokeBtn)),
          deviceListEl,
          confirmRow, qrRow, noteEl));
      sec.dataset.kmhSettings = 'kmh-devices';
      paint();
      refresh();
      return sec;
    }

    function destroy() {
      stopQr();
      if (passInput) passInput.value = '';
      if (sec) sec.remove();
      sec = null; noteEl = null; statusP = null;
      switchEl = null; thumbEl = null; onBtn = null; offBtn = null;
      anonEl = null; anonThumb = null; anonOnBtn = null; anonOffBtn = null; anonWarn = null; anonBusy = false;
      trayEl = null; trayThumb = null; trayOnBtn = null; trayOffBtn = null; trayNote = null; trayBusy = false;
      jellyText = null; jellyErrEl = null; jellyCtl = null; userInput = null; passInput = null;
      countEl = null; pairBtn = null; revokeBtn = null; confirmRow = null; confirmText = null;
      deviceListEl = null;
      qrRow = null; qrBox = null; qrText = null;
      status = null; busy = false; pairBusy = false; jellyBusy = false; confirmRevoke = false;
      confirmDeviceId = null;
      err = ''; jellyErr = '';
    }

    return { build, refresh, destroy, section };
  })();

  // ---- Plugin settings UI (Kopuz Settings page) -------------------------------
  // Renders one section per loaded plugin (manifest `settings` schema, in
  // declaration order) onto Kopuz's own Settings page, under the category named
  // by the manifest's "settingsPage". Dioxus owns that page and re-renders it
  // freely, so this module only ever inserts its own nodes and rebuilds them
  // when they disappear; nothing Kopuz rendered is touched.
  const settingsUi = (() => {
    const CATEGORY = { 'fa-sliders': 'general', 'fa-paintbrush': 'appearance', 'fa-music': 'library' };
    // The Phone / Devices section is KYopuz's own, so it lives in General beside the
    // Plugin Manager, not under a plugin's "settingsPage".
    const DEVICES_CAT = 'general';
    const dragging = new Set(); // controls the pointer is on: external updates leave them alone
    const syncers = new WeakMap(); // section -> update its controls in place
    let mo = null, queued = false, mounted = false;

    const sectionFor = (id) => doc.querySelector(`section[data-kmh-settings="${CSS.escape(id)}"]`);
    const recOf = (sec) => plugins.get(sec.getAttribute('data-kmh-settings') || '');
    // A "settingsPage" of "none" draws no section: the plugin owns its settings UI.
    const shown = (rec) => rec.settingsPage !== 'none' && rec.state !== 'failed' && Array.isArray(rec.schema) && rec.schema.length > 0;
    const wantedCat = (rec) => rec.settingsPage || 'general';

    function activeCategory() {
      const label = doc.querySelector('.settings-fan-label.is-selected');
      if (!label) return 'general'; // other Settings layouts, or not the Settings page
      for (const i of label.querySelectorAll('i')) for (const c of i.classList) if (CATEGORY[c]) return CATEGORY[c];
      return 'general';
    }

    // Like kopuz.settings.set, but a settings-page change: the host pushes the
    // new values back, so the plugin's settings.onChange fires.
    function userSet(rec, key, value) {
      const had = key in rec.settings, prev = rec.settings[key];
      rec.settings[key] = value;
      return call(rec, 'settings.setFromUser', { key, value }).then((all) => {
        Object.assign(rec.settings, all);
        return all;
      }, (e) => {
        if (rec.settings[key] === value) { if (had) rec.settings[key] = prev; else delete rec.settings[key]; }
        throw e;
      });
    }

    const numValue = (v, s) => { const n = Number(v); return Number.isFinite(n) ? n : (Number(s.default) || 0); };
    const fillPct = (s, v) => (s.max > s.min ? Math.max(0, Math.min(100, ((v - s.min) / (s.max - s.min)) * 100)) : 0);
    const fmtValue = (s, v) => ((s.label || '').includes('%') ? v + '%' : String(v));

    function sliderControl(rec, s) {
      const input = h('input', { type: 'range', class: 'w-40', min: s.min, max: s.max, step: s.step || 1, value: numValue(rec.settings[s.key], s) });
      input.style.accentColor = 'var(--color-indigo-500)';
      const out = h('span', { class: 'text-xs font-mono text-white/80 w-16 text-right' });
      const paint = (v) => {
        input.value = String(v);
        input.style.setProperty('--fill', fillPct(s, v) + '%');
        out.textContent = fmtValue(s, v);
      };
      const sync = (force) => {
        if (!force && (dragging.has(input) || doc.activeElement === input)) return;
        const v = numValue(rec.settings[s.key], s);
        if (input.value !== String(v) || out.textContent !== fmtValue(s, v)) paint(v);
      };
      let inflight = false, latest = null;
      const push = (v) => {
        if (inflight) { latest = v; return; } // one request at a time; the latest value wins
        inflight = true;
        userSet(rec, s.key, v).then(() => {
          inflight = false;
          if (latest != null) { const q = latest; latest = null; push(q); }
        }, (e) => {
          inflight = false; latest = null;
          report(rec, 'error', [`settings UI: ${s.key} = ${v} was rejected:`, e]);
          sync(true);
        });
      };
      input.addEventListener('pointerdown', () => dragging.add(input));
      // live: false applies on release (the setting rescales the slider itself, e.g. zoom).
      const commit = () => { const v = Number(input.value); rec.settings[s.key] = v; push(v); };
      input.addEventListener('input', () => {
        paint(Number(input.value));
        if (s.live !== false) commit();
      });
      if (s.live === false) input.addEventListener('change', commit);
      paint(numValue(rec.settings[s.key], s));
      return { el: h('div', { class: 'settings-slider flex items-center gap-3 min-w-[220px]' }, input, out), sync };
    }

    function toggleControl(rec, s) {
      const cls = 'flex-1 text-[11px] font-bold z-10 transition-colors duration-300 cursor-pointer ';
      const thumb = h('div', { class: 'absolute h-8 bg-white/10 rounded-lg transition-all duration-300 ease-out' });
      const on = h('button', { type: 'button', class: cls + 'text-white', 'data-kmh-svalue': 'true' }, 'Enabled');
      const off = h('button', { type: 'button', class: cls, 'data-kmh-svalue': 'false' }, 'Disabled');
      const paint = (v) => {
        const enabled = !!v;
        thumb.style.setProperty('inset-inline-start', enabled ? '4px' : 'calc(50% + 2px)');
        thumb.style.setProperty('width', 'calc(50% - 4px)');
        on.className = cls + (enabled ? 'text-white' : 'text-slate-500 hover:text-slate-300');
        off.className = cls + (enabled ? 'text-slate-500 hover:text-slate-300' : 'text-white');
      };
      const sync = () => paint(rec.settings[s.key]);
      const set = (v) => {
        if ((rec.settings[s.key] === true) === v) return;
        userSet(rec, s.key, v).catch((e) => { report(rec, 'error', [`settings UI: ${s.key} = ${v} was rejected:`, e]); sync(true); });
      };
      on.addEventListener('click', () => set(true));
      off.addEventListener('click', () => set(false));
      const el = h('div', { class: 'settings-toggle bg-white/5 p-1 rounded-xl flex relative h-10 items-center border border-white/5 w-48' }, thumb, on, off);
      paint(rec.settings[s.key]);
      return { el, sync };
    }

    function selectControl(rec, s) {
      const opts = s.options || [];
      const origin = (str) => {
        const o = opts.find((x) => String(x && typeof x === 'object' ? x.value : x) === str);
        return o == null ? str : (typeof o === 'object' ? o.value : o);
      };
      const el = h('select', { class: 'settings-select' }, opts.map((o) => {
        const v = o && typeof o === 'object' ? o.value : o;
        const label = o && typeof o === 'object' && o.label != null ? o.label : String(v);
        return h('option', { value: String(v) }, label);
      }));
      const sync = (force) => { if (force || doc.activeElement !== el) el.value = String(rec.settings[s.key]); };
      el.addEventListener('change', () => {
        userSet(rec, s.key, origin(el.value)).catch((e) => { report(rec, 'error', [`settings UI: ${s.key} = ${el.value} was rejected:`, e]); sync(true); });
      });
      sync();
      return { el, sync };
    }

    function inputControl(rec, s, type) {
      const el = h('input', { type, class: 'settings-select', value: String(rec.settings[s.key]) });
      if (s.min != null) el.min = s.min;
      if (s.max != null) el.max = s.max;
      if (s.step != null) el.step = s.step;
      const sync = (force) => { if (force || doc.activeElement !== el) el.value = String(rec.settings[s.key]); };
      el.addEventListener('change', () => {
        userSet(rec, s.key, type === 'number' ? Number(el.value) : el.value)
          .catch((e) => { report(rec, 'error', [`settings UI: ${s.key} = ${el.value} was rejected:`, e]); sync(true); });
      });
      sync();
      return { el, sync };
    }

    function controlFor(rec, s) {
      if (s.type === 'boolean') return toggleControl(rec, s);
      if (s.type === 'number') return s.min != null && s.max != null ? sliderControl(rec, s) : inputControl(rec, s, 'number');
      if (s.options && s.options.length) return selectControl(rec, s);
      return inputControl(rec, s, s.secret ? 'password' : 'text');
    }

    function buildSection(rec) {
      const controls = rec.schema.map((s) => controlFor(rec, s));
      const rows = rec.schema.map((s, i) => h('div', { class: 'settings-row flex items-center justify-between gap-5 px-5 py-2.5' },
        h('div', { class: 'min-w-0 flex items-center gap-2' }, h('p', { class: 'min-w-0 text-sm text-white/90 font-medium' }, s.label || s.key)),
        controls[i].el));
      const body = h('div', { class: 'settings-section-body divide-y divide-white/[0.07]' }, rows);
      const chevron = h('i', { class: 'fa-solid fa-chevron-up text-[10px] text-white/40' });
      const head = h('button', { type: 'button', class: 'settings-section-header w-full flex items-center justify-between gap-3 px-5 py-3 rounded-t-xl text-left' },
        h('h2', { class: 'text-xs font-semibold uppercase tracking-wider text-white/65' }, rec.name, h('span', { class: 'kmh-settings-badge' }, 'plugin')),
        chevron);
      head.addEventListener('click', () => {
        const hidden = body.classList.toggle('kmh-settings-body-hidden');
        chevron.className = `fa-solid ${hidden ? 'fa-chevron-down' : 'fa-chevron-up'} text-[10px] text-white/40`;
      });
      const sec = h('section', { class: 'settings-section rounded-xl overflow-visible mt-4' }, head, body);
      sec.dataset.kmhSettings = rec.id;
      syncers.set(sec, () => { for (const c of controls) c.sync(); });
      return sec;
    }

    function reconcile() {
      const content = doc.querySelector('#settings-category-content');
      const cat = activeCategory();
      for (const sec of [...doc.querySelectorAll('section[data-kmh-settings]')]) {
        if (sec.getAttribute('data-kmh-settings') === 'kmh-devices') {
          if (!content || !content.contains(sec) || cat !== DEVICES_CAT) devices.destroy();
          continue;
        }
        const rec = recOf(sec);
        if (!content || !content.contains(sec) || !rec || !shown(rec) || wantedCat(rec) !== cat) { syncers.delete(sec); sec.remove(); }
      }
      if (!content) { devices.destroy(); mounted = !!doc.querySelector('section[data-kmh-settings]'); return; }
      mounted = true;
      const aside = [...content.children].find((n) => n.tagName === 'ASIDE');
      for (const rec of plugins.values()) {
        if (!shown(rec) || wantedCat(rec) !== cat) continue;
        const existing = sectionFor(rec.id);
        if (existing && content.contains(existing)) {
          for (const other of content.querySelectorAll(`section[data-kmh-settings="${CSS.escape(rec.id)}"]`)) if (other !== existing) other.remove();
          continue;
        }
        if (existing) existing.remove();
        content.insertBefore(buildSection(rec), aside || null);
      }
      // The Phone / Devices section: built and refreshed by its own module, and
      // rebuilt whenever Kopuz re-renders the page and drops it.
      if (cat === DEVICES_CAT) {
        const cur = devices.section();
        if (!cur || !content.contains(cur)) {
          if (cur) devices.destroy();
          content.insertBefore(devices.build(), aside || null);
        }
      } else devices.destroy();
      // The Plugin Manager lives in the General category only.
      const mgr = content.querySelector('section[data-kmh-manager]');
      if (cat === 'general' && !mgr) { content.insertBefore(manager.build(), aside || null); manager.refresh(); }
      else if (cat !== 'general' && mgr) mgr.remove();
    }

    const releasePointer = () => dragging.clear();
    function schedule() {
      if (queued) return;
      queued = true;
      nativeRaf(() => { queued = false; reconcile(); });
    }
    ready(() => {
      reconcile();
      mo = new MutationObserver(() => {
        if (!mounted && !doc.getElementById('settings-category-content')) return;
        schedule();
      });
      mo.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      doc.addEventListener('pointerup', releasePointer, true);
      doc.addEventListener('pointercancel', releasePointer, true);
    });

    return {
      refresh: schedule,
      sync(rec) {
        const sec = sectionFor(rec.id);
        const fn = sec && syncers.get(sec);
        if (fn) { try { fn(); } catch (e) { report(rec, 'error', ['settings UI sync failed:', e]); } }
      },
      destroy() {
        devices.destroy();
        if (mo) { mo.disconnect(); mo = null; }
        mounted = false;
        doc.removeEventListener('pointerup', releasePointer, true);
        doc.removeEventListener('pointercancel', releasePointer, true);
        doc.querySelectorAll('section[data-kmh-settings]').forEach((n) => n.remove());
      },
    };
  })();

  // ---- KYopuz version switcher (sidebar row + popover) -------------------
  // A "KY <version>" row directly below Settings in Kopuz's left sidebar (both
  // looks), a blue dot when a newer version is ready, and a popover to switch
  // version, store the GitHub key and toggle auto-apply. Dioxus re-renders the
  // sidebar and drops foreign nodes, so the row re-inserts itself on mutation
  // (the settings UI pattern); the popover sits on <body>, fixed-positioned.
  const knSwitch = (() => {
    const POLL_MS = 60000;
    const SVGNS = 'http://www.w3.org/2000/svg';
    let row = null, labelEl = null, verEl = null, dotEl = null;
    let pop = null, ui = null, closing = null, open = false, dead = false;
    let listing = null, err = '';
    let checking = false, saving = false, autoPending = false, tokenSet = null;
    let confirmV = null, switchingV = null;
    let poll = null, mo = null, queued = false;
    let closeTimer = null, statusTimer = null, statusFadeTimer = null;
    let revealed = false, forgetAsk = false, upToDate = false, statusFading = false, animatePending = false;
    let scrollHost = null, rePlaceQueued = false;
    const timers = new Set();
    const rowMap = new Map(); // version -> row parts (rebuild nothing on refresh, update in place)
    const actBusy = Object.create(null); // version -> 'download' | 'redownload' | 'remove'

    const errText = (e) => String((e && e.message) || e);

    // Timers that must not outlive the popover: destroy() and closePop() clear them.
    function later(fn, ms) { const t = nativeSetTimeout(() => { timers.delete(t); if (!dead) fn(); }, ms); timers.add(t); return t; }
    function clearTimers() { for (const t of timers) nativeClearTimeout(t); timers.clear(); }
    function clearStatusTimers() {
      if (statusTimer != null) { nativeClearTimeout(statusTimer); timers.delete(statusTimer); statusTimer = null; }
      if (statusFadeTimer != null) { nativeClearTimeout(statusFadeTimer); timers.delete(statusFadeTimer); statusFadeTimer = null; }
    }

    // h() makes HTML elements only, so the two inline glyphs are built with createElementNS.
    function icon(d, box, cls) {
      const s = doc.createElementNS(SVGNS, 'svg');
      s.setAttribute('viewBox', box);
      s.setAttribute('aria-hidden', 'true');
      if (cls) s.setAttribute('class', cls);
      const p = doc.createElementNS(SVGNS, 'path');
      p.setAttribute('d', d);
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', 'currentColor');
      p.setAttribute('stroke-width', '1.5');
      p.setAttribute('stroke-linecap', 'round');
      p.setAttribute('stroke-linejoin', 'round');
      s.append(p);
      return s;
    }
    const ICON_REFRESH = 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6';
    const ICON_GET = 'M8 2.5v8M4.5 7 8 10.5 11.5 7';

    // One icon button for a row action; the delegated list click reads data-act.
    const actBtn = (kind, glyph, label) => h('button',
      { type: 'button', class: 'kmh-kn-act', 'data-act': kind, title: label, 'aria-label': label, hidden: true },
      h('i', { class: 'fa-solid ' + glyph }));
    // aria-disabled, never the disabled attribute: the tooltip still shows and it stays focusable.
    function ariaDis(btn, on) {
      if (on) { if (btn.getAttribute('aria-disabled') !== 'true') btn.setAttribute('aria-disabled', 'true'); }
      else if (btn.hasAttribute('aria-disabled')) btn.removeAttribute('aria-disabled');
    }

    // Semver-ish order: dotted numbers first, then a release beats its own prereleases.
    const split = (v) => { const p = String(v).split('-'); return { nums: p[0].split('.').map((n) => parseInt(n, 10) || 0), pre: p.slice(1).join('-') }; };
    function cmpVer(a, b) {
      const A = split(a), B = split(b);
      for (let i = 0; i < Math.max(A.nums.length, B.nums.length); i++) { const d = (A.nums[i] || 0) - (B.nums[i] || 0); if (d) return d; }
      if (A.pre === B.pre) return 0;
      if (!A.pre) return 1;
      if (!B.pre) return -1;
      return A.pre < B.pre ? -1 : 1;
    }

    // Find the sidebar first, then the Settings item inside it. The list-valued
    // `selectors.sidebar` cannot be interpolated into one selector string: the
    // `:is(button, a):has(i.fa-gear)` part would then descend only from the list's last
    // branch, and the Normal look would match the sidebar element itself instead.
    const anchorEl = () => {
      const side = doc.querySelector(selectors.sidebar);
      return side ? side.querySelector(':is(button, a):has(i.fa-gear)') : null;
    };
    // Vaxry's Settings row is an <a>; the default look's is a <button> in a wrapper div.
    const isVaxry = (a) => {
      if (a) return a.tagName === 'A';
      const root = doc.querySelector('#app-root[data-ui-style]');
      return !!root && /vaxry/i.test(root.getAttribute('data-ui-style') || '');
    };
    // A collapsed sidebar hides the Settings label; then the row shows just "KY".
    const collapsed = (a) => {
      const l = a.querySelector('.app-sidebar-label') || a.querySelector('span');
      return !l || l.offsetWidth === 0;
    };

    // "14.4 MB", "38 MB", "812 KB"; empty when the host did not say.
    function fmtSize(n) {
      if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '';
      if (n >= 1048576) return String(Math.round((n / 1048576) * 10) / 10).replace(/\.0$/, '') + ' MB';
      return Math.round(n / 1024) + ' KB';
    }
    // en-GB day + short month ("17 Nov"), with the year when it is not the current one.
    function fmtDate(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      const same = d.getFullYear() === new Date().getFullYear();
      try { return d.toLocaleDateString('en-GB', same ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }); }
      catch (_) { return ''; }
    }

    // A release body is Markdown: "## New/Fixed/Changed/Planned", "- " bullets, bold, code,
    // italics and links. It becomes DOM nodes only, never innerHTML, so a body that carries
    // HTML shows as text. Links keep their label and lose their target.
    function mdNodes(text) {
      const out = [];
      const inline = (s) => {
        const nodes = [];
        const re = /\*\*([^*]+)\*\*|`([^`]+)`|\*([^*]+)\*|\[([^\]]*)\]\([^)]*\)/g;
        let last = 0, m;
        while ((m = re.exec(s))) {
          if (m.index > last) nodes.push(doc.createTextNode(s.slice(last, m.index)));
          if (m[1] != null) nodes.push(h('strong', {}, m[1]));
          else if (m[2] != null) nodes.push(h('code', {}, m[2]));
          else if (m[3] != null) nodes.push(h('em', {}, m[3]));
          else nodes.push(doc.createTextNode(m[4] || ''));
          last = re.lastIndex;
        }
        if (last < s.length) nodes.push(doc.createTextNode(s.slice(last)));
        return nodes;
      };
      let ul = null;
      for (const raw of String(text || '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) { ul = null; continue; }
        const heading = /^##\s+(.+)$/.exec(line);
        if (heading) {
          const title = heading[1].trim();
          const key = title.toLowerCase();
          const sec = key === 'new' || key === 'fixed' || key === 'changed' || key === 'planned' ? key : '';
          out.push(h('h3', sec ? { class: 'kmh-kn-sec-' + sec } : {}, inline(title)));
          ul = null;
          continue;
        }
        const bullet = /^[-*]\s+(.+)$/.exec(line);
        if (bullet) {
          if (!ul) { ul = h('ul', {}); out.push(ul); }
          ul.append(h('li', {}, inline(bullet[1])));
          continue;
        }
        out.push(h('p', {}, inline(line)));
        ul = null;
      }
      return out;
    }

    // The "What's new" page: every release with a body, newest first, and the chosen one
    // rendered beside the list. It covers Kopuz's main area, above the dropdown; Esc closes.
    const notes = (() => {
      let el = null, listEl = null, docEl = null, openNow = false, sel = '';
      let queuedPlace = false, closeTimer = null, returnTo = null;

      const rels = () => (((listing && listing.available) || [])
        .filter((r) => r && r.version && typeof r.body === 'string' && r.body.trim() !== '')
        .slice()
        .sort((a, b) => cmpVer(b.version, a.version)));
      const relFor = (v) => (((listing && listing.available) || []).find((a) => a && a.version === v) || null);

      // "test build · 17 Nov" for prereleases, just the date for releases (as the rows do).
      function subFor(r) {
        const parts = [];
        if (r.prerelease) parts.push('test build');
        const date = fmtDate(r.published);
        if (date) parts.push(date);
        return parts.join(' \u00B7 ');
      }

      function renderDoc(v) {
        if (!docEl) return;
        const r = relFor(v);
        docEl.replaceChildren(h('div', { class: 'kmh-kn-notesdocinner' },
          h('div', { class: 'kmh-kn-notesdochead' },
            h('div', { class: 'kmh-kn-notesver' }, v),
            h('div', { class: 'kmh-kn-notesdate' }, fmtDate(r && r.published))),
          h('div', { class: 'kmh-kn-notesmd' }, mdNodes(r ? r.body : ''))));
        docEl.scrollTop = 0;
      }

      function select(v, focusIt) {
        sel = v;
        if (!listEl) return;
        for (const b of listEl.querySelectorAll('.kmh-kn-notesv')) {
          const on = b.getAttribute('data-v') === v;
          if (on) { if (b.getAttribute('aria-current') !== 'true') b.setAttribute('aria-current', 'true'); }
          else if (b.hasAttribute('aria-current')) b.removeAttribute('aria-current');
          if (on && focusIt) b.focus();
        }
        renderDoc(v);
      }

      function build() {
        const all = rels();
        const cur = (listing && listing.current) || '';
        const closeBtn = h('button', { type: 'button', class: 'kmh-kn-notesclose', 'aria-label': 'Close', title: 'Close' },
          h('i', { class: 'fa-solid fa-xmark' }));
        closeBtn.addEventListener('click', () => close());
        const head = h('div', { class: 'kmh-kn-noteshead' },
          h('span', { class: 'kmh-kn-notestitle' }, "What's new in KYopuz"), closeBtn);
        listEl = null; docEl = null;
        let body;
        if (!all.length) {
          body = h('div', { class: 'kmh-kn-notesbody' },
            h('p', { class: 'kmh-kn-notesempty' }, 'Release notes come from GitHub. Add your GitHub key in the version menu to see them.'));
        } else {
          listEl = h('div', { class: 'kmh-kn-noteslist', 'aria-label': 'Versions' });
          listEl.addEventListener('click', (e) => {
            const b = e.target && e.target.closest ? e.target.closest('.kmh-kn-notesv') : null;
            if (!b || !listEl.contains(b)) return;
            select(b.getAttribute('data-v'), false);
          });
          for (const r of all) {
            listEl.append(h('button', { type: 'button', class: 'kmh-kn-notesv', 'data-v': r.version },
              h('span', { class: 'kmh-kn-notesvtop' },
                h('span', { class: 'kmh-kn-notesvname' }, r.version),
                r.version === cur ? h('span', { class: 'kmh-kn-notesmark', 'aria-hidden': 'true' }, '\u2713') : null),
              h('span', { class: 'kmh-kn-notesvsub' }, subFor(r))));
          }
          docEl = h('div', { class: 'kmh-kn-notesdoc' });
          body = h('div', { class: 'kmh-kn-notesbody' }, listEl, docEl);
        }
        el = h('div', { class: 'kmh-kn-notes', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'KYopuz release notes' }, head, body);
      }

      // The page covers Kopuz's main area; without one it keeps a 16px margin to the window.
      function place() {
        if (!el) return;
        const main = doc.querySelector(selectors.main);
        const r = main ? main.getBoundingClientRect() : null;
        if (r && r.width > 0 && r.height > 0) {
          el.style.left = Math.round(r.left) + 'px';
          el.style.top = Math.round(r.top) + 'px';
          el.style.width = Math.round(r.width) + 'px';
          el.style.height = Math.round(r.height) + 'px';
        } else {
          el.style.left = '16px';
          el.style.top = '16px';
          el.style.width = Math.max(0, window.innerWidth - 32) + 'px';
          el.style.height = Math.max(0, window.innerHeight - 32) + 'px';
        }
      }
      // One rAF per burst of resize events.
      function onPlace() {
        if (queuedPlace || !openNow) return;
        queuedPlace = true;
        nativeRaf(() => { queuedPlace = false; if (openNow) place(); });
      }

      // Capture, so Kopuz and the dropdown below never see Esc or the arrows.
      function onKey(e) {
        if (!openNow) return;
        if (e.key === 'Escape' || e.key === 'Esc') {
          e.stopPropagation();
          e.preventDefault();
          close();
          return;
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        if (!listEl || !el.contains(doc.activeElement)) return;
        const btns = [...listEl.querySelectorAll('.kmh-kn-notesv')];
        if (!btns.length) return;
        const at = btns.findIndex((b) => b.getAttribute('data-v') === sel);
        const next = e.key === 'ArrowDown' ? Math.min(btns.length - 1, at + 1) : Math.max(0, at - 1);
        e.stopPropagation();
        e.preventDefault();
        select(btns[next].getAttribute('data-v'), true);
      }

      function removeNow() {
        if (closeTimer != null) { nativeClearTimeout(closeTimer); closeTimer = null; }
        if (el) { el.remove(); el = null; }
        listEl = null; docEl = null; openNow = false;
      }

      function open(v) {
        if (dead) return;
        removeNow();
        build();
        const all = rels();
        if (all.length) {
          const cur = listing && listing.current;
          const pick = all.some((r) => r.version === v) ? v
            : cur && all.some((r) => r.version === cur) ? cur
              : all[0].version;
          select(pick, false);
        }
        doc.body.appendChild(el);
        place();
        openNow = true;
        returnTo = row;
        window.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', onPlace);
        const node = el;
        void node.offsetWidth;
        node.classList.add('kmh-kn-notesopen');
        const first = listEl && listEl.querySelector('.kmh-kn-notesv[aria-current="true"]');
        if (first) first.focus();
      }

      function close() {
        if (!openNow || !el) return;
        openNow = false;
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', onPlace);
        const node = el;
        node.classList.remove('kmh-kn-notesopen');
        node.classList.add('kmh-kn-notesclose');
        if (closeTimer != null) nativeClearTimeout(closeTimer);
        closeTimer = nativeSetTimeout(() => {
          closeTimer = null;
          node.remove();
          if (el === node) { el = null; listEl = null; docEl = null; }
        }, 130);
        const back = (returnTo && returnTo.isConnected) ? returnTo : row;
        returnTo = null;
        if (back && back.isConnected) back.focus();
      }

      function destroy() {
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', onPlace);
        removeNow();
        returnTo = null; sel = '';
      }

      return { open, close, destroy };
    })();

    function buildRow(a) {
      labelEl = h('span', { class: 'kmh-kn-label' }, 'KY');
      verEl = h('span', { class: 'kmh-kn-ver' });
      dotEl = h('span', { class: 'kmh-kn-dot', style: { display: 'none' } });
      const chev = h('span', { class: 'kmh-kn-chev', 'aria-hidden': 'true' }, '\u203A');
      const el = h('div', { class: 'kmh-kn ' + (isVaxry(a) ? 'kmh-kn-vaxry' : 'kmh-kn-normal'), role: 'button', tabindex: 0, title: 'KYopuz version' }, labelEl, verEl, dotEl, chev);
      el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggle(); });
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); toggle(); } });
      return el;
    }

    function paint() {
      if (!row) return;
      const a = anchorEl();
      const isCol = !a || collapsed(a);
      const text = (listing && listing.current) || BUILD;
      if (verEl.textContent !== text) verEl.textContent = text;
      row.classList.toggle('kmh-kn-collapsed', isCol);
      row.classList.toggle('kmh-kn-open', open);
      const want = (listing && listing.newer) ? '' : 'none';
      if (dotEl.style.display !== want) dotEl.style.display = want;
      if (want === '') {
        const t = 'Version ' + listing.newer + ' is ready';
        if (dotEl.title !== t) dotEl.title = t;
      } else if (dotEl.hasAttribute('title')) dotEl.removeAttribute('title');
    }

    function reconcile() {
      if (dead) return;
      const a = anchorEl();
      if (!a) { if (row) { row.remove(); row = null; } closePop(); return; }
      // The default look wraps its Settings button in a row div: insert after that
      // row (not after the button) so the new row lands on its own line below it.
      let ref = a;
      if (a.tagName !== 'A') {
        const box = a.closest(selectors.sidebar);
        while (ref.parentElement && ref.parentElement !== box && ref.parentElement.tagName === 'DIV') ref = ref.parentElement;
      }
      if (!row) row = buildRow(a);
      if (ref.nextSibling !== row) ref.after(row);
      if (a.tagName !== 'A') {
        // Match the Settings row's own left inset by measuring its icon.
        const icon = a.querySelector('i.fa-gear');
        if (icon) {
          const inset = Math.round(icon.getBoundingClientRect().left - row.getBoundingClientRect().left);
          const pad = (inset > 0 ? inset : 12) + 'px';
          if (row.style.paddingLeft !== pad) row.style.paddingLeft = pad;
        }
      }
      paint();
      if (open) placePop();
    }

    // A dropdown directly under the KN row: as wide as the row, its left edge on the row's,
    // below when there is room and flipped above when there is not. The list scrolls inside.
    function placePop() {
      if (!pop || !row || !row.isConnected) return;
      const r = row.getBoundingClientRect();
      const m = 8, vw = window.innerWidth, vh = window.innerHeight;
      const width = Math.max(300, Math.round(r.width));
      // The card's left edge sits on the row's so both looks line up (Vaxry's row is only
      // 4px in, closer than the 8px viewport margin); the right side keeps that 8px margin.
      let left = Math.max(0, r.left);
      if (left > vw - m - width) left = Math.max(0, vw - m - width);
      const lpx = Math.round(left) + 'px', wpx = width + 'px';
      if (pop.style.width !== wpx) pop.style.width = wpx;
      if (pop.style.left !== lpx) pop.style.left = lpx;
      // Measure the card's own content height without uncapping it: clearing max-height
      // would let the list grow and clamp its scroll position.
      const natural = pop.scrollHeight || 0;
      const below = vh - r.bottom - 12;
      if (below < Math.min(natural, 240)) {
        pop.classList.add('kmh-kn-up');
        pop.style.top = '';
        const bpx = Math.round(vh - r.top + 4) + 'px';
        if (pop.style.bottom !== bpx) pop.style.bottom = bpx;
        pop.style.maxHeight = Math.max(0, Math.round(r.top - 12)) + 'px';
      } else {
        pop.classList.remove('kmh-kn-up');
        pop.style.bottom = '';
        const tpx = Math.round(r.bottom + 4) + 'px';
        if (pop.style.top !== tpx) pop.style.top = tpx;
        pop.style.maxHeight = Math.max(0, Math.round(below)) + 'px';
      }
    }

    function versions() {
      const L = listing || {};
      const set = new Set();
      for (const a of L.available || []) if (a && a.version) set.add(a.version);
      for (const v of L.installed || []) if (v) set.add(v);
      return [...set].sort((x, y) => cmpVer(y, x));
    }
    const metaFor = (v) => ((listing && listing.available) || []).find((a) => a && a.version === v) || null;

    // `opening`: the popover just opened; with a key but no GitHub list yet (the host's first
    // background check has not run), check right away instead of showing only local versions.
    function refresh(opening) {
      studioCall('versions.list').then((l) => {
        listing = l; err = '';
        paint(); if (open) syncPop();
        if (opening && open && l && l.token_set && !(l.available || []).length && !l.error) onCheck();
      }, (e) => {
        err = errText(e);
        paint(); if (open) syncPop();
      });
    }

    function onCheck() {
      if (checking) return;
      checking = true; err = ''; upToDate = false; statusFading = false; clearStatusTimers();
      syncPop();
      studioCall('versions.check').then((l) => {
        checking = false; listing = l; err = '';
        if (!l.newer && !l.error) {
          // "Up to date" holds for 2.5 s, fades out, then leaves.
          upToDate = true; statusFading = false; clearStatusTimers();
          statusTimer = later(() => {
            statusTimer = null; statusFading = true; syncStatus();
            statusFadeTimer = later(() => { statusFadeTimer = null; upToDate = false; statusFading = false; syncStatus(); }, 200);
          }, 2500);
        }
        paint(); syncPop();
      }, (e) => { checking = false; err = errText(e); paint(); syncPop(); });
    }

    function onSwitch(v) {
      if (switchingV) return;
      if (confirmV) closeConfirm();
      switchingV = v; err = '';
      syncPop();
      // On success the host destroys this runtime within ~2 s and injects a new one.
      studioCall('versions.switch', { version: v }).then(() => {}, (e) => {
        switchingV = null; err = errText(e); syncPop();
      });
    }

    function onDownload(v, kind) {
      if (switchingV || actBusy[v]) return;
      if (confirmV) closeConfirm();
      actBusy[v] = kind;
      err = '';
      syncPop();
      studioCall('versions.download', { version: v, force: kind === 'redownload' }).then((l) => {
        if (l) listing = l;
        err = '';
      }, (e) => { err = errText(e); }).then(() => {
        delete actBusy[v];
        paint();
        syncPop();
      });
    }

    function onRemove(v) {
      if (switchingV || actBusy[v]) return;
      closeConfirm();
      const L = listing || {};
      // The row button is aria-disabled for these; a click that gets through still does nothing.
      if (v === L.current || (!!L.previous && v === L.previous) || (!!L.stable && v === L.stable)) return;
      actBusy[v] = 'remove';
      err = '';
      syncPop();
      studioCall('versions.remove', { version: v }).then((l) => {
        if (l) listing = l;
        err = '';
      }, (e) => { err = errText(e); }).then(() => {
        delete actBusy[v];
        paint();
        syncPop();
      });
    }

    // One handler for the whole list: row actions only, so the row's own pill/confirm
    // handler never fires for them.
    function onListClick(e) {
      const btn = e.target && e.target.closest ? e.target.closest('.kmh-kn-act') : null;
      if (!btn || !ui || !ui.list.contains(btn)) return;
      e.preventDefault();
      e.stopPropagation();
      if (switchingV || btn.getAttribute('aria-disabled') === 'true') return;
      const item = btn.closest('.kmh-kn-item');
      let version = null;
      for (const [v, r] of rowMap) if (r.item === item) { version = v; break; }
      if (!version || actBusy[version]) return;
      const kind = btn.getAttribute('data-act');
      if (kind === 'notes') { closePop(); notes.open(version); return; }
      if (kind === 'remove') { openConfirm(version, 'remove'); return; }
      if (kind === 'download' || kind === 'redownload') onDownload(version, kind);
    }

    function onSaveKey(input) {
      if (saving) return;
      const token = input.value;
      input.value = ''; // sent once, never kept in the page
      saving = true; err = '';
      syncPop();
      studioCall('versions.setToken', { token }).then((l) => { saving = false; listing = l; err = ''; paint(); syncPop(); },
        (e) => { saving = false; err = errText(e); syncPop(); });
    }

    function onForgetKey() {
      forgetAsk = false;
      err = '';
      studioCall('versions.clearToken').then((l) => { listing = l; err = ''; paint(); syncPop(); },
        (e) => { err = errText(e); syncPop(); });
    }

    function onAuto() {
      if (!listing) return;
      const want = !listing.auto_apply;
      err = '';
      autoPending = true;
      if (ui) ui.autoSwitch.setAttribute('aria-checked', want ? 'true' : 'false');
      studioCall('versions.setAuto', { autoApply: want }).then((l) => { autoPending = false; listing = l; err = ''; paint(); syncPop(); },
        (e) => { autoPending = false; err = errText(e); syncPop(); });
    }

    function buildKeyCard() {
      const input = h('input', { type: 'password', class: 'kmh-kn-keyinput', placeholder: 'Paste key' });
      const save = h('button', { type: 'button', class: 'kmh-kn-primary' }, 'Save');
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); onSaveKey(input); } });
      save.addEventListener('click', () => onSaveKey(input));
      const card = h('div', { class: 'kmh-kn-keycard' },
        h('div', { class: 'kmh-kn-keytitle' }, 'Connect GitHub to see new versions'),
        h('div', { class: 'kmh-kn-keyrow' }, input, save),
        h('div', { class: 'kmh-kn-keyhint' }, 'A GitHub token that may only read'));
      return { card, input, save };
    }

    function buildItem(v) {
      const lead = h('span', { class: 'kmh-kn-lead' });
      const name = h('div', { class: 'kmh-kn-vname' }, v);
      const sub = h('div', { class: 'kmh-kn-vsub' });
      const running = h('span', { class: 'kmh-kn-running', hidden: true }, 'Running');
      const acts = h('span', { class: 'kmh-kn-acts' });
      const bNotes = actBtn('notes', 'fa-file-lines', 'Release notes');
      const bGet = actBtn('download', 'fa-download', 'Download (keep it on this PC without switching)');
      const bAgain = actBtn('redownload', 'fa-rotate-right', 'Download again (replaces the copy on this PC)');
      const bDel = actBtn('remove', 'fa-trash-can', 'Delete from this PC');
      acts.append(bNotes, bGet, bAgain, bDel);
      const pill = h('button', { type: 'button', class: 'kmh-kn-pill', hidden: true }, 'Switch');
      const bar = h('div', { class: 'kmh-kn-bar', hidden: true });
      const vrow = h('div', { class: 'kmh-kn-vrow', role: 'button', tabindex: 0 },
        lead, h('div', { class: 'kmh-kn-vtext' }, name, sub),
        h('span', { class: 'kmh-kn-vright' }, running, acts, pill), bar);
      const confInner = h('div', { class: 'kmh-kn-confinner' });
      const conf = h('div', { class: 'kmh-kn-conf' }, confInner);
      const item = h('div', { class: 'kmh-kn-item' }, vrow, conf);
      pill.addEventListener('click', (e) => { e.stopPropagation(); openConfirm(v); });
      vrow.addEventListener('keydown', (e) => {
        // Only the row itself: Enter on a row action or the pill must reach that button.
        if (e.target !== vrow) return;
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); openConfirm(v); }
      });
      return { item, vrow, lead, name, sub, running, acts, bNotes, bGet, bAgain, bDel, pill, bar, conf, confInner, leadKind: '', rightKind: '' };
    }

    function syncItem(v, r) {
      const L = listing || {};
      const info = metaFor(v);
      const isCur = v === L.current;
      const onDisk = (L.installed || []).includes(v);
      const isPrev = !!L.previous && v === L.previous;
      const isStable = !!L.stable && v === L.stable;
      const isPre = info && info.prerelease != null ? !!info.prerelease : /-/.test(v);
      const noSwitcher = !!info && info.has_switcher === false;
      const act = actBusy[v];
      const busy = switchingV === v || !!act;
      r.item.classList.toggle('kmh-kn-iscur', isCur);
      r.item.classList.toggle('kmh-kn-switching', busy);

      const lk = isCur ? 'cur' : onDisk ? 'disk' : 'get';
      if (r.leadKind !== lk) {
        r.leadKind = lk;
        if (lk === 'cur') r.lead.replaceChildren(h('span', { class: 'kmh-kn-checkmark' }, '\u2713'));
        else if (lk === 'disk') r.lead.replaceChildren(h('span', { class: 'kmh-kn-diskdot' }));
        else r.lead.replaceChildren(icon(ICON_GET, '0 0 16 16', 'kmh-kn-geticon'));
      }

      if (r.name.textContent !== v) r.name.textContent = v;

      let sub;
      if (act === 'download') sub = 'Downloading\u2026';
      else if (act === 'redownload') sub = 'Downloading again\u2026';
      else if (act === 'remove') sub = 'Deleting\u2026';
      else if (switchingV === v) sub = onDisk ? 'Switching\u2026' : 'Downloading\u2026';
      else {
        const parts = [isPre ? 'test build' : 'release'];
        const date = fmtDate(info && info.published);
        if (date) parts.push(date);
        if (onDisk) { const s = fmtSize(L.disk && L.disk[v]); if (s) parts.push(s + ' on disk'); }
        else { const s = fmtSize(info && info.size); if (s) parts.push(s); }
        if (noSwitcher) parts.push('no version menu');
        sub = parts.join(' \u00B7 ');
      }
      if (r.sub.textContent !== sub) r.sub.textContent = sub;

      const rk = isCur ? 'cur' : busy ? 'busy' : onDisk ? 'disk' : 'get';
      if (r.rightKind !== rk) {
        r.rightKind = rk;
        r.running.hidden = rk !== 'cur';
        r.pill.hidden = rk !== 'disk' && rk !== 'get';
        const label = rk === 'disk' ? 'Switch' : 'Get';
        if (r.pill.textContent !== label) r.pill.textContent = label;
      }
      r.bar.hidden = !busy;

      // Row actions, from the listing only, so a refresh never rebuilds a row.
      const off = !!switchingV || !!act;
      const hasNotes = !!(info && typeof info.body === 'string' && info.body.trim() !== '');
      const showGet = !onDisk;
      const showAgain = onDisk && !isCur;
      const showDel = onDisk;
      if (r.bNotes.hidden !== !hasNotes) r.bNotes.hidden = !hasNotes;
      if (r.bGet.hidden !== !showGet) r.bGet.hidden = !showGet;
      if (r.bAgain.hidden !== !showAgain) r.bAgain.hidden = !showAgain;
      if (r.bDel.hidden !== !showDel) r.bDel.hidden = !showDel;
      ariaDis(r.bGet, off);
      ariaDis(r.bAgain, off);
      ariaDis(r.bDel, off || isCur || isPrev || isStable);
      const why = isCur ? 'This is the version in use'
        : isPrev ? 'Kept as your way back (Start menu shortcut)'
          : isStable ? 'The stable version always stays installed' : '';
      const delTitle = why || 'Delete from this PC';
      if (r.bDel.title !== delTitle) {
        r.bDel.title = delTitle;
        r.bDel.setAttribute('aria-label', delTitle);
      }
    }

    function syncList() {
      if (!ui) return;
      const L = listing || {};
      const all = versions();
      const present = new Set(all);
      for (const v of [...rowMap.keys()]) {
        if (present.has(v)) continue;
        const r = rowMap.get(v);
        r.item.remove(); rowMap.delete(v);
        if (confirmV === v) confirmV = null;
      }
      // Visible by default: current + every installed + newest available, at most 6, in order.
      const keep = new Set();
      if (L.current) keep.add(L.current);
      for (const v of L.installed || []) if (v) keep.add(v);
      const avail = L.available || [];
      const newest = all.find((v) => avail.some((a) => a && a.version === v));
      if (newest) keep.add(newest);
      const vis = new Set();
      for (const v of all) if (keep.has(v) && vis.size < 6) vis.add(v);

      const shown = [];
      let i = 0;
      for (const v of all) {
        let r = rowMap.get(v);
        if (!r) { r = buildItem(v); rowMap.set(v, r); }
        syncItem(v, r);
        const show = revealed || vis.has(v);
        if (r.item.hidden !== !show) r.item.hidden = !show;
        if (show) shown.push(r.item);
        if (ui.list.children[i] !== r.item) ui.list.insertBefore(r.item, ui.list.children[i] || ui.more);
        i++;
      }
      if (ui.list.children[i] !== ui.more) ui.list.insertBefore(ui.more, ui.list.children[i] || null);

      const hiddenCount = all.length - vis.size;
      if (revealed || hiddenCount <= 0) ui.more.hidden = true;
      else {
        ui.more.hidden = false;
        const t = 'Show ' + hiddenCount + ' more';
        if (ui.more.textContent !== t) ui.more.textContent = t;
      }
      if (animatePending && all.length) { animatePending = false; animateItems(shown); }
    }

    function animateItems(items) {
      for (let i = 0; i < items.length && i < 8; i++) {
        const it = items[i];
        it.style.setProperty('--kn-i', String(i));
        it.classList.remove('kmh-kn-anim');
        void it.offsetWidth;
        it.classList.add('kmh-kn-anim');
      }
    }

    function syncStatus() {
      if (!ui) return;
      const s = ui.status;
      const L = listing || {};
      const failed = err || (L.error || '');
      let kind = '', text = '', title = '';
      if (failed) { kind = 'err'; text = failed; title = failed; }
      else if (L.newer) { kind = 'new'; text = L.newer + ' is ready'; }
      else if (upToDate) { kind = 'ok'; text = 'Up to date'; }
      if (!kind) {
        if (!s.hidden) s.hidden = true;
        if (s.textContent) s.textContent = '';
        if (s.hasAttribute('title')) s.removeAttribute('title');
        return;
      }
      s.hidden = false;
      if (s.textContent !== text) s.textContent = text;
      const cls = 'kmh-kn-status kmh-kn-status-' + kind + (kind === 'ok' && statusFading ? ' kmh-kn-fade' : '');
      if (s.className !== cls) s.className = cls;
      if (title) { if (s.title !== title) s.title = title; }
      else if (s.hasAttribute('title')) s.removeAttribute('title');
    }

    function renderFootKey() {
      if (!ui) return;
      const want = !tokenSet ? '' : forgetAsk ? 'ask' : 'saved';
      if (ui.footKeyMode === want) return;
      ui.footKeyMode = want;
      const box = ui.footkey;
      if (!want) { box.replaceChildren(); box.hidden = true; return; }
      box.hidden = false;
      if (want === 'saved') {
        box.replaceChildren(
          h('span', {}, 'GitHub key saved \u00B7 '),
          h('button', { type: 'button', class: 'kmh-kn-forget', onclick: () => { forgetAsk = true; renderFootKey(); } }, 'Forget'));
      } else {
        box.replaceChildren(
          h('span', {}, 'Forget the key? '),
          h('button', { type: 'button', class: 'kmh-kn-forget', onclick: onForgetKey }, 'Yes'),
          h('span', {}, ' \u00B7 '),
          h('button', { type: 'button', class: 'kmh-kn-forget', onclick: () => { forgetAsk = false; renderFootKey(); } }, 'No'));
      }
    }

    function syncPop() {
      if (!pop || !ui) return;
      const L = listing || {};
      const ts = !!L.token_set;
      if (ts !== tokenSet) { tokenSet = ts; forgetAsk = false; ui.footKeyMode = null; }

      const cur = L.current || BUILD;
      if (ui.cur.textContent !== cur) ui.cur.textContent = cur;
      // The notes page only opens onto something when a release carries a body.
      const anyNotes = (L.available || []).some((r) => r && typeof r.body === 'string' && r.body.trim() !== '');
      if (ui.whatsnew.hidden !== !anyNotes) ui.whatsnew.hidden = !anyNotes;
      ui.check.disabled = !!checking || !!switchingV;
      ui.check.classList.toggle('kmh-kn-spin', !!checking);

      if (!ts && !ui.key) { ui.key = buildKeyCard(); pop.insertBefore(ui.key.card, ui.list); }
      else if (ts && ui.key) { ui.key.card.remove(); ui.key = null; }
      if (ui.key) {
        const label = saving ? 'Saving\u2026' : 'Save';
        if (ui.key.save.textContent !== label) ui.key.save.textContent = label;
        if (ui.key.save.disabled !== !!saving) ui.key.save.disabled = !!saving;
      }

      if (!autoPending) {
        const want = L.auto_apply ? 'true' : 'false';
        if (ui.autoSwitch.getAttribute('aria-checked') !== want) ui.autoSwitch.setAttribute('aria-checked', want);
      }

      if (err || L.error || L.newer) {
        if (upToDate) { upToDate = false; statusFading = false; clearStatusTimers(); }
      }
      syncStatus();
      renderFootKey();
      pop.classList.toggle('kmh-kn-busy', !!switchingV);
      syncList();
      placePop();
    }

    function openConfirm(v, mode) {
      if (switchingV || actBusy[v]) return;
      const r = rowMap.get(v);
      if (!r) return;
      if (confirmV && confirmV !== v) closeConfirm();
      confirmV = v;
      if (mode === 'remove') {
        r.confInner.replaceChildren(h('div', { class: 'kmh-kn-confbody' },
          h('div', { class: 'kmh-kn-conftext' }, 'Delete ' + v + ' from this PC? You can download it again later.'),
          h('div', { class: 'kmh-kn-confbtns' },
            h('button', { type: 'button', class: 'kmh-kn-ghost', onclick: closeConfirm }, 'Cancel'),
            h('button', { type: 'button', class: 'kmh-kn-primary', onclick: () => onRemove(v) }, 'Delete'))));
      } else {
        const L = listing || {};
        const info = metaFor(v);
        const onDisk = (L.installed || []).includes(v);
        const noSwitcher = !!info && info.has_switcher === false;
        const size = fmtSize(info && info.size);
        const text = onDisk
          ? 'Kopuz keeps playing. Mods reload in a second.'
          : 'Downloads' + (size ? ' ' + size : '') + ', then switches. Kopuz keeps playing.';
        r.confInner.replaceChildren(h('div', { class: 'kmh-kn-confbody' },
          h('div', { class: 'kmh-kn-conftext' }, text),
          noSwitcher ? h('div', { class: 'kmh-kn-confwarn' }, 'This version has no version menu. Come back with Start menu \u203A KYopuz previous version.') : null,
          h('div', { class: 'kmh-kn-confbtns' },
            h('button', { type: 'button', class: 'kmh-kn-ghost', onclick: closeConfirm }, 'Cancel'),
            h('button', { type: 'button', class: 'kmh-kn-primary', onclick: () => onSwitch(v) }, 'Switch'))));
      }
      r.conf.classList.add('kmh-kn-confopen');
      // Bring the whole confirm into view once it has grown (rows near the bottom of the
      // list). It grows over 200 ms and the card is height-capped, so measuring before the
      // grid has expanded can leave the buttons below the visible part of the list.
      const reveal = () => {
        if (confirmV === v && r.conf.isConnected) r.conf.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      };
      r.conf.addEventListener('transitionend', reveal, { once: true });
      nativeSetTimeout(reveal, 260);
    }

    function closeConfirm() {
      const v = confirmV;
      confirmV = null;
      const r = v && rowMap.get(v);
      if (!r) return;
      r.conf.classList.remove('kmh-kn-confopen');
      const inner = r.confInner;
      later(() => inner.replaceChildren(), 220);
    }

    function buildPop() {
      const check = h('button', { type: 'button', class: 'kmh-kn-check', 'aria-label': 'Check for new versions', title: 'Check for new versions' }, icon(ICON_REFRESH, '0 0 24 24'));
      check.addEventListener('click', onCheck);
      const cur = h('span', { class: 'kmh-kn-cur' });
      const status = h('div', { class: 'kmh-kn-status', hidden: true });
      const list = h('div', { class: 'kmh-kn-list' });
      list.addEventListener('click', onListClick);
      const more = h('button', { type: 'button', class: 'kmh-kn-more', hidden: true });
      more.addEventListener('click', () => { revealed = true; animatePending = true; syncPop(); });
      list.append(more); // always the list's last child, so positional inserts have a ref even when empty
      const autoSwitch = h('button', { type: 'button', class: 'kmh-kn-switch', role: 'switch', 'aria-checked': 'false', 'aria-label': 'Update automatically' });
      autoSwitch.addEventListener('click', onAuto);
      const footkey = h('div', { class: 'kmh-kn-footkey', hidden: true });
      const whatsnew = h('button', { type: 'button', class: 'kmh-kn-whatsnew' },
        h('i', { class: 'fa-solid fa-file-lines' }), "What's new");
      whatsnew.addEventListener('click', () => { closePop(); notes.open((listing && listing.current) || ''); });
      const el = h('div', { class: 'kmh-kn-pop', role: 'dialog' },
        h('div', { class: 'kmh-kn-head' },
          h('span', { class: 'kmh-kn-title' }, 'KYopuz'),
          h('div', { class: 'kmh-kn-headright' }, cur, check)),
        status, list,
        h('div', { class: 'kmh-kn-foot' },
          whatsnew,
          h('div', { class: 'kmh-kn-footrow' }, h('span', { class: 'kmh-kn-footlabel' }, 'Update automatically'), autoSwitch),
          footkey));
      ui = { el, cur, check, status, list, more, autoSwitch, footkey, whatsnew, key: null, footKeyMode: null };
      return el;
    }

    function openPop() {
      if (open || dead || !row || !row.isConnected) return;
      if (closeTimer != null) { nativeClearTimeout(closeTimer); closeTimer = null; }
      if (closing) { closing.remove(); closing = null; }
      if (pop) { pop.remove(); pop = null; ui = null; rowMap.clear(); }
      open = true; confirmV = null; revealed = false; forgetAsk = false;
      upToDate = false; statusFading = false; animatePending = true;
      pop = buildPop();
      doc.body.appendChild(pop);
      paint();
      syncPop();
      const el = pop;
      nativeRaf(() => { if (pop === el && open) el.classList.add('kmh-kn-popopen'); });
      window.addEventListener('keydown', onKey, true);
      doc.addEventListener('pointerdown', onDocDown, true);
      // Follow the row while the window is resized or the sidebar scrolls.
      window.addEventListener('resize', onRePlace);
      scrollHost = row.closest(selectors.sidebar);
      if (scrollHost) scrollHost.addEventListener('scroll', onRePlace, { passive: true, capture: true });
      refresh(true);
    }

    // One rAF per burst of resize/scroll events.
    function onRePlace() {
      if (rePlaceQueued || dead) return;
      rePlaceQueued = true;
      nativeRaf(() => { rePlaceQueued = false; if (!dead && open) placePop(); });
    }
    function detachPlace() {
      window.removeEventListener('resize', onRePlace);
      if (scrollHost) { scrollHost.removeEventListener('scroll', onRePlace, { capture: true }); scrollHost = null; }
    }

    function closePop() {
      if (!open) return;
      open = false;
      window.removeEventListener('keydown', onKey, true);
      doc.removeEventListener('pointerdown', onDocDown, true);
      detachPlace();
      confirmV = null;
      revealed = false; forgetAsk = false; upToDate = false; statusFading = false;
      clearTimers();
      if (row) row.classList.remove('kmh-kn-open');
      if (pop) {
        const el = pop;
        pop = null; ui = null; rowMap.clear();
        el.classList.remove('kmh-kn-popopen');
        el.classList.add('kmh-kn-popclose');
        closing = el;
        closeTimer = nativeSetTimeout(() => {
          closeTimer = null; el.remove();
          if (closing === el) closing = null;
        }, 130);
      }
    }

    const toggle = () => (open ? closePop() : openPop());
    const onKey = (e) => {
      if (!open) return;
      if (e.key !== 'Escape' && e.key !== 'Esc') return;
      e.stopPropagation();
      if (confirmV) { closeConfirm(); return; }
      closePop();
    };
    const onDocDown = (e) => {
      if (!open) return;
      if (pop && pop.contains(e.target)) return;
      if (row && row.contains(e.target)) return;
      closePop();
    };

    function schedule() { if (queued || dead) return; queued = true; nativeRaf(() => { queued = false; reconcile(); }); }

    ready(() => {
      if (dead) return;
      reconcile();
      refresh();
      poll = nativeSetInterval(() => { if (!doc.hidden) refresh(); }, POLL_MS);
      mo = new MutationObserver((records) => {
        for (const m of records) {
          const t = m.target;
          // Ignore our own row and popover, or the observer would loop on its own writes.
          if (t && t.nodeType === 1 && t.closest && t.closest('.kmh-kn,.kmh-kn-pop')) continue;
          schedule();
          break;
        }
      });
      mo.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    });

    return {
      destroy() {
        dead = true;
        if (mo) { mo.disconnect(); mo = null; }
        if (poll != null) { nativeClearInterval(poll); poll = null; }
        notes.destroy();
        window.removeEventListener('keydown', onKey, true);
        doc.removeEventListener('pointerdown', onDocDown, true);
        detachPlace();
        clearStatusTimers();
        clearTimers();
        if (closeTimer != null) { nativeClearTimeout(closeTimer); closeTimer = null; }
        if (closing) { closing.remove(); closing = null; }
        if (pop) { pop.remove(); pop = null; }
        ui = null; rowMap.clear(); open = false;
        if (row) { row.remove(); row = null; }
        labelEl = null; verEl = null; dotEl = null;
        listing = null; err = ''; confirmV = null; switchingV = null;
      },
    };
  })();

  // Shared look for SDK-provided UI (panels, toasts); plugins may override.
  const baseCss = h('style', { 'data-kmh-base': '' });
  baseCss.textContent = `
    .kmh-toast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:2147483000;background:rgba(20,20,24,.94);color:#fff;
      padding:8px 14px;border-radius:10px;font:500 13px/1.3 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35);pointer-events:none}
    .kmh-panel{position:fixed;right:16px;top:56px;max-height:calc(100vh - 140px);overflow:auto;z-index:2147482000;background:rgba(24,24,28,.97);color:#eee;
      border:1px solid rgba(255,255,255,.08);border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.45);font:13px/1.4 system-ui,sans-serif}
    .kmh-panel-head{display:flex;justify-content:space-between;align-items:center;padding:10px 12px;font-weight:600;border-bottom:1px solid rgba(255,255,255,.08)}
    .kmh-panel-close{background:none;border:0;color:inherit;font-size:18px;cursor:pointer;line-height:1}
    .kmh-panel-body{padding:10px 12px}
    .kmh-settings-badge{margin-left:.45rem;padding:1px 5px;border-radius:5px;background:rgba(255,255,255,.08);color:rgba(255,255,255,.45);
      font-size:9px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;vertical-align:middle}
    .kmh-settings-body-hidden{display:none}
    .kmh-mgr-row{display:flex;flex-direction:column;gap:8px;padding:12px 20px}
    .kmh-mgr-kopuz{padding:12px 20px}
    .kmh-mgr-ver{margin-left:.5rem;font:400 11px ui-monospace,Consolas,monospace;color:rgba(255,255,255,.4)}
    .kmh-mgr-id{margin-left:.5rem;font:400 11px ui-monospace,Consolas,monospace;color:rgba(255,255,255,.4)}
    .kmh-mgr-actions,.kmh-mgr-confirm{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
    .kmh-mgr-btn{padding:4px 10px;border-radius:8px;border:0;cursor:pointer;background:rgba(255,255,255,.07);color:rgba(255,255,255,.85);font:600 12px system-ui,sans-serif}
    .kmh-mgr-btn:hover{background:rgba(255,255,255,.14)}
    .kmh-mgr-empty,.kmh-mgr-note{margin:0;padding:10px 20px;font:12px system-ui,sans-serif;color:rgba(255,255,255,.55)}
    .kmh-mgr-footer{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;padding:12px 20px}
    .kmh-mgr-install{display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex:1}
    .kmh-mgr-input{flex:1;min-width:220px;padding:6px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.06);color:#fff;font:12px ui-monospace,Consolas,monospace}
    .kmh-mgr-check{display:flex;gap:4px;align-items:center;font:12px system-ui,sans-serif;color:rgba(255,255,255,.6)}
    .kmh-kn [hidden],.kmh-kn-pop [hidden]{display:none!important}
    .kmh-kn{--kn-fg:var(--color-white,#fff);--kn-surface:var(--color-neutral-900,#171717);--kn-accent:#3b82f6;--kn-warn:#d8a23a;
      --kn-bad:#e5534b;--kn-ease:cubic-bezier(.2,.8,.2,1);
      display:inline-flex;align-items:center;height:26px;box-sizing:border-box;cursor:pointer;user-select:none;border-radius:7px;padding:0 10px;
      outline:none;font-family:inherit;color:color-mix(in oklab,var(--kn-fg) 55%,transparent);
      transition:background-color 150ms var(--kn-ease),color 150ms var(--kn-ease)}
    .kmh-kn-vaxry{--kn-fg:var(--vaxry-sidebar-fg,#fff);margin:0 4px}
    .kmh-kn:hover,.kmh-kn:focus-visible,.kmh-kn-open{background:color-mix(in oklab,var(--kn-fg) 5%,transparent)}
    .kmh-kn-label{font-size:11px;font-weight:600;color:color-mix(in oklab,var(--kn-fg) 55%,transparent);transition:color 150ms var(--kn-ease)}
    .kmh-kn:hover .kmh-kn-label,.kmh-kn:focus-visible .kmh-kn-label,.kmh-kn-open .kmh-kn-label{color:color-mix(in oklab,var(--kn-fg) 85%,transparent)}
    .kmh-kn-ver{margin-left:6px;font-size:11px;font-weight:400;font-variant-numeric:tabular-nums;white-space:nowrap;
      color:color-mix(in oklab,var(--kn-fg) 35%,transparent);transition:color 150ms var(--kn-ease)}
    .kmh-kn:hover .kmh-kn-ver,.kmh-kn:focus-visible .kmh-kn-ver,.kmh-kn-open .kmh-kn-ver{color:color-mix(in oklab,var(--kn-fg) 60%,transparent)}
    .kmh-kn-dot{width:6px;height:6px;border-radius:50%;background:var(--kn-accent);margin-left:6px;flex:none;animation:kmhKnPulse 2.2s ease-out infinite}
    .kmh-kn-chev{margin-left:6px;font-size:10px;line-height:1;color:color-mix(in oklab,var(--kn-fg) 35%,transparent);
      opacity:0;transform:translateX(-3px);transition:opacity 150ms var(--kn-ease),transform 150ms var(--kn-ease)}
    .kmh-kn:hover .kmh-kn-chev,.kmh-kn:focus-visible .kmh-kn-chev,.kmh-kn-open .kmh-kn-chev{opacity:1;transform:translateX(0)}
    .kmh-kn-collapsed .kmh-kn-ver,.kmh-kn-collapsed .kmh-kn-chev{display:none}
    @keyframes kmhKnPulse{from{box-shadow:0 0 0 0 rgba(59,130,246,.55)}to{box-shadow:0 0 0 6px rgba(59,130,246,0)}}
    .kmh-kn-pop{--kn-fg:var(--color-white,#fff);--kn-surface:var(--color-neutral-900,#171717);--kn-accent:#3b82f6;--kn-warn:#d8a23a;
      --kn-bad:#e5534b;--kn-ease:cubic-bezier(.2,.8,.2,1);
      position:fixed;box-sizing:border-box;display:flex;flex-direction:column;background:var(--kn-surface);color:var(--kn-fg);
      border:1px solid color-mix(in oklab,var(--kn-fg) 11%,transparent);border-radius:10px;overflow:hidden;z-index:2147483000;
      box-shadow:0 12px 30px -18px rgba(0,0,0,.55),0 24px 60px -24px rgba(0,0,0,.6);font-family:inherit;
      opacity:0;transform:translateY(-4px);transform-origin:top center;
      transition:opacity 180ms var(--kn-ease),transform 180ms var(--kn-ease)}
    /* The card is capped from JS; only the list gives way so the head and foot stay put. */
    .kmh-kn-pop>:not(.kmh-kn-list){flex:none}
    .kmh-kn-pop.kmh-kn-up{transform:translateY(4px);transform-origin:bottom center}
    .kmh-kn-pop.kmh-kn-popopen{opacity:1;transform:none}
    .kmh-kn-pop.kmh-kn-popclose{opacity:0;transform:translateY(-4px);transition-duration:120ms}
    .kmh-kn-pop.kmh-kn-up.kmh-kn-popclose{transform:translateY(4px)}
    .kmh-kn-head{display:flex;align-items:center;justify-content:space-between;padding:10px 12px 8px;
      border-bottom:1px solid color-mix(in oklab,var(--kn-fg) 9%,transparent)}
    .kmh-kn-title{font-size:12px;font-weight:600;color:color-mix(in oklab,var(--kn-fg) 70%,transparent)}
    .kmh-kn-headright{display:flex;align-items:center;gap:6px}
    .kmh-kn-cur{font-size:12px;font-variant-numeric:tabular-nums;color:color-mix(in oklab,var(--kn-fg) 38%,transparent)}
    .kmh-kn-check{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:50%;
      background:transparent;color:color-mix(in oklab,var(--kn-fg) 45%,transparent);cursor:pointer;
      transition:color 120ms var(--kn-ease),background-color 120ms var(--kn-ease)}
    .kmh-kn-check:hover:not(:disabled){color:color-mix(in oklab,var(--kn-fg) 90%,transparent);background:color-mix(in oklab,var(--kn-fg) 7%,transparent)}
    .kmh-kn-check:disabled{cursor:default}
    .kmh-kn-check svg{width:13px;height:13px;fill:none;stroke:currentColor}
    .kmh-kn-check.kmh-kn-spin svg{animation:kmhKnSpin 700ms linear infinite}
    @keyframes kmhKnSpin{to{transform:rotate(360deg)}}
    .kmh-kn-status{padding:8px 12px 0;font-size:11px;line-height:1.35}
    .kmh-kn-status-err{color:color-mix(in oklab,var(--kn-bad) 90%,transparent);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;
      overflow:hidden;overflow-wrap:anywhere}
    .kmh-kn-status-new{color:var(--kn-accent)}
    .kmh-kn-status-ok{color:color-mix(in oklab,var(--kn-fg) 45%,transparent);transition:opacity 200ms var(--kn-ease)}
    .kmh-kn-status-ok.kmh-kn-fade{opacity:0}
    .kmh-kn-keycard{padding:10px 12px;border-bottom:1px solid color-mix(in oklab,var(--kn-fg) 9%,transparent)}
    .kmh-kn-keytitle{font-size:12.5px;font-weight:500;color:color-mix(in oklab,var(--kn-fg) 85%,transparent)}
    .kmh-kn-keyrow{display:flex;gap:6px;align-items:center;margin-top:8px}
    .kmh-kn-keyinput{flex:1;min-width:0;height:30px;box-sizing:border-box;padding:0 10px;border-radius:7px;outline:none;
      border:1px solid color-mix(in oklab,var(--kn-fg) 11%,transparent);background:color-mix(in oklab,var(--kn-fg) 4%,transparent);
      color:var(--kn-fg);font-family:inherit;font-size:12px;transition:border-color 150ms var(--kn-ease),box-shadow 150ms var(--kn-ease)}
    .kmh-kn-keyinput:focus{border-color:color-mix(in oklab,var(--kn-accent) 60%,transparent);
      box-shadow:0 0 0 3px color-mix(in oklab,var(--kn-accent) 18%,transparent)}
    .kmh-kn-keyinput::placeholder{color:color-mix(in oklab,var(--kn-fg) 35%,transparent)}
    .kmh-kn-keyhint{margin-top:6px;font-size:11px;color:color-mix(in oklab,var(--kn-fg) 40%,transparent)}
    .kmh-kn-primary{height:30px;padding:0 12px;border:0;border-radius:7px;background:var(--kn-accent);color:#fff;font-family:inherit;
      font-size:12px;font-weight:600;cursor:pointer;transition:filter 120ms var(--kn-ease)}
    .kmh-kn-primary:hover:not(:disabled){filter:brightness(1.1)}
    .kmh-kn-primary:disabled{opacity:.6;cursor:default}
    .kmh-kn-list{flex:1 1 auto;min-height:0;padding:5px;max-height:280px;overflow:auto;scrollbar-width:thin;
      scrollbar-color:color-mix(in oklab,var(--kn-fg) 15%,transparent) transparent}
    .kmh-kn-item{position:relative}
    .kmh-kn-vrow{position:relative;display:flex;align-items:center;gap:10px;padding:8px 9px;border-radius:7px;outline:none;cursor:pointer;
      transition:background-color 120ms var(--kn-ease)}
    .kmh-kn-vrow:hover,.kmh-kn-vrow:focus-visible{background:color-mix(in oklab,var(--kn-fg) 7%,transparent)}
    .kmh-kn-lead{display:flex;align-items:center;justify-content:center;width:14px;flex:none}
    .kmh-kn-checkmark{font-size:11px;line-height:1;color:var(--kn-accent)}
    .kmh-kn-diskdot{width:6px;height:6px;border-radius:50%;background:color-mix(in oklab,var(--kn-fg) 45%,transparent)}
    .kmh-kn-geticon{width:12px;height:12px;fill:none;stroke:currentColor;color:color-mix(in oklab,var(--kn-fg) 30%,transparent)}
    .kmh-kn-vtext{flex:1;min-width:0}
    .kmh-kn-vname{font-size:13.5px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
      color:color-mix(in oklab,var(--kn-fg) 85%,transparent)}
    .kmh-kn-iscur .kmh-kn-vname{font-weight:600;color:var(--kn-fg)}
    .kmh-kn-vsub{margin-top:2px;font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
      color:color-mix(in oklab,var(--kn-fg) 45%,transparent)}
    .kmh-kn-vright{display:flex;align-items:center;flex:none}
    .kmh-kn-running{font-size:11px;font-weight:500;color:var(--kn-accent)}
    .kmh-kn-pill{position:absolute;right:9px;top:50%;margin-top:-12px;height:24px;padding:0 10px;border:0;border-radius:6px;font-family:inherit;font-size:12px;font-weight:600;cursor:pointer;
      background:color-mix(in oklab,var(--kn-fg) 12%,var(--kn-surface));box-shadow:-10px 0 10px -4px var(--kn-surface);color:color-mix(in oklab,var(--kn-fg) 90%,transparent);
      opacity:0;transform:translateX(4px);pointer-events:none;
      transition:opacity 150ms var(--kn-ease),transform 150ms var(--kn-ease),background-color 120ms var(--kn-ease),color 120ms var(--kn-ease)}
    .kmh-kn-vrow:hover .kmh-kn-pill,.kmh-kn-vrow:focus-within .kmh-kn-pill{opacity:1;transform:translateX(0);pointer-events:auto}
    .kmh-kn-pill:hover{background:var(--kn-accent);color:#fff}
    /* Row actions: an overlay chip left of the pill slot, so nothing shifts when it shows. */
    .kmh-kn-acts{position:absolute;right:76px;top:5px;bottom:5px;display:flex;align-items:center;gap:2px;padding:0 4px;
      box-sizing:border-box;border-radius:6px;flex:none;background:color-mix(in oklab,var(--kn-fg) 7%,var(--kn-surface));
      opacity:0;pointer-events:none;transition:opacity 150ms var(--kn-ease)}
    .kmh-kn-item:hover .kmh-kn-acts,.kmh-kn-item:focus-within .kmh-kn-acts{opacity:1;pointer-events:auto}
    .kmh-kn-act{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:5px;
      background:transparent;color:color-mix(in oklab,var(--kn-fg) 55%,transparent);font-size:11px;line-height:1;cursor:pointer;outline:none;
      transition:background-color 120ms var(--kn-ease),color 120ms var(--kn-ease)}
    .kmh-kn-act:hover{background:color-mix(in oklab,var(--kn-fg) 10%,transparent);color:color-mix(in oklab,var(--kn-fg) 95%,transparent)}
    .kmh-kn-act[data-act="remove"]:hover{background:color-mix(in oklab,var(--kn-bad) 16%,transparent);color:var(--kn-bad)}
    .kmh-kn-act[aria-disabled="true"]{opacity:.4;cursor:default}
    .kmh-kn-act[aria-disabled="true"]:hover{background:transparent;color:color-mix(in oklab,var(--kn-fg) 55%,transparent)}
    @media (hover:none){.kmh-kn-acts{opacity:1;pointer-events:auto}}
    .kmh-kn-bar{position:absolute;left:9px;right:9px;bottom:0;height:2px;border-radius:2px;
      background:linear-gradient(90deg,transparent,var(--kn-accent),transparent);background-size:40% 100%;background-repeat:no-repeat;
      animation:kmhKnBar 1.1s linear infinite}
    @keyframes kmhKnBar{from{background-position:-40% 0}to{background-position:140% 0}}
    .kmh-kn-pop.kmh-kn-busy .kmh-kn-item:not(.kmh-kn-switching) .kmh-kn-vrow{opacity:.45;pointer-events:none}
    .kmh-kn-conf{display:grid;grid-template-rows:0fr;opacity:0;transition:grid-template-rows 200ms var(--kn-ease),opacity 200ms var(--kn-ease)}
    .kmh-kn-conf.kmh-kn-confopen{grid-template-rows:1fr;opacity:1}
    .kmh-kn-confinner{min-height:0;overflow:hidden}
    .kmh-kn-confbody{padding:2px 9px 8px 33px}
    .kmh-kn-conftext{font-size:11.5px;line-height:1.4;color:color-mix(in oklab,var(--kn-fg) 65%,transparent)}
    .kmh-kn-confwarn{margin-top:2px;font-size:11px;line-height:1.35;color:var(--kn-warn)}
    .kmh-kn-confbtns{display:flex;justify-content:flex-end;gap:6px;margin-top:8px}
    .kmh-kn-ghost{height:24px;padding:0 10px;border:0;border-radius:6px;background:transparent;font-family:inherit;font-size:12px;font-weight:600;
      color:color-mix(in oklab,var(--kn-fg) 70%,transparent);cursor:pointer}
    .kmh-kn-ghost:hover{background:color-mix(in oklab,var(--kn-fg) 7%,transparent)}
    .kmh-kn-more{display:block;width:100%;padding:6px 9px;border:0;border-radius:7px;background:transparent;text-align:left;
      font-family:inherit;font-size:12px;color:color-mix(in oklab,var(--kn-fg) 45%,transparent);cursor:pointer}
    .kmh-kn-more:hover{color:color-mix(in oklab,var(--kn-fg) 90%,transparent)}
    .kmh-kn-anim{animation:kmhKnRow 160ms var(--kn-ease) both;animation-delay:calc(var(--kn-i,0) * 20ms)}
    @keyframes kmhKnRow{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
    .kmh-kn-foot{padding:8px 12px 10px;border-top:1px solid color-mix(in oklab,var(--kn-fg) 9%,transparent)}
    .kmh-kn-footrow{display:flex;align-items:center;justify-content:space-between}
    .kmh-kn-footlabel{font-size:12.5px;color:color-mix(in oklab,var(--kn-fg) 70%,transparent)}
    .kmh-kn-switch{position:relative;width:28px;height:16px;padding:0;border:0;border-radius:999px;
      background:color-mix(in oklab,var(--kn-fg) 15%,transparent);cursor:pointer;transition:background-color 180ms var(--kn-ease)}
    .kmh-kn-switch[aria-checked="true"]{background:var(--kn-accent)}
    .kmh-kn-switch::after{content:'';position:absolute;left:2px;top:2px;width:12px;height:12px;border-radius:50%;background:#fff;
      box-shadow:0 1px 2px rgba(0,0,0,.35);transition:transform 180ms var(--kn-ease)}
    .kmh-kn-switch[aria-checked="true"]::after{transform:translateX(12px)}
    .kmh-kn-footkey{display:flex;align-items:center;margin-top:6px;font-size:11px;color:color-mix(in oklab,var(--kn-fg) 38%,transparent)}
    .kmh-kn-forget{margin-left:.4em;border:0;background:transparent;padding:0;font-family:inherit;font-size:11px;
      color:color-mix(in oklab,var(--kn-fg) 55%,transparent);cursor:pointer}
    .kmh-kn-forget:hover{color:var(--kn-bad)}
    /* One line into the notes page, first in the footer. */
    .kmh-kn-whatsnew{display:flex;align-items:center;gap:7px;width:100%;box-sizing:border-box;margin:0 0 8px;padding:6px 7px;
      border:0;border-radius:7px;background:transparent;text-align:left;font-family:inherit;font-size:12.5px;cursor:pointer;
      color:color-mix(in oklab,var(--kn-fg) 70%,transparent);transition:background-color 120ms var(--kn-ease),color 120ms var(--kn-ease)}
    .kmh-kn-whatsnew:hover,.kmh-kn-whatsnew:focus-visible{background:color-mix(in oklab,var(--kn-fg) 7%,transparent);
      color:color-mix(in oklab,var(--kn-fg) 92%,transparent)}
    .kmh-kn-whatsnew i{font-size:12px;color:color-mix(in oklab,var(--kn-fg) 45%,transparent)}
    /* Release notes page: covers Kopuz's main area, list of versions on the left. */
    .kmh-kn-notes{--kn-fg:var(--color-white,#fff);--kn-surface:var(--color-neutral-900,#171717);--kn-accent:#3b82f6;--kn-warn:#d8a23a;
      --kn-bad:#e5534b;--kn-ease:cubic-bezier(.2,.8,.2,1);
      position:fixed;box-sizing:border-box;z-index:2147483001;display:flex;flex-direction:column;overflow:hidden;
      background:var(--kn-surface);color:var(--kn-fg);border:1px solid rgba(255,255,255,.08);border-radius:12px;
      font-family:inherit;opacity:0;transform:scale(.985);
      transition:opacity 180ms var(--kn-ease),transform 180ms var(--kn-ease)}
    .kmh-kn-notes.kmh-kn-notesopen{opacity:1;transform:none}
    .kmh-kn-notes.kmh-kn-notesclose{opacity:0;transform:scale(.985);transition-duration:130ms}
    .kmh-kn-noteshead{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none;padding:13px 16px;
      border-bottom:1px solid rgba(255,255,255,.08)}
    .kmh-kn-notestitle{font-size:14px;font-weight:600}
    .kmh-kn-notesclose{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;
      border-radius:7px;background:transparent;color:color-mix(in oklab,var(--kn-fg) 55%,transparent);cursor:pointer;font-size:13px;
      transition:color 120ms var(--kn-ease),background-color 120ms var(--kn-ease)}
    .kmh-kn-notesclose:hover{color:var(--kn-fg);background:color-mix(in oklab,var(--kn-fg) 8%,transparent)}
    .kmh-kn-notesbody{display:flex;flex:1 1 auto;min-height:0}
    .kmh-kn-noteslist{flex:none;width:210px;box-sizing:border-box;overflow:auto;padding:8px;display:flex;flex-direction:column;
      gap:2px;border-right:1px solid rgba(255,255,255,.08);scrollbar-width:thin;
      scrollbar-color:color-mix(in oklab,var(--kn-fg) 15%,transparent) transparent}
    .kmh-kn-notesv{display:block;width:100%;box-sizing:border-box;padding:7px 9px;border:0;border-radius:7px;background:transparent;
      text-align:left;font-family:inherit;color:inherit;cursor:pointer;outline:none;transition:background-color 120ms var(--kn-ease)}
    .kmh-kn-notesv:hover,.kmh-kn-notesv:focus-visible{background:color-mix(in oklab,var(--kn-fg) 7%,transparent)}
    .kmh-kn-notesv[aria-current="true"]{background:color-mix(in oklab,var(--kn-fg) 10%,transparent)}
    .kmh-kn-notesvtop{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:500;font-variant-numeric:tabular-nums;
      color:color-mix(in oklab,var(--kn-fg) 85%,transparent)}
    .kmh-kn-notesmark{font-size:11px;line-height:1;color:var(--kn-accent)}
    .kmh-kn-notesvsub{margin-top:2px;font-size:11px;font-variant-numeric:tabular-nums;
      color:color-mix(in oklab,var(--kn-fg) 45%,transparent)}
    .kmh-kn-notesdoc{flex:1 1 auto;min-width:0;overflow:auto;padding:0 24px 24px;scrollbar-width:thin;
      scrollbar-color:color-mix(in oklab,var(--kn-fg) 15%,transparent) transparent}
    .kmh-kn-notesdocinner{max-width:680px}
    .kmh-kn-notesdochead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin:20px 0 4px}
    .kmh-kn-notesver{font-size:16px;font-weight:600;font-variant-numeric:tabular-nums}
    .kmh-kn-notesdate{font-size:12px;font-variant-numeric:tabular-nums;color:color-mix(in oklab,var(--kn-fg) 45%,transparent)}
    .kmh-kn-notesempty{margin:0;padding:22px 16px;font-size:13px;line-height:1.55;color:color-mix(in oklab,var(--kn-fg) 70%,transparent)}
    /* Rendered release body. */
    .kmh-kn-notesmd h3{font-size:14px;font-weight:600;margin:18px 0 6px}
    .kmh-kn-notesmd h3.kmh-kn-sec-new::before,.kmh-kn-notesmd h3.kmh-kn-sec-fixed::before,
    .kmh-kn-notesmd h3.kmh-kn-sec-changed::before,.kmh-kn-notesmd h3.kmh-kn-sec-planned::before{
      content:'';display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:7px;vertical-align:middle}
    .kmh-kn-sec-new::before{background:var(--kn-accent)}
    .kmh-kn-sec-fixed::before{background:#3fb950}
    .kmh-kn-sec-changed::before{background:var(--kn-warn)}
    .kmh-kn-sec-planned::before{background:rgba(255,255,255,.45)}
    .kmh-kn-notesmd p,.kmh-kn-notesmd li{font-size:13px;line-height:1.55;opacity:.9}
    .kmh-kn-notesmd p{margin:0 0 8px}
    .kmh-kn-notesmd ul{margin:0 0 8px;padding-left:18px;list-style:disc}
    .kmh-kn-notesmd li{margin:0 0 6px}
    .kmh-kn-notesmd li:last-child{margin-bottom:0}
    .kmh-kn-notesmd li em:last-child{opacity:.55}
    .kmh-kn-notesmd strong{font-weight:600;color:var(--kn-fg)}
    .kmh-kn-notesmd code{padding:1px 4px;border-radius:4px;font-family:ui-monospace,Consolas,monospace;font-size:.94em;
      background:color-mix(in oklab,var(--kn-fg) 9%,transparent)}
    @media (prefers-reduced-motion: reduce){
      .kmh-kn-pop,.kmh-kn-pop.kmh-kn-up{transform:none;transition:opacity 100ms linear}
      .kmh-kn-pop.kmh-kn-popclose,.kmh-kn-pop.kmh-kn-up.kmh-kn-popclose{transform:none;transition:opacity 100ms linear}
      .kmh-kn-dot{animation:none}
      .kmh-kn-check.kmh-kn-spin svg{animation:none}
      .kmh-kn-bar{animation:none;background:var(--kn-accent)}
      .kmh-kn-chev,.kmh-kn-pill{transform:none}
      .kmh-kn-switch::after{transition:none}
      .kmh-kn-conf{transition:opacity 100ms linear}
      .kmh-kn-anim{animation:kmhKnRowFade 100ms linear both}
      .kmh-kn-notes{transform:none;transition:none}
      .kmh-kn-notes.kmh-kn-notesclose{transform:none;transition:none}
    }
    @keyframes kmhKnRowFade{from{opacity:0}to{opacity:1}}`;
  ready(() => doc.head.appendChild(baseCss));

  window.__kmh = Object.freeze({
    version: VERSION,
    load,
    unload,
    unloadAll() { for (const id of [...plugins.keys()]) unload(id); },
    // Full teardown: plugins, base styles, and the runtime itself.
    destroy() { this.unloadAll(); settingsUi.destroy(); knSwitch.destroy(); zoom.reset(); text.reset(); window.removeEventListener('keydown', onStudioKey, true); window.removeEventListener('error', onWinError); window.removeEventListener('unhandledrejection', onWinRejection); baseCss.remove(); delete window.__kmh; },
    // Host-only (permission-checked by kmh before it calls this).
    _zoom: (factor) => zoom.set(factor),
    _zoomFactor: () => zoom.factor,
    _text: (factor) => text.set(factor),
    list: () => [...plugins.values()].map((r) => ({ id: r.id, state: r.state, errors: r.errors.length })),
    status: (id) => { const r = plugins.get(id); return r ? { id, state: r.state, errors: r.errors.slice(-20), disposers: r.disposers.length } : null; },
    leftovers: (id) => doc.querySelectorAll(id ? `[data-kmh-plugin="${CSS.escape(id)}"]` : '[data-kmh-plugin]').length,
    _reply(id, ok, value) {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (ok) { p.resolve(value); return; }
      const e = new Error(value);
      e.stack = `Error: ${value}\n` + String(p.site.stack || '').split('\n').slice(1).join('\n');
      p.reject(e);
    },
    _event(name, payload) {
      for (const { id, fn } of [...(eventListeners.get(name) || [])]) {
        const rec = plugins.get(id);
        try { fn(payload); } catch (e) { if (rec) report(rec, 'error', [`event '${name}' handler failed:`, e]); }
      }
    },
    _settings(id, values) { plugins.get(id)?.onSettings?.(values); },
    // Host-only: the lyrics panel's chrome takes its bridge call here, once, before any
    // plugin is loaded. With a plugin loaded it answers null, so plugin code (which only
    // runs after `plugins.set`) cannot obtain the function; the token stays in this
    // closure either way.
    _panelBind() { return plugins.size === 0 ? takePanel() : null; },
    // Host-only: `token` is the UI token from this closure, so plugins cannot call these.
    _studioOpen(token, factory, cm, opts) {
      if (token !== studioToken) return;
      if (factory) studioApp = factory(studioCall, cm, h);
      studioApp?.open(opts || {});
    },
    _studioLog(token, line) { if (token === studioToken) studioApp?.log(line); },
    _managerRefresh() { manager.refresh(); },
    // API object for host tooling (kmh test). Useless without a host-issued token.
    _client(id, token) {
      const rec = { id, name: id, version: '0', token, settings: {}, disposers: [], errors: [], state: 'client' };
      return Object.freeze({ ...makeApi(rec), host: (method, params) => call(rec, method, params) });
    },
  });

  // The lyrics panel's chrome leaves this hook while the page parses (it loads before this
  // runtime is injected). Hand it the panel call now, before any plugin code exists, then
  // remove the hook. In every other page there is no hook and nothing happens.
  if (panelToken && typeof window.__kyPanelBind === 'function') {
    const first = takePanel();
    panelBound = true;
    try { window.__kyPanelBind(first); } catch (_) { /* the chrome reports its own errors */ }
    try { delete window.__kyPanelBind; } catch (_) { /* non-configurable: harmless */ }
  }
  // Attribute uncaught errors to the plugin whose code threw (via sourceURL).
  // Named so destroy() can remove them (a live version switch replaces this runtime).
  function onWinError(e) {
    const m = /kmh:\/\/([^/]+)\//.exec((e.error && e.error.stack) || e.filename || '');
    const rec = m && plugins.get(m[1]);
    if (rec) report(rec, 'error', ['uncaught:', e.error || e.message]);
  }
  function onWinRejection(e) {
    const m = /kmh:\/\/([^/]+)\//.exec((e.reason && e.reason.stack) || '');
    const rec = m && plugins.get(m[1]);
    if (rec) report(rec, 'error', ['unhandled rejection:', e.reason]);
  }
  window.addEventListener('error', onWinError);
  window.addEventListener('unhandledrejection', onWinRejection);
})();
