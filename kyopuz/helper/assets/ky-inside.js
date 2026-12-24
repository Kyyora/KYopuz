/* The lyrics page inside Kopuz's WinUI app: what it takes from the host (`ky.inside`: the place and
   its colours; `ky.behind`: other windows cover it) and passes back to it (keys, Ctrl+wheel, Lyrics+'s settings opening and closing). The
   other end is `OnMessage` in apps/winui/KY/KyHost.cs. */
(function () {
  'use strict';
  var root = document.documentElement;
  var host = window.chrome && window.chrome.webview;
  if (!window.ky) return;
  function say(text) { if (host) host.postMessage(text); }

  window.ky.inside = function (at, dark, c) {
    var s = root.style;
    function mix(a, share, b) { return 'color-mix(in srgb, ' + a + ' ' + share + '%, ' + b + ')'; }
    root.dataset.kyAt = at;
    root.classList.toggle('ky-light', !dark);
    s.setProperty('color-scheme', dark ? 'dark' : 'light');
    s.setProperty('--ky-bg', c[0]);
    s.setProperty('--ky-text', c[3]);
    s.setProperty('--ky-text-muted', c[4]);
    s.setProperty('--text-primary', c[3]);
    s.setProperty('--color-slate-400', c[4]);
    s.setProperty('--color-slate-500', c[2]);
    s.setProperty('--color-indigo-500', c[5]);
    /* The same shares as lyricstheme.rs. */
    s.setProperty('--surface-chrome', mix(c[1], 43, c[0]));
    s.setProperty('--surface-chrome-raised', mix(c[1], 78, c[0]));
    s.setProperty('--surface-field', mix(c[3], 6, c[1]));
  };

  /* Behind other windows the lyrics stay in step but are drawn about twelve times a second, which saves most of
     their cost. The scripts that come later (the runtime, Lyrics+) take their frames from here. */
  var frame = window.requestAnimationFrame.bind(window), drop = window.cancelAnimationFrame.bind(window);
  var behind = false, held = {}, last = 0;
  function run(id) {
    var h = held[id];
    clearTimeout(h.timer);
    h.frame = h.frame || frame(function (now) { delete held[id]; h.fn(now); });
  }
  window.requestAnimationFrame = function (fn) {
    if (!behind) return frame(fn);
    var id = --last;   // the browser's own numbers are positive
    held[id] = { fn: fn, frame: 0, timer: setTimeout(run, 70, id) };
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    var h = held[id];
    if (!h) { drop(id); return; }
    clearTimeout(h.timer);
    if (h.frame) drop(h.frame);
    delete held[id];
  };
  window.ky.behind = function (on) {
    behind = !!on;
    root.classList.toggle('ky-behind', behind);
    if (!behind) Object.keys(held).forEach(run);
  };

  /* "Kopuz's own lyrics" in Lyrics+'s settings: the app takes its place back and this page ends. */
  window.ky.native = function () { say('native'); };

  /* Keys nobody on the page wanted are the app's shortcuts. The page's own handlers may run after
     this one, so whether the key was taken is asked once they are all done. */
  window.addEventListener('keydown', function (e) {
    var t = e.target;
    if (e.isComposing || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) return;
    if (e.keyCode === 16 || e.keyCode === 17 || e.keyCode === 18 || e.keyCode === 9) return;
    var press = (e.keyCode === 32 || e.keyCode === 13) && t && t.closest && t.closest('button, a, [role="button"]');
    if (press && !e.ctrlKey && !e.altKey) return;
    setTimeout(function () {
      if (!e.defaultPrevented) say('key ' + e.keyCode + ' ' + ((e.ctrlKey ? 1 : 0) | (e.altKey ? 2 : 0) | (e.shiftKey ? 4 : 0)));
    }, 0);
  });

  var turned = 0;
  window.addEventListener('wheel', function (e) {
    if (!e.ctrlKey) { turned = 0; return; }
    e.preventDefault();
    turned += e.deltaMode ? e.deltaY * 40 : e.deltaY;
    if (Math.abs(turned) < 60) return;
    say('zoom ' + (turned < 0 ? 1 : -1));
    turned = 0;
  }, { passive: false, capture: true });

  /* Lyrics+'s settings window: `.lp-set` on the body, hidden or not. The page is shown again once it has
     its new size and, when it covers the app, knows where the lyrics place is (`ky.room`). */
  var wide = false, win = null, settle = 0, roomy = false, sized = false;
  window.ky.room = function (x, y, w, h) {
    [['x', x], ['y', y], ['w', w], ['h', h]].forEach(function (v) { root.style.setProperty('--ky-' + v[0], v[1] + 'px'); });
    roomy = true;
    shown();
  };
  function shown() {
    if (root.classList.contains('ky-moving') && sized && (roomy || !wide)) requestAnimationFrame(moved);
  }
  function moved() {
    clearTimeout(settle);
    root.classList.remove('ky-moving');
  }
  function look() {
    var set = document.querySelector('.lp-set');
    if (set && set !== win) {
      win = set;
      new MutationObserver(look).observe(set, { attributes: true, attributeFilter: ['hidden'] });
    }
    var open = !!(set && !set.hidden);
    if (open === wide) return;
    wide = open;
    roomy = sized = false;
    root.classList.add('ky-moving');
    root.classList.toggle('ky-wide', open);
    clearTimeout(settle);
    settle = setTimeout(moved, 400);   // no resize came: show it anyway
    say('wide ' + (open ? 1 : 0));
  }
  window.addEventListener('resize', function () { sized = true; shown(); });
  new MutationObserver(look).observe(document.body, { childList: true });
})();
