/** @param {import('kopuz').TestContext} t */
export default async function test(t) {
  // The data layer is reached only through the plugin's own closure: nothing global leaks.
  await t.check('data layer is not exposed as a global', async () => {
    t.assert(!('LP' in window), 'LP must not be a global');
    t.assert(!('__kmhLyricsDebug' in window), 'the debug hooks must not ship');
    t.assert(!('__kmhTranslateDebug' in window), 'the debug hooks must not ship');
  });

  // Network sources stay off in the playground: only the mock's own lyrics.
  await t.setSetting('sources', 'kopuz');
  await t.setSetting('translate', false);
  await t.setSetting('pronunciation', false);
  await t.setSetting('karaoke', 'word');
  await t.kopuz.player.pause();

  const viewLine = (text) => [...document.querySelectorAll('.lp-line')].find((el) => el.textContent.trim() === text);
  /** How much of one letter is lit, 0 to 100. */
  const litOf = (c) => (c.classList.contains('lp-lit') ? 100 : c.classList.contains('lp-now') ? 100 - Math.abs(parseFloat(c.querySelector('b').style.transform.slice(11))) : 0);
  /** How much of a word of the current line is lit, 0 to 100: its letters' average (NaN without letters). */
  const fill = (el) => {
    const cells = [...el.querySelectorAll('.lp-c')];
    return cells.reduce((sum, c) => sum + litOf(c), 0) / cells.length;
  };
  const rootEl = () => t.$('.lp-root');
  /** A pointermove over the view: inside the band beside the rail that shows the Controls, or away from it. */
  const movePointer = (root, nearEdge) => {
    const r = root.getBoundingClientRect();
    const rail = root.querySelector('.lp-rail');
    const rr = rail ? rail.getBoundingClientRect() : r;
    const x = nearEdge ? r.right - 40 : Math.max(r.left + 1, r.right - 200);
    const y = nearEdge ? (rr.top + rr.bottom) / 2 : r.top + 60;
    root.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: y }));
  };

  // Kopuz builds and destroys its lyrics places as its tabs open and close: a plain wrapper
  // (a flex column whose only child is the named scroll box) under #app-root. The tests add and
  // remove that wrapper, and the plugin's MutationObserver re-homes the view into whichever one
  // exists. The playground ships neither wrapper, so the tests own every one of them.
  const hosts = [];
  const addHost = async (place) => {
    const w = document.createElement('div');
    w.className = 'relative flex flex-col flex-1 min-h-0';
    const box = document.createElement('div');
    box.id = place === 'fullscreen' ? 'fullscreen-lyrics-content' : 'rightbar-lyrics-content';
    w.appendChild(box);
    hosts.push(w);
    document.querySelector('#app-root').appendChild(w);
    await t.waitFor('.lp-switch', 4000);
    return w;
  };
  const removeHost = async (w) => {
    const i = hosts.indexOf(w);
    if (i >= 0) hosts.splice(i, 1);
    w.remove();
    await t.sleep(80);
  };
  const clearHosts = async () => {
    while (hosts.length) hosts.pop().remove();
    await t.sleep(80);
  };
  /** Open the right panel's Lyrics tab for the next test: Lyrics+ mode, a panel wrapper, lines shown. */
  const openRightbar = async () => {
    await t.setSetting('panelMode', 'plus');
    if (!t.$('#rightbar-lyrics-content')) await addHost('rightbar');
    await t.waitFor('.lp-line', 4000);
  };

  // With no lyrics tab open, the view, the switch and the frame loop must all stay away.
  await t.check('no view and no loop until Kopuz\'s lyrics tab mounts', async () => {
    t.assert(!t.$('.lp-root'), 'the view must not exist before a lyrics tab opens');
    t.assert(!t.$('.lp-switch'), 'the switch must not exist before a lyrics tab opens');
    t.assert(!document.querySelector('[data-lp-loops]'), 'no rAF loop may run before a lyrics tab opens');
  });

  // a) Opening the right panel's Lyrics tab mounts the switch and the view under Kopuz's own
  //    wrapper; the mock lines render and seeking moves the active line.
  await t.check('Kopuz\'s Lyrics tab mounts the view and the switch; seeking moves the active line', async () => {
    const w = await addHost('rightbar');
    await t.waitFor('.lp-line', 4000);
    t.assert(w.querySelector('.lp-switch'), 'the switch must be mounted in Kopuz\'s lyrics place');
    t.assert(w.querySelector('.lp-root'), 'the view must be mounted in Kopuz\'s lyrics place');
    t.equal(rootEl().dataset.lpPlace, 'rightbar', 'the view must know it is in the right panel');
    t.equal(t.$('.lp-switch [data-mode="plus"]').getAttribute('aria-pressed'), 'true', 'Lyrics+ must start active');
    t.assert(viewLine('Simulated lyrics line one'), 'the mock line one must render');
    await t.kopuz.player.seek(16500);
    await t.sleep(400);
    const active = document.querySelector('.lp-line.lp-on');
    t.equal(active && active.textContent.trim(), 'Simulated lyrics line two', 'line two must be active at 16.5 s');
  });

  // b) Karaoke: at 9.5 s the "lyrics" chunk is half filled and "Simulated" is full.
  await t.check('karaoke: the chunk in progress is partly filled, finished chunks are full', async () => {
    await t.kopuz.player.seek(9500);
    await t.sleep(300);
    const units = [...viewLine('Simulated lyrics line one').querySelectorAll('.lp-u')];
    const simulated = units.find((el) => el.textContent === 'Simulated');
    const lyrics = units.find((el) => el.textContent === 'lyrics');
    t.assert(simulated && lyrics, 'the line must split into chunks');
    t.assert(fill(lyrics) > 0 && fill(lyrics) < 100, `"lyrics" fill must be between 0 and 100, got ${fill(lyrics)}`);
    t.equal(fill(simulated), 100, 'a finished chunk must be full');
  });

  // The letters are laid over the line's own text: each exactly on its letter, so nothing shifts when a
  // line starts or ends. They exist only while the line is sung (and for a moment after, to settle).
  await t.check('karaoke: one cell per letter, exactly over it, and only on the current line', async () => {
    await t.setSetting('motion', 'full');
    await t.setSetting('karaoke', 'letter');
    await t.kopuz.player.seek(9500);
    await t.sleep(700);
    const el = viewLine('Simulated lyrics line one');
    t.equal(el.textContent.trim(), 'Simulated lyrics line one', 'the letters must not double the line\'s text');
    const off = [];
    for (const u of el.querySelectorAll('.lp-u')) {
      const node = u.firstChild;
      const cells = [...u.querySelectorAll('.lp-c')];
      t.equal(cells.length, node.data.length, `"${node.data}" must have a cell per letter`);
      cells.forEach((c, i) => {
        const r = document.createRange();
        r.setStart(node, i);
        r.setEnd(node, i + 1);
        const a = r.getBoundingClientRect();
        const b = c.getBoundingClientRect();
        const dx = (b.left + b.width / 2) - (a.left + a.width / 2);
        if (Math.abs(dx) > 0.6) off.push(`${node.data}[${i}] ${dx.toFixed(2)}`);
      });
    }
    t.equal(off, [], 'every cell must lie on its own letter');
    const lyrics = [...el.querySelectorAll('.lp-u')].find((u) => u.firstChild.data === 'lyrics');
    const lit = [...lyrics.querySelectorAll('.lp-c')].map(litOf);
    t.assert(lit.every((v, i) => !i || v <= lit[i - 1]), `the letters must light up in order, got ${lit}`);
    t.assert(lit[0] > 50 && lit[lit.length - 1] < 50, `the first letter must be lit and the last not yet, got ${lit}`);
    // The next line takes over: this one keeps its letters only until they have settled.
    await t.kopuz.player.seek(16500);
    await t.sleep(1100);
    t.equal(viewLine('Simulated lyrics line one').querySelectorAll('.lp-c').length, 0, 'a finished line must drop its letters');
    await t.setSetting('karaoke', 'word');
    await t.kopuz.player.seek(9500);
    await t.sleep(400);
    const words = [...document.querySelectorAll('.lp-line.lp-on .lp-u')];
    t.assert(words.length && words.every((u) => u.querySelectorAll('.lp-c').length === 1), 'word mode must have one cell per word');
    await t.setSetting('motion', 'auto');
  });

  // Our own seek is believed before the player answers: the clicked line is lit in the next frames and stays lit.
  await t.check('a clicked line is lit at once and stays, though the player answers later', async () => {
    await t.kopuz.player.seek(9500);
    await t.sleep(300);
    const line = viewLine('Simulated lyrics line two');
    line.click();
    await t.sleep(60);
    t.assert(line.classList.contains('lp-on'), 'the clicked line must be lit within 60 ms');
    for (let i = 0; i < 12; i++) {
      await t.sleep(40);
      t.assert(line.classList.contains('lp-on'), `the clicked line must stay lit (lost after ${60 + (i + 1) * 40} ms)`);
    }
  });

  // While the user scrolls, the song goes on in the view; the way back shows once the sung line is out of sight.
  await t.check('scrolling shows the marker and a way back to the line being sung', async () => {
    await t.kopuz.player.seek(9500);
    await t.sleep(900);
    const root = rootEl();
    const sung = document.querySelector('.lp-line.lp-on');
    const y = () => sung.getBoundingClientRect().top;
    const home = y();
    const wheel = (deltaY) => t.$('.lp-stage').dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
    t.assert(getComputedStyle(t.$('.lp-tonow')).visibility === 'hidden', 'nothing may lead back before the view is scrolled');
    wheel(30);
    await t.sleep(400);
    t.assert(root.classList.contains('lp-browse'), 'the wheel must scroll the lyrics');
    t.assert(Math.abs(home - y() - 30) < 2, `the lines must move by what was scrolled, moved ${(home - y()).toFixed(1)}`);
    t.assert(sung.classList.contains('lp-on'), 'the song must go on being shown while scrolling');
    // Far enough that the line leaves the view: a low stage makes that certain with the few lines there are.
    const host = hosts[hosts.length - 1];
    const was = host.style.cssText;
    host.style.cssText += ';flex:0 0 44px;height:44px';
    await t.sleep(200);
    wheel(5000);
    await t.sleep(700);
    const away = root.classList.contains('lp-away');
    const top = t.$('.lp-stage').getBoundingClientRect().top;
    const seen = `stage ${t.$('.lp-stage').clientHeight} px, lines ${[...document.querySelectorAll('.lp-lines > *')].map((l) => `${(l.getBoundingClientRect().top - top).toFixed(0)}+${l.offsetHeight}`).join(' ')}`;
    const words = t.$('.lp-tonow').textContent.trim();
    t.click(t.$('.lp-tonow'));
    await t.sleep(700);
    const back = !root.classList.contains('lp-browse') && !root.classList.contains('lp-away');
    host.style.cssText = was;
    await t.sleep(400);
    t.assert(away, `the way back must show once the sung line is out of sight (${seen})`);
    t.equal(words, sung.textContent.trim(), 'the way back must carry the words being sung');
    t.assert(back, 'a click on it must end the scrolling');
    t.assert(Math.abs(y() - home) < 2, `the view must be back at the line being sung, off by ${(y() - home).toFixed(1)}`);
  });

  // The frame cap counts whole screen refreshes, so it has to know how long one takes.
  await t.check('the screen\'s refresh interval is measured', async () => {
    await openRightbar();
    const root = rootEl();
    const seen = () => Number(root.dataset.lpRefresh || 0);
    for (let i = 0; i < 40 && !seen(); i++) await t.sleep(100);
    t.assert(seen() > 2 && seen() < 60, `a refresh of ${seen()} ms is not one of a real screen`);
  });

  // c) The Lyrics+ | Kopuz switch swaps the panel and the choice is remembered. A hidden view
  //    must run no frame loop, exactly as the old closed view did.
  await t.check('the Lyrics+ | Kopuz switch swaps the panel and the choice is remembered', async () => {
    await openRightbar();
    const host = t.$('#rightbar-lyrics-content').parentElement;
    const root = rootEl();
    t.assert(host.classList.contains('lp-host-plus'), 'the host must hide Kopuz\'s own lyrics while Lyrics+ shows');
    t.click(t.$('.lp-switch [data-mode="kopuz"]'));
    await t.sleep(250);
    t.assert(root.hidden, 'choosing Kopuz must hide the Lyrics+ view');
    t.assert(!host.classList.contains('lp-host-plus'), 'choosing Kopuz must reveal Kopuz\'s own lyrics');
    t.equal((await t.settings()).panelMode, 'kopuz', 'the choice must be saved');
    const loops = Number(root.dataset.lpLoops || 0);
    await t.sleep(300);
    t.equal(Number(root.dataset.lpLoops || 0), loops, 'a hidden view must run no loop');
    t.click(t.$('.lp-switch [data-mode="plus"]'));
    await t.sleep(250);
    t.assert(!root.hidden, 'choosing Lyrics+ must show the view again');
    t.assert(host.classList.contains('lp-host-plus'), 'the host must hide Kopuz\'s own lyrics again');
    t.equal((await t.settings()).panelMode, 'plus', 'the choice must be saved');
  });

  // d) Song identity and the saved-first lookup. The view carries the song id, not row.key, and says
  //    where the lyrics came from (data-lp-from). The same song must reuse its saved row; a different
  //    song must have its own id and fetch again. (The ±3 s neighbour and the failed-source retry
  //    cannot be exercised here: the playground cannot write the plugin's database, and its only
  //    safe source never fails.)
  await t.check('saved lyrics: a different song has its own id, the same song reopens from the saved row', async () => {
    await openRightbar();
    const sid1 = rootEl().dataset.lpSid;
    t.assert(sid1 && !sid1.includes('mock://'), `the song id must be the normalised identity, not row.key, got "${sid1}"`);

    await t.kopuz.player.next();
    await t.sleep(500);
    const sid2 = rootEl().dataset.lpSid;
    t.assert(sid2 && sid2 !== sid1, `a different song must have a different id, got "${sid2}"`);
    t.equal(rootEl().dataset.lpFrom, 'net', 'a song seen for the first time must fetch from the sources');

    await t.kopuz.player.previous();
    await t.sleep(500);
    t.equal(rootEl().dataset.lpSid, sid1, 'coming back to the song must restore its id');
    t.equal(rootEl().dataset.lpFrom, 'saved', 'the second play of a song must open its saved lyrics');
  });

  // Kopuz destroys its lyrics wrapper on tab close: the view must leave the document with it, and
  // reopening the tab must mount it again.
  await t.check('closing Kopuz\'s lyrics tab detaches the view and stops the loop', async () => {
    await openRightbar();
    t.assert(t.$('.lp-switch'), 'the switch must be mounted while the tab is open');
    await clearHosts();
    t.assert(!t.$('.lp-root'), 'the view must leave the document with its host');
    t.assert(!t.$('.lp-switch'), 'the switch must leave the document with its host');
    await openRightbar();
    t.assert(t.$('.lp-root'), 'reopening the tab must mount the view again');
    t.assert(!rootEl().hidden, 'the reopened view must be visible');
  });

  // The fullscreen Lyrics tab is preferred while it is open; closing it re-homes the view to the panel.
  await t.check('the fullscreen Lyrics tab takes the view over, and closing it re-homes it to the panel', async () => {
    await openRightbar();
    const root = rootEl();
    const fs = await addHost('fullscreen');
    await t.sleep(80);
    t.equal(root.dataset.lpPlace, 'fullscreen', 'the fullscreen tab must win while it is open');
    t.equal(root.parentElement, fs, 'the view must sit in the fullscreen wrapper');
    await removeHost(fs);
    t.equal(root.dataset.lpPlace, 'rightbar', 'closing fullscreen must put the view back in the panel');
    t.equal(root.parentElement, t.$('#rightbar-lyrics-content').parentElement, 'the view must sit in the panel wrapper again');
  });

  // ---- Settings window (manifest settingsPage: "none") ------------------------
  // It is opened from the Plugin Manager's Settings button, like the db-ok fixture. The
  // playground has no real Settings page, so a fake one stands in for the manager.
  const wrap = document.createElement('div');
  wrap.className = 'settings-page settings-layout-cd';
  wrap.innerHTML = '<div class="settings-workspace">'
    + '<nav class="settings-fan"><span class="settings-fan-label is-selected"><i class="fa-solid fa-sliders"></i>General</span></nav>'
    + '<main id="settings-category-content" class="settings-category-content"><aside class="mt-4"></aside></main></div>';
  document.body.appendChild(wrap);

  const nav = (label) => t.$$('.lp-set-navb').find((b) => b.textContent.includes(label));
  const openWindow = async () => {
    if (t.$('.lp-set') && !t.$('.lp-set').hidden) return;
    await t.waitFor('section[data-kmh-manager]', 5000);
    // The rows come from manager.list after the section is built: wait for ours.
    const findRow = () => t.$$('section[data-kmh-manager] .kmh-mgr-row').find((r) => r.textContent.includes('lyrics-plus'));
    for (let i = 0; i < 200 && !findRow(); i++) await t.sleep(25);
    const row = findRow();
    t.assert(row, 'the manager row for lyrics-plus is missing');
    const button = [...row.querySelectorAll('.kmh-mgr-btn')].find((b) => b.textContent === 'Settings');
    t.assert(button, 'a handler is registered, so the Settings button must be there');
    t.click(button);
    await t.waitFor('.lp-set');
  };

  await t.check('the manager Settings button opens the lyrics-plus window', async () => {
    t.equal(t.$$('[data-kmh-settings="lyrics-plus"]').length, 0, 'settingsPage "none" must draw no section');
    await openWindow();
    t.assert(!t.$('.lp-set').hidden, 'the window must be open');
    t.assert(t.$('.lp-set-win'), 'the window body must exist');
    t.assert(t.$$('.lp-set-navb').some((b) => b.textContent.includes('Lyrics Providers')), 'the nine pages must be listed');
  });

  await t.check('sources and aiKey migrate into the new settings', async () => {
    const DEFAULT_PROV = JSON.stringify(['local', 'kopuz', 'lrclib', 'paxsenix', 'lyricsplus', 'unison']
      .map((id) => ({ id, on: true, types: { char: true, word: true, line: true, plain: true } })));
    // Line 11 set sources to "kopuz", which already migrated providers once. Put both back to
    // their defaults before the real migration, or the guard would keep the earlier result.
    await t.setSetting('sources', 'kopuz,lrclib,paxsenix,lyricsplus,unison');
    await t.setSetting('providers', DEFAULT_PROV);
    await t.setSetting('aiKeys', '{}');
    await t.setSetting('aiProvider', 'groq');
    await t.sleep(60);
    await t.setSetting('sources', 'lrclib,kopuz');
    await t.setSetting('aiKey', '["KEYSECRET1","KEYSECRET2"]');
    await t.sleep(150);
    const s = await t.settings();
    const on = JSON.parse(s.providers).filter((p) => p.on).map((p) => p.id);
    t.equal(on.join(','), 'local,lrclib,kopuz', `providers must follow the migrated sources (with the local file source first), got ${on.join(',')}`);
    const keys = JSON.parse(s.aiKeys);
    t.equal((keys.groq || []).join(','), 'KEYSECRET1,KEYSECRET2', 'aiKey must move to the selected provider');
    t.equal(JSON.parse(s.aiProviders).find((p) => p.id === 'groq').on, true, 'the legacy aiProvider must be enabled');
  });

  await t.check('a setting change applies and the changed row is marked', async () => {
    t.click(nav('Appearance'));
    await t.sleep(60);
    t.click(t.$('.lp-set-tab[data-tab="view"]'));
    await t.sleep(60);
    await t.setSetting('contentWidth', 60);
    await t.sleep(40);
    const row = t.$('.lp-set-row[data-key="contentWidth"]');
    t.assert(row, 'the content width row must exist');
    t.assert(row.classList.contains('lp-chg'), 'the changed row must be marked');
    t.equal(row.querySelector('output').textContent, '60 %', 'the control must show the applied value');
  });

  await t.check('blur is one setting: blurOthers, and the old blur rows are gone', async () => {
    t.click(nav('Appearance'));
    await t.sleep(60);
    t.click(t.$('.lp-set-tab[data-tab="lines"]'));
    await t.sleep(60);
    t.assert(t.$('.lp-set-row[data-key="blurOthers"]'), 'the blurOthers row must exist');
    t.assert(!t.$('.lp-set-row[data-key="blurStrength"]'), 'the old blurStrength row must be gone');
    t.assert(!t.$('.lp-set-row[data-key="blurWhere"]'), 'the old blurWhere row must be gone');
  });

  await t.check('dimmed lines, alignment and weight from before 0.5 carry over once', async () => {
    await t.setSetting('dimLevel', 20);
    await t.setSetting('align', 'right');
    await t.setSetting('originalWeight', 900);
    await t.setSetting('lookRev', 0);
    await t.sleep(80);
    const s = await t.settings();
    t.equal([s.othersBrightness, s.align, s.originalWeight, s.lookRev], [10, 'auto', 600, 1], 'the old values must be carried over');
    await t.setSetting('align', 'right');
    await t.setSetting('othersBrightness', 25);
    await t.sleep(80);
    t.equal((await t.settings()).align, 'right', 'a choice made after that must stick');
    t.equal((await t.settings()).othersBrightness, 25, 'and so must the brightness');
    await t.setSetting('align', 'auto');
    await t.setSetting('dimLevel', 50);
  });

  await t.check('the letter effects show themselves, a click picks one, and closing stops them', async () => {
    await t.setSetting('motion', 'full');
    t.click(nav('Appearance'));
    await t.sleep(60);
    t.click(t.$('.lp-set-tab[data-tab="karaoke"]'));
    await t.sleep(700);
    const cards = t.$$('.lp-set-fx');
    t.equal(cards.map((c) => c.dataset.fx), ['glide', 'wave', 'glow', 'bounce', 'clean'], 'one card per effect');
    const shot = () => t.$$('.lp-set-fx .lp-c').map(litOf).join();
    const a = shot();
    t.assert(a, 'the cards must draw letters');
    // A card rests for 1.2 s between two rounds, so look until it moves again.
    let moved = false;
    for (let i = 0; i < 30 && !moved; i++) { await t.sleep(100); moved = a !== shot(); }
    t.assert(moved, 'the previews must play');
    t.click(cards[1]);
    await t.sleep(80);
    t.equal((await t.settings()).karaokeStyle, 'wave', 'a click must save the effect');
    t.assert(t.$('.lp-set-fx[data-fx="wave"]').classList.contains('lp-on'), 'the chosen card must be marked');
    t.click(nav('General'));
    await t.sleep(80);
    t.equal(t.$$('.lp-demo').length, 0, 'the previews must go with their page');
    t.click(nav('Appearance'));
    await t.sleep(60);
    t.click(t.$('.lp-set-x'));
    await t.sleep(60);
    t.equal(t.$$('.lp-demo').length, 0, 'and with the window');
    await openWindow();
    await t.setSetting('karaokeStyle', 'glide');
    await t.setSetting('motion', 'auto');
  });

  await t.check('a stored blur strength carries into blurOthers once', async () => {
    await t.setSetting('blurOthers', 30);
    await t.setSetting('blurStrength', 60);
    await t.sleep(80);
    t.equal((await t.settings()).blurOthers, 60, 'blurStrength must migrate into blurOthers');
    await t.setSetting('blurOthers', 30);
    await t.sleep(80);
    t.equal((await t.settings()).blurOthers, 30, 'moving it back to 30 must stick (the migration runs once)');
  });

  await t.check('bulk key paste makes one row per key', async () => {
    t.click(nav('AI Providers'));
    await t.sleep(40);
    const input = t.$('[data-aip="openai"] .lp-set-keyinput');
    t.assert(input, 'the openai provider must have a key input');
    input.value = '["KEYONE","KEYTWO"]';
    t.click(t.$('[data-aip="openai"] .lp-set-addbtn'));
    await t.sleep(40);
    const rows = t.$$('[data-aip="openai"] .lp-set-keyrow');
    t.equal(rows.length, 2, `one row per key, got ${rows.length}`);
  });

  await t.check('settings export never contains a key', async () => {
    t.click(nav('Debug'));
    await t.sleep(60);
    const out = t.$('.lp-set-exportbox');
    t.assert(out, 'the export box must exist');
    t.assert(!out.textContent.includes('KEYONE') && !out.textContent.includes('KEYTWO'), 'the export must not contain a key');
    t.assert(!out.textContent.includes('KEYSECRET1'), 'the export must not contain a migrated key');
    t.assert(out.textContent.includes('contentWidth'), 'the export must contain the settings');
  });

  // A model saved with the user's own spelling (Gemini-3.5-Flash) must be corrected to the
  // provider's real id (lower case) when the AI page opens, or Gemini answers 400 "unexpected
  // model name format". No network: Gemini is off and has no key, so no model list is fetched.
  await t.check('the AI page corrects a saved Gemini model to the provider spelling', async () => {
    const before = (await t.settings()).aiProviders;
    await t.setSetting('aiProviders', JSON.stringify([
      { id: 'gemini', on: false, model: 'Gemini-3.5-Flash', baseUrl: '' },
      { id: 'openai', on: false, model: '', baseUrl: '' },
    ]));
    t.click(nav('AI Providers'));
    await t.sleep(60);
    const card = t.$('[data-aip="gemini"]');
    t.assert(card, 'the gemini card must exist');
    const row = card.querySelector('.lp-set-modelrow') || card.querySelector('.lp-set-field');
    t.assert(row, 'the gemini card must show a model row');
    const field = row.querySelector('.lp-set-sel') || row.querySelector('input');
    t.assert(field, 'the gemini card must show a model control');
    t.equal(field.value, 'gemini-3.5-flash', `the card must show the provider spelling, got "${field.value}"`);
    let saved = '';
    for (const t0 = Date.now(); Date.now() - t0 < 3000 && saved !== 'gemini-3.5-flash'; await t.sleep(50)) {
      saved = JSON.parse((await t.settings()).aiProviders).find((p) => p.id === 'gemini').model;
    }
    t.equal(saved, 'gemini-3.5-flash', 'the saved model must be corrected too');
    await t.setSetting('aiProviders', before);
  });

  await t.check('Ctrl+L toggles the settings window', async () => {
    if (t.$('.lp-set').hidden) await openWindow();
    t.assert(!t.$('.lp-set').hidden, 'the window must be open first');
    t.key('Ctrl+L', document.body);
    await t.sleep(60);
    t.assert(t.$('.lp-set').hidden, 'Ctrl+L must close the window');
    t.key('Ctrl+L', document.body);
    await t.sleep(60);
    t.assert(!t.$('.lp-set').hidden, 'Ctrl+L must open it again');
  });

  // ---- Searchable picker ------------------------------------------------------
  const pickType = (s, text) => { s.value = text; s.dispatchEvent(new Event('input', { bubbles: true })); };
  const OPENROUTER_LIST = [
    { id: 'google/gemini-2.5-flash', pricing: { prompt: '0.0000001', completion: '0.0000004' } },
    { id: 'google/gemini-2.5-flash:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'google/gemini-2.5-pro', pricing: { prompt: '0.00125', completion: '0.01' } },
    { id: 'deepseek/deepseek-chat', pricing: { prompt: '0', completion: '0' } },
    { id: 'meta-llama/llama-3.3-70b:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'openai/gpt-4o', pricing: { prompt: '0.0025', completion: '0.01' } },
  ];
  // OpenRouter reads its list through kopuz.net.fetch; the mock answers the runtime's pending call
  // and throws so the host never sees it, then the same settings and Map.prototype.set go back.
  const withOpenRouter = async (fn) => {
    const before = await t.settings();
    t.click(nav('General'));
    await t.sleep(30);
    const origSet = Map.prototype.set;
    let intercepted = 0;
    try {
      await t.setSetting('aiKey', '');
      await t.setSetting('aiKeys', '{}');
      await t.setSetting('aiProviders', JSON.stringify([{ id: 'openrouter', on: true, model: '', baseUrl: '' }]));
      await t.sleep(60);
      Map.prototype.set = function (k, v) {
        if (typeof k === 'number' && v && typeof v === 'object' && v.method === 'net.fetch' && typeof v.resolve === 'function') {
          intercepted += 1;
          v.resolve({ status: 200, body: JSON.stringify({ data: OPENROUTER_LIST }) });
          throw new Error('mocked net.fetch');
        }
        return origSet.call(this, k, v);
      };
      try {
        t.click(nav('AI Providers'));
        await t.sleep(100);
        await fn(() => intercepted);
      } finally {
        Map.prototype.set = origSet;
      }
    } finally {
      Map.prototype.set = origSet;
      t.click(nav('General'));
      await t.sleep(20);
      await t.setSetting('aiKey', before.aiKey);
      await t.setSetting('aiKeys', before.aiKeys);
      await t.setSetting('aiProviders', before.aiProviders);
      await t.sleep(40);
    }
  };

  await t.check('the model picker filters OpenRouter models, tags the free ones, and enters save the mark', async () => {
    await withOpenRouter(async (intercepted) => {
      t.assert(intercepted() > 0, 'the OpenRouter list must come from the mock');
      const card = t.$('[data-aip="openrouter"]');
      t.assert(card, 'the openrouter card must exist');
      const btn = card.querySelector('.lp-set-pickb');
      t.assert(btn, 'the openrouter card must show a picker button');
      t.equal(btn.getAttribute('aria-haspopup'), 'listbox', 'the button must announce a listbox');
      t.equal(btn.getAttribute('aria-expanded'), 'false', 'the panel must start closed');
      t.click(btn);
      const panel = await t.waitFor('.lp-set-pick');
      t.equal(btn.getAttribute('aria-expanded'), 'true', 'the open panel must be announced on the button');
      const search = panel.querySelector('.lp-set-picks');
      t.assert(search, 'the panel must have a search box');
      t.equal(document.activeElement, search, 'the search box must have focus when the panel opens');
      t.equal(panel.querySelector('.lp-set-pickcount').textContent, '7 of 7', 'the count must show every entry');

      pickType(search, 'free');
      const freeRows = [...panel.querySelectorAll('.lp-set-pickrow')];
      const ownFree = freeRows.filter((r) => r.textContent.startsWith('Use "'));
      t.equal(ownFree.length, 1, 'a typed text matching no entry exactly must add one own entry');
      t.equal(ownFree[0].textContent, 'Use "free"', 'the own entry must offer the typed text');
      const freeModels = freeRows.filter((r) => !r.textContent.startsWith('Use "'));
      t.equal(freeModels.map((r) => r.querySelector('.lp-set-picktext').textContent).sort(),
        ['deepseek/deepseek-chat', 'google/gemini-2.5-flash:free', 'meta-llama/llama-3.3-70b:free'],
        'only free models must match "free"');
      for (const r of freeModels) {
        t.equal(r.getAttribute('role'), 'option', 'every row must be an option');
        const tag = r.querySelector('.lp-set-pickt');
        t.assert(tag && tag.textContent === 'Free', 'a free model must show the Free pill');
      }
      t.equal(panel.querySelector('.lp-set-pickcount').textContent, '4 of 7', 'the count must include the own entry');

      pickType(search, 'gemini flash');
      let rows = [...panel.querySelectorAll('.lp-set-pickrow')];
      t.equal(rows.filter((r) => !r.textContent.startsWith('Use "')).map((r) => r.querySelector('.lp-set-picktext').textContent).sort(),
        ['google/gemini-2.5-flash', 'google/gemini-2.5-flash:free'], 'only ids with both words must match "gemini flash"');
      t.equal(rows[rows.length - 1].querySelector('.lp-set-picktext').textContent, 'Use "gemini flash"', 'the own entry must be last');
      t.assert(rows[0].classList.contains('lp-set-pickon'), 'the first matching row must be marked');
      t.key('Down', search);
      t.assert(rows[1].classList.contains('lp-set-pickon'), 'Down must move the mark to the next row');
      t.key('Enter', search);
      await t.sleep(50);
      t.assert(!t.$('.lp-set-pick'), 'picking must close the panel');
      const saved = JSON.parse((await t.settings()).aiProviders).find((p) => p.id === 'openrouter');
      t.equal(saved.model, 'google/gemini-2.5-flash:free', 'Enter must save the marked model');
      const next = t.$('[data-aip="openrouter"] .lp-set-pickb');
      t.assert(next && next.textContent.includes('google/gemini-2.5-flash:free'), 'the button must show the picked model');
      t.equal(document.activeElement, next, 'focus must return to the rebuilt button');

      t.click(next);
      const again = await t.waitFor('.lp-set-pick');
      const search2 = again.querySelector('.lp-set-picks');
      t.assert(t.key('Esc', search2), 'Esc must be handled by the picker');
      await t.sleep(30);
      t.assert(!t.$('.lp-set-pick'), 'Esc must close only the panel');
      t.assert(!t.$('.lp-set').hidden, 'Esc must leave the settings window open');
      t.equal(document.activeElement, t.$('[data-aip="openrouter"] .lp-set-pickb'), 'focus must return to the button after Esc');
    });
  });

  await t.check('a typed unknown model can be picked', async () => {
    await withOpenRouter(async () => {
      const btn = t.$('[data-aip="openrouter"] .lp-set-pickb');
      t.assert(btn, 'the openrouter picker must exist');
      t.click(btn);
      const panel = await t.waitFor('.lp-set-pick');
      const search = panel.querySelector('.lp-set-picks');
      pickType(search, 'my-custom/model-42');
      const rows = [...panel.querySelectorAll('.lp-set-pickrow')];
      t.equal(rows.length, 1, 'an unknown model must leave only the use-it entry');
      t.equal(rows[0].querySelector('.lp-set-picktext').textContent, 'Use "my-custom/model-42"', 'the last entry must offer the typed text');
      t.key('Enter', search);
      await t.sleep(50);
      const saved = JSON.parse((await t.settings()).aiProviders).find((p) => p.id === 'openrouter');
      t.equal(saved.model, 'my-custom/model-42', 'the typed model must be saved');
      const next = t.$('[data-aip="openrouter"] .lp-set-pickb');
      t.assert(next && next.textContent.includes('my-custom/model-42'), 'the button must show the typed model');
    });
  });

  await t.check('the font picker lists fonts, previews the line being sung, and saves the quoted name', async () => {
    const before = (await t.settings()).fontFamily;
    try {
      t.click(nav('Appearance'));
      await t.sleep(60);
      t.click(t.$('.lp-set-tab[data-tab="text"]'));
      await t.sleep(60);
      const row = t.$('.lp-set-row[data-key="fontFamily"]');
      t.assert(row, 'the font row must exist');
      t.equal(row.querySelector('.lp-set-rlbl').textContent, 'Font', 'the row label must be Font');
      const btn = row.querySelector('.lp-set-pickb');
      t.assert(btn, 'the font row must draw a picker button');
      t.assert(btn.textContent.includes("Kopuz's font"), 'the empty choice must show on the button');
      t.click(btn);
      const panel = await t.waitFor('.lp-set-pick');
      let names = [];
      for (let i = 0; i < 80 && names.length < 2; i++) {
        names = t.$$('.lp-set-pickrow .lp-set-pickname').map((el) => el.textContent);
        if (names.length < 2) await t.sleep(25);
      }
      // Windows' own list, or the short built-in one (14 names) under a host without `ui.fonts`.
      t.assert(names.includes('Georgia') && names.includes('Segoe UI') && names.length >= 15,
        `the fonts must be listed, got ${names.join(', ')}`);
      t.equal(names[0], "Kopuz's font", 'the first entry must be Kopuz\'s font');
      const georgia = t.$$('.lp-set-pickrow').find((r) => (r.querySelector('.lp-set-pickname') || {}).textContent === 'Georgia');
      t.assert(georgia, 'a Georgia row must exist');
      const prev = georgia.querySelector('.lp-set-pickprev');
      t.assert(/^(\(instrumental intro\)|Simulated lyrics line (one|two)|This is how the font looks)$/.test(prev.textContent.trim()),
        `the row must preview the line being sung, got "${prev.textContent}"`);
      t.assert(prev.style.fontFamily.includes('Georgia'), 'the preview must be drawn in the row\'s font');
      const search = panel.querySelector('.lp-set-picks');
      pickType(search, 'Georgia');
      const rows = t.$$('.lp-set-pickrow');
      t.assert(rows.every((r) => r.querySelector('.lp-set-pickname').textContent.includes('Georgia')), 'typing a font name must leave only fonts called that');
      t.equal(rows[0].querySelector('.lp-set-pickname').textContent, 'Georgia', 'the Georgia row must come first');
      t.key('Enter', search);
      await t.sleep(50);
      t.equal((await t.settings()).fontFamily, '"Georgia"', 'the picked font must be saved in double quotes');
      t.equal((t.$('.lp-root').style.getPropertyValue('--lp-font') || '').trim(), '"Georgia"', 'the lyrics font variable must follow');
      const next = t.$('.lp-set-row[data-key="fontFamily"] .lp-set-pickb');
      t.assert(next && next.textContent.includes('Georgia'), 'the button must show the picked font');
      t.equal(next.style.fontFamily.replace(/"/g, ''), 'Georgia', 'the button must be drawn in the picked font');
    } finally {
      await t.setSetting('fontFamily', before);
      await t.sleep(40);
    }
  });

  await t.check('closing the settings removes the picker and its outside listeners', async () => {
    const trackTarget = (target) => {
      const add = target.addEventListener;
      const rem = target.removeEventListener;
      const live = [];
      const capOf = (o) => (typeof o === 'boolean' ? o : !!(o && o.capture));
      target.addEventListener = function (type, fn, opts) {
        const cap = capOf(opts);
        if (!live.some((x) => x.type === type && x.fn === fn && x.cap === cap)) live.push({ type, fn, cap });
        return add.call(this, type, fn, opts);
      };
      target.removeEventListener = function (type, fn, opts) {
        const cap = capOf(opts);
        const i = live.findIndex((x) => x.type === type && x.fn === fn && x.cap === cap);
        if (i >= 0) live.splice(i, 1);
        return rem.call(this, type, fn, opts);
      };
      return { live, restore() { delete target.addEventListener; delete target.removeEventListener; } };
    };
    const docT = trackTarget(document);
    const main = t.$('.lp-set-main');
    t.assert(main, 'the settings main must exist');
    const mainT = trackTarget(main);
    try {
      const btn = t.$('.lp-set-row[data-key="fontFamily"] .lp-set-pickb');
      t.assert(btn, 'the font picker button must exist');
      const doc0 = docT.live.length, main0 = mainT.live.length;
      t.click(btn);
      await t.waitFor('.lp-set-pick');
      for (let i = 0; i < 40 && !t.$('.lp-set-pickrow'); i++) await t.sleep(25);
      t.assert(t.$('.lp-set-pickrow'), 'the panel must have its rows while open');
      t.equal(docT.live.length, doc0 + 1, 'the open panel must add one document click listener');
      t.equal(mainT.live.length, main0 + 1, 'the open panel must add one settings scroll listener');
      t.click(t.$('.lp-set-x'));
      await t.sleep(60);
      t.assert(t.$('.lp-set').hidden, 'the settings window must close');
      t.equal(t.$$('.lp-set-pick').length, 0, 'the panel element must be gone after closing');
      t.equal(docT.live.length, doc0, 'the document listener must be removed');
      t.equal(mainT.live.length, main0, 'the settings scroll listener must be removed');
    } finally {
      docT.restore();
      mainT.restore();
    }
    await openWindow();
  });

  await t.check('the segmented strip changes the setting by click and by arrow key', async () => {
    if (t.$('.lp-set').hidden) await openWindow();
    await t.setSetting('frameRate', '60');
    t.click(nav('Performance'));
    await t.sleep(60);
    const row = t.$('.lp-set-row[data-key="frameRate"]');
    t.assert(row, 'the frame rate row must exist');
    const seg = row.querySelector('.lp-seg');
    t.assert(seg && seg.getAttribute('role') === 'radiogroup', 'a short select must be a segmented strip');
    const opts = () => [...t.$('.lp-set-row[data-key="frameRate"] .lp-seg').querySelectorAll('[role="radio"]')];
    t.equal(opts().map((b) => b.dataset.value).join(','), '30,60,120,display', 'one button per option');
    t.equal(opts().find((b) => b.getAttribute('aria-checked') === 'true').dataset.value, '60', 'the current value must be chosen');
    t.click(opts().find((b) => b.dataset.value === '120'));
    await t.sleep(80);
    t.equal((await t.settings()).frameRate, '120', 'a click must save the choice');
    t.equal(t.$('.lp-set-row[data-key="frameRate"] [role="radio"][aria-checked="true"]').dataset.value, '120', 'the click must choose the button');
    t.assert(document.activeElement && document.activeElement.dataset.value === '120', 'focus must stay on the clicked button after the rebuild');
    t.key('Right', document.activeElement);
    await t.sleep(80);
    t.equal((await t.settings()).frameRate, 'display', 'Right must move to the next choice');
    t.key('Right', document.activeElement);
    await t.sleep(80);
    t.equal((await t.settings()).frameRate, '30', 'Right must wrap to the first choice');
    t.key('Left', document.activeElement);
    await t.sleep(80);
    t.equal((await t.settings()).frameRate, 'display', 'Left must move back');
    t.equal(document.activeElement && document.activeElement.dataset.value, 'display', 'focus must follow the choice');
    await t.setSetting('frameRate', '60');
  });

  await t.check('the stage shows the new line at once after a seek to another line', async () => {
    if (t.$('.lp-set').hidden) await openWindow();
    await t.setSetting('settingsMotion', true);
    t.click(nav('Appearance'));
    await t.sleep(60);
    t.click(t.$('.lp-set-tab[data-tab="karaoke"]'));
    await t.sleep(80);
    const norm = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
    const viewNow = () => norm(t.$('.lp-root .lp-line.lp-on'));
    const stageNowText = () => norm(t.$('.lp-set-look .lp-line.lp-on'));
    // The player may take its time; the moment the lyrics are on the line, the stage must be too.
    for (const [ms, line] of [[9500, 'line one'], [16500, 'line two']]) {
      await t.kopuz.player.seek(ms);
      const t0 = performance.now();
      while (!viewNow().includes(line) && performance.now() - t0 < 3000) await t.sleep(5);
      t.assert(viewNow().includes(line), `the view must be on ${line}, got "${viewNow()}"`);
      t.equal(stageNowText(), viewNow(), 'the stage must show the line being sung');
    }
  });

  await t.check('settingsMotion off leaves the card letters unchanged over 500 ms', async () => {
    if (t.$('.lp-set').hidden) await openWindow();
    await t.setSetting('motion', 'full');
    await t.setSetting('settingsMotion', false);
    t.click(nav('Appearance'));
    await t.sleep(60);
    t.click(t.$('.lp-set-tab[data-tab="karaoke"]'));
    await t.sleep(300);
    const cells = () => t.$$('.lp-set-fx .lp-c');
    t.assert(cells().length > 0, 'the cards must draw their letters');
    const shot = () => cells().map((c) => litOf(c)).join(',');
    const a = shot();
    await t.sleep(500);
    t.equal(shot(), a, 'with settingsMotion off the card letters must not change');
    await t.setSetting('settingsMotion', true);
    await t.setSetting('motion', 'auto');
  });

  await t.check('the window closes and leaves nothing running', async () => {
    t.click(t.$('.lp-set-x'));
    await t.sleep(50);
    t.assert(t.$('.lp-set').hidden, 'the window must be hidden after closing');
    wrap.remove();
  });

  // ---- The rail, its popovers and Esc ---------------------------------------
  // The settings tests changed the provider list. Use the mock source again so the next build
  // needs no network.
  await t.setSetting('providers', JSON.stringify([{ id: 'kopuz', on: true, types: { char: true, word: true, line: true, plain: true } }]));
  await t.sleep(100);

  await t.check('a lyric-source setting applies to the song that is playing', async () => {
    await openRightbar();
    t.assert(viewLine('Simulated lyrics line one'), 'the mock line one must render before the setting changes');
    const providers = (all) => JSON.stringify([{ id: 'kopuz', on: true, types: { char: all, word: all, line: all, plain: all } }]);
    const waitForLine = async (want, timeout = 3000) => {
      const t0 = Date.now();
      for (;;) {
        if (!!viewLine('Simulated lyrics line one') === want) return true;
        if (Date.now() - t0 > timeout) return false;
        await t.sleep(100);
      }
    };
    await t.setSetting('providers', providers(false));
    t.assert(await waitForLine(false), 'turning every lyric type off must remove the line while the song keeps playing');
    await t.setSetting('providers', providers(true));
    t.assert(await waitForLine(true), 'turning the types back on must bring the line back');
  });

  await t.check('line settings apply live', async () => {
    await openRightbar();
    // Motion off drops every filter (the reduced-motion look): the blur has to be readable, so turn it on.
    await t.setSetting('motion', 'full');
    await t.kopuz.player.seek(9000);
    await t.sleep(400);
    const on = document.querySelector('.lp-line.lp-on');
    t.equal(on && on.textContent.trim(), 'Simulated lyrics line one', 'line one must be active at 9 s');
    await t.setSetting('linesAfter', '0');
    const hidAll = async () => {
      const t0 = Date.now();
      for (;;) {
        const posts = [...document.querySelectorAll('.lp-line.lp-post')];
        if (posts.length && posts.every((el) => el.classList.contains('lp-hid'))) return true;
        if (Date.now() - t0 > 1000) return false;
        await t.sleep(50);
      }
    };
    t.assert(await hidAll(), 'hiding upcoming lines must hide every line below the current one');
    await t.setSetting('blurOthers', 100);
    await t.sleep(500);   // the filter transition is .35 s: read it after it settles
    const d1 = t.$('.lp-line.lp-d1');
    const el = d1 || t.$('.lp-line.lp-far');
    t.assert(el, 'a blurred line must exist to read its filter');
    const want = d1 ? 'blur(4px)' : 'blur(12px)';
    const got = getComputedStyle(el).filter;
    t.assert(got.includes(want), `blur strength 100 must give ${want}, got ${got}`);
    // Motion off (Windows animations off) keeps a blur strength the user chose.
    await t.setSetting('motion', 'off');
    await t.sleep(150);
    const gotOff = getComputedStyle(el).filter;
    t.assert(gotOff.includes(want), `with Motion off a chosen blur must stay ${want}, got ${gotOff}`);
    await t.setSetting('linesAfter', 'all');
    // Brightness, blur and the number of lines are separate settings: none may undo another.
    await t.setSetting('motion', 'full');
    await t.setSetting('linesBefore', '0');
    await t.setSetting('blurOthers', 60);
    await t.setSetting('othersBrightness', 8);
    await t.sleep(600);
    const css = (sel) => { const x = t.$(sel); return x ? getComputedStyle(x) : null; };
    const light = (sel) => Number(css(sel).opacity).toFixed(2);
    t.assert(t.$('.lp-line.lp-post.lp-d1'), 'the next line must be there');
    t.equal(light('.lp-line.lp-post.lp-d1'), '0.12', 'the next line must take the brightness that was set');
    const blurred = css('.lp-line.lp-post.lp-d1').filter;
    t.assert(blurred.includes('blur(') && !blurred.includes('blur(0px)'), `and keep its blur, got ${blurred}`);
    await t.kopuz.player.seek(16500);
    await t.sleep(1200);
    t.equal(light('.lp-line.lp-pre'), '0.00', 'the previous lines must stay hidden');
    await t.setSetting('linesBefore', 'all');
    await t.sleep(500);
    t.equal(light('.lp-line.lp-pre'), '0.10', 'shown again, they must be at that brightness (two steps away: a gap lies between)');
    await t.setSetting('othersBrightness', 0);
    await t.sleep(500);
    t.equal(light('.lp-line.lp-pre'), '0.00', 'brightness 0 must hide the other lines');
    t.equal(light('.lp-line.lp-on'), '1.00', 'but never the current one');
    await t.setSetting('othersBrightness', 25);
    await t.setSetting('linesBefore', 'all');
    await t.setSetting('blurOthers', 30);
    await t.sleep(400);
    await t.setSetting('motion', 'auto');
    await t.sleep(400);
    t.equal(document.querySelectorAll('.lp-line.lp-hid').length, 0, 'the defaults must show every line again');
  });

  await t.check('the rail is hidden at rest and shows near the right edge of the view', async () => {
    await openRightbar();
    const root = t.$('.lp-root');
    const rail = t.$('.lp-rail');
    t.assert(rail, 'the view must have a rail');
    t.assert(!root.classList.contains('lp-rail-on'), 'the rail must start hidden');
    t.equal(getComputedStyle(rail).visibility, 'hidden', 'the hidden rail must not take pointer events');
    movePointer(root, false);
    await t.sleep(30);
    t.assert(!root.classList.contains('lp-rail-on'), 'movement away from the right edge must not show the rail');
    movePointer(root, true);
    await t.sleep(30);
    t.assert(root.classList.contains('lp-rail-on'), 'movement near the right edge must show the rail');
  });

  // "Show on hover": away from the right edge nothing shows, and after the pointer leaves the view the
  // rail goes within about a second, with no timer left running while it rests in the band.
  await t.check('the rail stays while the pointer rests near the right edge and hides a second after it leaves', async () => {
    const root = t.$('.lp-root');
    movePointer(root, true);
    await t.sleep(60);
    root.dispatchEvent(new Event('pointerleave'));
    const start = Date.now();
    while (root.classList.contains('lp-rail-on') && Date.now() - start < 1300) await t.sleep(50);
    t.assert(!root.classList.contains('lp-rail-on'), 'the rail must hide about a second after the pointer leaves');
    // The band is only as tall as the rail plus a little each way, so the right edge near the top of
    // the view is not part of it. The simulated panel is barely taller than the rail (the whole panel
    // would be inside the band), so grow its wrapper for this one check, as in Kopuz's full-height
    // lyrics panel, to leave clear room above the rail.
    const wrap = root.parentElement;
    const hadStyle = wrap.getAttribute('style');
    wrap.style.flex = '0 0 auto';
    wrap.style.height = '700px';
    await t.sleep(40);
    const r = root.getBoundingClientRect();
    const rr = t.$('.lp-rail').getBoundingClientRect();
    root.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: r.right - 40, clientY: r.top + 8 }));
    await t.sleep(30);
    const shown = root.classList.contains('lp-rail-on');
    if (hadStyle === null) wrap.removeAttribute('style'); else wrap.setAttribute('style', hadStyle);
    t.assert(!shown, `a move at the right edge well above the rail must not show it (view ${Math.round(r.top)}..${Math.round(r.bottom)}, rail ${Math.round(rr.top)}..${Math.round(rr.bottom)})`);
  });

  // A rail button focused and then a key pressed (Space to pause, say) used to hold the rail for good.
  await t.check('a focused rail button does not hold the rail after a key press', async () => {
    const root = t.$('.lp-root');
    movePointer(root, true);
    t.$('.lp-rail [data-rail="synced"]').focus();
    t.key('Shift', document.body);
    await t.sleep(30);
    t.assert(root.classList.contains('lp-rail-on'), 'the rail must be shown');
    const start = Date.now();
    while (root.classList.contains('lp-rail-on') && Date.now() - start < 4700) await t.sleep(50);
    t.assert(!root.classList.contains('lp-rail-on'), 'the rail must hide within the cap although a button has focus');
    t.assert(!root.querySelector('.lp-rail').contains(document.activeElement), 'the hidden rail must not keep focus');
  });

  await t.check('the Synced popover switches the display mode to Line', async () => {
    const root = t.$('.lp-root');
    movePointer(root, true);
    t.click(t.$('.lp-rail [data-rail="synced"]'));
    await t.waitFor('.lp-pop[data-pop="synced"]:not([hidden])', 1000);
    const row = t.$('.lp-pop[data-pop="synced"] .lp-prow[data-mode="line"]');
    t.assert(row, 'the Synced popover must list Line');
    t.assert(!row.classList.contains('lp-dis'), 'the mock lyrics must allow Line');
    t.click(row);
    await t.sleep(200);
    const s = await t.settings();
    t.equal(s.karaoke, 'line', 'picking Line must save the karaoke mode');
  });

  await t.check('Esc closes an open popover but never the view', async () => {
    const root = t.$('.lp-root');
    movePointer(root, true);
    const pop = t.$('.lp-pop[data-pop="synced"]');
    if (!pop || pop.hidden) t.click(t.$('.lp-rail [data-rail="synced"]'));
    await t.sleep(30);
    t.assert(pop && !pop.hidden, 'the Synced popover must be open');
    t.key('Esc', document.body);
    await t.sleep(30);
    t.assert(pop.hidden, 'the first Esc must close the popover');
    t.assert(!root.hidden, 'the view must stay open after closing a popover');
    const ret = t.key('Esc', document.body);
    await t.sleep(30);
    t.equal(ret, false, 'Esc must not be handled while the view is in Kopuz\'s lyrics panel');
    t.assert(!root.hidden, 'the second Esc must leave the Lyrics+ view open');
  });

  await t.check('the Text Size popover makes the lyrics larger, smaller and usual again', async () => {
    const root = t.$('.lp-root');
    await t.setSetting('fontScale', 100);
    movePointer(root, true);
    t.click(t.$('.lp-rail [data-rail="size"]'));
    const pop = await t.waitFor('.lp-pop[data-pop="size"]:not([hidden])', 1000);
    const press = async (title) => { t.click(pop.querySelector(`[title="${title}"]`)); await t.sleep(200); };
    const px = () => parseFloat(getComputedStyle(t.$('.lp-lines')).fontSize);
    const usual = px();
    await press('Larger lyrics');
    await press('Larger lyrics');
    t.equal((await t.settings()).fontScale, 120, 'two steps up must be 120 %');
    t.assert(Math.abs(px() / usual - 1.2) < 0.01, `the lines must grow with it, got ${px()} from ${usual}`);
    t.equal(pop.querySelector('.lp-poff-v').textContent, '120 %', 'the popover must say so');
    await press('Smaller lyrics');
    t.equal((await t.settings()).fontScale, 110, 'one step down must be 110 %');
    await press('Lyrics at their usual size');
    t.equal((await t.settings()).fontScale, 100, 'Reset must be 100 %');
    t.key('Esc', document.body);
    await t.sleep(30);
    t.assert(pop.hidden, 'Esc must close it');
  });

  // The sources line at the bottom left says which provider and timing type the lyrics are, and
  // the Show sources setting takes it away without leaving a gap.
  await t.check('the sources line names the lyrics provider', async () => {
    await openRightbar();
    const line = () => t.$('.lp-root .lp-src');
    const t0 = Date.now();
    while (!(line() && line().textContent.includes('Lyrics · Kopuz · '))) {
      if (Date.now() - t0 > 2000) break;
      await t.sleep(50);
    }
    t.assert(line(), 'the view must have a sources line');
    t.assert(line().textContent.includes('Lyrics · Kopuz · '), `the sources line must name the provider, got "${line().textContent}"`);
    await t.setSetting('showSources', false);
    await t.sleep(50);
    t.assert(t.$('.lp-root').classList.contains('lp-nosrc'), 'turning Show sources off must hide the line');
    await t.setSetting('showSources', true);
    await t.sleep(50);
    t.assert(!t.$('.lp-root').classList.contains('lp-nosrc'), 'turning Show sources back on must show the line');
  });

  // The line is a button, so it must be reachable: its own bottom-left zone shows it without the rail
  // (which lives at the right edge and hides 1 s after the pointer leaves it).
  await t.check('the sources line has its own bottom-left zone, without the rail, and an open list holds it', async () => {
    await openRightbar();
    const root = t.$('.lp-root');
    const line = t.$('.lp-src');
    const moveAt = (x, y) => root.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: y }));
    const r = root.getBoundingClientRect();
    // Start from rest: leave the view and let the rail's own timer run out.
    root.dispatchEvent(new Event('pointerleave'));
    const t0 = Date.now();
    while (root.classList.contains('lp-rail-on') && Date.now() - t0 < 1600) await t.sleep(50);
    t.assert(!root.classList.contains('lp-rail-on'), 'the rail must start hidden');
    t.assert(!root.classList.contains('lp-src-on'), 'the sources line must start hidden');
    moveAt(r.left + 12, r.bottom - 20);
    await t.sleep(40);
    t.assert(root.classList.contains('lp-src-on'), 'a move at the bottom left must show the sources line');
    t.assert(!root.classList.contains('lp-rail-on'), 'the bottom-left zone must not show the rail');
    t.equal(getComputedStyle(line).pointerEvents, 'auto', 'the shown line must take clicks');
    // An open Source list holds it, also after the pointer has left the zone.
    t.click(line);
    await t.waitFor('.lp-srcpop:not([hidden])', 1500);
    const pr = t.$('.lp-srcpop').getBoundingClientRect();
    const lr = line.getBoundingClientRect();
    t.assert(pr.left >= r.left && pr.right <= r.right, `the list must stay inside the view, got ${pr.left}-${pr.right} in ${r.left}-${r.right}`);
    t.assert(pr.bottom <= lr.top && lr.top - pr.bottom <= 24, `the list must sit right above the line, gap ${lr.top - pr.bottom}`);
    moveAt(r.left + r.width * 0.8, r.top + 40);
    await t.sleep(1100);
    t.assert(root.classList.contains('lp-src-on'), 'an open Source list must hold the sources line');
    t.key('Esc', document.body);
    await t.sleep(60);
    t.assert(t.$('.lp-srcpop').hidden, 'Esc must close the list');
    await t.sleep(1150);
    t.assert(!root.classList.contains('lp-src-on'), 'the line must hide a second after the pointer leaves');
    // The rail keeps its own zone: a move at the right edge still shows it.
    const rr = t.$('.lp-rail').getBoundingClientRect();
    moveAt(r.right - 40, (rr.top + rr.bottom) / 2);
    await t.sleep(40);
    t.assert(root.classList.contains('lp-rail-on'), 'a move at the right edge must still show the rail');
    root.dispatchEvent(new Event('pointerleave'));
    await t.sleep(60);
  });

  // ---- Editor ---------------------------------------------------------------
  // The editor takes the view over in place: no karaoke loop, a row per line, Done gives the
  // view back. Its saves are read back through the normal saved-first lookup.

  const openEditor = async () => {
    await openRightbar();
    t.key('E');
    await t.waitFor('.lp-ed-row', 3000);
  };
  const waitGone = async (sel, timeout = 3000) => {
    const t0 = Date.now();
    for (;;) {
      if (!t.$(sel)) return true;
      if (Date.now() - t0 > timeout) return false;
      await t.sleep(25);
    }
  };
  const waitLine = async (text, timeout = 3000) => {
    const t0 = Date.now();
    for (;;) {
      const el = viewLine(text);
      if (el) return el;
      if (Date.now() - t0 > timeout) return null;
      await t.sleep(25);
    }
  };

  await t.check('E opens the editor, stops the karaoke loop, and Done gives the view back', async () => {
    await openEditor();
    const root = rootEl();
    t.assert(root.classList.contains('lp-editing'), 'the root must switch to editor mode');
    t.equal(t.$$('.lp-ed-row').length, 3, 'the editor must have one row per lyric line');
    t.equal(t.$('.lp-ed-row .lp-ed-txt.lp-ed-lyr').textContent, '(instrumental intro)', 'the first row must show the first line');

    const loops = Number(root.dataset.lpLoops || 0);
    await t.sleep(300);
    t.equal(Number(root.dataset.lpLoops || 0), loops, 'the karaoke loop must not run while the editor is open');

    t.click(t.$('.lp-ed-done'));
    t.assert(await waitGone('.lp-ed'), 'the editor must be removed after Done');
    t.assert(!root.classList.contains('lp-editing'), 'the root must leave editor mode');
    t.assert(viewLine('(instrumental intro)'), 'the view lines must be back after Done');
    await t.sleep(300);
    t.assert(Number(root.dataset.lpLoops || 0) > loops, 'the karaoke loop must run again after Done');
  });

  await t.check('editing a line saves it and the view shows the saved line', async () => {
    await openEditor();
    const box = t.$('.lp-ed-row .lp-ed-txt.lp-ed-lyr');
    box.textContent = 'Hand edited intro';
    t.key('Enter', box);
    t.equal(t.$('.lp-ed-row .lp-ed-txt.lp-ed-lyr').textContent, 'Hand edited intro', 'the committed text must replace the line');

    t.click(t.$('.lp-ed-done'));
    t.assert(await waitGone('.lp-ed'), 'the editor must close after Done');
    t.assert(await waitLine('Hand edited intro'), 'the view must reload the saved edit');
    t.equal(rootEl().dataset.lpFrom, 'saved', 'the edit must be read back through the saved-first lookup');
  });

  await t.check('a timing nudge moves one line and Undo moves it back', async () => {
    await openEditor();
    t.equal(t.$('.lp-ed-row .lp-ed-time').textContent, '0:00.00', 'the first line must start at zero');
    const later = t.$$('.lp-ed-arrow').find((b) => b.title === '50 ms later');
    t.assert(later, 'the +50 ms arrow must exist');
    t.click(later);
    t.equal(t.$('.lp-ed-row .lp-ed-time').textContent, '0:00.05', 'the nudge must move the line 50 ms later');

    t.click(t.$('.lp-ed-undo'));
    t.equal(t.$('.lp-ed-row .lp-ed-time').textContent, '0:00.00', 'Undo must restore the line time');
    await t.sleep(500);

    t.click(t.$('.lp-ed-done'));
    t.assert(await waitGone('.lp-ed'), 'the editor must close after Done');
  });

  // The view's build signature does not include the line text, so a Done that changes the text must
  // invalidate it; otherwise a second session's edit never appears.
  await t.check('a second editing session shows its change after Done', async () => {
    await openEditor();
    const first = t.$('.lp-ed-row .lp-ed-txt.lp-ed-lyr');
    first.textContent = 'First session text';
    t.key('Enter', first);
    t.click(t.$('.lp-ed-done'));
    t.assert(await waitGone('.lp-ed'), 'the editor must close after the first Done');
    t.assert(await waitLine('First session text'), 'the first session text must show');

    await openEditor();
    const second = t.$('.lp-ed-row .lp-ed-txt.lp-ed-lyr');
    second.textContent = 'Second session text';
    t.key('Enter', second);
    t.click(t.$('.lp-ed-done'));
    t.assert(await waitGone('.lp-ed'), 'the editor must close after the second Done');
    t.assert(await waitLine('Second session text'), 'the second session text must show');
  });

  // ---- Local lyric files and source switching ------------------------------
  // No host call for sidecar files exists in the playground, so the local source is driven through
  // the file the user chooses for the song (the same parser, the same source row, the same
  // freshness rule).

  const fileIn = () => t.$('.lp-filein');
  /** Hand the plugin a File through its own hidden picker, as the file dialog would. */
  const setFile = async (name, text) => {
    const input = fileIn();
    t.assert(input, 'the hidden file input must exist');
    const dt = new DataTransfer();
    dt.items.add(new File([text], name, { type: 'text/plain' }));
    try { input.files = dt.files; } catch (_) { Object.defineProperty(input, 'files', { value: dt.files, configurable: true }); }
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const lineTexts = () => [...document.querySelectorAll('.lp-line')].map((el) => el.textContent.trim());
  const waitGoneText = async (text, timeout = 1500) => {
    const t0 = Date.now();
    for (;;) {
      if (!viewLine(text)) return true;
      if (Date.now() - t0 > timeout) return false;
      await t.sleep(50);
    }
  };
  const openSrc = async () => {
    await openRightbar();
    const pop = t.$('.lp-srcpop');
    // Always open it anew, and wait for the list to be refilled: the body keeps the last render until
    // the fresh one arrives, so a row read too early would be the previous song's.
    if (pop && !pop.hidden) {
      t.key('Esc', document.body);
      await t.sleep(60);
    }
    const before = t.$('.lp-srcpop .lp-prow');
    movePointer(t.$('.lp-root'), true);
    await t.sleep(40);
    t.click(t.$('.lp-src'));
    await t.waitFor('.lp-srcpop:not([hidden])', 1500);
    await t.waitFor('.lp-srcpop .lp-prow', 3000);
    const t0 = Date.now();
    while (t.$('.lp-srcpop .lp-prow') === before && Date.now() - t0 < 3000) await t.sleep(25);
  };

  await t.check('local files parse: word-timed LRC, A2, offset, repeated stamps, TTML and plain', async () => {
    await openRightbar();
    await t.setSetting('karaoke', 'word');
    await t.kopuz.player.pause();
    await t.kopuz.player.seek(0);
    await t.sleep(120);
    const cases = [
      ['word.elrc', '[00:01.00]<00:01.00>Hel<00:01.50>lo\n[00:03.00]<00:03.00>World', ['Hel lo', 'World'], 2],
      ['a2.lrc', '[00:01.00]One [00:01.50]two [00:02.20]three', ['One two three'], 3],
      ['repeat.lrc', '[00:01.00][00:03.00]Twice', ['Twice', 'Twice'], 0],
      ['ttml.ttml', '<?xml version="1.0"?><tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:01.000"><span begin="00:01.000">Ttm</span>\n<span begin="00:01.500">one</span></p></div></body></tt>', ['Ttm one'], 2],
      ['offset.lrc', '[offset:+500]\n[00:02.00]Shifted\n[00:04.00]Later', ['Shifted', 'Later'], 0],
      ['plain.txt', 'Plain one\nPlain two', ['Plain one', 'Plain two'], 0],
    ];
    for (const [name, text, want, units] of cases) {
      await setFile(name, text);
      const first = await waitLine(want[0]);
      t.assert(first, `${name}: the first line must show`);
      t.equal(lineTexts(), want, `${name}: the lines and their order`);
      if (units) t.equal(first.querySelectorAll('.lp-u').length, units, `${name}: the first line's word units`);
    }
    // Word timing: the second word is partly filled between its own start and the next word's.
    await setFile('word.elrc', cases[0][1]);
    t.assert(await waitLine('Hel lo'), 'the word-timed file must show again');
    await t.kopuz.player.seek(1750);
    await t.sleep(600);
    const units = [...viewLine('Hel lo').querySelectorAll('.lp-u')];
    t.equal(fill(units[0]), 100, 'the first word must be full at 1.75 s');
    t.assert(fill(units[1]) > 0 && fill(units[1]) < 100, `the second word must be filling, got ${fill(units[1])}`);
    // [offset:+500] shows the words 500 ms sooner (the standard subtracts it from every stamp): the
    // 2.0 s line sings from 1.5 s, so it must not be active before 1.5 s and must be at 1.6 s.
    await setFile('offset.lrc', cases[4][1]);
    t.assert(await waitLine('Shifted'), 'the offset file must show');
    await t.kopuz.player.seek(1300);
    await t.sleep(300);
    const early = document.querySelector('.lp-line.lp-on');
    t.assert(!early || early.textContent.trim() !== 'Shifted', 'the line must not be active before its shifted time');
    await t.kopuz.player.seek(1600);
    await t.sleep(300);
    const on = document.querySelector('.lp-line.lp-on');
    t.equal(on && on.textContent.trim(), 'Shifted', 'a positive offset must make the line 500 ms sooner');
  });

  await t.check('local: an older saved providers list gains it first, and a user choice sticks', async () => {
    const prov = (ids) => JSON.stringify(ids.map(([id, on]) => ({ id, on, types: { char: true, word: true, line: true, plain: true } })));
    await t.setSetting('providers', prov([['kopuz', true], ['lrclib', true]]));
    await t.sleep(150);
    const s = await t.settings();
    const list = JSON.parse(s.providers);
    t.equal(list.map((p) => p.id).join(','), 'local,kopuz,lrclib', `a saved list without local must gain it first, got ${list.map((p) => p.id).join(',')}`);
    t.equal(list[0].on, true, 'the added local source must be on');
    // Moved down and switched off by the user: that must stay exactly as it is.
    await t.setSetting('providers', prov([['kopuz', true], ['local', false]]));
    await t.sleep(120);
    await t.setSetting('karaoke', 'line');   // any setting change asks the provider list again
    await t.sleep(150);
    const after = JSON.parse((await t.settings()).providers);
    t.equal(after.map((p) => `${p.id}:${p.on}`).join(','), 'kopuz:true,local:false', 'a moved and switched-off local source must stay');
    await t.setSetting('providers', prov([['local', true], ['kopuz', true]]));
    await t.setSetting('karaoke', 'word');
    await t.sleep(120);
  });

  await t.check('the sources line opens the source list, a row switches the lyrics, Esc closes only it', async () => {
    await openRightbar();
    await t.kopuz.player.seek(0);
    await setFile('switch.elrc', '[00:01.00]<00:01.00>Local <00:01.40>word <00:01.80>line');
    t.assert(await waitLine('Local word line'), 'the chosen file must show');
    const srcLine = t.$('.lp-src');
    t.assert(srcLine && srcLine.tagName === 'BUTTON', 'the sources line must be a button');
    t.equal(srcLine.getAttribute('aria-label'), 'Change lyrics source', 'the button must be named for assistive tech');
    await openSrc();
    const rows = t.$$('.lp-srcpop .lp-prow');
    t.assert(rows.length >= 4, `the list must show Auto, the sources and the file row, got ${rows.length}`);
    t.equal(rows[0].getAttribute('data-src'), 'auto', 'Auto Select must stay on top');
    const localRow = t.$('.lp-srcpop .lp-prow[data-src="local"]');
    t.assert(localRow && localRow.classList.contains('lp-on'), 'the chosen source must be marked');
    t.assert(localRow.textContent.includes('Local file'), 'the local row must be named Local file');
    t.assert(t.$('.lp-srcpop .lp-prow[data-src="kopuz"]'), 'an enabled source with a result must be listed');
    t.assert(t.$('.lp-srcpop .lp-prow[data-src="file"]'), 'the last row must be the file picker');
    t.click(t.$('.lp-srcpop .lp-prow[data-src="kopuz"]'));
    t.assert(await waitLine('Simulated lyrics line one'), 'clicking Kopuz must switch the shown lines');
    t.assert(!t.$('.lp-srcpop').hidden, 'the popover must stay open after a switch');
    t.assert(t.$('.lp-src').textContent.includes('Kopuz'), 'the sources line must name the new source');
    t.key('Esc', document.body);
    await t.sleep(60);
    t.assert(t.$('.lp-srcpop').hidden, 'Esc must close the popover');
    t.assert(!rootEl().hidden, 'closing the popover must not close the view');
  });

  await t.check('a chosen file wins on a tie, is read again at once and on replay, and Remove drops it', async () => {
    await openRightbar();
    await t.kopuz.player.seek(0);
    // A word-timed file ties with the mock source's word timing: the local source is listed first.
    await setFile('tie.elrc', '[00:01.00]<00:01.00>Local <00:01.40>auto <00:01.80>tie');
    t.assert(await waitLine('Local auto tie'), 'the chosen file must show');
    await openSrc();
    t.click(t.$('.lp-srcpop .lp-prow[data-src="auto"]'));
    t.assert(await waitLine('Local auto tie'), 'on a tie the local source must win in Auto Select');
    t.assert(t.$('.lp-src').textContent.includes('Local file'), 'the sources line must name the local file');
    // A newer file must be read at once, not taken from a remembered result.
    await setFile('first.lrc', '[00:01.00]First chosen file');
    t.assert(await waitLine('First chosen file'), 'a new file must be read at once');
    await setFile('second.lrc', '[00:01.00]Second chosen file');
    t.assert(await waitLine('Second chosen file'), 'the newer file must replace the earlier one (freshness)');
    // Playing the song again asks for the file again.
    await t.kopuz.player.next();
    await t.sleep(400);
    await t.kopuz.player.previous();
    t.assert(await waitLine('Second chosen file', 3000), 'replaying the song must read the file again');
    // The row names the file; Remove takes it away.
    await openSrc();
    const row = t.$('.lp-srcpop .lp-prow[data-src="local"]');
    t.assert(row && row.textContent.includes('second.lrc'), `the local row must name the chosen file, got "${row && row.textContent}"`);
    const remove = row.querySelector('.lp-prow-x');
    t.assert(remove && remove.textContent === 'Remove', 'the chosen file must have a Remove action');
    t.click(remove);
    t.assert(await waitGoneText('Second chosen file'), 'Remove must drop the chosen file');
    t.assert(await waitLine('Simulated lyrics line one', 3000), 'the song must fall back to the other sources');
    await t.sleep(150);
    const afterRow = t.$('.lp-srcpop .lp-prow[data-src="local"]');
    t.assert(afterRow && afterRow.textContent.includes('Not found'), 'the local row must say Not found once the file is gone');
    t.assert(afterRow && afterRow.classList.contains('lp-dis'), 'the Not found row must be disabled');
    t.key('Esc', document.body);
    await t.sleep(60);
    t.assert(t.$('.lp-srcpop').hidden, 'Esc must close the popover');
  });

  /** Put the provider list back to a known pair (the local source and the mock one). */
  const providersOn = async (ids) => {
    await t.setSetting('providers', JSON.stringify(ids.map(([id, on]) => ({ id, on, types: { char: true, word: true, line: true, plain: true } }))));
    await t.sleep(200);
  };
  /** The first visible line whose units are filled in, or null. */
  const waitUnits = async (text, n, timeout = 3000) => {
    const t0 = Date.now();
    for (;;) {
      const el = viewLine(text);
      if (el && el.querySelectorAll('.lp-u').length === n) return el;
      if (Date.now() - t0 > timeout) return null;
      await t.sleep(50);
    }
  };

  // A local file's timing is part of the view's build signature: the same words with finer timing, or
  // the same words with other stamps, must rebuild the view instead of leaving the old one in place.
  await t.check('a local file with the same words but other timing rebuilds the view', async () => {
    await openRightbar();
    await t.kopuz.player.pause();
    await t.kopuz.player.seek(0);
    await setFile('same.txt', 'Same alpha beta\nSame gamma');   // the same words, no timing
    t.assert(await waitLine('Same alpha beta'), 'the plain file must show');
    t.equal(viewLine('Same alpha beta').querySelectorAll('.lp-u').length, 0, 'a plain file has no word units');
    // The same words with word timing: only the timing changed.
    await setFile('same.elrc', '[00:01.00]<00:01.00>Same <00:01.30>alpha <00:01.60>beta\n[00:04.00]Same gamma');
    t.assert(await waitUnits('Same alpha beta', 3), 'word timing with the same words must rebuild the view');
    await t.kopuz.player.seek(1100);
    await t.sleep(300);
    t.equal(document.querySelector('.lp-line.lp-on') && document.querySelector('.lp-line.lp-on').textContent.trim(), 'Same alpha beta', 'the 1 s line must be active at 1.1 s');
    // The same words again, stamps moved: the new timing must be in use at once.
    await setFile('moved.elrc', '[00:05.00]<00:05.00>Same <00:05.30>alpha <00:05.60>beta\n[00:07.00]Same gamma');
    await t.kopuz.player.seek(5500);
    await t.sleep(600);
    const late = document.querySelector('.lp-line.lp-on');
    t.equal(late && late.textContent.trim(), 'Same alpha beta', 'the moved stamps must take effect (active at 5.5 s)');
    await t.kopuz.player.seek(1100);
    await t.sleep(400);
    const early = document.querySelector('.lp-line.lp-on');
    t.assert(!early || early.textContent.trim() !== 'Same alpha beta', 'no line may be active at 1.1 s with the moved stamps');
  });

  // A picked edit is the user's own text: a finer-timed local file must not take it over, and the list
  // must show the real results of the other sources, not "Check".
  await t.check('a picked edit stays first over a word-timed file, and the source list still shows the real results', async () => {
    await openRightbar();
    await t.kopuz.player.pause();
    await t.kopuz.player.seek(0);
    await providersOn([['local', true], ['kopuz', true]]);
    await setFile('beat.elrc', '[00:01.00]<00:01.00>Alpha <00:01.40>beta\n[00:04.00]Gamma');
    t.assert(await waitLine('Alpha beta'), 'the word-timed file must show first');
    await openSrc();
    const editRow = t.$('.lp-srcpop .lp-prow[data-src="edit"]');
    t.assert(editRow, 'the song must still have its edit row');
    t.click(editRow);
    t.assert(await waitLine('Second session text', 4000), 'the picked edit must stay the shown lyrics');
    t.assert(!viewLine('Alpha beta'), 'the word-timed file must not replace the picked edit');
    await openSrc();
    const kopuzRow = t.$('.lp-srcpop .lp-prow[data-src="kopuz"]');
    t.assert(kopuzRow, 'the Kopuz row must be listed');
    const hint = kopuzRow.textContent.trim();
    t.assert(hint.includes('Word') && !hint.endsWith('Check'), `the list must show Kopuz's real result, got "${hint}"`);
    // A replay must keep the edit too: the pick is restored from the row during the play.
    await t.kopuz.player.next();
    await t.sleep(350);
    await t.kopuz.player.previous();
    t.assert(await waitLine('Second session text', 4000), 'a replay must still show the picked edit, not the local file');
    t.assert(!viewLine('Alpha beta'), 'the local file must not show on the replay either');
    // Back to Auto and no chosen file, as the checks after this one expect.
    t.click(t.$('.lp-srcpop .lp-prow[data-src="auto"]'));
    await t.sleep(300);
    const localRow = t.$('.lp-srcpop .lp-prow[data-src="local"]');
    const remove = localRow && localRow.querySelector('.lp-prow-x');
    if (remove) t.click(remove);
    await t.sleep(400);
    t.key('Esc', document.body);
    await t.sleep(60);
  });

  // The sidecar path (kopuz.library.lyricFiles) through the playground's simulated host answer:
  // the finest timing wins, the file is read again on every play, and a chosen file beats it.
  await t.check('sidecar files: the finest timing wins, the text is re-read, a missing file falls back, a chosen file wins', async () => {
    await openRightbar();
    await t.kopuz.player.pause();
    await t.kopuz.player.seek(0);
    await providersOn([['local', true], ['kopuz', true]]);
    const np = await t.kopuz.player.nowPlaying();
    const key = np.key;
    const lrc = '[00:01.00]Side line timed\n[00:04.00]Second sidecar line';
    const elrc = '[00:01.00]<00:01.00>Side <00:01.30>word <00:01.60>timed\n[00:04.00]Second sidecar line';
    window.__pgLyricFiles = { [key]: [{ name: 'track.lrc', ext: 'lrc', text: lrc }, { name: 'track.elrc', ext: 'elrc', text: elrc }] };
    const replay = async () => {
      await t.kopuz.player.next();
      await t.sleep(250);
      await t.kopuz.player.previous();
      await t.sleep(350);
    };
    await replay();
    t.assert(await waitUnits('Side word timed', 3, 2500), 'the word-timed sidecar must win over the line-timed one');
    // The host reads the file again on the next play, so a changed file shows.
    window.__pgLyricFiles[key][1].text = '[00:01.00]<00:01.00>Fresh <00:01.30>sidecar <00:01.60>text\n[00:04.00]Second sidecar line';
    await replay();
    t.assert(await waitUnits('Fresh sidecar text', 3, 2500), 'a changed sidecar must show on the next play');
    // No file beside the song any more: the other sources answer.
    window.__pgLyricFiles = {};
    await replay();
    t.assert(await waitLine('Simulated lyrics line one', 2500), 'a missing sidecar must fall back to the other sources');
    // A file the user chose still wins over a sidecar of the same song.
    window.__pgLyricFiles = { [key]: [{ name: 'track.elrc', ext: 'elrc', text: elrc }] };
    await setFile('chosen.elrc', '[00:01.00]<00:01.00>Chosen <00:01.30>one <00:01.60>wins\n[00:04.00]Second chosen line');
    t.assert(await waitUnits('Chosen one wins', 3), 'the chosen file must show');
    await replay();
    t.assert(await waitUnits('Chosen one wins', 3, 2500), 'the chosen file must win over the sidecar on replay');
    t.assert(!viewLine('Side word timed'), 'the sidecar must not replace the chosen file');
    delete window.__pgLyricFiles;
  });

  // With the local source on, the non-local lookup is still remembered for the session: the local
  // file is asked again on every call, while the sources are not asked twice.
  await t.check('with local on, two lookups ask a source once and the local file twice', async () => {
    await openRightbar();
    await t.kopuz.player.pause();
    // The next song has no chosen file, so the local ask goes to the host's sidecar lookup and can be
    // counted there.
    await t.kopuz.player.next();
    await t.sleep(500);
    // The host's sidecar read is the only local ask the page can see: count its lookups.
    window.__pgLocalReads = 0;
    window.__pgLyricFiles = new Proxy({}, {
      get(target, prop) {
        if (typeof prop === 'string') window.__pgLocalReads += 1;
        return target[prop];
      },
    });
    // A new provider signature starts a new non-local lookup: with "save lyrics" off, that lookup
    // is the only one that may run. (The view reloads on the setting change.)
    await t.setSetting('saveLyrics', false);
    await providersOn([['local', true], ['kopuz', true]]);
    await t.setSetting('prioritizeTiming', false);
    await t.sleep(500);
    // The counter is cumulative: read it after the settings change's lookup has settled.
    await t.sleep(300);
    const before = Number(t.$('.lp-root').dataset.lpLookups || 0);
    window.__pgLocalReads = 0;
    const r = t.$('.lp-root').getBoundingClientRect();
    const openList = async () => {
      const pop = t.$('.lp-srcpop');
      if (pop && !pop.hidden) t.key('Esc', document.body);
      await t.sleep(60);
      t.$('.lp-root').dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: r.left + 12, clientY: r.bottom - 20 }));
      await t.sleep(30);
      t.click(t.$('.lp-src'));
      await t.waitFor('.lp-srcpop:not([hidden])', 1500);
      await t.sleep(250);
    };
    await openList();
    await openList();
    t.equal(window.__pgLocalReads, 2, 'each of the two lookups must ask the local file again');
    // The non-local answer is remembered: no new source lookup may run for either call.
    t.equal(Number(t.$('.lp-root').dataset.lpLookups || 0), before, 'the two lookups must not ask a source again');
    if (t.$('.lp-srcpop') && !t.$('.lp-srcpop').hidden) t.key('Esc', document.body);
    await t.setSetting('prioritizeTiming', true);
    await t.setSetting('saveLyrics', true);
    delete window.__pgLyricFiles;
    delete window.__pgLocalReads;
  });

  // What nobody sees is not drawn, and everything that can be seen is.
  await t.check('only the lines in reach of the view are drawn, and a line change ends clean', async () => {
    await openRightbar();
    await t.kopuz.player.pause();
    await t.setSetting('motion', 'full');
    const wrap = rootEl().parentElement;
    const before = wrap.getAttribute('style');
    wrap.style.cssText = 'flex:0 0 auto;width:420px;height:600px';
    const two = (n) => String(n).padStart(2, '0');
    const text = Array.from({ length: 60 }, (_, i) => `[${two(Math.floor(i / 20))}:${two((i % 20) * 3)}.00]Long song line ${i}`).join('\n');
    await setFile('long.lrc', text);
    t.assert(await waitLine('Long song line 59', 4000), 'the long song must show');
    // A jump over half the song glides for a while: wait until the view stands still.
    const go = async (i) => {
      await t.kopuz.player.seek(i * 3000 + 500);
      for (let at = '', n = 0; n < 40; n += 1) {
        await t.sleep(200);
        const now = t.$('.lp-lines').style.transform;
        if (now === at) break;
        at = now;
      }
      await t.sleep(700);
    };
    const drawn = (el) => getComputedStyle(el).visibility === 'visible';
    const wrong = () => {
      const s = t.$('.lp-stage').getBoundingClientRect();
      return t.$$('.lp-line').filter((el) => {
        const r = el.getBoundingClientRect();
        const lit = Number(getComputedStyle(el).opacity) > 0;
        return lit && r.bottom > s.top && r.top < s.bottom && !drawn(el);
      }).map((el) => el.textContent.trim());
    };
    await go(30);
    t.equal(t.$('.lp-line.lp-on').textContent.trim(), 'Long song line 30', 'line 30 must be current');
    t.equal(wrong(), [], 'every line in the view must be drawn');
    t.assert(!drawn(viewLine('Long song line 0')) && !drawn(viewLine('Long song line 59')), 'the far ends must not be drawn');
    t.assert(!t.$('.lp-stage').classList.contains('lp-open'), 'with lines up to the edges the soft edges must stay');
    await go(3);
    t.equal(wrong(), [], 'after a jump back the lines there must be drawn');
    t.assert(!drawn(viewLine('Long song line 30')), 'and the ones left behind not any more');
    const held = t.$('.lp-lines').getAnimations({ subtree: true })
      .filter((a) => a.effect.getComputedTiming().endTime !== Infinity && a.playState !== 'finished');
    t.equal(held.length, 0, 'no fade may be left half-way');
    t.equal(Number(getComputedStyle(t.$('.lp-line.lp-on')).opacity), 1, 'the current line must be fully lit');
    // With the lines after the current one hidden and few before it nothing reaches the edges of the view.
    await t.setSetting('linesBefore', '1');
    await t.setSetting('linesAfter', '0');
    await go(30);
    await go(31);
    t.assert(t.$('.lp-stage').classList.contains('lp-open'), 'without a line in the edges the soft edges must be off');
    const left = t.$$('.lp-line').filter(drawn).length;
    t.assert(left <= 3, `the hidden lines must not be drawn, got ${left}`);
    t.equal(wrong(), [], 'the shown lines must be drawn');
    await t.setSetting('linesBefore', 'all');
    await t.setSetting('linesAfter', 'all');
    await t.sleep(700);
    t.equal(wrong(), [], 'shown again, every line in the view must be drawn');
    await t.setSetting('motion', 'auto');
    wrap.setAttribute('style', before || '');
    await t.sleep(100);
  });

  // Words are boxes of their own, and boxes follow the line's direction, not their text's.
  await t.check('Arabic words timed one by one stand from right to left, English ones from left to right', async () => {
    await openRightbar();
    await t.kopuz.player.pause();
    await t.kopuz.player.seek(0);
    await setFile('rtl.elrc', '[00:01.00]<00:01.00>\u0643\u0644 <00:01.40>\u0646\u0647\u0631 <00:01.80>\u0627\u0633\u0645\n[00:04.00]<00:04.00>One <00:04.40>two <00:04.80>three');
    t.assert(await waitLine('One two three', 4000), 'the word-timed file must show');
    const lefts = (text) => [...viewLine(text).querySelectorAll('.lp-u')].map((u) => u.getBoundingClientRect().left);
    const ar = lefts('\u0643\u0644 \u0646\u0647\u0631 \u0627\u0633\u0645');
    const en = lefts('One two three');
    t.assert(ar.length === 3 && ar[0] > ar[1] && ar[1] > ar[2], `the Arabic words must run right to left, got ${ar.map(Math.round)}`);
    t.assert(en.length === 3 && en[0] < en[1] && en[1] < en[2], `the English words must run left to right, got ${en.map(Math.round)}`);
  });

  // ---- Long lines, long words and translations ------------------------------
  // The largest text size with the largest current-line enlargement must not push a line past the
  // text area: a line that fills the width wraps instead of growing off screen, in a narrow panel
  // and in a wide view, and Content width (%) stays a share of the view, not of the window.
  await t.check('long lines, long words and translations wrap inside the text area at 130 % / 160 %', async () => {
    await openRightbar();
    await t.kopuz.player.pause();
    await t.kopuz.player.next();
    await t.kopuz.player.next();
    await t.sleep(400);
    await t.setSetting('karaoke', 'word');
    await t.setSetting('activeScale', 130);
    await t.setSetting('fontScale', 160);
    await t.setSetting('contentWidth', 82);
    await t.setSetting('align', 'left');
    await t.sleep(150);

    const stamp = (ms) => {
      const s = Math.floor(ms / 1000);
      return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${String(Math.floor((ms % 1000) / 10)).padStart(2, '0')}`;
    };
    const longText = 'so many words in this one sung line that it cannot possibly fit on a single row of a narrow panel';
    const longWord = 'Supercalifragilisticexpialidociouswithoutanybreakatallinthemiddleofthisverylongword';
    const cjk = '君の名前を呼んでいる夜明けまでずっと離さないでいてくれたらいいのになあ';
    const longUnits = longText.split(' ').map((w, i) => `<${stamp(1000 + i * 200)}>${w}`).join(' ');
    const elrc = [
      `[${stamp(1000)}]${longUnits}`,
      `[${stamp(8000)}]<${stamp(8000)}>${longWord}`,
      `[${stamp(11000)}]<${stamp(11000)}>${cjk}`,
    ].join('\n');
    await t.kopuz.player.seek(0);
    await setFile('wrap.elrc', elrc);
    t.assert(await waitLine(longText, 4000), 'the word-timed long line must show');
    // The line now carries its translation row too, so match on the text it starts with.
    const lineStarting = (text) => [...document.querySelectorAll('.lp-line')].find((el) => (el.textContent || '').trim().startsWith(text));

    // A hand-written translation layer through the editor's own Paste translation, one row per line.
    const clipDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => '' } });
    try {
      t.key('E');
      await t.waitFor('.lp-ed-row', 3000);
      t.click(t.$('.lp-ed-trans'));
      const pasteBox = await t.waitFor('.lp-ed-pastebox', 1500).catch(() => null);
      t.assert(pasteBox && !pasteBox.hidden, 'the translation paste box must open');
      pasteBox.value = `${longText} ${longText}\n${longWord} ${longWord}\n${cjk} と その となり`;
      t.click(t.$('.lp-ed-paste-go'));
      await t.sleep(120);
      t.click(t.$('.lp-ed-done'));
      await t.sleep(600);
    } finally {
      if (clipDesc) Object.defineProperty(navigator, 'clipboard', clipDesc);
      else delete navigator.clipboard;
    }
    // The saved edit carries its translation; the setting only decides whether the rows show, and
    // this path never asks an AI service.
    await t.setSetting('translate', true);
    await t.sleep(300);
    const waitRows = async () => {
      const t0 = Date.now();
      for (;;) {
        const rows = [...document.querySelectorAll('.lp-line .lp-xl')].filter((r) => !r.hidden && r.textContent.trim());
        if (rows.length >= 2 || Date.now() - t0 > 4000) return rows;
        await t.sleep(50);
      }
    };
    t.assert((await waitRows()).length >= 2, 'the translation rows must show');
    t.assert(lineStarting(longText), 'the edited lines must come back after Done');

    const area = () => {
      const box = t.$('.lp-lines');
      const cs = getComputedStyle(box);
      const r = box.getBoundingClientRect();
      return { left: r.left + parseFloat(cs.paddingLeft), right: r.right - parseFloat(cs.paddingRight), view: t.$('.lp-root').getBoundingClientRect() };
    };
    const problems = [];
    const check = (where, text) => {
      const a = area();
      const got = a.right - a.left;
      if (Math.abs(got - a.view.width * 0.82) > 2) {
        problems.push(`${where}: the text area (${Math.round(got)} of ${Math.round(a.view.width)}) is not 82 % of the view`);
      }
      let prev = null;
      for (const el of t.$$('.lp-line')) {
        const label = `line "${el.textContent.trim().slice(0, 24)}"`;
        const r = el.getBoundingClientRect();
        if (prev && r.top < prev.bottom - 1) {
          problems.push(`${where}: ${label} overlaps the line above it by ${Math.round(prev.bottom - r.top)} px`);
        }
        prev = r;
        if (r.left < a.left - 1 || r.right > a.right + 1) {
          problems.push(`${where}: ${label} spans ${Math.round(r.left)}..${Math.round(r.right)}, outside ${Math.round(a.left)}..${Math.round(a.right)}`);
        }
        for (const row of el.querySelectorAll('.lp-xl')) {
          if (row.hidden || !row.textContent.trim()) continue;
          const rr = row.getBoundingClientRect();
          if (rr.left < a.left - 1 || rr.right > a.right + 1) {
            problems.push(`${where}: the translation of ${label} spans ${Math.round(rr.left)}..${Math.round(rr.right)}, outside the area`);
          }
        }
      }
      const el = t.$$('.lp-line').find((x) => (x.textContent || '').trim().startsWith(text));
      if (!el) {
        problems.push(`"${text.slice(0, 20)}" is not shown`);
      } else {
        const lh = parseFloat(getComputedStyle(el).lineHeight);
        const h = el.getBoundingClientRect().height;
        if (!(h > lh * 1.5)) problems.push(`${where}: the long line does not wrap (height ${Math.round(h)} against one row of ${Math.round(lh)})`);
      }
    };

    const wrap = rootEl().parentElement;
    for (const w of [320, 1000]) {
      wrap.style.flex = '0 0 auto';
      wrap.style.width = `${w}px`;
      wrap.style.height = '700px';
      await t.sleep(300);
      for (const [at, text, what] of [[1500, longText, 'long line current'], [8500, longWord, 'long word current'], [11500, cjk, 'CJK line current']]) {
        await t.kopuz.player.seek(at);
        await t.sleep(600);
        check(`${w} px view, ${what}`, text);
      }
    }
    // Back to the defaults the other checks expect.
    wrap.removeAttribute('style');
    await t.setSetting('translate', false);
    await t.setSetting('fontScale', 100);
    await t.setSetting('activeScale', 100);
    await t.setSetting('contentWidth', 82);
    await t.sleep(200);
    t.assert(!problems.length, problems.slice(0, 12).join('; '));
  });

  // Leave the page as the plugin found it: the tests own every host wrapper, and the harness
  // compares the element count before enable with the count after disable.
  await clearHosts();
}
