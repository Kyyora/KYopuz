/// <reference path="./types/kopuz.d.ts" />
// Lyrics+ for Kopuz: the data layer.
//
// Sections, top to bottom:
//   1. Constants and pure helpers (matching, LRC and TTML parsing, prompts, song identity)
//   2. Settings, network and storage helpers
//   3. Saved data (kopuz.db): the lyrics, xlat, tracks and edits rows
//   4. Lyric sources: kopuz, lrclib, paxsenix, lyricsplus, unison
//   5. Lyrics orchestrator (getLyrics)
//   6. Playback clock and track watcher
//   7. Translation and pronunciation (AI providers and free translators)
//   8. LP, the object the view uses
//   9. Settings window: its own nine pages, tables and lazy build
//  10. View: the lyrics overlay
//  11. Editor: the in-place lyrics editor
//  12. Player-bar strip
//  13. Wiring
//
// Nothing is fetched on activate or on a track change. Requests start only when a
// consumer calls LP.getLyrics or LP.translate. Lyrics+ reimplements the design of
// ivLyrics (LGPL-2.1) from its spec; no code is copied.

const UA = 'KopuzModHost lyrics-plus/0.4.1';
const DAY = 86400;
const LYRICS_TTL = 30 * DAY;
const SEARCH_TTL = 7 * DAY;
const XLAT_TTL = 30 * DAY;
const MODELS_TTL = DAY;
const LOCAL_MODEL_MS = 10 * 60000;   // a local server's model list is re-read after this (the user may load another model)
const SOURCE_TIMEOUT_MS = 10000;
const NEG_TTL_MS = DAY * 1000;
const NEG_MAX = 200;
const FAILED_MS = 60000;              // a saved result with a source failure is asked again after this
const RECHECK_MS = 7 * DAY * 1000;    // a saved line or plain result is re-checked after this
const FINAL_TYPE = { char: true, word: true };   // letter or word lyrics with no failure are never re-asked
const EASE_MS = 300;
const SNAP_MS = 500;
const JUMP_NEAR_MS = 700;     // a report this close to where our own seek went is the answer to it
const JUMP_WAIT_MS = 1500;    // how long that answer may take
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const LP_MIRRORS = ['https://lyricsplus.prjktla.my.id', 'https://lyrics.geeked.wtf'];
const SUPPORTED = ['local', 'kopuz', 'lrclib', 'paxsenix', 'lyricsplus', 'unison'];
const RANK = { char: 0, word: 1, line: 2, plain: 3 };
const LANG_NAMES = {
  en: 'English', ko: 'Korean', ja: 'Japanese', 'zh-CN': 'Simplified Chinese', 'zh-TW': 'Traditional Chinese',
  es: 'Spanish', pt: 'Portuguese', fr: 'French', de: 'German', it: 'Italian', ru: 'Russian', tr: 'Turkish',
  ar: 'Arabic', hi: 'Hindi', id: 'Indonesian', vi: 'Vietnamese', th: 'Thai', pl: 'Polish', nl: 'Dutch', uk: 'Ukrainian',
};
const DEEPL_TARGET = { 'ZH-CN': 'ZH-HANS', 'ZH-TW': 'ZH-HANT', EN: 'EN-US', PT: 'PT-PT' };
const BING_TARGET = { 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant' };
// OpenAI-compatible providers. maxKey: the output-limit field the provider expects.
const OPENAI_PRESETS = {
  openai: { name: 'OpenAI', base: 'https://api.openai.com/v1', model: '', maxKey: 'max_completion_tokens' },
  groq: { name: 'Groq', base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  openrouter: {
    name: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: '',
    headers: { 'HTTP-Referer': 'https://github.com/Kyyora/KYopuz', 'X-Title': 'Lyrics+' },
  },
  perplexity: { name: 'Perplexity', base: 'https://api.perplexity.ai', model: 'sonar-pro' },
  nim: { name: 'NVIDIA NIM', base: 'https://integrate.api.nvidia.com/v1', model: '' },
  'paxsenix-ai': { name: 'Paxsenix AI', base: 'https://api.paxsenix.org/v1', model: '' },
};
// OpenRouter model ids that are free (":free" suffix or zero prompt and completion price), so the
// settings picker can tag them after the fetched list is cached.
const freeModels = new Set();
// Local OpenAI-compatible servers on this computer: no key needed. `base` is the default
// address; `load` completes "no model found; ..." in the error. Only localhost is accepted (localPreset).
const LOCAL_PRESETS = {
  ollama: { name: 'Ollama', base: 'http://localhost:11434/v1', load: 'pull one' },
  lmstudio: { name: 'LM Studio', base: 'http://localhost:1234/v1', load: 'load one' },
  local: { name: 'Local server', base: '', load: 'load one' },
};
const LOCAL_URL = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:\/[\w.~\/-]*)?$/i;

// Lyrics providers and the karaoke types each can supply. A type checkbox a source cannot
// supply is drawn as a dot in the settings window (Providers tab).
const PROVIDER_TYPES = {
  local: ['char', 'word', 'line', 'plain'],
  kopuz: ['word', 'line', 'plain'],
  lrclib: ['word', 'line', 'plain'],
  paxsenix: ['char', 'word', 'line', 'plain'],
  lyricsplus: ['word', 'line', 'plain'],
  unison: ['char', 'word', 'line', 'plain'],
};
const TYPES = ['char', 'word', 'line', 'plain'];
const TYPE_NAMES = { char: 'Letter', word: 'Word', line: 'Line', plain: 'Plain' };
// The legacy `sources` default and the `providers` default. Migration compares the current
// value to these, so a JSON string that matches byte for byte is the only one migrated.
const DEFAULT_SOURCES = SUPPORTED.join(',');
const DEFAULT_PROVIDERS = SUPPORTED.map((id) => ({ id, on: true, types: { char: true, word: true, line: true, plain: true } }));
// AI providers in fallback order. Each keeps its own keys in aiKeys; a provider that is rate
// limited, refuses or is unreachable falls through to the next enabled one.
const AI_PROVIDER_ORDER = ['google', 'bing', 'deepl', 'gemini', 'anthropic', 'openai', 'groq', 'openrouter', 'perplexity', 'nim', 'paxsenix-ai', 'ollama', 'lmstudio', 'local'];
const AI_NAMES = {
  google: 'Google Translate', bing: 'Bing', deepl: 'DeepL', gemini: 'Google Gemini', anthropic: 'Anthropic',
  openai: 'OpenAI', groq: 'Groq', openrouter: 'OpenRouter', perplexity: 'Perplexity', nim: 'NVIDIA NIM',
  'paxsenix-ai': 'Paxsenix AI', ollama: 'Ollama', lmstudio: 'LM Studio', local: 'Local server',
};
const AI_KEYLESS = { google: true, bing: true, ollama: true, lmstudio: true, local: true };
const NO_MODEL = { google: true, bing: true, deepl: true };   // translators, not chat models
const AI_PHONETIC = { deepl: false, bing: false };   // every other provider can write a pronunciation
const DEFAULT_AI_PROVIDERS = AI_PROVIDER_ORDER.map((id) => ({ id, on: id === 'google', model: '', baseUrl: '' }));
const PLUGIN_VERSION = '0.8.0';

// ---- 1. Constants and pure helpers ----------------------------------------

/** A timed line. Fields not given default to "no tags". */
const line = (startMs, endMs, text, extra = {}) => ({ startMs, endMs, text, oppositeTurn: false, background: false, ...extra });
/** A normalized lyric result (see the NormalizedLyrics shape in the docs). */
const make = (source, type, lines, extra = {}) => ({ source, type, lines, ...extra });
/** The karaoke type of a list of lines: the unit type when any line has units, else line timing. */
const unitType = (lines, unit) => (lines.some((l) => l.units && l.units.length) ? unit : 'line');
/** Drop the last unit's join flag and any internal fields. */
const finish = (units) => { units.forEach((u, i) => { u.joinNext = !!u.joinNext && i < units.length - 1; }); return units; };
/** Words of a line, with a space between words unless the previous one joins. */
const joinUnits = (units) => units.reduce((s, u, i) => s + (i && !units[i - 1].joinNext ? ' ' : '') + u.text, '');
const plainLines = (text) => String(text).replace(/\s+$/, '').split(/\r?\n/).map((t) => line(0, 0, t.trim()));

const norm = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function jaroWinkler(a, b) {
  if (a === b) return 1;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array(a.length).fill(false);
  const bm = new Array(b.length).fill(false);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(i + range + 1, b.length); j++) {
      if (bm[j] || a[i] !== b[j]) continue;
      am[i] = bm[j] = true;
      m++;
      break;
    }
  }
  if (!m) return 0;
  let t = 0;
  for (let i = 0, k = 0; i < a.length; i++) {
    if (!am[i]) continue;
    while (!bm[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const jaro = (m / a.length + m / b.length + (m - t / 2) / m) / 3;
  let p = 0;
  while (p < 4 && a[p] && a[p] === b[p]) p++;
  return jaro + p * 0.1 * (1 - jaro);
}

/** Similarity of two names, 0..1: equal 1, one contains the other 0.99, else Jaro-Winkler. */
function textSim(a, b) {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x))) return 0.99;
  return jaroWinkler(x, y);
}

/** FNV-1a over NFC text, plus the length: a short content key. */
function fnv1a(s) {
  const text = String(s).normalize('NFC');
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(36)}:${text.length}`;
}

/** cyrb53: a fast, non-crypto 53-bit string hash (two 32-bit halves), as a short base-36 string. */
function cyrb53(str, seed = 0) {
  const text = String(str).normalize('NFC');
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

// Song identity. Saved lyrics and per-track state are keyed by the song, not by row.key, so a
// moved file, or a Jellyfin copy and a local copy of the same song, share them. Title and artist
// are normalised (NFKC, lower case, no feature credit, one space) and the length becomes part of
// the key as a 4-second bucket; the length is also stored in the row and checked within ±3 s.
// "live" and "remastered" stay: those are different recordings, and the length separates them.

const FEAT_BRACKET = /[(\[]\s*(?:feat|ft)\b\.?[^)\]]*[)\]]/gi;
const FT_TAIL = /\s+(?:feat|ft)\.\s.*$/i;   // the dot is required: "Feat Of Strength" is a title
/** A normalised name: NFKC, lower case, no feature credit, one space between words. */
const normName = (s) => String(s || '').normalize('NFKC').toLowerCase()
  .replace(FEAT_BRACKET, ' ').replace(FT_TAIL, ' ').replace(/\s+/g, ' ').trim();
/** The first artist of an artist list ("A & B", "A, B", "A / B"). */
function normArtist(s) {
  const t = normName(s);
  const cut = t.search(/[,;]|\s&\s|\s\/\s/);
  return (cut >= 0 ? t.slice(0, cut) : t).trim();
}
/** The 4-second length bucket of a duration in ms. */
const bucketOf = (ms) => Math.round((Number(ms) || 0) / 4000);
/** The saved-data key of a track. An empty title falls back to row.key, so nothing merges wrongly. */
function songId(track) {
  const title = normName(track.title);
  if (!title) return `key:${track.key}`;
  return `${title}|${normArtist(track.artist)}|${bucketOf(track.durationMs)}`;
}
/** The ids to look up for a track: its own bucket first, then the neighbours, so a length a couple of seconds off still matches. */
function songIds(track) {
  const title = normName(track.title);
  if (!title || !Number(track.durationMs)) return [songId(track)];
  const b = bucketOf(track.durationMs);
  return [b, b - 1, b + 1].map((k) => `${title}|${normArtist(track.artist)}|${k}`);
}

const trackFromRow = (row) => ({
  key: String(row.key || ''),
  title: String(row.title || ''),
  artist: String(row.artist || ''),
  album: String(row.album || ''),
  durationMs: Number(row.durationMs) || 0,
});
const isRadio = (row) => row.kind === 'TRACK_KIND_RADIO';

/** One LRC timestamp in ms: mm:ss, mm:ss.x / .xx / .xxx or the foobar style mm:ss:xx (centiseconds). */
function stampMs(m, s) {
  const parts = String(s).split(/[.:]/);
  const frac = parts[1] ? `0.${parts[1]}` : '0';
  return Math.round((Number(m) * 60 + Number(parts[0]) + Number(frac)) * 1000);
}

const LRC_LEAD = /^((?:\[\d+:\d+(?:[.:]\d+)?\])+)/;
const LRC_STAMP = /\[(\d+):(\d+(?:[.:]\d+)?)\]/g;
// <mm:ss.xx>word (enhanced LRC) and [mm:ss.xx]word (the A2 / foobar extension) inside one line.
const LRC_WORD = /<(\d+):(\d+(?:[.:]\d+)?)>|\[(\d+):(\d+(?:[.:]\d+)?)\]/g;
const wordMs = (m) => (m[1] ? stampMs(m[1], m[2]) : stampMs(m[3], m[4]));

/**
 * Word units inside one line: "<mm:ss.xx>word" pairs, or the A2 form "[mm:ss.xx]word" (also mixed).
 * Text before the first stamp belongs to the line start. Null when the line has no word tags.
 */
function lrcWords(body, startMs, endMs) {
  const marks = [...body.matchAll(LRC_WORD)];
  if (!marks.length) return null;
  const units = [];
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    const next = marks[i + 1];
    const text = body.slice(m.index + m[0].length, next ? next.index : body.length).trim();
    if (!text) continue;
    units.push({ text, startMs: wordMs(m), endMs: next ? wordMs(next) : endMs, joinNext: false });
  }
  const head = body.slice(0, marks[0].index).trim();
  if (head) units.unshift({ text: head, startMs, endMs: units[0] ? units[0].startMs : endMs, joinNext: false });
  return units.length ? units : null;
}

/**
 * Parse LRC text. Lines keep their order; a line with several leading tags repeats. `[offset:+ms]`
 * shows the words that many ms sooner and a negative value later (the LRC standard: the tag is
 * subtracted from every stamp); metadata tags are skipped; a file with no timestamps gives no
 * lines (the caller falls back to plain text).
 */
function lrcLines(text) {
  const src = String(text);
  const om = /\[\s*offset\s*:\s*([+-]?\d+)\s*\]/i.exec(src);
  const off = om ? Number(om[1]) || 0 : 0;
  const rows = [];
  for (const raw of src.split(/\r?\n/)) {
    const lead = LRC_LEAD.exec(raw);
    if (!lead) continue;
    const body = raw.slice(lead[1].length);
    for (const m of lead[1].matchAll(LRC_STAMP)) rows.push({ at: stampMs(m[1], m[2]), body });
  }
  rows.sort((a, b) => a.at - b.at);
  // A positive offset means "show it sooner", so it is subtracted from the stamps.
  const shift = (ms) => Math.max(0, ms - off);
  return rows.map((r, i) => {
    const startMs = shift(r.at);
    const endMs = i + 1 < rows.length ? Math.max(startMs, shift(rows[i + 1].at)) : startMs + 5000;
    const units = lrcWords(r.body, r.at, rows[i + 1] ? rows[i + 1].at : r.at + 5000);
    if (units) {
      for (const u of units) { u.startMs = shift(u.startMs); u.endMs = Math.max(u.startMs, shift(u.endMs)); }
      return line(startMs, endMs, units.map((u) => u.text).join(' '), { units });
    }
    return line(startMs, endMs, r.body.replace(/<(\d+):(\d+(?:[.:]\d+)?)>/g, '').replace(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g, '').trim());
  });
}

/** TTML / SMIL clock values: "hh:mm:ss.mmm", "mm:ss.mmm", "1.5s", "150ms". NaN when unreadable. */
function ttmlMs(v) {
  const s = String(v ?? '').trim();
  let m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (m) return Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000);
  m = /^(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (m) return Math.round((Number(m[1]) * 60 + Number(m[2])) * 1000);
  m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s);
  if (m) return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 's']);
  return NaN;
}

/** Walk TTML spans. A span with a background role goes to the background list (bg: true). */
function ttmlUnits(el, out, inBg) {
  let last = null;
  for (const n of el.childNodes) {
    if (n.nodeType === 3) {
      if (last && /\s/.test(n.nodeValue)) last.joinNext = false;
      continue;
    }
    if (n.nodeType !== 1 || n.localName !== 'span') continue;
    const bg = inBg || (n.getAttribute('ttm:role') || n.getAttribute('role')) === 'x-bg';
    if (n.getElementsByTagNameNS('*', 'span').length) {
      last = ttmlUnits(n, out, bg) || last;
      continue;
    }
    const raw = n.textContent;
    const text = raw.trim();
    const startMs = ttmlMs(n.getAttribute('begin'));
    if (!text || Number.isNaN(startMs)) continue;
    let endMs = ttmlMs(n.getAttribute('end'));
    if (Number.isNaN(endMs)) endMs = startMs + (ttmlMs(n.getAttribute('dur')) || 0);
    // A space inside the span (`<span>One </span>`) separates words just like one between spans.
    if (last && /^\s/.test(raw)) last.joinNext = false;
    last = { text, startMs, endMs, joinNext: !/\s$/.test(raw), bg };
    out.push(last);
  }
  return last;
}

/** Parse TTML (Unison). Null when the XML does not parse. */
function ttmlLines(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return null;
  const clean = (u) => ({ text: u.text, startMs: u.startMs, endMs: u.endMs, joinNext: u.joinNext });
  // Who sings: the first singer keeps the usual side, any other takes the opposite one. "v1000" is everyone at once.
  const TTM = 'http://www.w3.org/ns/ttml#metadata';
  const agentOf = (el) => el && el.getAttribute ? (el.getAttributeNS(TTM, 'agent') || el.getAttribute('ttm:agent') || '') : '';
  let first = '';
  return [...doc.getElementsByTagNameNS('*', 'p')].map((p) => {
    const agent = agentOf(p) || agentOf(p.parentNode);
    if (agent && agent !== 'v1000' && !first) first = agent;
    const all = [];
    ttmlUnits(p, all, false);
    const units = finish(all.filter((u) => !u.bg).map(clean));
    const bgUnits = finish(all.filter((u) => u.bg).map(clean));
    const begin = ttmlMs(p.getAttribute('begin'));
    const end = ttmlMs(p.getAttribute('end'));
    const extra = {};
    if (agent) extra.agent = agent;
    if (agent && first && agent !== first && agent !== 'v1000') extra.oppositeTurn = true;
    if (units.length) extra.units = units;
    if (bgUnits.length) {
      extra.bg = [{ text: joinUnits(bgUnits), startMs: bgUnits[0].startMs, endMs: bgUnits[bgUnits.length - 1].endMs, units: bgUnits }];
    }
    const startMs = Number.isNaN(begin) ? (units[0] ? units[0].startMs : 0) : begin;
    const endMs = Number.isNaN(end) ? (units.length ? units[units.length - 1].endMs : startMs) : end;
    const text = units.length ? joinUnits(units) : p.textContent.replace(/\s+/g, ' ').trim();
    return line(startMs, endMs, text, extra);
  });
}

/** How fine a parsed local file's timing is: char > word > line > plain (the same ranks as RANK). */
function timingOf(lines) {
  const units = lines.filter((l) => l.units && l.units.length).flatMap((l) => l.units);
  if (!units.length) return lines.some((l) => Number(l.startMs) || Number(l.endMs)) ? 'line' : 'plain';
  return units.every((u) => [...String(u.text).trim()].length <= 1) ? 'char' : 'word';
}

/** The extension of a file name, lower case, or ''. */
const extOf = (name) => {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
};

/**
 * One local lyrics file as a normalized result body: TTML from its markup, LRC from its stamps,
 * else plain text. Null when the file has no lyrics (no text, or only metadata tags).
 */
function parseLocalText(text, ext) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  if (!src.trim()) return null;
  if (ext === 'ttml' || /^\s*(?:<\?xml[^>]*>\s*)?<tt[\s>]/i.test(src)) {
    const l = ttmlLines(src);
    if (l && l.length) return { type: timingOf(l), lines: l };
  }
  const l = lrcLines(src);
  if (l.length) return { type: timingOf(l), lines: l };
  const p = plainLines(src);
  return p.some((x) => String(x.text || '').trim()) ? { type: 'plain', lines: p } : null;
}

/** The sidecar file with the finest timing; the order given wins a tie. */
function pickLocalFile(files) {
  let best = null;
  for (const f of Array.isArray(files) ? files : []) {
    if (!f || typeof f.text !== 'string' || !f.text.trim()) continue;
    const parsed = parseLocalText(f.text, String(f.ext || extOf(f.name)).toLowerCase());
    if (parsed && (!best || RANK[parsed.type] < RANK[best.type])) best = { ...parsed, file: String(f.name || '') };
  }
  return best;
}

/** Kopuz GetLyrics lines. Chunks become word units. */
function kopuzLines(synced, durationMs) {
  return synced.map((l, i) => {
    const startMs = Number(l.startMs) || 0;
    const nextStart = synced[i + 1] ? Number(synced[i + 1].startMs) : (durationMs || startMs + 5000);
    const endMs = l.endMs != null ? Number(l.endMs) : nextStart;
    const chunks = (l.chunks || []).filter((c) => String(c.text || '').trim());
    const units = chunks.map((c, j) => ({
      text: c.text.trim(),
      startMs: Number(c.startMs) || 0,
      endMs: j + 1 < chunks.length ? Number(chunks[j + 1].startMs) || 0 : endMs,
      joinNext: false,
    }));
    return line(startMs, endMs, String(l.text || ''), {
      oppositeTurn: !!l.oppositeTurn,
      background: !!l.background,
      ...(units.length ? { units } : {}),
    });
  });
}

/** One LRCLIB record as a lyric result, or null when it has no lyrics. */
function lrclibResult(hit) {
  const synced = hit && hit.syncedLyrics && String(hit.syncedLyrics).trim() ? lrcLines(hit.syncedLyrics) : [];
  if (synced.some((l) => String(l.text).trim())) return make('lrclib', unitType(synced, 'word'), synced);
  const p = plainLines((hit && hit.plainLyrics) || '');
  return p.some((l) => String(l.text).trim()) ? make('lrclib', 'plain', p) : null;
}

/** Choose the LRCLIB record: title and artist must match, duration within 15 s, synced preferred. */
function pickLrclib(list, track) {
  const want = track.durationMs / 1000;
  const scored = (Array.isArray(list) ? list : []).map((c) => ({
    c,
    ts: textSim(c.trackName || c.name, track.title),
    as: textSim(c.artistName, track.artist),
    dd: want && c.duration ? Math.abs(c.duration - want) : 0,
  })).filter((x) => (x.c.syncedLyrics || x.c.plainLyrics) && !x.c.instrumental
    && x.ts >= 0.9 && (x.as >= 0.9 || (x.ts >= 0.98 && x.as >= 0.8)) && x.dd <= 15);
  scored.sort((a, b) => (!!b.c.syncedLyrics - !!a.c.syncedLyrics) || (b.ts + b.as) - (a.ts + a.as) || a.dd - b.dd);
  const hit = scored[0] && scored[0].c;
  if (!hit) return null;
  if (hit.syncedLyrics) {
    const lines = lrcLines(hit.syncedLyrics);
    if (lines.length) return make('lrclib', unitType(lines, 'word'), lines);
  }
  return hit.plainLyrics ? make('lrclib', 'plain', plainLines(hit.plainLyrics)) : null;
}

/** iTunes candidate for Paxsenix: score per research A.4, accept at 45 or more. */
function bestItunes(results, track) {
  let best = null;
  let bestScore = -Infinity;
  for (const r of Array.isArray(results) ? results : []) {
    const ts = textSim(r.trackName, track.title);
    if (ts < 0.8) continue; // a wrong title must never win on artist alone
    const as = textSim(r.artistName, track.artist);
    const al = textSim(r.collectionName, track.album);
    let s = 70 * ts + (norm(r.trackName) === norm(track.title) ? 18 : 0) + 30 * as + 30 * al;
    if (as < 0.8 && al < 0.8) s -= 72;
    if (track.durationMs && r.trackTimeMillis) {
      const d = Math.abs(r.trackTimeMillis - track.durationMs);
      s += d <= 1000 ? 24 : d <= 3000 ? 18 : d <= 8000 ? 8 : d > 15000 ? -20 : 0;
    }
    if (s > bestScore) { bestScore = s; best = r; }
  }
  return bestScore >= 45 ? best : null;
}

/** Paxsenix words: { text, timestamp, endtime, duration, part }. part joins to the next word. */
const paxUnits = (words) => finish(words.filter((w) => w && typeof w.text === 'string' && w.text.trim()).map((w) => {
  const startMs = Math.round(Number(w.timestamp) || 0);
  return { text: w.text.trim(), startMs, endMs: Math.round(Number(w.endtime) || startMs + (Number(w.duration) || 0)), joinNext: !!w.part };
}));
/** Words from a list that may hold word objects or groups of them. */
const leafWords = (arr) => (Array.isArray(arr) ? arr.flatMap((x) => (Array.isArray(x && x.text) ? x.text : Array.isArray(x) ? x : [x])) : []);

function paxLine(l) {
  const units = paxUnits(leafWords(l.text));
  const bgUnits = paxUnits(leafWords(l.backgroundText));
  const startMs = Math.round(Number(l.timestamp) || (units[0] ? units[0].startMs : 0));
  const endMs = Math.round(Number(l.endtime) || (units.length ? units[units.length - 1].endMs : startMs));
  const extra = { oppositeTurn: !!l.oppositeTurn, background: !!l.background };
  if (l.agent) extra.agent = l.agent;
  if (units.length) extra.units = units;
  if (bgUnits.length) {
    extra.bg = [{ text: joinUnits(bgUnits), startMs: bgUnits[0].startMs, endMs: bgUnits[bgUnits.length - 1].endMs, units: bgUnits }];
  }
  return line(startMs, endMs, typeof l.text === 'string' ? l.text : joinUnits(units), extra);
}

/** Indexes of `idx` grouped into batches of at most maxLines lines and maxChars characters. */
function batchIndexes(idx, list, maxLines, maxChars) {
  const out = [];
  let cur = [];
  let chars = 0;
  for (const i of idx) {
    const len = list[i].length;
    if (cur.length && (cur.length >= maxLines || chars + len > maxChars)) { out.push(cur); cur = []; chars = 0; }
    cur.push(i);
    chars += len;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Model output as lines. Strips code fences and blank lines around the text, but
 * never below the input count. Empty input lines always come back empty.
 * Null when the count does not match.
 */
function parseLines(text, list) {
  const n = list.length;
  const lines = String(text || '').replace(/\r/g, '')
    .replace(/^\s*```[^\n]*\n?/, '').replace(/\n?```\s*$/, '').split('\n');
  while (lines.length > n && !lines[0].trim()) lines.shift();
  while (lines.length > n && !lines[lines.length - 1].trim()) lines.pop();
  if (lines.length !== n) return null;
  return lines.map((t, i) => (list[i].trim() ? t.trim() : ''));
}

/** The system prompt: paraphrases ivLyrics' output contract (research C.2). */
function promptFor(kind, cfg, n) {
  const target = LANG_NAMES[cfg.lang] || cfg.lang;
  const contract = `CRITICAL OUTPUT CONTRACT: Return exactly ${n} lines, one output line for each input line, in the same order. `
    + 'Do not add line numbers, prefixes, explanations, JSON, Markdown, or code fences. An empty input line must produce an empty output line.';
  if (kind === 'phonetic') {
    return `You write pronunciation guides for song lyrics. For each input line, write how it is pronounced, using Latin letters that a reader of ${target} can read (romanize non-Latin scripts). Write the pronunciation only, not a translation. A line already in Latin letters may be repeated. ${contract}`;
  }
  const style = {
    literal: 'close to the literal meaning, keeping the original word order where that still reads naturally',
    adaptive: `adapted so idioms and wordplay make sense in ${target} while keeping the meaning`,
  }[cfg.style] || `natural, idiomatic ${target} that reads like a fluent song lyric`;
  return `You translate song lyrics into ${target}. Style: ${style}. If an input line is already in ${target}, return it unchanged. ${contract}`;
}

/** Throws for a missing key. Keyless providers never call this. */
function requireKey(cfg, label) {
  if (!cfg.keys.length) throw new Error(`Lyrics+: add an API key for ${label} in Settings`);
}

// ---- 2. Settings, network and storage helpers ------------------------------

/** @param {import('kopuz').Kopuz} kopuz */
export default async function activate(kopuz) {
  const warned = new Set();
  const warnings = [];   // a bounded ring of the last warnings, shown on the Debug page
  /** Log a source failure once per message. */
  function warnOnce(id, err) {
    const msg = err && err.message ? err.message : String(err);
    if (warned.has(id + msg)) return;
    warned.add(id + msg);
    warnings.push({ at: Date.now(), text: `${id}: ${msg}` });
    if (warnings.length > 50) warnings.shift();
    kopuz.warn(`lyrics ${id}:`, msg);
  }

  /** Reject after `ms`. The timer is cleared when the work ends or the plugin is disposed. */
  function timed(work, ms) {
    let timer = 0;
    const limit = new Promise((_, reject) => {
      timer = kopuz.setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    });
    return Promise.race([work, limit]).finally(() => kopuz.clearTimer(timer));
  }

  const sleep = (ms) => new Promise((resolve) => kopuz.setTimeout(resolve, ms));

  /** An HTTP failure. `rotate` marks a rejected or rate-limited AI key (429 or 403). */
  function httpError(who, r) {
    // A provider's error text can echo a key, and this text reaches the log and the Debug page.
    let body = String(r.body || '').slice(0, 4096);
    for (const list of [...Object.values(aiKeysMap()), String(kopuz.settings.get('aiKey') || '')]) {
      for (const k of [].concat(list)) if (k) body = body.split(k).join('***');
    }
    const err = new Error(`${who} HTTP ${r.status}: ${body.slice(0, 160)}`);
    err.status = r.status;
    err.rotate = r.status === 429 || r.status === 403;
    return err;
  }

  /** GET JSON. 404 means "no such record" and gives null. Other non-2xx throw. */
  async function getJson(url, { headers, ttl = LYRICS_TTL, timeoutMs = 6000 } = {}) {
    const r = await kopuz.net.fetch({ url, headers, timeoutMs, cacheTtlSec: ttl });
    if (r.status === 404) return null;
    if (r.status < 200 || r.status >= 300) throw httpError(new URL(url).host, r);
    return JSON.parse(r.body);
  }

  /** The timeout of every AI provider call (local models are slow): aiTimeoutSec, 10 to 120 s. */
  const aiTimeoutMs = () => Math.min(120, Math.max(10, Number(kopuz.settings.get('aiTimeoutSec')) || 60)) * 1000;

  async function postJson(url, headers, body, ttl, who) {
    const r = await kopuz.net.fetch({
      url, method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body), timeoutMs: aiTimeoutMs(), cacheTtlSec: ttl,
    });
    if (r.status < 200 || r.status >= 300) throw httpError(who, r);
    return JSON.parse(r.body);
  }

  const allTypes = () => ({ char: true, word: true, line: true, plain: true });

  /**
   * The lyric providers in priority order: { id, on, types }. Parsed from the `providers`
   * JSON setting; when it is empty or broken, the legacy `sources` string is used for one
   * release. An unknown id is dropped with a warning.
   */
  function providerList() {
    let raw = null;
    try { raw = JSON.parse(String(kopuz.settings.get('providers') || '')); } catch (_) { raw = null; }
    if (!Array.isArray(raw) || !raw.length) {
      // The legacy `sources` string: local files did not exist when it was written, so the local
      // source is on unless the string names it. The rest follows the string as before.
      const order = String(kopuz.settings.get('sources') || '').split(',').map((s) => s.trim().toLowerCase());
      return SUPPORTED.map((id) => ({ id, on: id === 'local' || order.includes(id), types: allTypes() }));
    }
    const seen = new Set();
    const out = [];
    for (const p of raw) {
      if (!p || typeof p.id !== 'string' || seen.has(p.id)) continue;
      seen.add(p.id);
      if (!SUPPORTED.includes(p.id)) { warnOnce('settings', new Error(`unknown lyric source "${p.id}" ignored`)); continue; }
      const t = p.types && typeof p.types === 'object' ? p.types : {};
      out.push({ id: p.id, on: p.on !== false, types: { char: t.char !== false, word: t.word !== false, line: t.line !== false, plain: t.plain !== false } });
    }
    if (!out.length) return SUPPORTED.map((id) => ({ id, on: true, types: allTypes() }));
    // A list saved before local files existed gains the local source, first and on. A list that
    // names it (even switched off, or moved down) is left exactly as the user set it. The write
    // applies locally at once, so the next call already sees it.
    if (!out.some((p) => p.id === 'local')) {
      out.unshift({ id: 'local', on: true, types: allTypes() });
      kopuz.settings.set('providers', JSON.stringify(out)).catch((e) => warnOnce('migrate', e));
    }
    return out;
  }

  /** The enabled lyric sources, in priority order (the ids the orchestrator asks in parallel). */
  const enabledSources = () => providerList().filter((p) => p.on).map((p) => p.id);

  /** The types a source is allowed to supply (its on row's type checkboxes). */
  const typesOf = (id) => {
    const p = providerList().find((x) => x.id === id);
    return (p && p.types) || allTypes();
  };

  /** Order a list of lyric results: best karaoke type first, or the provider order when the timing preference is off. */
  function orderAll(list) {
    const idx = new Map(providerList().map((p, i) => [p.id, i]));
    const rank = (s) => idx.get(s.source) ?? 99;
    if (kopuz.settings.get('prioritizeTiming') !== false) return [...list].sort((a, b) => RANK[a.type] - RANK[b.type] || rank(a) - rank(b));
    return [...list].sort((a, b) => rank(a) - rank(b));
  }

  /** The AI providers in fallback order: { id, on, model, baseUrl }. */
  function aiProviderList() {
    let raw = null;
    try { raw = JSON.parse(String(kopuz.settings.get('aiProviders') || '')); } catch (_) { raw = null; }
    if (!Array.isArray(raw) || !raw.length) raw = DEFAULT_AI_PROVIDERS;
    const seen = new Set();
    const out = [];
    for (const p of raw) {
      if (!p || typeof p.id !== 'string' || seen.has(p.id) || !AI_PROVIDER_ORDER.includes(p.id)) continue;
      seen.add(p.id);
      out.push({ id: p.id, on: p.on !== false, model: String(p.model || ''), baseUrl: String(p.baseUrl || '') });
    }
    for (const id of AI_PROVIDER_ORDER) if (!seen.has(id)) out.push({ id, on: false, model: '', baseUrl: '' });
    return out;
  }

  /** The raw { provider: [key, ...] } map, parsed from the `aiKeys` JSON setting. */
  function aiKeysMap() {
    let m = null;
    try { m = JSON.parse(String(kopuz.settings.get('aiKeys') || '')); } catch (_) { m = null; }
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
  }

  /** One provider's keys, as a list. */
  function keysFor(id) {
    const v = aiKeysMap()[id];
    if (Array.isArray(v)) return v.map((k) => String(k)).filter(Boolean);
    return typeof v === 'string' ? parseKeys(v) : [];
  }

  /** Split pasted keys: a JSON array (["a","b"]) or commas/newlines (a,b). */
  function parseKeys(text) {
    const s = String(text || '').trim();
    if (!s) return [];
    if (s[0] === '[') {
      try {
        const j = JSON.parse(s);
        if (Array.isArray(j)) return j.map((x) => String(x).trim()).filter(Boolean);
      } catch (_) { /* fall through to the comma split */ }
    }
    return s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  }

  /**
   * Move the legacy settings into the new ones on first run. Each migration is independent
   * (its own guard), so changing one does not imply another. `settings.set` applies the value
   * locally at once, so the helpers above see it right after this returns.
   */
  function migrateSettings() {
    const provRaw = String(kopuz.settings.get('providers') ?? JSON.stringify(DEFAULT_PROVIDERS));
    const src = String(kopuz.settings.get('sources') ?? DEFAULT_SOURCES);
    if (provRaw === JSON.stringify(DEFAULT_PROVIDERS) && src !== DEFAULT_SOURCES) {
      const order = src.split(',').map((s) => s.trim().toLowerCase()).filter((id) => SUPPORTED.includes(id) && id !== 'local');
      const seen = new Set();
      const list = [];
      for (const id of ['local', ...order, ...SUPPORTED]) {
        if (seen.has(id)) continue;
        seen.add(id);
        list.push({ id, on: id === 'local' || order.includes(id), types: allTypes() });
      }
      kopuz.settings.set('providers', JSON.stringify(list)).catch((e) => warnOnce('migrate', e));
    }
    const keysRaw = String(kopuz.settings.get('aiKeys') ?? '{}');
    const legacyKey = String(kopuz.settings.get('aiKey') || '').trim();
    if (keysRaw === '{}' && legacyKey) {
      const id = String(kopuz.settings.get('aiProvider') || 'google');
      const keys = parseKeys(legacyKey);
      if (keys.length && AI_PROVIDER_ORDER.includes(id)) kopuz.settings.set('aiKeys', JSON.stringify({ [id]: keys })).catch((e) => warnOnce('migrate', e));
    }
    const aiRaw = String(kopuz.settings.get('aiProviders') ?? JSON.stringify(DEFAULT_AI_PROVIDERS));
    const legacyId = String(kopuz.settings.get('aiProvider') || 'google');
    const legacyModel = String(kopuz.settings.get('aiModel') || '').trim();
    const legacyBase = String(kopuz.settings.get('aiBaseUrl') || '').trim();
    const custom = AI_PROVIDER_ORDER.includes(legacyId) && (legacyId !== 'google' || legacyModel || legacyBase);
    if (aiRaw === JSON.stringify(DEFAULT_AI_PROVIDERS) && custom) {
      const list = DEFAULT_AI_PROVIDERS.map((p) => (p.id === legacyId
        ? { id: p.id, on: true, model: legacyModel, baseUrl: legacyBase }
        : { ...p }));
      kopuz.settings.set('aiProviders', JSON.stringify(list)).catch((e) => warnOnce('migrate', e));
    }
    // One blur setting replaced three. A user's blur strength carries into "Blur other lines"
    // (blurOthers) once, and a switched-off "Blur distant lines" means 0. The old keys are not
    // read again after this (blurWhere was dropped).
    if (Number(kopuz.settings.get('blurOthers')) === 30) {
      const off = kopuz.settings.get('lineBlur') === false;
      const strength = Number(kopuz.settings.get('blurStrength'));
      if (off || (Number.isFinite(strength) && strength !== 30)) {
        kopuz.settings.set('blurOthers', off ? 0 : Math.min(100, Math.max(0, strength))).catch((e) => warnOnce('migrate', e));
        // Back to their defaults, so this never runs again (it also runs on every settings change).
        kopuz.settings.set('blurStrength', 30).catch((e) => warnOnce('migrate', e));
        kopuz.settings.set('lineBlur', true).catch((e) => warnOnce('migrate', e));
      }
    }
    // 0.5.0, once. "Dimmed lines" was a share of text that was already half dimmed: half of it is the
    // same look on the new scale. Alignment and weight had no effect inside Kopuz's lyrics places, so a
    // value left there from before must not change the look now that they work.
    if (!(Number(kopuz.settings.get('lookRev')) >= 1)) {
      const dim = Number(kopuz.settings.get('dimLevel'));
      const once = { lookRev: 1, align: 'auto', originalWeight: 600 };
      if (Number.isFinite(dim) && dim !== 50) once.othersBrightness = Math.round(dim / 2);
      for (const [k, v] of Object.entries(once)) kopuz.settings.set(k, v).catch((e) => warnOnce('migrate', e));
    }
  }

  /**
   * Change one setting like an outside change would: `settings.set` does not fire our own
   * onChange, so this applies the change itself, and rolls the control back if the host
   * rejects the write.
   */
  function setting(key, value) {
    // Inside Kopuz's Windows app its own lyrics view takes our place, and only the app can put it there.
    if (key === 'panelMode' && value === 'kopuz' && window.ky && window.ky.native) {
      closeSettings();
      window.ky.native();
      return;
    }
    const prev = kopuz.settings.get(key);
    kopuz.settings.set(key, value).catch((e) => {
      kopuz.settings.set(key, prev).catch(() => {});
      warnOnce('settings', e);
      if (setOpen()) refreshSettings();
    });
    afterSettings();
  }

  // ---- 3. Saved data (kopuz.db) --------------------------------------------
  // Four tables, keyed by songId (see "Song identity" in section 1):
  //   lyrics  the best result, a per-source summary and the fetched time; unpinned
  //   xlat    a translation or pronunciation, keyed by its lines and settings; unpinned
  //   tracks  the picked source and the per-track offset; pinned
  //   edits   reserved for the editor (read here, nothing writes it yet); pinned
  // A database failure must never break lyrics: every call warns once and behaves as
  // if the row were absent, so the caller falls through to the network.

  /** Whether the lyrics table may be read or written (the saveLyrics setting). */
  const saveLyricsOn = () => kopuz.settings.get('saveLyrics') !== false;
  /** Whether the xlat table may be read or written (the saveTranslations setting). */
  const saveXlatOn = () => kopuz.settings.get('saveTranslations') !== false;

  async function dbGet(table, key) {
    try {
      return await kopuz.db.get(table, key);
    } catch (e) {
      warnOnce(`db ${table}`, e);
      return null;
    }
  }

  async function dbSet(table, key, value, opts) {
    try {
      await kopuz.db.set(table, key, value, opts);
      return true;
    } catch (e) {
      warnOnce(`db ${table}`, e);
      return false;
    }
  }

  async function dbDelete(table, key) {
    try {
      await kopuz.db.delete(table, key);
    } catch (e) {
      warnOnce(`db ${table}`, e);
    }
  }

  /** A row whose length is a couple of seconds off this track. A row without a length is accepted. */
  const withinLen = (row, track) => !Number(row && row.durationMs) || !Number(track.durationMs)
    || Math.abs(Number(row.durationMs) - Number(track.durationMs)) <= 3000;

  /** A song's row in a table: its own length bucket first, then the neighbours, checked within ±3 s. */
  async function readSong(table, track) {
    const ids = songIds(track);
    const rows = await Promise.all(ids.map((id) => dbGet(table, id)));
    const i = rows.findIndex((row) => row && withinLen(row, track));
    return i < 0 ? null : { id: ids[i], row: rows[i] };
  }

  /** The saved lyrics row for a track, or null. */
  async function readSavedLyrics(track) {
    if (!saveLyricsOn()) return null;
    const read = await readSong('lyrics', track);
    return read && Array.isArray(read.row.all) && read.row.all.length ? read : null;
  }

  /** Save the result of a lookup, under the track's own length bucket. A lookup that found nothing is not saved. The local file is never stored: it is read again on every play. */
  async function storeLyrics(track, res) {
    if (!saveLyricsOn()) return;
    const all = (res.all || []).filter((s) => s && s.source !== 'local');
    if (!all.length) return;
    const sum = {};
    for (const [id, v] of Object.entries(res.sum || {})) if (id !== 'local') sum[id] = v;
    await dbSet('lyrics', songId(track), {
      at: Date.now(), durationMs: Number(track.durationMs) || 0, failed: !!res.failed, sum, all,
    });
  }

  /** The user's edit for a track, as a lyric result, or null. Written by the editor only (a later step). */
  async function readEdit(track) {
    const read = await readSong('edits', track);
    const ed = read && read.row;
    if (!ed || !Array.isArray(ed.lines) || !ed.lines.length) return null;
    const extra = {};
    if (Number(ed.offsetMs)) extra.offsetMs = Number(ed.offsetMs);
    if (Array.isArray(ed.translation)) extra.translation = ed.translation.map(String);
    if (Array.isArray(ed.pronunciation)) extra.pronunciation = ed.pronunciation.map(String);
    return make('edit', String(ed.type || 'line'), ed.lines, extra);
  }

  /** The tracks row of a song: { source, background, offset }, or {} when there is none. */
  async function trackRow(track) {
    const read = track && track.key ? await readSong('tracks', track) : null;
    return read ? read.row : {};
  }

  /** Merge a patch into a song's tracks row (pinned: the user made it). An undefined value removes that field. True once saved. */
  async function writeTrack(track, patch) {
    const read = await readSong('tracks', track);
    const row = { ...(read && read.row), ...patch, durationMs: Number(track.durationMs) || 0 };
    return dbSet('tracks', read ? read.id : songId(track), row, { pinned: true });
  }

  /** The source the user picked for a track, or ''. From memory first, then the saved tracks row (survives a restart). */
  async function pickSource(track) {
    const pick = picked.get(track.key) || String((await trackRow(track)).source || '');
    if (pick) picked.set(track.key, pick);
    return pick;
  }

  // A lyrics file the user chose for one song. It is the user's own text, so it is stored (pinned)
  // and always wins over a sidecar file of the same song. The sidecar files themselves are never
  // stored: kopuz.library.lyricFiles is asked again on every play.

  /** The file chosen for a track: { name, text }, or null. */
  async function readLocalFile(track) {
    const read = track && track.key ? await readSong('local', track) : null;
    const row = read && read.row;
    if (!row || typeof row.text !== 'string' || !row.text) return null;
    return { name: String(row.name || ''), text: row.text };
  }

  /** Save the file the user chose for this song. False when the store refused it. */
  const saveLocalFile = (track, name, text) => dbSet('local', songId(track), {
    at: Date.now(), durationMs: Number(track.durationMs) || 0, name: String(name || ''), text: String(text || ''),
  }, { pinned: true });

  /** Forget the chosen file for this song. */
  async function removeLocalFile(track) {
    const read = track && track.key ? await readSong('local', track) : null;
    if (read) await dbDelete('local', read.id);
  }

  /** Trim the database to saveLimitMB when it is over the limit; nothing when it is already under it. */
  async function trimDb() {
    const mb = Math.min(1024, Math.max(16, Number(kopuz.settings.get('saveLimitMB')) || 256));
    try {
      const st = (await kopuz.db.stats()) || {};
      const used = Object.keys(st).reduce((n, t) => n + (Number(st[t] && st[t].bytes) || 0), 0);
      if (used > mb * 1048576) await kopuz.db.trim(mb * 1048576);
    } catch (e) {
      warnOnce('db trim', e);
    }
  }

  // ---- 4. Lyric sources ----------------------------------------------------
  // Each source resolves to a NormalizedLyrics object, or null for "no lyrics".
  // It throws for a failure (transport, HTTP 429 or 5xx), which is logged once.

  async function srcKopuz(track) {
    const r = await kopuz.library.lyrics(track.key).catch(() => null);
    if (!r) return null;
    if (Array.isArray(r.synced) && r.synced.length) {
      const lines = kopuzLines(r.synced, track.durationMs);
      return make('kopuz', unitType(lines, 'word'), lines);
    }
    return r.plain && String(r.plain).trim() ? make('kopuz', 'plain', plainLines(r.plain)) : null;
  }

  /**
   * Local lyrics files. A file the user chose for this song wins; otherwise the host's sidecar files
   * next to the track (kopuz.library.lyricFiles, `library.read`), best timing first. Both are asked
   * again on every play: the file can change or be deleted, so nothing here is cached or saved.
   */
  async function srcLocal(track) {
    const chosen = await readLocalFile(track);
    if (chosen) {
      const parsed = parseLocalText(chosen.text, extOf(chosen.name));
      if (parsed) return make('local', parsed.type, parsed.lines, { file: chosen.name, chosen: true });
    }
    const fn = kopuz.library && kopuz.library.lyricFiles;
    if (typeof fn !== 'function') return null;   // an older KYopuz: the source quietly has no result
    let res = null;
    try { res = await fn.call(kopuz.library, String(track.key)); } catch (_) { return null; }
    const best = pickLocalFile(res && res.files);
    return best ? make('local', best.type, best.lines, { file: best.file }) : null;
  }

  async function srcLrclib(track) {
    const url = (q) => `https://lrclib.net/api/search?${Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
    // Exact search, then without the album, then free text (research A.3).
    const tries = [
      track.album && { track_name: track.title, artist_name: track.artist, album_name: track.album },
      { track_name: track.title, artist_name: track.artist },
      { q: `${track.title} ${track.artist}` },
      { q: track.title },
    ].filter((q) => q && Object.values(q).every(Boolean));
    for (const q of tries) {
      const hit = pickLrclib(await getJson(url(q), { headers: { 'x-user-agent': UA }, timeoutMs: 5000 }), track);
      if (hit) return hit;
    }
    return null;
  }

  async function srcPaxsenix(track) {
    // The Kugou path is dead (HTTP 403), so only the iTunes catalog path runs.
    const found = await getJson(`https://itunes.apple.com/search?term=${encodeURIComponent(`${track.title} ${track.artist}`)}&entity=song&limit=25`, { ttl: SEARCH_TTL });
    const hit = bestItunes(found && found.results, track);
    if (!hit) return null;
    const j = await getJson(`https://lyrics.paxsenix.org/apple-music/lyrics?id=${hit.trackId}&v=2`);
    if (!j || !Array.isArray(j.lyrics) || !j.lyrics.length) return null;
    const lines = j.lyrics.map(paxLine);
    const offsetMs = Math.round((Number(j.metadata && j.metadata.lyricOffset) || 0) * 1000);
    return make('paxsenix', unitType(lines, 'char'), lines, { lang: j.metadata && j.metadata.language, offsetMs });
  }

  // LyricsPlus mirrors are used round-robin (research A.5). A mirror that fails (gone, down) hands the
  // same lookup to the next one, so one dead mirror never costs a lookup its word-timed answer.
  let lpTurn = 0;
  async function srcLyricsPlus(track) {
    const first = lpTurn++;
    const q = new URLSearchParams({ title: track.title, artist: track.artist, album: track.album, duration: Math.round(track.durationMs / 1000) });
    let j = null;
    for (let i = 0; i < LP_MIRRORS.length; i++) {
      try {
        j = await getJson(`${LP_MIRRORS[(first + i) % LP_MIRRORS.length]}/v2/lyrics/get?${q}`);
        break;
      } catch (e) {
        if (i === LP_MIRRORS.length - 1) throw e;
      }
    }
    const items = j && Array.isArray(j.lyrics) ? j.lyrics : [];
    if (!items.length) return null;
    const syllables = /word|syllable/i.test(j.type || '');
    const lines = items.map((l, i) => {
      const startMs = Math.round(Number(l.time) || 0);
      const dur = Number(l.duration) || 0;
      const endMs = dur ? startMs + dur : Number(items[i + 1] && items[i + 1].time) || startMs;
      const units = syllables && Array.isArray(l.syllabus)
        ? finish(l.syllabus.filter((s) => s && String(s.text || '').trim()).map((s) => ({
          text: String(s.text).trim(),
          startMs: Math.round(Number(s.time) || 0),
          endMs: Math.round((Number(s.time) || 0) + (Number(s.duration) || 1)),
          joinNext: false,
        })))
        : [];
      return line(startMs, endMs, String(l.text || '').trim(), {
        background: !!l.isBackground,
        ...(units.length ? { units } : {}),
      });
    });
    return make('lyricsplus', unitType(lines, 'word'), lines);
  }

  async function srcUnison(track) {
    const q = new URLSearchParams({ song: track.title, artist: track.artist, album: track.album, duration: Math.round(track.durationMs / 1000) });
    const j = await getJson(`https://unison.boidu.dev/lyrics?${q}`);
    if (!j) return null;
    const body = j.data && typeof j.data === 'object' ? j.data : j;
    // The live answer (2026-11) is `data.lyrics` with its kind in `data.format` ("ttml" for Apple-style
    // word timing); the older shape had one field per kind.
    const text = typeof body.lyrics === 'string' ? body.lyrics.trim() : '';
    const format = String(body.format || '').toLowerCase();
    const ttml = typeof body.ttml === 'string' && body.ttml.trim() ? body.ttml
      : text && (format === 'ttml' || (!format && /^<(\?xml|tt[\s>])/i.test(text))) ? text : '';
    const lrc = typeof body.lrc === 'string' && body.lrc.trim() ? body.lrc
      : text && !ttml && (format === 'lrc' || (!format && /\[\d+:\d+/.test(text))) ? text : '';
    const plain = typeof body.plain === 'string' && body.plain.trim() ? body.plain
      : text && !ttml && !lrc ? text : '';
    if (ttml) {
      const lines = ttmlLines(ttml);
      if (lines) return make('unison', unitType(lines, 'char'), lines);
    }
    if (lrc) {
      const lines = lrcLines(lrc);
      if (lines.length) return make('unison', unitType(lines, 'word'), lines);
    }
    if (plain) return make('unison', 'plain', plainLines(plain));
    // An answer in none of the known shapes: log what came back.
    kopuz.log('unison: response shape not recognised; keys:', Object.keys(j).join(', '));
    return null;
  }

  const SOURCES = { local: srcLocal, kopuz: srcKopuz, lrclib: srcLrclib, paxsenix: srcPaxsenix, lyricsplus: srcLyricsPlus, unison: srcUnison };

  // ---- 5. Lyrics orchestrator ----------------------------------------------

  // A "no lyrics anywhere" answer is remembered for a day in storage, so a track with
  // no lyrics does not hit the network on every visit. Keys are hashed to stay small.
  let negCache = null;
  async function negMap() {
    if (!negCache) negCache = (await kopuz.storage.get('neg')) || {};
    return negCache;
  }
  async function isNegative(key) {
    return ((await negMap())[fnv1a(key)] || 0) > Date.now();
  }
  async function rememberNegative(key) {
    const m = await negMap();
    const now = Date.now();
    for (const k of Object.keys(m)) if (m[k] <= now) delete m[k];
    while (Object.keys(m).length >= NEG_MAX) delete m[Object.keys(m)[0]];
    m[fnv1a(key)] = now + NEG_TTL_MS;
    await kopuz.storage.set('neg', m);
  }

  let lastLookup = null;   // the last lookup's per-source summary, shown on the Debug page
  let lookups = 0;         // source lookups this session, for the tests (data-lp-lookups)

  async function resolveLyrics(track, ids, force = false) {
    const t0 = performance.now();
    // The local source is never remembered as "no lyrics": the user's file can appear at any time.
    const remoteIds = ids.filter((id) => id !== 'local');
    const hasLocal = ids.includes('local');
    const negKey = `${track.key}|${remoteIds.join(',')}`; // other sources may still have lyrics
    const runSource = async (id) => {
      try {
        const lyr = (await timed(SOURCES[id](track), SOURCE_TIMEOUT_MS)) || null;
        // A type turned off for this source counts as "no lyrics", not a failure.
        return { id, lyr: lyr && typesOf(id)[lyr.type] ? lyr : null, error: null };
      } catch (e) {
        warnOnce(id, e);
        return { id, lyr: null, error: e };
      }
    };
    const remembered = !force && remoteIds.length > 0 && await isNegative(negKey);
    let results;
    if (remembered) {
      // Only a local file can change a remembered answer; the remote ids count as "none".
      const localRes = hasLocal ? await runSource('local') : null;
      if (!localRes || !localRes.lyr) {
        kopuz.log(`lyrics "${track.title}": none (remembered)`);
        return { best: null, all: [], ms: 0, cached: true, failed: false, sum: {} };
      }
      results = ids.map((id) => (id === 'local' ? localRes : { id, lyr: null, error: null }));
    } else {
      results = await Promise.all(ids.map(runSource));
    }
    const all = orderAll(results.filter((r) => r.lyr).map((r) => r.lyr));
    const best = all[0] || null;
    const remoteOk = results.every((r) => r.id === 'local' || !r.error);
    if (!best && remoteIds.length > 0 && remoteOk) await rememberNegative(negKey);
    const ms = Math.round(performance.now() - t0);
    const failed = results.some((r) => r.error);
    const sum = {};
    for (const r of results) sum[r.id] = r.error ? 'error' : r.lyr ? r.lyr.type : 'none';
    if (!curKey || track.key === curKey) lastLookup = { at: Date.now(), title: `${track.title} — ${track.artist}`, sources: { ...sum } };
    if (!remembered) {
      lookups += 1;
      if (root) root.dataset.lpLookups = String(lookups);
    }
    const summary = results.map((r) => `${r.id} ${r.error ? 'error' : r.lyr ? `${r.lyr.type}x${r.lyr.lines.length}` : 'none'}`).join(', ');
    kopuz.log(`lyrics "${track.title}" by ${track.artist}: ${best ? `${best.source} ${best.type}` : 'none'} in ${ms} ms (${summary})`);
    return { best, all, ms, cached: false, failed, sum };
  }

  // Lookup order on play: an active edit, the picked source (its saved copy, else that one
  // source alone), the saved row, then today's parallel lookup, which is saved. A row that is
  // due a re-check reports the delay as `recheckMs`; the caller schedules it.

  /** Combine saved and fresh results by source (fresh wins), best first. */
  function mergeAll(saved, fresh) {
    const by = new Map();
    for (const s of saved || []) by.set(s.source, s);
    for (const s of fresh || []) by.set(s.source, s);
    return orderAll([...by.values()]);
  }

  /** The delay before this play's re-check of a row, or null when it has none. */
  function recheckIn(row, best) {
    const age = Date.now() - Number(row.at || 0);
    if (row.failed) return Math.max(0, FAILED_MS - age); // a failed source is asked again, also when nothing was found at all
    // Line or plain is re-checked on a play at least a week on; letter or word with no failure is final.
    return best && !FINAL_TYPE[best.type] && age >= RECHECK_MS ? 0 : null;
  }

  /**
   * A saved row's results seen through today's settings: only sources that are enabled now (the
   * picked source always stays), only types that source allows now, in today's order (orderAll);
   * the picked source's entry, when present, first.
   */
  function rankSaved(all, pick) {
    const on = new Set(enabledSources());
    const list = orderAll((all || []).filter((s) => (s.source === pick || on.has(s.source)) && !!typesOf(s.source)[s.type]));
    const i = pick ? list.findIndex((s) => s.source === pick) : -1;
    if (i > 0) list.unshift(list.splice(i, 1)[0]);
    return list;
  }

  /** A saved row as a lookup result, with the re-check delay for this play. */
  const savedResult = (read, pick) => {
    const ranked = rankSaved(read.row.all, pick);
    return {
      best: ranked[0] || null, all: ranked, ms: 0, cached: true, fromSaved: true, failed: !!read.row.failed,
      sum: read.row.sum || {}, recheckMs: pick ? null : recheckIn(read.row, ranked[0]),
    };
  };

  async function resolveStored(track, ids) {
    const raw = await pickSource(track);
    // A local file is not a stored source: it is asked fresh and combined in getLyrics, so here its
    // pick counts as no pick and the saved row (or Auto) still applies.
    const pick = raw === 'local' ? '' : raw;
    if (pick === 'edit') {
      const ed = await readEdit(track);
      if (ed) {
        // The user's own text is the answer; the song's other results stay listed after it.
        const rd = await readSavedLyrics(track);
        const others = rd ? orderAll(rd.row.all.filter((s) => s.source !== 'local')) : [];
        return {
          best: ed, all: [ed, ...others], ms: 0, cached: true, fromSaved: true, failed: false,
          sum: { ...((rd && rd.row.sum) || {}), edit: ed.type }, recheckMs: null,
        };
      }
    }
    if (pick === 'lrclib') {
      // A hit picked in Search LRCLIB: fetch that record by id (the net cache keeps it), not the automatic match.
      const id = Number((await trackRow(track)).lrclibId) || 0;
      const j = id ? await getJson(`https://lrclib.net/api/get/${id}`, { headers: { 'x-user-agent': UA }, timeoutMs: 6000 }).catch((e) => { warnOnce('lrclib', e); return null; }) : null;
      const hit = j && lrclibResult(j);
      if (hit) {
        const rd = await readSavedLyrics(track);
        const all = [hit, ...(rd ? rd.row.all.filter((x) => x.source !== 'lrclib') : [])];
        return { best: hit, all, ms: 0, cached: true, fromSaved: false, failed: false, sum: { ...(rd && rd.row.sum), lrclib: hit.type }, recheckMs: null };
      }
    }
    const read = await readSavedLyrics(track);
    let use = read;
    if (read && !pick) {
      // A source this song was never asked for (a newly enabled one) is asked now; the answer is
      // merged into the saved row, never replacing it with fewer results.
      const sum = read.row.sum || {};
      const missing = ids.filter((id) => !(id in sum));
      if (missing.length) {
        const fresh = await resolveLyrics(track, missing);
        const all = mergeAll(read.row.all, fresh.all);
        const mergedSum = { ...sum, ...fresh.sum };
        const failed = fresh.failed || !!read.row.failed;
        await storeLyrics(track, { ...fresh, all, sum: mergedSum, failed });
        use = { id: read.id, row: { ...read.row, all, sum: mergedSum, failed } };
      }
    }
    const fromSaved = use ? savedResult(use, pick) : null;
    if (pick && !(read && read.row.all.some((s) => s.source === pick))) {
      // No saved copy of the picked source: ask that one source and remember the answer.
      const only = await resolveLyrics(track, [pick]);
      if (only.all.length) {
        const all = mergeAll(read ? read.row.all : [], only.all);
        const sum = { ...(read ? read.row.sum : {}), ...only.sum };
        await storeLyrics(track, { ...only, all, sum });
        return { ...only, all, sum, fromSaved: false, recheckMs: null };
      }
      // The pick found nothing: fall back to the saved row below.
    }
    if (fromSaved) return fromSaved;
    const r = ids.length
      ? await resolveLyrics(track, ids)
      : { best: null, all: [], ms: 0, cached: false, fromSaved: false, failed: false, sum: {}, recheckMs: null };
    if (ids.length) await storeLyrics(track, r);
    return { ...r, fromSaved: false, recheckMs: recheckIn({ at: Date.now(), failed: r.failed }, r.best) };
  }

  const memLyrics = new Map();
  const localLyrics = new Map();   // in-flight local reads, shared by calls at the same moment and dropped once settled
  /** The settings a lookup result depends on: each provider's id, on and types, in order, plus prioritizeTiming. */
  const provSig = () => JSON.stringify([providerList(), kopuz.settings.get('prioritizeTiming') !== false]);
  const memoKey = (track, ids) => `${songId(track)}|${ids.join(',')}|${provSig()}`;
  const lyricsListeners = new Set();
  let retryTimer = 0;     // the pending re-check, or 0
  let retried = false;    // one re-check per track play

  /** Drop the session cache for a track (a pick, a re-check or a setting changed the answer). */
  function forgetLyrics(track) {
    const pre = `${songId(track)}|`;
    for (const k of memLyrics.keys()) if (k.startsWith(pre)) memLyrics.delete(k);
    for (const k of localLyrics.keys()) if (k.startsWith(pre)) localLyrics.delete(k);
    pickMemo.delete(songId(track));
  }

  const pickMemo = new Map();   // song -> its picked source id ('' for none), read once per session
  /** The picked source for a song, read once per session; a pick change goes through forgetLyrics. */
  function pickFor(track) {
    const key = songId(track);
    let p = pickMemo.get(key);
    if (!p) {
      p = pickSource(track).then((v) => String(v || ''));
      p.catch(() => pickMemo.delete(key));
      pickMemo.set(key, p);
    }
    return p;
  }

  /** The local source, asked fresh: the file the user chose, else the sidecar files. Never remembered. */
  async function resolveLocal(track) {
    const t0 = performance.now();
    try {
      const lyr = (await timed(SOURCES.local(track), SOURCE_TIMEOUT_MS)) || null;
      return { lyr: lyr && typesOf('local')[lyr.type] ? lyr : null, failed: false, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      warnOnce('local', e);
      return { lyr: null, failed: true, ms: Math.round(performance.now() - t0) };
    }
  }

  /** One local read per song at a time: calls made together share it; it is never kept after it settles. */
  function askLocal(track) {
    const key = `${songId(track)}|local`;
    let p = localLyrics.get(key);
    if (!p) {
      p = resolveLocal(track);
      p.then(() => localLyrics.delete(key), () => localLyrics.delete(key));
      localLyrics.set(key, p);
    }
    return p;
  }

  /**
   * The non-local lookup for a song, memoised for the session under the enabled non-local ids, exactly
   * as before local files existed. The local source is never part of this key or this cache.
   */
  function memoLyricsFor(track, ids) {
    const key = memoKey(track, ids);
    if (!memLyrics.has(key)) {
      if (memLyrics.size >= 50) memLyrics.delete(memLyrics.keys().next().value);
      const p = resolveStored(track, ids).then((r) => {
        // A total failure is not remembered for the session: the next visit asks again.
        if (!r.best && r.failed) memLyrics.delete(key);
        if (r.recheckMs != null) scheduleRecheck(track, r.recheckMs);
        return r;
      });
      p.catch(() => memLyrics.delete(key));
      memLyrics.set(key, p);
    }
    return memLyrics.get(key);
  }

  /** Stop the pending re-check (called on a track change; the runtime also clears it on unload). */
  function clearRetry() {
    if (retryTimer) kopuz.clearTimer(retryTimer);
    retryTimer = 0;
  }

  function scheduleRecheck(track, ms) {
    if (retried || retryTimer || track.key !== curKey) return;
    const key = track.key;
    retryTimer = kopuz.setTimeout(() => { retryTimer = 0; runRecheck(key); }, Math.max(0, ms));
  }

  /**
   * Ask the sources again for the current track (the failed-source retry, or the 7-day
   * re-check) and replace the saved lyrics in place when the timing is better. One attempt
   * per play; a pick or an edit is never replaced. Only the stored sources are asked: a local
   * file must never decide whether a saved row is better, and its result is never stored.
   */
  async function runRecheck(key) {
    if (retried || key !== curKey) return;
    retried = true;
    const tr = curTrack;
    if (!tr || tr.key !== key || await pickSource(tr)) return;
    const read = await readSavedLyrics(tr);
    if (key !== curKey) return;
    let r;
    try {
      r = await resolveLyrics(tr, enabledSources().filter((id) => id !== 'local'));
    } catch (e) {
      warnOnce('recheck', e);
      return;
    }
    if (key !== curKey) return;
    const cur = read && read.row.all[0];
    // Sources that failed this time keep their saved copies. The stamps always refresh, so a
    // result that isn't better is not asked again on this play.
    await storeLyrics(tr, { ...r, all: mergeAll(read && read.row.all, r.all), sum: { ...(read && read.row.sum), ...r.sum } });
    if (r.best && (!cur || RANK[r.best.type] < RANK[cur.type])) {
      forgetLyrics(tr);
      notify(lyricsListeners, tr);            // the view replaces the lyrics in place
    }
  }

  /**
   * Lyrics for a track, from the saved rows or the enabled sources (see the lookup order above).
   *
   * The non-local part is memoised exactly as before local files existed (one lookup per song and
   * settings for the session). The local source is asked on top of it on every call, because the
   * file can change at any moment, and nothing local is ever cached: a chosen file first, an explicit
   * pick of another source first, else the usual order. A picked file skips the network wait.
   *
   * @param {{key: string, title: string, artist: string, album: string, durationMs: number}} track
   * @returns {Promise<{best: object|null, all: object[], ms: number, cached: boolean, fromSaved: boolean, failed: boolean, recheckMs: number|null}>}
   */
  function getLyrics(track) {
    if (!track || !track.key) return Promise.resolve({ best: null, all: [], ms: 0, cached: false, fromSaved: false, failed: false, sum: {}, recheckMs: null });
    const ids = enabledSources();
    const rest = ids.filter((id) => id !== 'local');
    const base = memoLyricsFor(track, rest);
    if (!ids.includes('local')) return base;
    return Promise.all([pickFor(track), askLocal(track)]).then(async ([pick, local]) => {
      if (pick === 'local' && local.lyr) {
        // A picked file is the answer at once: the network sources are not waited for. The saved row
        // supplies the other rows of the list.
        const rd = await readSavedLyrics(track);
        const others = rd ? orderAll(rd.row.all.filter((s) => s.source !== 'local')) : [];
        const sum = { ...((rd && rd.row.sum) || {}), local: local.lyr.type };
        return {
          best: local.lyr, all: [local.lyr, ...others], ms: local.ms, cached: true, fromSaved: false,
          failed: false, sum, recheckMs: null,
        };
      }
      const r = await base;
      const sum = { ...(r.sum || {}), local: local.failed ? 'error' : local.lyr ? local.lyr.type : 'none' };
      if (!local.lyr) return { ...r, sum };
      const ranked = orderAll([...(r.all || []).filter((s) => s.source !== 'local'), local.lyr]);
      // An explicit pick of another source (an edit included) stays first: the user chose it.
      const i = pick && pick !== 'local' ? ranked.findIndex((s) => s.source === pick) : -1;
      if (i > 0) ranked.unshift(ranked.splice(i, 1)[0]);
      return { ...r, best: ranked[0] || r.best, all: ranked, sum };
    });
  }

  // ---- 6. Playback clock and track watcher ----------------------------------
  // Lyric time = playback position − offsets. The offsets follow Kopuz's own
  // convention (its lyrics view computes position − offset): a positive value holds
  // the lyrics back. Kopuz's offset is the output latency when lyrics_offset_auto is
  // set, else lyrics_offset_ms. Then the source offset and the per-track user offset.

  const trackListeners = new Set();
  const trackStateListeners = new Set();
  const shouts = new Map();            // track key -> its lines marked as shouted: [{ t: start ms, x: plain text }]
  const clockListeners = new Set();
  const ck = {
    anchorMs: 0, anchorLocal: 0, playing: false, daemonOffset: null, latencyMs: 0,
    cfg: { lyricsOffsetMs: 0, lyricsOffsetAuto: false },
    sourceOffset: 0, trackOffset: 0, easeDelta: 0, easeStart: 0, jumpUntil: 0,
  };
  let curKey = '';
  let curTrack = null;
  let trackKnown = false;
  let watching = null;

  const rawAt = (t) => ck.anchorMs + (ck.playing ? t - ck.anchorLocal : 0);
  /** The part of a drift still to be eased out: linear over EASE_MS. */
  const corrAt = (t) => {
    const k = (t - ck.easeStart) / EASE_MS;
    return k >= 0 && k < 1 ? ck.easeDelta * (1 - k) : 0;
  };
  const kopuzOffsetMs = () => (ck.cfg.lyricsOffsetAuto ? ck.latencyMs : ck.cfg.lyricsOffsetMs);
  const totalOffsetMs = () => kopuzOffsetMs() + ck.sourceOffset + ck.trackOffset;

  function notify(set, arg) {
    for (const fn of [...set]) {
      try { fn(arg); } catch (e) { kopuz.warn('lyrics listener failed:', e); }
    }
  }

  /** Re-anchor the clock. A drift up to SNAP_MS is eased out over EASE_MS; a larger one (a seek) snaps. */
  function anchor(ms, atMs, playing, receipt) {
    const local = atMs != null && ck.daemonOffset != null ? atMs + ck.daemonOffset : receipt;
    if (receipt < ck.jumpUntil) {
      // Sent before our own seek arrived: believed, it would throw the lines back for a moment.
      if (Math.abs(ms + (playing ? receipt - local : 0) - rawAt(receipt)) > JUMP_NEAR_MS) return;
      ck.jumpUntil = 0;
    }
    const predicted = rawAt(receipt) + corrAt(receipt);
    const wasPlaying = ck.playing;
    ck.anchorMs = ms;
    ck.anchorLocal = local;
    ck.playing = playing;
    const drift = predicted - rawAt(receipt);
    ck.easeDelta = Math.abs(drift) <= SNAP_MS ? drift : 0;
    ck.easeStart = receipt;
    notify(clockListeners, Math.abs(drift) > SNAP_MS || playing !== wasPlaying); // true: a jump (seek, play or pause)
  }

  async function loadTrackState(track) {
    if (!track || !track.key) return;
    const key = track.key;
    const row = { ...(await trackRow(track)) };
    let old = 0;
    try { old = Number(await kopuz.storage.get(`off:${key}`)) || 0; } catch (e) { warnOnce('storage', e); }
    if (old) {
      // The per-track offset written before the database existed moves into `tracks` now.
      // The old value goes only once it is safely in the database.
      const moved = !!row.offset || await writeTrack(track, { offset: old });
      if (!row.offset) row.offset = old;
      if (moved) try { await kopuz.storage.delete(`off:${key}`); } catch (e) { warnOnce('storage', e); }
    }
    if (row.source) picked.set(key, row.source);   // a pick survives a restart
    if (Array.isArray(row.shout)) shouts.set(key, row.shout); else shouts.delete(key);
    if (key === curKey) {
      ck.trackOffset = Number(row.offset) || 0;
      // The row is read asynchronously, after the view has shown the track: tell it now.
      notify(trackStateListeners, { key, row });
    }
  }

  async function loadConfig() {
    try {
      const v = await kopuz.config.get();
      ck.cfg = { lyricsOffsetMs: Number(v && v.config && v.config.lyricsOffsetMs) || 0, lyricsOffsetAuto: !!(v && v.config && v.config.lyricsOffsetAuto) };
    } catch (e) {
      warnOnce('config', e);
    }
  }

  function onState(s) {
    const receipt = performance.now();
    const pos = s.position || {};
    const nowMs = Number(s.nowMs);
    if (Number.isFinite(nowMs) && pos.atMs != null) ck.daemonOffset = receipt - nowMs;
    if (s.outputLatencyMs != null) ck.latencyMs = Number(s.outputLatencyMs) || 0;
    const row = s.row || null;
    const key = row ? String(row.key || '') : '';
    const track = row && !isRadio(row) ? trackFromRow(row) : null;
    if (key !== curKey) {
      curKey = key;
      ck.trackOffset = 0;
      ck.jumpUntil = 0;
      clearRetry();                                // the failed-source retry is for the current track only
      retried = false;
      if (saveLyricsOn()) memLyrics.clear();       // the saved rows are re-read on each play
      loadTrackState(track);
    }
    if (!trackKnown || (track && track.key) !== (curTrack && curTrack.key)) {
      trackKnown = true;
      curTrack = track;
      notify(trackListeners, track);
    }
    if (pos.ms != null) anchor(Number(pos.ms), pos.atMs != null ? Number(pos.atMs) : null, !!pos.playing, receipt);
  }

  function onPosition(p) {
    const ms = p.positionMs ?? p.position_ms ?? p.ms;
    if (ms == null) return;
    anchor(Number(ms), p.atMs != null ? Number(p.atMs) : null, !!p.playing, performance.now());
  }

  /** Subscribe to player and config events. Idempotent; nothing runs until a consumer asks. */
  function startWatch() {
    if (watching) return watching;
    const subs = [
      kopuz.player.onState(onState),
      kopuz.player.onPosition(onPosition),
      kopuz.config.onChange(loadConfig),
    ];
    kopuz.onDispose(() => { subs.forEach((off) => off()); watching = null; trackKnown = false; });
    watching = (async () => {
      await loadConfig();
      onState(await kopuz.player.getState());
    })().catch((e) => warnOnce('player', e));
    return watching;
  }

  const clock = {
    /** Start watching the player (idempotent). */
    start: startWatch,
    /** Lyric time in ms now, corrected for all offsets. */
    now() {
      const t = performance.now();
      return Math.round(rawAt(t) + corrAt(t) - totalOffsetMs());
    },
    get playing() { return ck.playing; },
    offsets: () => ({ kopuz: kopuzOffsetMs(), source: ck.sourceOffset, track: ck.trackOffset }),
    /**
     * Our own seek to `ms` of the song was just sent: go there now instead of when the player reports it.
     * The player's own word is asked for if none comes.
     */
    jump(ms) {
      const t = performance.now();
      Object.assign(ck, { anchorMs: ms, anchorLocal: t, easeDelta: 0, jumpUntil: t + JUMP_WAIT_MS });
      notify(clockListeners, true);
      kopuz.setTimeout(() => { if (ck.jumpUntil === t + JUMP_WAIT_MS) clock.settle(); }, JUMP_WAIT_MS);
    },
    /** Back to where the player says it is (a seek failed). */
    settle() {
      ck.jumpUntil = 0;
      kopuz.player.getState().then(onState).catch((e) => warnOnce('player', e));
    },
    /** The offset of the lyric result on screen (its offsetMs). */
    setSourceOffset(ms) { ck.sourceOffset = Math.round(Number(ms) || 0); },
    /** Fires on every clock re-anchor (state or position event): fn(jump), jump true for a seek, play or pause. */
    onChange(fn) { clockListeners.add(fn); return () => { clockListeners.delete(fn); }; },
  };

  /** Fires with the current track (null when nothing or a radio stream plays). Fires at once when known. */
  function onTrack(fn) {
    trackListeners.add(fn);
    startWatch();
    if (trackKnown) fn(curTrack);
    return () => { trackListeners.delete(fn); };
  }

  /** The saved per-track user offset in ms (positive holds the lyrics back). */
  async function getTrackOffset(track) {
    return Number((await trackRow(track)).offset) || 0;
  }

  /** Set the per-track user offset in ms. It lives in `tracks`, pinned, so it survives a restart. */
  async function setTrackOffset(track, ms) {
    if (!track || !track.key) return;
    const v = Math.round(Number(ms) || 0);
    await writeTrack(track, { offset: v || undefined });
    if (track.key === curKey) ck.trackOffset = v;
  }

  // ---- 7. Translation and pronunciation -------------------------------------

  // Key status, set by every AI call: the last result per provider and per key, in memory only.
  // A key's entry is filed under its hash, never the key.
  const keyStatus = new Map();
  const keySlot = (id, key) => `${id}|${cyrb53(key)}`;
  function noteKey(id, err, key = '') {
    const s = !err ? 'ok' : err.status === 429 ? 'rate limited' : err.status === 401 || err.status === 403 ? 'refused' : 'failed';
    keyStatus.set(key ? keySlot(id, key) : id, { s, at: Date.now(), msg: err ? String(err.message || err).slice(0, 160) : '' });
    if (keyStatus.size > 100) keyStatus.delete(keyStatus.keys().next().value);
  }

  /** The AI configuration: the enabled providers in fallback order, plus the language and style. */
  const aiConfig = () => {
    const all = aiProviderList();
    const on = all.filter((p) => p.on);
    const first = (on[0] || all[0] || { id: 'google', model: '', baseUrl: '' });
    return {
      provider: first.id,
      keys: keysFor(first.id),
      model: first.model,
      baseUrl: first.baseUrl,
      lang: String(kopuz.settings.get('targetLang') || 'en'),
      style: String(kopuz.settings.get('translationStyle') || 'natural'),
      order: on.length ? on : [first],
    };
  };

  /**
   * One chat call with retries: up to 3 attempts, 1 s then 2 s apart. A 429 or 403
   * rotates to the next key. Attempts after the first skip the net cache, so a bad
   * answer is not replayed.
   */
  async function llm(list, kind, cfg, call) {
    const system = promptFor(kind, cfg, list.length);
    const user = list.join('\n');
    const keys = cfg.keys.length ? cfg.keys : [''];
    let ki = 0;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(1000 * attempt);
      try {
        const text = await call({ system, user, key: keys[ki], model: cfg.model, ttl: attempt ? 0 : XLAT_TTL });
        noteKey(cfg.provider, null, keys[ki]);
        const out = parseLines(text, list);
        if (out) return out;
        lastErr = new Error(`${cfg.provider} did not return ${list.length} lines`);
      } catch (e) {
        if (e.fatal) throw e;
        lastErr = e;
        noteKey(cfg.provider, e, keys[ki]);
        if (e.rotate) ki = (ki + 1) % keys.length;
      }
    }
    throw lastErr;
  }

  // ---- Model listing for the AI settings picker ------------------------------
  // One fetch path for every provider's model list. The list fills the picker in Settings > AI
  // and lets a saved model the user typed with the wrong spelling be matched to the provider's
  // own spelling (Gemini only accepts lower-case ids). Kept in memory for 10 minutes; a failure
  // is not cached, and `force` skips the cache. Keys are hashed, never stored, logged or shown.
  const MODEL_LIST_MS = 10 * 60000;
  const modelListMem = new Map();   // `<id>|<base>|<key hash>` -> { ids: string[]|null, p: Promise, exp: ms }
  const MODEL_DROP = {
    gemini: /embed|imagen|image-generation|tts|live|aqa|veo/i,
    openai: /embed|whisper|tts|dall-e|moderation|transcribe|realtime|audio|image|\/lyria/i,
  };
  const AI_ID_BY_PRESET = new Map(Object.entries(OPENAI_PRESETS).map(([id, p]) => [p, id]));

  /** The address a provider's model list is asked at (the preset's, or a local server's). */
  function modelBase(id, cfg) {
    if (OPENAI_PRESETS[id]) return OPENAI_PRESETS[id].base;
    if (LOCAL_PRESETS[id]) return String(cfg.baseUrl || LOCAL_PRESETS[id].base || '');
    return '';
  }
  const modelCacheKey = (id, cfg) => `${id}|${modelBase(id, cfg).replace(/\/+$/, '')}|${cyrb53(keysFor(id)[0] || '')}`;

  /** The list already in memory for a provider, or null. Never fetches. */
  function cachedModelList(id, cfg = {}) {
    const entry = modelListMem.get(modelCacheKey(id, cfg));
    return entry && Array.isArray(entry.ids) ? entry.ids : null;
  }

  /** Unique, sorted model ids, minus the ones a chat provider does not translate with. */
  const uniqSorted = (ids, drop) => {
    const out = [...new Set(ids.map((x) => String(x || '').trim()).filter(Boolean))].sort();
    return drop ? out.filter((x) => !drop.test(x)) : out;
  };

  /** GET JSON for a model list: every non-2xx (404 included: Perplexity has no /models) throws. */
  async function getJsonStrict(url, headers) {
    const r = await kopuz.net.fetch({ url, headers, timeoutMs: aiTimeoutMs(), cacheTtlSec: 0 });
    if (r.status < 200 || r.status >= 300) throw httpError(new URL(url).host, r);
    return JSON.parse(r.body);
  }

  /**
   * The model ids a provider offers to the user's key: sorted, unique. Gemini keeps the models
   * that can generate content and drops the image, speech and live ones; an OpenAI-compatible
   * provider drops its embedding, speech and image models. A local server reuses its own list.
   */
  async function listModels(id, cfg = {}, force = false) {
    const cacheKey = modelCacheKey(id, cfg);
    const hit = modelListMem.get(cacheKey);
    if (hit && !force && hit.exp > Date.now()) return hit.p;
    const key = keysFor(id)[0] || '';
    const entry = { ids: null, p: null, exp: Date.now() + MODEL_LIST_MS };
    const p = (async () => {
      if (id === 'gemini') {
        const r = await kopuz.net.fetch({ url: `${GEMINI}/models?pageSize=1000`, headers: { 'x-goog-api-key': key }, timeoutMs: aiTimeoutMs(), cacheTtlSec: force ? 0 : MODELS_TTL });
        if (r.status < 200 || r.status >= 300) throw httpError('Gemini models', r);
        const models = JSON.parse(r.body).models || [];
        return uniqSorted(models.filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => String(m.name || '').replace(/^models\//, '')), MODEL_DROP.gemini);
      }
      if (id === 'anthropic') {
        const j = await getJsonStrict('https://api.anthropic.com/v1/models?limit=1000', { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) });
        return uniqSorted(((j && j.data) || []).map((m) => m && m.id), null);
      }
      if (LOCAL_PRESETS[id]) return uniqSorted(await localModelList(localPreset(id, cfg), key), null);
      const preset = OPENAI_PRESETS[id];
      if (!preset) throw new Error(`Lyrics+: unknown AI provider "${id}"`);
      const j = await getJsonStrict(`${preset.base}/models`, { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(preset.headers || {}) });
      const models = (j && j.data) || [];
      if (id === 'openrouter') {
        for (const m of models) {
          if (!m || typeof m.id !== 'string' || !m.id) continue;
          const pr = m.pricing || {};
          const zero = pr.prompt != null && pr.completion != null && Number(pr.prompt) === 0 && Number(pr.completion) === 0;
          if (m.id.endsWith(':free') || zero) freeModels.add(m.id);
        }
      }
      return uniqSorted(models.map((m) => m && m.id), MODEL_DROP.openai);
    })();
    entry.p = p;
    modelListMem.set(cacheKey, entry);
    p.then((ids) => { entry.ids = ids; }).catch(() => { if (modelListMem.get(cacheKey) === entry) modelListMem.delete(cacheKey); });
    return p;
  }

  /**
   * The provider's own spelling of a model the user typed. Gemini ids are lower case and carry
   * no `models/` prefix. `list` is a fetched model list already in memory, if any; without one
   * the name is only cleaned, not matched. Never touches the network.
   */
  function canonModel(id, model, list) {
    let m = String(model || '').trim().replace(/^models\//, '');
    if (!m) return m;
    if (id === 'gemini') m = m.toLowerCase();
    if (Array.isArray(list)) {
      const hit = list.find((x) => x.toLowerCase() === m.toLowerCase());
      if (hit) return hit;
    }
    return m;
  }

  /** The Gemini flash model to use when the user set none: the newest, shortest id. */
  async function geminiModel() {
    const ids = await listModels('gemini');
    const version = (id) => parseFloat((/gemini-(\d+(?:\.\d+)?)/.exec(id) || [0, 0])[1]);
    const pick = (list) => list.sort((a, b) => version(b) - version(a) || a.length - b.length)[0];
    const id = pick(ids.filter((x) => /^gemini-\d+(\.\d+)?-flash$/.test(x)))
      || pick(ids.filter((x) => /^gemini-.*flash/.test(x) && !/lite|image|tts|live/.test(x)));
    if (!id) throw new Error('Gemini: no flash model found; set aiModel in Settings');
    return id;
  }

  async function geminiCall({ system, user, key, model, ttl }) {
    const m = canonModel('gemini', model || (await geminiModel()), cachedModelList('gemini'));
    const j = await postJson(`${GEMINI}/models/${encodeURIComponent(m)}:generateContent`, { 'x-goog-api-key': key }, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { temperature: 0.3, maxOutputTokens: 32768 },
    }, ttl, 'Gemini');
    if (j.promptFeedback && j.promptFeedback.blockReason) throw new Error(`Gemini blocked the request (${j.promptFeedback.blockReason})`);
    const c = j.candidates && j.candidates[0];
    if (!c) throw new Error('Gemini returned no candidates');
    if (c.finishReason && c.finishReason !== 'STOP') throw new Error(`Gemini stopped (${c.finishReason})`);
    return (c.content && c.content.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
  }

  async function anthropicCall({ system, user, key, model, ttl }) {
    const m = canonModel('anthropic', model || 'claude-haiku-5-5', cachedModelList('anthropic'));
    const j = await postJson('https://api.anthropic.com/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
      model: m, max_tokens: 16000, temperature: 0.3, system, messages: [{ role: 'user', content: user }],
    }, ttl, 'Anthropic');
    if (j.stop_reason === 'max_tokens') throw new Error('Anthropic stopped at the output limit');
    return (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  }

  /** The address of a local server: its default, or aiBaseUrl. Anything but localhost or 127.0.0.1 is refused. */
  function localPreset(id, cfg) {
    const p = LOCAL_PRESETS[id];
    const base = (cfg.baseUrl || p.base).replace(/\/+$/, '');
    if (!base) throw new Error(`${p.name}: set Local server address in Settings (e.g. http://localhost:8080/v1)`);
    if (!LOCAL_URL.test(base)) throw new Error(`${p.name}: Local server address must be http://localhost or http://127.0.0.1 with a port, not "${base.slice(0, 60)}"`);
    return { name: p.name, base, load: p.load, local: true };
  }

  /**
   * The chat models a local server lists (embedding models skipped). The list is kept in memory
   * for LOCAL_MODEL_MS, and a failed lookup is dropped so the next attempt asks again.
   */
  const localModels = new Map();
  function localModelList(p, key) {
    const hit = localModels.get(p.base);
    if (hit && hit.exp > Date.now()) return hit.ids;
    const ids = (async () => {
      const j = await getJson(`${p.base}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : undefined, ttl: 0, timeoutMs: aiTimeoutMs(),
      });
      return ((j && j.data) || []).map((m) => m && m.id).filter((x) => typeof x === 'string' && !/embed/i.test(x));
    })();
    localModels.set(p.base, { ids, exp: Date.now() + LOCAL_MODEL_MS });
    ids.catch(() => localModels.delete(p.base));
    return ids;
  }

  /**
   * The model to ask a local server: aiModel when the server has it, else its first chat model.
   * aiModel is shared with the cloud providers, so a name the server lacks (gemini-..., say) is
   * skipped with a warning instead of failing. A server that cannot list its models gets aiModel as is.
   */
  async function localModel(p, key, want) {
    let ids;
    try {
      ids = await localModelList(p, key);
    } catch (e) {
      const down = notRunning(p, e);
      if (want && !down.fatal) return want;
      throw down;
    }
    if (want && ids.some((x) => x === want || x === `${want}:latest`)) return want;
    if (!ids.length) {
      if (want) return want;
      throw new Error(`${p.name}: no model found; ${p.load} or set AI model in Settings`);
    }
    if (want) warnOnce(p.name, new Error(`model "${want}" is not on the server; using ${ids[0]}`));
    return ids[0];
  }

  /** A local server that takes no connection is not running: a clear error that llm() does not retry. */
  function notRunning(p, e) {
    if (e.status != null || !/connect/i.test(e.message || '')) return e;
    const err = new Error(`${p.name} is not running at ${p.base}`);
    err.fatal = true;
    return err;
  }

  /** Text without the <think>…</think> block that reasoning models (qwen3, deepseek-r1) put first. */
  const stripThink = (s) => String(s || '').replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '');

  async function openaiCall(p, { system, user, key, model, ttl }) {
    const id = AI_ID_BY_PRESET.get(p);
    const m = p.local ? await localModel(p, key, model) : canonModel(id, model || p.model, cachedModelList(id));
    if (!m) throw new Error(`Lyrics+: set an AI model for ${p.name} in Settings`);
    const body = { model: m, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
    if (!/^(o\d|gpt-5)/.test(m)) body.temperature = 0.3; // reasoning models reject temperature
    body[p.maxKey || 'max_tokens'] = 16000;
    const auth = key ? { Authorization: `Bearer ${key}` } : {}; // local servers need no key
    const j = await postJson(`${p.base}/chat/completions`, { ...auth, ...(p.headers || {}) }, body, ttl, p.name)
      .catch((e) => { throw p.local ? notRunning(p, e) : e; });
    const c = j.choices && j.choices[0];
    if (!c) throw new Error(`${p.name} returned no choices`);
    if (c.finish_reason === 'length') throw new Error(`${p.name} stopped at the output limit`);
    return stripThink(c.message && c.message.content);
  }

  /** Google Translate (keyless gtx). Returns the lines, or 'same' when the source is already the target. */
  async function gtx(texts, kind, cfg) {
    // dt=t gives translations in segment [0]; dt=rm alone gives one romanization segment [3] (live probe).
    const dt = kind === 'phonetic' ? 'dt=rm' : 'dt=t';
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(cfg.lang)}&${dt}`;
    const r = await kopuz.net.fetch({
      url, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: `q=${encodeURIComponent(texts.join('\n'))}`, timeoutMs: 15000, cacheTtlSec: XLAT_TTL,
    });
    if (r.status < 200 || r.status >= 300) throw httpError('Google Translate', r);
    const j = JSON.parse(r.body);
    if (String(j[2] || '').toLowerCase() === cfg.lang.toLowerCase()) return 'same';
    const pick = kind === 'phonetic' ? (s) => s[3] || '' : (s) => s[0] || '';
    const joined = (j[0] || []).map(pick).join('');
    const got = joined.split('\n');
    if (got.length === texts.length + 1 && got[got.length - 1] === '') got.pop();
    if (got.length === texts.length) return got;
    // A line with no romanization (already Latin) comes back empty: keep its own text.
    if (texts.length === 1) return [kind === 'phonetic' && !joined.trim() ? texts[0] : joined.replace(/\n/g, ' ').trim()];
    // The service merged or split lines: translate each line on its own.
    const each = [];
    for (const t of texts) {
      const one = await gtx([t], kind, cfg);
      each.push(one === 'same' ? t : one[0]);
    }
    return each;
  }

  async function googleTranslate(list, kind, cfg) {
    const out = list.map(() => '');
    const todo = list.map((_, i) => i).filter((i) => list[i].trim());
    for (const batch of batchIndexes(todo, list, Infinity, 3500)) {
      const got = await gtx(batch.map((i) => list[i]), kind, cfg);
      batch.forEach((i, k) => { out[i] = got === 'same' ? list[i] : got[k]; });
    }
    return out;
  }

  async function deeplTranslate(list, kind, cfg) {
    if (kind === 'phonetic') throw new Error('DeepL has no pronunciation output: pick another AI provider for pronunciation');
    requireKey(cfg, 'DeepL');
    const target = DEEPL_TARGET[cfg.lang.toUpperCase()] || cfg.lang.toUpperCase();
    const out = list.map(() => '');
    const todo = list.map((_, i) => i).filter((i) => list[i].trim());
    for (const batch of batchIndexes(todo, list, 50, 120000)) {
      const texts = batch.map((i) => list[i]);
      let res = null;
      let lastErr = null;
      for (let k = 0; k < cfg.keys.length && !res; k++) {
        const host = cfg.keys[k].endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
        try {
          const j = await postJson(`${host}/v2/translate`, { Authorization: `DeepL-Auth-Key ${cfg.keys[k]}` },
            { text: texts, target_lang: target, preserve_formatting: true }, XLAT_TTL, 'DeepL');
          res = j.translations.map((t) => t.text);
          noteKey(cfg.provider, null, cfg.keys[k]);
        } catch (e) {
          lastErr = e;
          noteKey(cfg.provider, e, cfg.keys[k]);
          if (!e.rotate) break;
        }
      }
      if (!res) throw lastErr;
      if (res.length !== texts.length) throw new Error('DeepL returned a different number of lines');
      batch.forEach((i, k) => { out[i] = res[k]; });
    }
    return out;
  }

  // Bing's token comes from the translator page (research C.7). Reused until it expires.
  let bing = null;
  let bingSfx = 0;
  async function bingToken() {
    if (bing && bing.exp > Date.now()) return bing;
    const r = await kopuz.net.fetch({ url: 'https://www.bing.com/translator', timeoutMs: 15000, cacheTtlSec: 0 });
    const html = r.body || '';
    const ig = /IG:"([0-9A-Fa-f]+)"/.exec(html);
    const iid = /data-iid="([^"]+)"/.exec(html);
    const ab = /params_AbusePreventionHelper\s*=\s*\[\s*(\d+)\s*,\s*"([^"]+)"\s*,\s*(\d+)\s*\]/.exec(html);
    if (!ig || !iid || !ab) throw new Error('the translator page changed (IG, IID or the abuse-prevention token not found)');
    bing = { ig: ig[1], iid: iid[1], key: ab[1], token: ab[2], exp: Number(ab[3]) };
    return bing;
  }

  async function bingTranslate(list, kind, cfg) {
    if (kind === 'phonetic') throw new Error('Bing has no pronunciation output: pick another AI provider for pronunciation');
    const out = list.map(() => '');
    const to = BING_TARGET[cfg.lang] || cfg.lang;
    const todo = list.map((_, i) => i).filter((i) => list[i].trim());
    try {
      for (const batch of batchIndexes(todo, list, 40, 2800)) {
        const t = await bingToken();
        const body = new URLSearchParams({
          fromLang: 'auto-detect', text: batch.map((i) => list[i]).join('\n'), token: t.token, key: t.key,
          to, tryFetchingGenderDebiasedTranslations: 'false',
        }).toString();
        const url = `https://www.bing.com/ttranslatev3?isVertical=1&IG=${t.ig}&IID=${t.iid}.${++bingSfx}&ref=TThis&edgepdftranslator=1`;
        const r = await kopuz.net.fetch({
          url, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, timeoutMs: 15000, cacheTtlSec: XLAT_TTL,
        });
        if (r.status < 200 || r.status >= 300) throw httpError('Bing', r);
        const got = (JSON.parse(r.body)[0] || {}).translations;
        const text = got && got[0] ? got[0].text.split('\n') : [];
        if (text.length !== batch.length) throw new Error(`line count mismatch (${text.length} for ${batch.length})`);
        batch.forEach((i, k) => { out[i] = text[k].trim(); });
      }
    } catch (e) {
      throw new Error(`Bing is unavailable: ${e.message}`);
    }
    return out;
  }

  /** One provider's translation or pronunciation (the old runTranslate body). Throws on failure. */
  async function runOne(list, kind, cfg) {
    const p = cfg.provider;
    if (p === 'google') return googleTranslate(list, kind, cfg);
    if (p === 'bing') return bingTranslate(list, kind, cfg);
    if (p === 'deepl') return deeplTranslate(list, kind, cfg);
    if (LOCAL_PRESETS[p]) {
      const local = localPreset(p, cfg); // a bad address fails here, without retries
      // aiKey belongs to the cloud providers: it is never sent to a local server.
      return llm(list, kind, { ...cfg, keys: [] }, (args) => openaiCall(local, args));
    }
    requireKey(cfg, p);
    if (p === 'gemini') return llm(list, kind, cfg, geminiCall);
    if (p === 'anthropic') return llm(list, kind, cfg, anthropicCall);
    const preset = OPENAI_PRESETS[p];
    if (!preset) throw new Error(`Lyrics+: unknown AI provider "${p}"`);
    return llm(list, kind, cfg, (args) => openaiCall(preset, args));
  }

  /** The signature of the AI settings that change a translation. A change asks again. */
  const aiSig = (cfg) => [cfg.order.map((p) => `${p.id}=${p.model}@${p.baseUrl}`).join('|'), cfg.lang, cfg.style].join('~');

  /**
   * Translate or pronounce with the enabled providers in fallback order: a provider that is
   * rate limited, refuses or is unreachable falls through to the next. A provider that cannot
   * write a pronunciation (DeepL, Bing) is skipped for it. Throws when every provider fails.
   */
  async function runTranslate(list, kind, cfg) {
    const order = cfg.order && cfg.order.length ? cfg.order : [{ id: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl }];
    let lastErr = null;
    let tried = 0;
    for (const p of order) {
      if (kind === 'phonetic' && AI_PHONETIC[p.id] === false) continue;
      tried += 1;
      try {
        const out = await runOne(list, kind, { ...cfg, provider: p.id, model: p.model, baseUrl: p.baseUrl, keys: keysFor(p.id) });
        noteKey(p.id, null);
        cfg.served = p;
        return out;
      } catch (e) {
        lastErr = e;
        noteKey(p.id, e);
        warnOnce(`ai ${p.id}`, e);
      }
    }
    if (!tried) throw new Error(kind === 'phonetic' ? 'Lyrics+: no enabled AI provider can write a pronunciation (DeepL and Bing cannot)' : 'Lyrics+: no AI provider is enabled');
    throw lastErr;
  }

  const xlatMem = new Map();
  const xlFrom = new WeakMap();  // a translate() result array -> { provider, model, saved }
  let lastServed = '';  // the AI provider that served the last translation or pronunciation
  /** The xlat table key of a block: the lines hashed (cyrb53, plus the line count) with the language, style and kind. Style only shapes translations. */
  const xlatKey = (list, kind, cfg) => [cyrb53(list.join('\n')), list.length, cfg.lang, kind === 'phonetic' ? '' : cfg.style, kind === 'phonetic' ? 'pronunciation' : 'translation'].join(':');
  /**
   * Translate (kind 'translation') or write the pronunciation of (kind 'phonetic') a block
   * of lines, with the provider and target language from Settings. The whole block goes
   * in one request. Returns the same number of lines; throws on failure.
   * The saved xlat row is used before any AI call and written after a success. The provider
   * is deliberately not part of the key: changing provider must not ask again (Regenerate does).
   * Nothing is sent unless the caller asks for it.
   * @param {string[]} lines
   * @param {'translation'|'phonetic'} kind
   * @param {{fresh?: boolean}} [opts] fresh: ignore the saved row (Regenerate) and replace it.
   * @returns {Promise<string[]>}
   */
  function translate(lines, kind = 'translation', opts = {}) {
    const list = (lines || []).map((t) => String(t));
    if (!list.some((t) => t.trim())) return Promise.resolve(list.map(() => ''));
    const cfg = aiConfig();
    const xkey = xlatKey(list, kind, cfg);
    const key = [aiSig(cfg), xkey].join(':');
    if (opts.fresh) xlatMem.delete(key);   // every Regenerate asks, and later reads get its answer
    if (!xlatMem.has(key)) {
      if (xlatMem.size >= 100) xlatMem.delete(xlatMem.keys().next().value);
      const p = (async () => {
        if (!opts.fresh && saveXlatOn()) {
          const row = await dbGet('xlat', xkey);
          if (row && Array.isArray(row.lines) && row.lines.length === list.length) {
            if (row.provider) lastServed = String(row.provider);
            const savedLines = row.lines.map(String);
            xlFrom.set(savedLines, { provider: String(row.provider || ''), model: String(row.model || ''), saved: true });
            return savedLines;
          }
        }
        const out = await runTranslate(list, kind, cfg);
        const by = cfg.served || {};
        xlFrom.set(out, { provider: String(by.id || ''), model: String(by.model || ''), saved: false });
        if (cfg.served && cfg.served.id) lastServed = String(cfg.served.id);
        // Only a complete, successful block is saved. The value is lines, provider and model, never a key.
        if (saveXlatOn()) await dbSet('xlat', xkey, { lines: out, provider: cfg.served.id, model: cfg.served.model });
        return out;
      })();
      xlatMem.set(key, p);
      p.catch(() => xlatMem.delete(key));
    }
    return xlatMem.get(key);
  }

  // ---- 8. LP: the data layer the view uses -----------------------------------

  const LP = {
    /** Lyrics for a track: { best, all, ms, cached, fromSaved }. `all` is sorted best first. */
    getLyrics,
    /** Translate or pronounce lines: string[] of the same length. */
    translate,
    /** Current track, or null: fn(track | null). Returns a dispose function. */
    onTrack,
    /** Fires with the track when a re-check replaced its saved lyrics in place. Returns a dispose function. */
    onLyrics: (fn) => { lyricsListeners.add(fn); return () => { lyricsListeners.delete(fn); }; },
    /** Fires with { key, row } once a track's saved row has loaded (its offset, pick and background). */
    onTrackState: (fn) => { trackStateListeners.add(fn); return () => { trackStateListeners.delete(fn); }; },
    /** The AI provider that served the last translation or pronunciation, or ''. */
    lastProvider: () => lastServed,
    /** Corrected lyric clock: now(), playing, offsets(), setSourceOffset(ms), onChange(fn), start(). */
    clock,
    getTrackOffset,
    setTrackOffset,
    /** Ask the AI again for the current track's translation, pronunciation or both (Regenerate). */
    regenerate: (kind) => regenerate(kind),
    sourceIds: SUPPORTED,
  };

  // ---- 9. Settings window ---------------------------------------------------
  // Its own nine pages over a dimmed backdrop, about 68% of the app's width. It reads Kopuz's
  // theme variables (always with a fallback), uses lp- classes only and never puts anything in
  // Kopuz's views. Built on the first open and hidden after that: nothing here runs while it is
  // closed, pages render when visited, and no frame loop is involved.

  const SECRET_KEYS = ['aiKey', 'aiKeys'];
  const LP_NAMES = { local: 'Local file', kopuz: 'Kopuz', lrclib: 'LRCLIB', paxsenix: 'Paxsenix', lyricsplus: 'LyricsPlus', unison: 'Unison' };
  const providerName = (id) => LP_NAMES[id] || id;

  const SET_PAGES = [
    { id: 'general', group: 'General', title: 'General', intro: 'Language, the player bar line and quick toggles.' },
    { id: 'providers', group: 'Source', title: 'Lyrics Providers', intro: 'Where lyrics come from, in what order, and which karaoke types each source may supply. The local source reads LRC, word-timed LRC and TTML files next to local songs.' },
    { id: 'ai', group: 'Source', title: 'AI Providers', intro: 'Translation and pronunciation services, in fallback order. A provider that fails falls through to the next.' },
    { id: 'saved', group: 'Source', title: 'Saved Data', intro: 'The local database of lyrics, translations, picks and edits.' },
    { id: 'appearance', group: 'View', title: 'Appearance', intro: 'How the lyrics look. The preview shows every change as you make it.' },
    { id: 'performance', group: 'View', title: 'Playback and speed', intro: 'How much moves, what is loaded early and what a click on a line does.' },
    { id: 'debug', group: 'Ops', title: 'Debug', intro: 'The last lookup, recent warnings, log path, import/export and reset.' },
    { id: 'about', group: 'Ops', title: 'About', intro: 'Versions and licence.' },
  ];

  /** The colours sung words can take: id, name, colour (null: the lyrics' own colour). */
  const SUNG_COLORS = [
    ['white', 'Lyrics colour', null],
    ['accent', 'App accent', 'var(--color-indigo-500,#8b8ff5)'],
    ['gold', 'Gold', '#ffd36b'],
    ['coral', 'Coral', '#ff8f70'],
    ['rose', 'Rose', '#ff7eb6'],
    ['violet', 'Violet', '#b99cff'],
    ['sky', 'Sky', '#79c7ff'],
    ['mint', 'Mint', '#6ef0c2'],
    ['cover', 'From the cover', 'cover'],
  ];
  /** The colour of a SUNG_COLORS id: a CSS colour, the cover's colour for 'cover' (empty until it is known), or null. */
  const sungColor = (id) => {
    const c = (SUNG_COLORS.find((x) => x[0] === id) || SUNG_COLORS[0])[2];
    return c === 'cover' ? coverTint || null : c;
  };

  // ---- The cover's colour (Colour of sung words: From the cover) ----------------
  // Read only while that colour is chosen: the song's small cover from the helper, drawn at 24 by 24 pixels,
  // once per song (kept for the last few). Its strongest colour is made light enough to read on a dark page,
  // or dark enough on a light one.
  let coverTint = '';
  let coverWash = null;   // three colours for the moving background, or null
  let coverFor = '';
  const coverTints = new Map();
  const washOn = () => kopuz.settings.get('backdrop') === 'colours';
  const coverWanted = () => kopuz.settings.get('sungColor') === 'cover' || washOn();

  function tintOf(url, darkPage) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const c = document.createElement('canvas');
          c.width = 24;
          c.height = 24;
          const g = c.getContext('2d', { willReadFrequently: true });
          g.drawImage(img, 0, 0, 24, 24);
          const px = g.getImageData(0, 0, 24, 24).data;
          // Twelve hue bins, each pixel weighted by how colourful it is; grey pixels count for little.
          const bins = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
          for (let i = 0; i < px.length; i += 4) {
            const r = px[i] / 255, gg = px[i + 1] / 255, b = px[i + 2] / 255;
            const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), d = mx - mn;
            if (d < 0.08) continue;
            const hue = mx === r ? ((gg - b) / d + 6) % 6 : mx === gg ? (b - r) / d + 2 : (r - gg) / d + 4;
            const w = d * (1 - Math.abs(mx + mn - 1));
            const bin = bins[Math.floor(hue * 2) % 12];
            bin.w += w; bin.r += px[i] * w; bin.g += px[i + 1] * w; bin.b += px[i + 2] * w;
          }
          const ranked = bins.filter((x) => x.w >= 0.5).sort((a, b) => b.w - a.w);
          if (!ranked.length) { resolve({ tint: '', wash: null }); return; }   // a grey cover: the lyrics' own colour
          const hsl = (x) => hslOf(x.r / x.w, x.g / x.w, x.b / x.w);
          const [hh, ss] = hsl(ranked[0]);
          // The background: the three strongest colours (the first again when there are fewer), mid-dark.
          const wash = [0, 1, 2].map((i) => {
            const [h2, s2] = hsl(ranked[i] || ranked[i % ranked.length]);
            return `hsl(${Math.round(h2)} ${Math.round(Math.max(s2, 0.45) * 100)}% ${darkPage ? 42 : 70}%)`;
          });
          resolve({ tint: `hsl(${Math.round(hh)} ${Math.round(Math.max(ss, 0.5) * 100)}% ${darkPage ? 74 : 36}%)`, wash });
        } catch (_) { resolve({ tint: '', wash: null }); }
      };
      img.onerror = () => resolve({ tint: '', wash: null });
      img.src = url;
    });
  }

  function hslOf(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
    if (!d) return [0, 0, l];
    const s = d / (1 - Math.abs(2 * l - 1));
    const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h * 60, s, l];
  }

  /** Light words on the page (a dark theme)? Read from the lyrics' own colour. */
  function darkPage() {
    const m = /rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)/.exec(getComputedStyle(root || document.body).color || '');
    if (!m) return true;
    return 0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3] > 128;
  }

  async function loadCoverTint(tr) {
    const key = tr && tr.key ? String(tr.key) : '';
    if (!coverWanted() || key === coverFor) return;
    coverFor = key;
    let got = coverTints.get(key);
    if (got === undefined && key && kopuz.library && typeof kopuz.library.artwork === 'function') {
      try {
        const art = await kopuz.library.artwork(key);
        got = art && art.url ? await tintOf(art.url, darkPage()) : null;
      } catch (e) { warnOnce('artwork', e); got = null; }
      coverTints.set(key, got);
      if (coverTints.size > 20) coverTints.delete(coverTints.keys().next().value);
    }
    if (coverFor !== key) return;   // another song came on meanwhile
    const tint = (got && got.tint) || '';
    const wash = (got && got.wash) || null;
    if (tint !== coverTint || String(wash) !== String(coverWash)) {
      coverTint = tint;
      coverWash = wash;
      applyLook();
      if (setOpen()) paintLook();
    }
  }

  /** The letter effects (karMotion draws them): id, name, what it does. */
  const KAR_STYLES = [
    ['glide', 'Glide', 'Letters rise softly, long notes swell and glow'],
    ['wave', 'Wave', 'A wave runs through the letters'],
    ['glow', 'Glow', 'Letters light up, nothing moves'],
    ['bounce', 'Bounce', 'Each letter hops'],
    ['pop', 'Pop', 'Each word pops up a little as it is sung'],
    ['jelly', 'Jelly', 'Letters wobble like jelly'],
    ['neon', 'Neon', 'Sung letters stay lit like a neon sign'],
    ['clean', 'Clean', 'Only the colour moves'],
  ];

  // The declarative setting table. The plugin cannot read its own manifest at runtime, so the
  // label, description, kind, options and default live here. `def` is the manifest default,
  // used for the Changed marks, Reset all and export. `custom: true` rows are drawn by their
  // page's own code (providers, ai, saved); the rest are drawn by rowEl. `hidden: true` rows
  // are not shown but are still exported and reset.
  const SET_SPEC = [
    { key: 'targetLang', page: 'general', type: 'select', def: 'en', label: 'Target language', desc: 'Language for translations and pronunciations.', options: Object.keys(LANG_NAMES), lang: true },
    { key: 'playerBarLine', page: 'general', type: 'bool', def: false, label: 'Show the current line in the player bar', desc: 'Show the current lyric and its translation in the player bar.' },
    { key: 'panelMode', page: 'general', type: 'select', def: 'plus', label: 'Lyrics panel shows', options: ['plus', 'kopuz'], optLabels: { plus: 'Lyrics+', kopuz: "Kopuz's own lyrics" }, desc: "What Kopuz's Lyrics tab shows: our view or Kopuz's own lyrics. A Lyrics+ button stays there to come back." },
    { key: 'translate', page: 'general', type: 'bool', def: false, label: 'Translate lyrics', desc: 'Send lyric text to the AI providers you enabled.' },
    { key: 'pronunciation', page: 'general', type: 'bool', def: false, label: 'Show pronunciation', desc: 'Show pronunciation in Latin letters.' },
    { key: 'prioritizeTiming', page: 'providers', type: 'bool', def: true, custom: true, label: 'Prioritize letter, word, line, then plain', desc: 'Prefer the most detailed timing over the provider order.' },
    { key: 'translationStyle', page: 'ai', type: 'select', def: 'natural', custom: true, label: 'Translation style', options: ['natural', 'literal', 'adaptive'], optLabels: { natural: 'Natural', literal: 'Literal', adaptive: 'Adaptive' } },
    { key: 'aiTimeoutSec', page: 'ai', type: 'num', def: 60, min: 10, max: 120, step: 5, custom: true, unit: 's', label: 'AI request timeout', desc: 'Longer wait for slow local models.' },
    { key: 'saveLyrics', page: 'saved', type: 'bool', def: true, custom: true, label: 'Save lyrics for next time', desc: 'Keep lyrics so a song opens without another request.' },
    { key: 'saveTranslations', page: 'saved', type: 'bool', def: true, custom: true, label: 'Save translations and pronunciations', desc: 'Keep translations and pronunciations for later plays.' },
    { key: 'saveLimitMB', page: 'saved', type: 'num', def: 256, min: 16, max: 1024, step: 16, custom: true, unit: 'MB', label: 'Saved data limit', desc: 'Trim saved data when it grows past this size.' },
    { key: 'karaoke', page: 'appearance', type: 'select', def: 'letter', custom: true, group: 'karaoke', label: 'Words light up', options: ['letter', 'word', 'line'], optLabels: { letter: 'Letter by letter', word: 'Word by word', line: 'Whole line' }, desc: 'How lyrics light up; word and letter need timed lyrics.' },
    { key: 'karaokeStyle', page: 'appearance', type: 'select', def: 'glide', custom: true, group: 'karaoke', label: 'Letter effect', options: KAR_STYLES.map((k) => k[0]), optLabels: Object.fromEntries(KAR_STYLES.map((k) => [k[0], k[1]])), desc: 'How the letters move as they are sung.' },
    { key: 'othersBrightness', page: 'appearance', type: 'num', def: 25, min: 0, max: 100, step: 1, unit: '%', label: 'Brightness', desc: 'Brightness of the lines around the current one.', group: 'lines' },
    { key: 'blurOthers', page: 'appearance', type: 'num', def: 30, min: 0, max: 100, step: 5, unit: '%', label: 'Blur', desc: 'Blur the lines away from the current one.', group: 'lines' },
    { key: 'linesBefore', page: 'appearance', type: 'select', def: 'all', label: 'Previous lines shown', options: ['all', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], optLabels: { all: 'All', 0: 'None' }, desc: 'Lines shown above the current one.', group: 'lines' },
    { key: 'linesAfter', page: 'appearance', type: 'select', def: 'all', label: 'Upcoming lines shown', options: ['all', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], optLabels: { all: 'All', 0: 'None' }, desc: 'Lines shown below the current one.', group: 'lines' },
    { key: 'align', page: 'appearance', type: 'select', def: 'auto', label: 'Alignment', options: ['auto', 'left', 'center', 'right'], optLabels: { auto: 'Automatic', left: 'Left', center: 'Centre', right: 'Right' }, desc: 'Which side the lyrics line up on.', group: 'text' },
    { key: 'activeScale', page: 'appearance', type: 'num', def: 100, min: 100, max: 130, step: 5, unit: '%', label: 'Current line size', group: 'text', desc: 'Size of the line being sung.' },
    { key: 'lineGap', page: 'appearance', type: 'num', def: 100, min: 80, max: 160, step: 10, unit: '%', label: 'Line spacing', group: 'lines', desc: 'Space between lyric lines.' },
    { key: 'fontScale', page: 'appearance', type: 'num', def: 100, min: 60, max: 250, step: 5, unit: '%', label: 'Lyrics text size', group: 'text', desc: 'Size of the lyric text.' },
    { key: 'fontFamily', page: 'appearance', type: 'font', def: '', label: 'Font', desc: "Font for the lyrics; empty uses Kopuz's font.", group: 'text' },
    { key: 'railMode', page: 'appearance', type: 'select', def: 'auto', label: 'Controls', options: ['auto', 'always'], optLabels: { auto: 'Show on hover', always: 'Always show' }, desc: 'When the buttons at the right of the view show.', group: 'view' },
    { key: 'showSources', page: 'appearance', type: 'bool', def: true, label: 'Show sources', desc: 'Where the lyrics came from, at the bottom left.', group: 'view' },
    { key: 'contentWidth', page: 'appearance', type: 'num', def: 82, min: 50, max: 100, step: 1, unit: '%', label: 'Content width', desc: 'How wide the text is across the view.', group: 'view' },
    { key: 'originalWeight', page: 'appearance', type: 'num', def: 600, min: 300, max: 900, step: 100, label: 'Lyrics weight', desc: 'Thickness of the lyric letters.', group: 'text' },
    { key: 'pronunciationScale', page: 'appearance', type: 'num', def: 70, min: 40, max: 100, step: 5, unit: '%', label: 'Pronunciation size', group: 'translation', desc: 'Size of the pronunciation line.' },
    { key: 'pronunciationOpacity', page: 'appearance', type: 'num', def: 68, min: 20, max: 100, step: 4, unit: '%', label: 'Pronunciation opacity', group: 'translation', desc: 'Opacity of the pronunciation line.' },
    { key: 'translationScale', page: 'appearance', type: 'num', def: 70, min: 50, max: 100, step: 5, unit: '%', label: 'Translation size', group: 'translation', desc: 'Size of the translation line.' },
    { key: 'translationOpacity', page: 'appearance', type: 'num', def: 80, min: 20, max: 100, step: 4, unit: '%', label: 'Translation opacity', group: 'translation', desc: 'Opacity of the translation line.' },
    { key: 'lineBlur', page: 'appearance', type: 'bool', hidden: true, def: true, label: 'Blur distant lines' },
    { key: 'blurStrength', page: 'appearance', type: 'num', hidden: true, def: 30, min: 0, max: 100, step: 5, label: 'Blur strength', unit: '%' },
    // Replaced by othersBrightness; lookRev says the move is done (migrateSettings).
    { key: 'dimLevel', page: 'appearance', type: 'num', hidden: true, def: 50, min: 20, max: 90, step: 5, label: 'Dimmed lines', unit: '%' },
    { key: 'lookRev', page: 'appearance', type: 'num', hidden: true, def: 0, min: 0, max: 9, step: 1, label: 'Look settings version' },
    // They only ever coloured a view of our own; in Kopuz's lyrics places the app's background shows.
    { key: 'background', page: 'appearance', type: 'select', hidden: true, def: 'art', label: 'Background', options: ['art', 'plain'] },
    { key: 'scrimLevel', page: 'appearance', type: 'num', hidden: true, def: 80, min: 40, max: 95, step: 5, label: 'Background darkness', unit: '%' },
    { key: 'guessWords', page: 'appearance', type: 'bool', def: true, label: 'Guess the words of line-timed lyrics', desc: 'When a song is only timed by line, its words still light up one by one, at a guessed pace.', group: 'karaoke' },
    { key: 'sungColor', page: 'appearance', type: 'select', def: 'white', custom: true, label: 'Colour of sung words', options: SUNG_COLORS.map((c) => c[0]), optLabels: Object.fromEntries(SUNG_COLORS.map((c) => [c[0], c[1]])), desc: 'The colour words take as they are sung.', group: 'colour' },
    { key: 'backdrop', page: 'appearance', type: 'select', def: 'app', label: 'Background', options: ['app', 'colours'], optLabels: { app: "The app's own", colours: 'Moving colours from the cover' }, desc: 'What is behind the lyrics. Moving colours drift slowly and stand still when Motion is off.', group: 'colour' },
    { key: 'visualizer', page: 'appearance', type: 'select', def: 'off', label: 'Sound visualizer', options: ['off', 'bars', 'pulse', 'both'], optLabels: { off: 'Off', bars: 'Bars under the lyrics', pulse: 'Pulse with the beat', both: 'Bars and pulse' }, desc: 'Follows the song and nothing else the PC plays. Pulse moves the moving colours and the glow. Off when Motion is off.', group: 'colour' },
    { key: 'glow', page: 'appearance', type: 'num', def: 0, min: 0, max: 100, step: 5, unit: '%', label: 'Glow', desc: 'A soft light around the words being sung.', group: 'colour' },
    { key: 'gapDots', page: 'appearance', type: 'bool', def: true, label: 'Gap dots', desc: 'Three dots during long instrumental gaps.', group: 'karaoke' },
    { key: 'shoutLines', page: 'appearance', type: 'bool', def: true, label: 'Shouted lines', desc: 'Lines you mark slam in and shake. Point at a line and press the megaphone, or press S while it is sung.', group: 'karaoke' },
    { key: 'settingsMotion', page: 'appearance', type: 'bool', def: true, label: 'Animate the previews', desc: 'Off keeps this page still, which is easier on weak computers.', group: 'karaoke' },
    { key: 'motion', page: 'performance', type: 'select', def: 'auto', label: 'Motion', options: ['auto', 'full', 'light', 'off'], optLabels: { auto: 'Auto', full: 'Full', light: 'Light', off: 'Off' }, desc: 'How much moves. Auto follows Windows.' },
    { key: 'frameRate', page: 'performance', type: 'select', def: '60', label: 'Animation frame rate', options: ['30', '60', '120', 'display'], optLabels: { display: 'Screen' }, desc: 'Top frame rate for karaoke and scrolling.' },
    { key: 'preloadNext', page: 'performance', type: 'select', def: 'off', label: 'Preload the next song', options: ['off', 'lyrics', 'both'], optLabels: { off: 'Off', lyrics: 'Lyrics', both: 'Lyrics and translation' }, desc: 'Look up the next song once, before it plays.' },
    { key: 'seekLead', page: 'performance', group: 'Clicking a line', type: 'num', def: 0, min: 0, max: 1000, step: 50, unit: 'ms', label: 'Lead when a line is clicked', desc: 'Start a little early so the line is already singing.' },
    // Not shown, but exported and reset (the legacy settings kept as a fallback for one release).
    { key: 'sources', page: 'providers', hidden: true, def: DEFAULT_SOURCES },
    { key: 'providers', page: 'providers', hidden: true, custom: true, def: JSON.stringify(DEFAULT_PROVIDERS) },
    { key: 'aiProvider', page: 'ai', hidden: true, def: 'google' },
    { key: 'aiModel', page: 'ai', hidden: true, def: '' },
    { key: 'aiBaseUrl', page: 'ai', hidden: true, def: '' },
    { key: 'aiProviders', page: 'ai', hidden: true, custom: true, def: JSON.stringify(DEFAULT_AI_PROVIDERS) },
    { key: 'aiKey', page: 'ai', hidden: true, secret: true, def: '' },
    { key: 'aiKeys', page: 'ai', hidden: true, secret: true, def: '{}' },
  ];
  const specOf = (key) => SET_SPEC.find((s) => s.key === key);
  // Search-only entries for the parts of a custom page that are not a plain setting.
  const EXTRA_ENTRIES = [
    { page: 'providers', label: 'Providers', text: 'enable disable order drag Letter Word Line Plain karaoke type' },
    { page: 'ai', label: 'API keys', text: 'aiKeys add bulk paste reveal copy delete status rotation' },
    { page: 'ai', label: 'Providers', text: 'aiProviders model address test fallback rate limited' },
    { page: 'saved', label: 'Database size and clear', text: 'stats rows bytes clear lyrics translations edits copy path' },
    { page: 'debug', label: 'Warnings and last lookup', text: 'log export import reset' },
  ];

  /** The solid Font Awesome icon of each settings page. */
  const SET_ICONS = {
    general: 'fa-gear', providers: 'fa-magnifying-glass-chart', ai: 'fa-language', saved: 'fa-database',
    appearance: 'fa-palette', performance: 'fa-gauge-high', debug: 'fa-bug', about: 'fa-circle-info',
  };

  const setState = { open: false, built: false, page: 'general', tab: 'order', look: 'karaoke', query: '', changedOnly: false, drag: null, batch: false };
  const setEl = {};
  const setAiOpen = new Set();      // AI cards opened by hand (off and without a key)
  let setFlashTimer = 0;
  let setScrollTop = 0;              // the settings page's scroll, kept across a close and reopen
  const revealedKeys = new Set();   // provider|index whose key text is shown
  let setReturn = null;             // the element focused before the window opened

  const num = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Number(v) || d));
  const sameValue = (a, b) => (typeof a === 'number' || typeof b === 'number' ? Number(a) === Number(b) : a === b);
  const isChanged = (s) => !sameValue(kopuz.settings.get(s.key), s.def);
  const changedOnPage = (id) => SET_SPEC.filter((s) => !s.hidden && s.page === id && isChanged(s)).length;
  const visibleSpecs = () => SET_SPEC.filter((s) => !s.hidden);

  /** Strip a key down for display; the eye toggles the full text. */
  const maskKey = (k) => (k.length <= 8 ? '\u2022'.repeat(8) : `${k.slice(0, 3)}\u2026${k.slice(-3)}`);

  async function copyText(text, msg) {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(String(text));
      else {
        // Kopuz's WebView has no async clipboard API, so fall back to a selected textarea.
        const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0;opacity:0', 'aria-hidden': 'true' });
        ta.value = String(text);
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (!ok) throw new Error('copy command refused');
      }
      if (msg) kopuz.ui.toast(msg);
    } catch (e) {
      warnOnce('clipboard', e);
      kopuz.ui.toast('Could not copy');
    }
  }
  const copyPath = (which, msg) => {
    kopuz.plugin.paths().then((p) => copyText(p[which] || '', msg)).catch((e) => warnOnce('paths', e));
  };

  // ---- Row controls ---------------------------------------------------------

  /** Options of a select spec with their displayed labels. */
  function selectOptions(spec) {
    return (spec.options || []).map((o) => {
      const v = typeof o === 'object' ? o.value : o;
      const t = spec.lang ? (LANG_NAMES[v] || v) : (typeof o === 'object' ? o.label : (spec.optLabels && spec.optLabels[v]) || v);
      return { value: String(v), label: String(t) };
    });
  }

  /** Keep keyboard focus on the chosen button of a segmented strip after the rebuild setting causes. */
  function segFocus(key, value) {
    if (!setEl.root) return;
    const row = setEl.root.querySelector(`.lp-set-row[data-key="${key}"]`);
    const b = row && [...row.querySelectorAll('.lp-seg [role="radio"]')].find((x) => x.dataset.value === value);
    if (b) { try { b.focus(); } catch (_) { /* gone */ } }
  }

  /** A short select as a strip of buttons; Left/Right move the choice. */
  function segmented(spec, cur, opts) {
    const btns = opts.map((o) => {
      const on = String(cur) === o.value;
      return h('button', {
        type: 'button', class: `lp-seg-b${on ? ' lp-on' : ''}`, role: 'radio', 'aria-checked': on ? 'true' : 'false',
        'data-value': o.value, tabindex: on ? '0' : '-1',
        onclick: () => { if (!on) { setting(spec.key, o.value); segFocus(spec.key, o.value); } },
      }, o.label);
    });
    const move = (dir) => {
      const i = btns.findIndex((b) => b.getAttribute('aria-checked') === 'true');
      const n = btns.length;
      const j = i < 0 ? 0 : (i + dir + n) % n;
      const b = btns[j];
      if (!b || j === i) return;
      setting(spec.key, b.dataset.value);
      segFocus(spec.key, b.dataset.value);
    };
    return h('div', {
      class: 'lp-seg', role: 'radiogroup', 'aria-label': spec.label,
      onkeydown: (e) => {
        const k = e.key;
        if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'ArrowUp' && k !== 'ArrowDown') return;
        if (!e.target.closest || !e.target.closest('[role="radio"]')) return;
        e.preventDefault();
        e.stopPropagation();
        move(k === 'ArrowLeft' || k === 'ArrowUp' ? -1 : 1);
      },
    }, ...btns);
  }

  function control(spec, cur) {
    if (spec.type === 'bool') {
      return h('label', { class: 'lp-set-sw' },
        h('input', { type: 'checkbox', ...(cur ? { checked: true } : {}), onchange: (e) => { setting(spec.key, e.target.checked); } }),
        h('span', { class: 'lp-set-swtr', 'aria-hidden': 'true' }));
    }
    if (spec.type === 'select') {
      const opts = selectOptions(spec);
      if (opts.length >= 2 && opts.length <= 4 && opts.map((o) => o.label).join('').length <= 34) return segmented(spec, cur, opts);
      return h('span', { class: 'lp-set-selwrap' },
        h('select', { class: 'lp-set-sel', onchange: (e) => { setting(spec.key, e.target.value); } },
          ...opts.map((o) => h('option', { value: o.value, ...(String(cur) === o.value ? { selected: true } : {}) }, o.label))));
    }
    if (spec.type === 'text') {
      return h('input', { type: 'text', class: 'lp-set-txt', value: String(cur ?? ''), onchange: (e) => { setting(spec.key, e.target.value); } });
    }
    if (spec.type === 'font') {
      const curFont = String(cur || '');
      const btn = picker({
        value: curFont,
        label: spec.label,
        items: fontItems,
        empty: "Kopuz's font",
        own: true,
        placeholder: 'Search fonts',
        wide: true,
        render: (item) => h('div', { class: 'lp-set-pickfont' },
          h('div', { class: 'lp-set-pickprev', style: { fontFamily: item.value || '' } }, sampleLine()),
          h('div', { class: 'lp-set-pickname' }, String(item.text))),
        onpick: (v) => setting(spec.key, quoteFontFamily(v)),
      });
      btn.style.fontFamily = curFont;
      return btn;
    }
    const lo = Number(spec.min), hi = Number(spec.max);
    const pct = (v) => `${clamp(((Number(v) - lo) / (hi - lo)) * 100, 0, 100).toFixed(1)}%`;
    const fmt = (v) => `${v}${spec.unit ? ` ${spec.unit}` : ''}`;
    const out = h('output', { class: 'lp-set-num' }, fmt(cur));
    return h('div', { class: 'lp-set-rc' },
      h('input', {
        type: 'range', class: 'lp-set-range', min: spec.min, max: spec.max, step: spec.step || 1, value: String(cur), style: `--v:${pct(cur)}`,
        oninput: (e) => { out.textContent = fmt(e.target.value); e.target.style.setProperty('--v', pct(e.target.value)); paintLook(spec.key, Number(e.target.value)); },
        onchange: (e) => { setting(spec.key, Number(e.target.value)); },
      }),
      out);
  }

  /** One declarative row: label, description and the control (`own` replaces it); a changed row gets a reset arrow. */
  function rowEl(spec, own) {
    const cur = kopuz.settings.get(spec.key);
    const changed = isChanged(spec);
    return h('div', { class: `lp-set-row${changed ? ' lp-chg' : ''}`, 'data-key': spec.key },
      h('div', { class: 'lp-set-rmain' },
        h('div', { class: 'lp-set-rt' },
          h('span', { class: 'lp-set-rlbl' }, spec.label),
          changed ? h('button', { type: 'button', class: 'lp-set-reset', title: 'Reset to default', 'aria-label': `Reset ${spec.label}`, onclick: () => { setting(spec.key, spec.def); } }, h('i', { class: 'fa-solid fa-rotate-left' })) : null),
        spec.desc ? h('div', { class: 'lp-set-rd' }, spec.desc) : null),
      h('div', { class: 'lp-set-rc' }, own === undefined ? control(spec, cur) : own));
  }

  // ---- Searchable picker ----------------------------------------------------

  let activePick = null;   // { btn, close } of the open picker panel
  kopuz.onDispose(() => closePick(false));

  /** Close any open picker; restoreFocus puts focus back on its button. */
  function closePick(restoreFocus = false) {
    if (activePick) activePick.close(restoreFocus);
  }

  /** Every word of the query must occur in the item's text, value or tag, ignoring case; list order is kept. */
  function pickMatch(item, query) {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const hay = `${item.text == null ? '' : item.text}\n${item.value == null ? '' : item.value}\n${item.tag == null ? '' : item.tag}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  }

  const FONT_FALLBACK = ['Segoe UI', 'Segoe UI Variable Display', 'Bahnschrift', 'Calibri', 'Cambria', 'Candara', 'Consolas', 'Constantia', 'Corbel', 'Georgia', 'Verdana', 'Trebuchet MS', 'Yu Gothic UI', 'Malgun Gothic'];
  const fontEntries = (names) => names.map((name) => ({ value: `"${name}"`, text: name }));

  /** Every installed font as picker entries; older hosts without kopuz.ui.fonts get a short list. */
  async function fontItems() {
    let names = null;
    try {
      if (kopuz.ui && typeof kopuz.ui.fonts === 'function') {
        const got = await kopuz.ui.fonts();
        if (Array.isArray(got)) names = got.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim());
      }
    } catch (_) {
      names = null;
    }
    return fontEntries(names && names.length ? names : FONT_FALLBACK);
  }

  /** A font name as the setting stores it: double-quoted; an old CSS list or quoted value stays as typed. */
  function quoteFontFamily(v) {
    const s = String(v || '').trim();
    if (!s || /^".*"$/.test(s) || s.includes(',') || s.includes('"')) return s;
    return `"${s}"`;
  }

  /**
   * A select-like button with a searchable panel: filters items by words, offers an own-typed entry,
   * moves a mark with the keyboard and can draw rows itself (render).
   */
  function picker({ value, label, items, empty, own, render, placeholder, wide, onpick }) {
    let cur = String(value == null ? '' : value);
    const btn = h('button', {
      type: 'button', class: 'lp-set-sel lp-set-pickb', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
      'data-pick': label, title: label,
      onclick: () => { if (panel) closePanel(true); else openPanel(); },
    });
    const lbl = h('span', { class: 'lp-set-picklbl' });
    btn.append(lbl, h('span', { class: 'lp-set-pickchev', 'aria-hidden': 'true' }, '\u25be'));

    let panel = null, search = null, countEl = null, msgEl = null, listEl = null;
    let rows = [];
    let mark = 0;
    let all = [];
    let loadedItems = null;
    let loadToken = 0;
    let onDocClick = null, onScroll = null;

    function showValue() {
      if (cur === '') { lbl.textContent = empty == null ? '' : String(empty); return; }
      if (loadedItems) {
        const hit = loadedItems.find((it) => String(it.value) === cur);
        if (hit) { lbl.textContent = String(hit.text); return; }
      }
      const m = /^"([^"]+)"$/.exec(cur);
      lbl.textContent = m ? m[1] : cur;
    }
    showValue();

    function focusButton() {
      if (btn.isConnected) { try { btn.focus(); } catch (_) { /* gone */ } return; }
      const next = [...setEl.root.querySelectorAll('[data-pick]')].find((el) => el.getAttribute('data-pick') === label);
      if (next) { try { next.focus(); } catch (_) { /* gone */ } }
    }

    function place() {
      if (!panel || !setEl.root || !setEl.win) return;
      const root = setEl.root, win = setEl.win;
      const rr = root.getBoundingClientRect();
      const wr = win.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      // Coordinates are in the root's own pixels, so divide visual rects by the page zoom.
      const z = rr.width / (root.offsetWidth || 1) || 1;
      const W = panel.offsetWidth || (wide ? 420 : 340);
      const H = panel.offsetHeight || 0;
      const wl = (wr.left - rr.left) / z, wrx = (wr.right - rr.left) / z;
      const wt = (wr.top - rr.top) / z, wb = (wr.bottom - rr.top) / z;
      const bl = (br.left - rr.left) / z, bt = (br.top - rr.top) / z, bb = (br.bottom - rr.top) / z;
      const gap = 4;
      let left = Math.max(wl, Math.min(bl, wrx - W));
      let top = bb + gap;
      const below = wb - top, above = bt - wt - gap;
      if (below < H && above > below) top = bt - gap - H;
      top = Math.max(wt, Math.min(top, wb - H));
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
    }

    function addOut() {
      if (onDocClick) return;
      onDocClick = (e) => {
        if (!panel) return;
        if (panel.contains(e.target) || btn.contains(e.target)) return;
        closePanel(true);
      };
      onScroll = () => { if (panel) closePanel(true); };
      document.addEventListener('click', onDocClick, true);
      if (setEl.main) setEl.main.addEventListener('scroll', onScroll, { passive: true });
    }

    function removeOut() {
      if (onDocClick) { document.removeEventListener('click', onDocClick, true); onDocClick = null; }
      if (onScroll) { if (setEl.main) setEl.main.removeEventListener('scroll', onScroll); onScroll = null; }
    }

    function paintMark(scroll) {
      rows.forEach((r, i) => r.el.classList.toggle('lp-set-pickon', i === mark));
      if (scroll && rows[mark]) {
        const el = rows[mark].el;
        if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
      }
    }

    function renderRows(initial) {
      if (!listEl) return;
      const q = search ? search.value : '';
      const t = q.trim();
      const ql = t.toLowerCase();
      const list = [];
      for (const it of all) if (pickMatch(it, q)) list.push(it);
      if (own && t && !all.some((it) => String(it.text).toLowerCase() === ql || String(it.value).toLowerCase() === ql)) {
        list.push({ value: t, text: `Use "${t}"`, custom: true });
      }
      mark = 0;
      if (initial) {
        const i = list.findIndex((it) => String(it.value) === cur);
        if (i >= 0) mark = i;
      }
      if (mark >= list.length) mark = Math.max(0, list.length - 1);
      rows = list.map((it) => {
        const rendered = render && !it.custom ? render(it) : null;
        const row = h('div', {
          class: `lp-set-pickrow${rendered ? ' lp-set-pickfr' : ''}`,
          role: 'option',
          'aria-selected': String(it.value) === cur ? 'true' : 'false',
          onmousedown: (e) => e.preventDefault(),
          onclick: () => pick(it),
        });
        if (rendered) row.append(rendered);
        else row.append(h('span', { class: 'lp-set-picktext' }, String(it.text)));
        if (it.tag != null && it.tag !== '') row.append(h('span', { class: 'lp-set-pickt' }, String(it.tag)));
        return { item: it, el: row };
      });
      listEl.replaceChildren(...rows.map((r) => r.el));
      if (countEl) countEl.textContent = `${rows.length} of ${all.length}`;
      paintMark(true);
      place();
    }

    function pick(it) {
      const v = String(it.value == null ? '' : it.value);
      closePanel(false);
      cur = v;
      showValue();
      if (typeof onpick === 'function') onpick(v);
      focusButton();
    }

    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePanel(true);
        return;
      }
      const n = rows.length;
      if (!n) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        pick(rows[Math.min(mark, n - 1)].item);
        return;
      }
      let next = mark;
      if (e.key === 'ArrowDown') next = Math.min(n - 1, mark + 1);
      else if (e.key === 'ArrowUp') next = Math.max(0, mark - 1);
      else if (e.key === 'PageDown') next = Math.min(n - 1, mark + 8);
      else if (e.key === 'PageUp') next = Math.max(0, mark - 8);
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = n - 1;
      else return;
      e.preventDefault();
      mark = next;
      paintMark(true);
    }

    function fillAll(list) {
      loadedItems = Array.isArray(list) ? list.filter((it) => it && it.value !== undefined) : [];
      showValue();
      all = [];
      if (empty != null) all.push({ value: '', text: String(empty) });
      all.push(...loadedItems);
    }

    function startLoad() {
      loadToken += 1;
      const token = loadToken;
      loadedItems = null;
      all = [];
      rows = [];
      mark = 0;
      listEl.replaceChildren();
      countEl.textContent = '';
      if (typeof items === 'function') {
        msgEl.textContent = 'Loading\u2026';
        place();
        Promise.resolve().then(() => items()).then((list) => {
          if (token !== loadToken || !panel) return;
          msgEl.textContent = '';
          fillAll(list);
          renderRows(true);
        }, (e) => {
          if (token !== loadToken || !panel) return;
          msgEl.textContent = String((e && e.message) || e || 'Could not load the list');
          countEl.textContent = '';
          rows = [];
          listEl.replaceChildren();
          place();
        });
        return;
      }
      msgEl.textContent = '';
      fillAll(items);
      renderRows(true);
    }

    function closePanel(restore) {
      if (!panel) return;
      loadToken += 1;
      removeOut();
      panel.remove();
      panel = null; search = null; countEl = null; msgEl = null; listEl = null;
      rows = []; mark = 0; all = [];
      btn.setAttribute('aria-expanded', 'false');
      if (activePick && activePick.btn === btn) activePick = null;
      if (restore) focusButton();
    }

    function openPanel() {
      if (activePick) activePick.close(false);
      panel = h('div', { class: `lp-set-pick${wide ? ' lp-set-pickw' : ''}` });
      search = h('input', {
        type: 'search', class: 'lp-set-picks', placeholder: placeholder || 'Search', 'aria-label': placeholder || label || 'Search',
        autocomplete: 'off',
        oninput: () => renderRows(false),
        onkeydown: onKey,
      });
      countEl = h('div', { class: 'lp-set-pickcount' });
      msgEl = h('div', { class: 'lp-set-pickmsg' });
      listEl = h('div', { class: 'lp-set-picklist', role: 'listbox', 'aria-label': label || '' });
      panel.append(search, countEl, msgEl, listEl);
      setEl.root.appendChild(panel);
      btn.setAttribute('aria-expanded', 'true');
      activePick = { btn, close: closePanel };
      addOut();
      startLoad();
      search.focus();
    }

    return btn;
  }

  const card = (title, rows) => h('section', { class: 'lp-set-card' }, title ? h('h3', { class: 'lp-set-ct' }, title) : null, h('div', { class: 'lp-set-rows' }, ...rows));

  // ---- Lyrics Providers -----------------------------------------------------

  const setProviders = (list) => setting('providers', JSON.stringify(list));
  function setProviderOn(id, on) { const l = providerList(); const p = l.find((x) => x.id === id); if (p) p.on = on; setProviders(l); }
  function setProviderType(id, t, on) { const l = providerList(); const p = l.find((x) => x.id === id); if (p) p.types[t] = on; setProviders(l); }
  function moveProvider(id, onto, delta) {
    const l = providerList();
    const i = l.findIndex((x) => x.id === id);
    if (i < 0) return;
    const j = delta ? i + delta : l.findIndex((x) => x.id === onto);
    if (j < 0) return;
    const [it] = l.splice(i, 1);
    l.splice(Math.max(0, Math.min(l.length, j)), 0, it);
    setProviders(l);
  }

  function tabBtn(id, label) {
    return h('button', { type: 'button', role: 'tab', 'data-tab': id, class: `lp-set-tab${setState.tab === id ? ' lp-on' : ''}`, 'aria-selected': setState.tab === id ? 'true' : 'false', onclick: () => { setState.tab = id; renderAll(); } }, label);
  }

  function providerTable() {
    const list = providerList();
    const head = h('div', { class: 'lp-set-prow lp-set-phead' },
      h('span'), h('span', { class: 'lp-set-pos' }, '#'), h('span', { class: 'lp-set-pname' }, 'Provider'),
      h('span', { class: 'lp-set-types' }, ...TYPES.map((t) => h('span', { class: 'lp-set-tcol' }, TYPE_NAMES[t]))),
      h('span', { class: 'lp-set-cb' }, 'On'), h('span'));
    const rows = list.map((p, i) => {
      const caps = PROVIDER_TYPES[p.id] || TYPES;
      const types = TYPES.map((t) => (caps.includes(t)
        ? h('label', { class: 'lp-set-cb', title: `${providerName(p.id)} may supply ${TYPE_NAMES[t]} lyrics` },
          h('input', { type: 'checkbox', ...(p.types[t] ? { checked: true } : {}), onchange: (e) => { setProviderType(p.id, t, e.target.checked); renderAll(); } }))
        : h('span', { class: 'lp-set-dot', title: `${providerName(p.id)} cannot supply ${TYPE_NAMES[t]} lyrics` }, '\u00b7')));
      return h('div', {
        class: 'lp-set-prow', draggable: 'true', 'data-pid': p.id,
        ondragstart: (e) => { setState.drag = p.id; if (e.dataTransfer) e.dataTransfer.setData('text/plain', p.id); },
        ondragover: (e) => e.preventDefault(),
        ondrop: (e) => { e.preventDefault(); moveProvider(setState.drag || (e.dataTransfer && e.dataTransfer.getData('text/plain')), p.id); renderAll(); },
      },
        h('span', { class: 'lp-set-handle', 'aria-hidden': 'true' }, h('i', { class: 'fa-solid fa-grip-vertical' })),
        h('span', { class: 'lp-set-pos lp-set-num' }, String(i + 1)),
        h('span', { class: 'lp-set-pname' }, providerName(p.id)),
        h('span', { class: 'lp-set-types' }, ...types),
        h('label', { class: 'lp-set-cb', title: 'On' }, h('input', { type: 'checkbox', ...(p.on ? { checked: true } : {}), onchange: (e) => { setProviderOn(p.id, e.target.checked); renderAll(); } })),
        h('div', { class: 'lp-set-move' },
          h('button', { type: 'button', class: 'lp-set-mini', 'aria-label': 'Move up', ...(i === 0 ? { disabled: true } : {}), onclick: () => { moveProvider(p.id, null, -1); renderAll(); } }, '\u2191'),
          h('button', { type: 'button', class: 'lp-set-mini', 'aria-label': 'Move down', ...(i === list.length - 1 ? { disabled: true } : {}), onclick: () => { moveProvider(p.id, null, 1); renderAll(); } }, '\u2193')));
    });
    return h('div', { class: 'lp-set-table' }, head, ...rows);
  }

  function orderTab() {
    const chips = providerList().map((p) => h('span', { class: `lp-set-chip${p.on ? '' : ' lp-off'}` }, providerName(p.id), p.on ? null : ' (off)'));
    return card('Lookup order', [
      rowEl(specOf('prioritizeTiming')),
      h('div', { class: 'lp-set-chain', title: 'Sources are asked in this order' }, ...chips),
    ]);
  }

  function providersBody() {
    return [
      h('div', { class: 'lp-set-tabs', role: 'tablist' }, tabBtn('order', 'Lookup order'), tabBtn('prov', 'Providers')),
      setState.tab === 'prov' ? card('Providers', [providerTable()]) : orderTab(),
    ];
  }

  // ---- AI Providers ---------------------------------------------------------

  const setAiProviders = (list) => setting('aiProviders', JSON.stringify(list));
  function setAiField(id, field, value) { const l = aiProviderList(); const p = l.find((x) => x.id === id); if (p) { p[field] = value; setAiProviders(l); } }
  function setAiOn(id, on) { const l = aiProviderList(); const p = l.find((x) => x.id === id); if (p) p.on = on; setAiProviders(l); }
  function moveAi(id, onto, delta) {
    const l = aiProviderList();
    const i = l.findIndex((x) => x.id === id);
    if (i < 0) return;
    const j = delta ? i + delta : l.findIndex((x) => x.id === onto);
    if (j < 0) return;
    const [it] = l.splice(i, 1);
    l.splice(Math.max(0, Math.min(l.length, j)), 0, it);
    setAiProviders(l);
  }
  function setKeys(id, keys) { const m = aiKeysMap(); m[id] = keys; setting('aiKeys', JSON.stringify(m)); }

  async function testProvider(id) {
    const p = aiProviderList().find((x) => x.id === id);
    if (!p) return;
    try {
      const cfg = aiConfig();
      await runOne(['Hello'], 'translation', { ...cfg, provider: id, model: p.model, baseUrl: p.baseUrl, keys: keysFor(id) });
      noteKey(id, null);
      kopuz.ui.toast(`${AI_NAMES[id] || id} works`);
    } catch (e) {
      noteKey(id, e);
      warnOnce(`ai ${id}`, e);
      kopuz.ui.toast(`${AI_NAMES[id] || id}: ${String(e.message || e).slice(0, 120)}`);
    }
    renderAll();
  }

  function keyRows(id, keys) {
    if (!keys.length) return [h('div', { class: 'lp-set-muted' }, AI_KEYLESS[id] ? 'No key needed.' : 'No key set.')];
    return keys.map((k, i) => {
      const shown = revealedKeys.has(`${id}|${i}`);
      const status = keyStatus.get(keySlot(id, k));
      return h('div', { class: 'lp-set-keyrow' },
        h('span', { class: 'lp-set-key' }, shown ? k : maskKey(k)),
        status ? h('span', { class: 'lp-set-status', title: status.msg }, status.s) : null,
        h('button', { type: 'button', class: 'lp-set-keyb', 'aria-label': shown ? 'Hide key' : 'Show key', onclick: () => { if (shown) revealedKeys.delete(`${id}|${i}`); else revealedKeys.add(`${id}|${i}`); renderAll(); } }, h('i', { class: `fa-solid ${shown ? 'fa-eye-slash' : 'fa-eye'}` })),
        h('button', { type: 'button', class: 'lp-set-keyb', 'aria-label': 'Copy key', onclick: () => copyText(k, 'Key copied') }, h('i', { class: 'fa-solid fa-copy' })),
        h('button', { type: 'button', class: 'lp-set-keyb', 'aria-label': 'Delete key', onclick: () => { setKeys(id, keys.filter((_, j) => j !== i)); renderAll(); } }, h('i', { class: 'fa-solid fa-trash' })));
    });
  }

  // The model picker per provider: the fetched list, or the reason it could not be read. Kept in
  // a Map so a re-render reuses one fetch. A fetch starts only for a provider that is on or has a
  // key, so opening the page does not ask every cloud provider at once.
  const modelSel = new Map();   // id -> { state: 'loading'|'ok'|'err', list: string[], err: string }

  const shortReason = (e) => {
    const m = String((e && e.message) || e || 'failed');
    return m.length > 80 ? `${m.slice(0, 77)}\u2026` : m;
  };

  /** Fetch one provider's model list once, then render. A failure shows as a muted line. */
  function ensureModels(id, baseUrl, force) {
    modelSel.set(id, { state: 'loading', list: [], err: '' });
    listModels(id, { baseUrl }, force)
      .then((list) => {
        modelSel.set(id, { state: 'ok', list, err: '' });
        const p = aiProviderList().find((x) => x.id === id);
        // The user's spelling may differ only in case (Gemini-3.5-Flash): save the provider's own.
        if (p && p.model) {
          const canonical = canonModel(id, p.model, list);
          if (canonical !== p.model) setAiField(id, 'model', canonical);
        }
      })
      .catch((e) => modelSel.set(id, { state: 'err', list: [], err: shortReason(e) }))
      .then(() => { if (setState.open && setState.page === 'ai') renderAll(); });
  }

  const reloadModels = (p) => h('button', {
    type: 'button', class: 'lp-set-btn', 'aria-label': 'Reload models', title: 'Reload models',
    onclick: () => { modelSel.delete(p.id); ensureModels(p.id, p.baseUrl, true); },
  }, 'Refresh');

  /** The Model row: a searchable picker of the provider's own models, which also takes a typed id. */
  function modelRow(p) {
    const on = p.on || keysFor(p.id).length > 0;
    if (on && !modelSel.has(p.id)) ensureModels(p.id, p.baseUrl, false);
    const st = on ? modelSel.get(p.id) : undefined;
    const label = (...children) => h('label', { class: 'lp-set-field lp-set-modelrow' }, 'Model', ...children);
    const txt = h('input', {
      type: 'text', class: 'lp-set-txt', value: p.model, placeholder: 'provider default', 'aria-label': `Model for ${AI_NAMES[p.id] || p.id}`,
      onchange: (e) => { setAiField(p.id, 'model', e.target.value); renderAll(); },
    });
    // Off and no key: nothing to ask, so the plain box stays exactly as it was.
    if (!on) return [label(txt)];
    if (st && st.state === 'err') return [label(txt), h('div', { class: 'lp-set-muted' }, `Could not read models: ${st.err}`)];
    if (!st || st.state === 'loading') {
      return [label(h('select', { class: 'lp-set-sel', 'aria-label': `Model for ${AI_NAMES[p.id] || p.id}`, disabled: true },
        h('option', { value: '', selected: true }, 'Loading models\u2026')))];
    }
    const list = st.list;
    const inList = !!p.model && list.includes(p.model);
    const pick = picker({
      value: p.model,
      label: `Model for ${AI_NAMES[p.id] || p.id}`,
      items: list.map((m) => ({ value: m, text: m, ...(freeModels.has(m) ? { tag: 'Free' } : {}) })),
      empty: 'Provider default',
      own: true,
      placeholder: 'Search models',
      onpick: (v) => setAiField(p.id, 'model', v),
    });
    const muted = p.model && !inList ? `"${p.model}" is not offered to your key` : null;
    return [label(pick, reloadModels(p)), muted ? h('div', { class: 'lp-set-muted' }, muted) : null];
  }

  function aiProviderCard(p, i, n) {
    const keys = keysFor(p.id);
    const local = !!LOCAL_PRESETS[p.id];
    const plain = NO_MODEL[p.id] && AI_KEYLESS[p.id];   // Google and Bing: no model, no key
    const status = keyStatus.get(p.id);
    const statusText = status ? `${status.s}${status.msg ? `: ${status.msg}` : ''}` : !keys.length ? (AI_KEYLESS[p.id] ? 'no key needed' : 'no key') : 'not checked';
    const input = h('input', { type: 'text', class: 'lp-set-keyinput', placeholder: 'a,b or ["a","b"]', 'aria-label': `Add keys for ${AI_NAMES[p.id] || p.id}` });
    const add = () => {
      const more = parseKeys(input.value);
      if (!more.length) return;
      const merged = [...keys];
      for (const k of more) if (!merged.includes(k)) merged.push(k);
      setKeys(p.id, merged);
      renderAll();
    };
    const open = p.on || keys.length > 0 || setAiOpen.has(p.id);
    const name = h('button', {
      type: 'button', class: `lp-set-pname${open ? '' : ' lp-set-pnameb'}`, title: open ? undefined : 'Show settings',
      onclick: () => { if (!p.on && !keys.length) { if (setAiOpen.has(p.id)) setAiOpen.delete(p.id); else setAiOpen.add(p.id); renderAll(); } },
    }, AI_NAMES[p.id] || p.id);
    const body = h('div', { class: 'lp-set-aibody' },
      NO_MODEL[p.id] ? null : modelRow(p),
      local ? h('label', { class: 'lp-set-field' }, 'Address', h('input', { type: 'text', value: p.baseUrl, placeholder: LOCAL_PRESETS[p.id].base || 'http://localhost:8080/v1', onchange: (e) => { setAiField(p.id, 'baseUrl', e.target.value); renderAll(); } })) : null,
      plain ? null : h('div', { class: 'lp-set-keylist', 'data-provider': p.id }, ...keyRows(p.id, keys)),
      plain ? null : h('div', { class: 'lp-set-addkey' },
        AI_KEYLESS[p.id] ? h('span', { class: 'lp-set-muted' }, 'Optional key.') : null,
        input,
        h('button', { type: 'button', class: 'lp-set-addbtn', onclick: add }, 'Add')),
      h('div', { class: 'lp-set-btns' }, h('button', { type: 'button', class: 'lp-set-btn', onclick: () => testProvider(p.id) }, 'Test')));
    if (!open) body.hidden = true;
    return h('section', { class: `lp-set-card lp-set-aip${open ? '' : ' lp-set-aipoff'}`, 'data-aip': p.id },
      h('div', {
        class: 'lp-set-aihead', draggable: 'true',
        ondragstart: (e) => { setState.drag = p.id; if (e.dataTransfer) e.dataTransfer.setData('text/plain', p.id); },
        ondragover: (e) => e.preventDefault(),
        ondrop: (e) => { e.preventDefault(); moveAi(setState.drag || (e.dataTransfer && e.dataTransfer.getData('text/plain')), p.id); renderAll(); },
      },
        h('span', { class: 'lp-set-handle', 'aria-hidden': 'true' }, h('i', { class: 'fa-solid fa-grip-vertical' })),
        h('span', { class: 'lp-set-pos lp-set-num' }, String(i + 1)),
        name,
        h('span', { class: 'lp-set-status' }, statusText),
        h('label', { class: 'lp-set-cb', title: 'On' }, h('input', { type: 'checkbox', ...(p.on ? { checked: true } : {}), onchange: (e) => { setAiOn(p.id, e.target.checked); renderAll(); } })),
        h('div', { class: 'lp-set-move' },
          h('button', { type: 'button', class: 'lp-set-mini', 'aria-label': 'Move up', ...(i === 0 ? { disabled: true } : {}), onclick: () => { moveAi(p.id, null, -1); renderAll(); } }, '\u2191'),
          h('button', { type: 'button', class: 'lp-set-mini', 'aria-label': 'Move down', ...(i === n - 1 ? { disabled: true } : {}), onclick: () => { moveAi(p.id, null, 1); renderAll(); } }, '\u2193'))),
      body);
  }

  /**
   * Correct a saved model to the provider's own spelling once, when the AI page opens. Gemini
   * only accepts lower-case ids, so an old "Gemini-3.5-Flash" is fixed without the user acting.
   */
  function fixSavedModels() {
    let raw = null;
    try { raw = JSON.parse(String(kopuz.settings.get('aiProviders') || '')); } catch (_) { raw = null; }
    if (!Array.isArray(raw)) return;
    for (const p of raw) {
      if (!p || p.id !== 'gemini' || !p.model) continue;
      const want = canonModel('gemini', p.model);
      if (String(p.model) !== want) setAiField('gemini', 'model', want);
    }
  }

  function aiPage() {
    fixSavedModels();
    const list = aiProviderList();
    const generic = SET_SPEC.filter((s) => s.page === 'ai' && !s.hidden && s.custom).map((s) => rowEl(s));
    const order = h('div', { class: 'lp-set-navwrap-hint lp-set-muted' }, 'Providers are tried top to bottom. Drag the handle or use the arrows to reorder them.');
    return [
      card('Shared', generic),
      order,
      ...list.map((p, i) => aiProviderCard(p, i, list.length)),
    ];
  }

  // ---- Saved Data -----------------------------------------------------------

  const fmtBytes = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);

  async function loadSizes(box) {
    try {
      const st = (await kopuz.db.stats()) || {};
      const names = { lyrics: 'Lyrics', xlat: 'Translations', tracks: 'Picks and offsets', edits: 'Edits', local: 'Chosen files' };
      const rows = ['lyrics', 'xlat', 'tracks', 'edits', 'local'].map((t) => {
        const r = st[t] || { rows: 0, bytes: 0 };
        return h('div', { class: 'lp-set-sizerow' }, h('span', null, names[t] || t), h('span', { class: 'lp-set-num' }, `${r.rows} rows \u00b7 ${fmtBytes(r.bytes)}`));
      });
      if (box.isConnected) box.replaceChildren(...rows);
    } catch (e) {
      warnOnce('db stats', e);
      if (box.isConnected) box.textContent = 'Database sizes are unavailable.';
    }
  }

  function clearBtn(label, table, confirm) {
    const b = h('button', { type: 'button', class: 'lp-set-btn', onclick: async () => {
      if (confirm && !b.classList.contains('lp-armed')) { b.classList.add('lp-armed'); b.textContent = `Really clear ${label}?`; return; }
      await kopuz.db.clear(table).catch((e) => warnOnce('db clear', e));
      renderAll();
    } }, `Clear ${label}`);
    return b;
  }

  function savedPage() {
    const generic = SET_SPEC.filter((s) => s.page === 'saved' && !s.hidden && s.custom).map((s) => rowEl(s));
    const sizeBox = h('div', { class: 'lp-set-sizes' }, h('div', { class: 'lp-set-muted' }, 'Reading database sizes\u2026'));
    loadSizes(sizeBox);
    return [
      card('Saving', generic),
      card('Database', [
        sizeBox,
        h('div', { class: 'lp-set-btns' },
          clearBtn('lyrics', 'lyrics', false),
          clearBtn('translations', 'xlat', false),
          clearBtn('edits', 'edits', true),
          h('button', { type: 'button', class: 'lp-set-btn', onclick: () => copyPath('db', 'Database path copied') }, 'Copy database path')),
      ]),
    ];
  }

  // ---- Debug ----------------------------------------------------------------

  function exportJson() {
    const out = {};
    for (const s of SET_SPEC) if (!s.secret && !SECRET_KEYS.includes(s.key)) out[s.key] = kopuz.settings.get(s.key);
    return JSON.stringify(out, null, 2);
  }

  function importJson(text) {
    let j;
    try { j = JSON.parse(text); } catch (_) { kopuz.ui.toast('Import: invalid JSON'); return; }
    if (!j || typeof j !== 'object') { kopuz.ui.toast('Import: not an object'); return; }
    setState.batch = true;
    for (const s of SET_SPEC) {
      if (s.secret || SECRET_KEYS.includes(s.key) || !(s.key in j)) continue;
      let v = j[s.key];
      if (s.type === 'num') v = num(v, s.min, s.max, s.def);
      else if (s.type === 'bool') v = !!v;
      else v = String(v);
      setting(s.key, v);
    }
    setState.batch = false;
    afterSettings();
    kopuz.ui.toast('Settings imported');
  }

  function resetAll() {
    setState.batch = true;
    for (const s of SET_SPEC) { if (s.secret || SECRET_KEYS.includes(s.key)) continue; setting(s.key, s.def); }
    setState.batch = false;
    afterSettings();
    kopuz.ui.toast('Settings reset; keys kept');
  }

  function confirmBtn(label, armLabel, onDone) {
    return h('button', { type: 'button', class: 'lp-set-btn lp-danger', onclick: (e) => {
      const b = e.currentTarget;
      if (!b.classList.contains('lp-armed')) { b.classList.add('lp-armed'); b.textContent = armLabel; return; }
      onDone();
    } }, label);
  }

  function debugPage() {
    const ll = lastLookup;
    const lookupRows = ll
      ? Object.entries(ll.sources).map(([id, v]) => h('div', { class: 'lp-set-kv' }, h('span', null, `${id} (${providerName(id)})`), h('span', { class: 'lp-set-num' }, v)))
      : [h('div', { class: 'lp-set-muted' }, 'No lookup has run yet.')];
    const warnRows = warnings.length
      ? warnings.slice(-12).reverse().map((w) => h('div', { class: 'lp-set-warn' }, `${new Date(w.at).toLocaleTimeString()} \u00b7 ${w.text}`))
      : [h('div', { class: 'lp-set-muted' }, 'No warnings this session.')];
    const importArea = h('textarea', { class: 'lp-set-import lp-set-importbox', placeholder: 'Paste settings JSON' });
    return [
      card('Last lookup', [h('div', { class: 'lp-set-kv' }, h('span', null, 'Track'), h('span', null, ll ? ll.title : '\u2014')), ...lookupRows]),
      card('Recent warnings', warnRows),
      card('Logs and paths', [h('div', { class: 'lp-set-btns' },
        h('button', { type: 'button', class: 'lp-set-btn', onclick: () => copyPath('log', 'Log path copied') }, 'Copy log path'),
        h('button', { type: 'button', class: 'lp-set-btn', onclick: () => copyPath('data', 'Data path copied') }, 'Copy data path'))]),
      card('Settings export', [
        h('pre', { class: 'lp-set-export lp-set-exportbox' }, exportJson()),
        h('div', { class: 'lp-set-muted' }, 'Keys are never exported.'),
        h('div', { class: 'lp-set-btns' }, h('button', { type: 'button', class: 'lp-set-btn', onclick: (e) => copyText(exportJson(), 'Settings copied') }, 'Copy')),
      ]),
      card('Settings import', [
        importArea,
        h('div', { class: 'lp-set-muted' }, 'Keys are never imported.'),
        h('div', { class: 'lp-set-btns' }, h('button', { type: 'button', class: 'lp-set-btn', onclick: () => importJson(importArea.value) }, 'Apply'))]),
      card('Reset', [
        h('div', { class: 'lp-set-muted' }, 'Reset every setting to its default. Provider keys are kept.'),
        h('div', { class: 'lp-set-btns' }, confirmBtn('Reset all settings', 'Really reset all settings?', resetAll))]),
    ];
  }

  // ---- About ----------------------------------------------------------------

  function aboutPage() {
    const rows = [
      ['Lyrics+', PLUGIN_VERSION],
      ['Settings', `${visibleSpecs().length}`],
      ['Kopuz', 'see Kopuz Settings \u2192 About'],
      ['Licence', 'Design ported from ivLyrics (LGPL-2.1); reimplemented from its screens, no code copied.'],
    ];
    return [
      card('Versions', rows.map(([k, v]) => h('div', { class: 'lp-set-kv' }, h('span', null, k), h('span', null, v)))),
      card('Links', [h('div', { class: 'lp-set-kv' }, h('span', null, 'Repository'), h('span', null, 'github.com/Kyyora/KYopuz'))]),
    ];
  }

  // ---- Appearance -----------------------------------------------------------
  // The page shows what its settings do: the current line with its neighbours in the look that is set,
  // and one card per letter effect, all drawn by the code that draws the lyrics (buildCells, setPiece).
  // They play in a loop while this page is open, and nothing here runs after that.

  const SAMPLE = ['The line before looks like this', 'This is how the font looks', 'and this one comes next'];
  let demo = null;   // the previews that are playing now

  /** The line being sung now with the one before and the one after; the samples without lyrics. */
  function sampleLines() {
    const lines = vs && !vs.plain ? vs.src.lines.filter((l) => l.text.trim()) : [];
    if (!lines.length) return SAMPLE;
    let i = vs.active;
    while (i >= 0 && !(vs.items[i] && vs.items[i].kind === 'line' && vs.src.lines[vs.lines.indexOf(vs.items[i])].text.trim())) i -= 1;
    const at = i < 0 ? 0 : lines.indexOf(vs.src.lines[vs.lines.indexOf(vs.items[i])]);
    const text = (l) => (l ? l.text.trim() : '');
    return [text(lines[at - 1]), text(lines[at]), text(lines[at + 1])];
  }
  const sampleLine = () => sampleLines()[1];

  /** The first words of a line, about `max` letters. */
  function shortLine(text, max) {
    let out = '';
    for (const w of text.split(/\s+/)) {
      if (out && out.length + w.length >= max) break;
      out += (out ? ' ' : '') + w;
    }
    return graphemes(out).slice(0, max + 8).join('');
  }

  /** A line that sings itself: a time for every word by its length, the last one held. */
  function demoItem(text, kar, mode) {
    const words = text.split(' ');
    let at = 300;
    const units = words.map((w, i) => {
      const startMs = at;
      at += 130 + 85 * Math.min(12, graphemes(w).length) + (i === words.length - 1 ? 900 : 0);
      return { text: w, startMs, endMs: at, joinNext: false };
    });
    const pieces = [];
    const el = h('div', { class: 'lp-line lp-on', ...dirOf(text) }, ...(mode === 'line' ? [text] : unitNodes(units, pieces)));
    return { el, pieces, fx: kar, letters: mode !== 'word', kar: '', out: 0, len: at + 1200, t: 0, back: 0 };
  }

  /** The five Appearance tabs and the rows each one shows, in reading order. */
  const LOOK_TABS = [
    { id: 'karaoke', label: 'Karaoke', keys: ['karaoke', 'karaokeStyle', 'guessWords', 'gapDots', 'settingsMotion'] },
    { id: 'colour', label: 'Colour', keys: ['sungColor', 'glow', 'backdrop', 'visualizer'] },
    { id: 'lines', label: 'Lines', keys: ['othersBrightness', 'blurOthers', 'linesBefore', 'linesAfter', 'lineGap'] },
    { id: 'text', label: 'Text', keys: ['fontFamily', 'fontScale', 'originalWeight', 'activeScale', 'align'] },
    { id: 'translation', label: 'Translation', keys: ['pronunciationScale', 'pronunciationOpacity', 'translationScale', 'translationOpacity'] },
    { id: 'view', label: 'View', keys: ['contentWidth', 'railMode', 'showSources'] },
  ];

  // Looks: a few finished styles, each a set of the settings above. Picking one writes them all; changing
  // any of them afterwards makes the look "Custom". Font, sizes and translation rows are not part of a look.
  const LOOK_BASE = { karaoke: 'letter', karaokeStyle: 'glide', align: 'auto', activeScale: 100, othersBrightness: 25, blurOthers: 30, originalWeight: 600, lineGap: 100, linesBefore: 'all', linesAfter: 'all', sungColor: 'white', glow: 0, backdrop: 'app' };
  const LOOKS = [
    { id: 'classic', name: 'Classic', desc: 'Soft rise, white letters', v: {} },
    { id: 'spotlight', name: 'Spotlight', desc: 'Big centred line, the rest fades away', v: { align: 'center', activeScale: 115, othersBrightness: 18, blurOthers: 55, originalWeight: 700, lineGap: 110, glow: 35 } },
    { id: 'cover', name: 'Cover colours', desc: 'The cover\'s colours, in the words and drifting behind them', v: { align: 'center', activeScale: 108, othersBrightness: 22, blurOthers: 40, originalWeight: 700, sungColor: 'cover', glow: 30, backdrop: 'colours' } },
    { id: 'calm', name: 'Calm', desc: 'Word by word, nothing moves, easy to read', v: { karaoke: 'word', karaokeStyle: 'clean', othersBrightness: 45, blurOthers: 0, originalWeight: 500, lineGap: 120 } },
    { id: 'neon', name: 'Neon night', desc: 'Pink neon letters that stay lit', v: { karaokeStyle: 'neon', align: 'center', activeScale: 110, othersBrightness: 20, blurOthers: 40, originalWeight: 700, sungColor: 'rose', glow: 40 } },
    { id: 'party', name: 'Party', desc: 'Golden letters that hop', v: { karaokeStyle: 'bounce', align: 'center', activeScale: 112, othersBrightness: 30, blurOthers: 20, originalWeight: 800, sungColor: 'gold', glow: 25 } },
    { id: 'focus', name: 'One line', desc: 'Only the line being sung and the next one', v: { karaokeStyle: 'pop', align: 'center', activeScale: 125, othersBrightness: 30, blurOthers: 60, originalWeight: 700, lineGap: 120, linesBefore: '0', linesAfter: '1', sungColor: 'sky', glow: 30 } },
  ];
  const lookValues = (lk) => ({ ...LOOK_BASE, ...lk.v });
  /** The look the settings match now, or null for Custom. */
  const currentLook = () => LOOKS.find((lk) => Object.entries(lookValues(lk)).every(([k, v]) => sameValue(kopuz.settings.get(k), v))) || null;
  function applyLookPreset(lk) {
    setState.batch = true;
    for (const [k, v] of Object.entries(lookValues(lk))) if (!sameValue(kopuz.settings.get(k), v)) setting(k, v);
    setState.batch = false;
    afterSettings();
  }

  /** The Looks gallery: one small playing line per look, drawn with that look's own settings. */
  function looksCard(cards) {
    const cur = currentLook();
    const btns = LOOKS.map((lk) => {
      const v = lookValues(lk);
      const vars = lookVars((k) => (k in v ? v[k] : kopuz.settings.get(k)), 'left');
      const box = h('span', { class: 'lp-demo lp-set-lkt', 'aria-hidden': 'true' });
      // Each card says all of its own colours: the window's current ones must not show through.
      const own = { '--lp-sung': vars['--lp-sung'] || 'var(--lp-lit)', '--lp-neon': vars['--lp-neon'] || 'var(--lp-acc)', '--lp-gk': vars['--lp-gk'], '--lp-ow': vars['--lp-ow'], '--lp-align': vars['--lp-align'] };
      for (const [k, x] of Object.entries(own)) box.style.setProperty(k, x);
      box.classList.toggle('lp-glow', Number(vars['--lp-gk']) > 0);
      cards.push([v.karaokeStyle, box, v.karaoke]);
      const on = cur === lk;
      return h('button', {
        type: 'button', class: `lp-set-fx lp-set-lk${on ? ' lp-on' : ''}`, 'aria-pressed': on ? 'true' : 'false', title: lk.desc,
        onclick: () => applyLookPreset(lk),
      }, box, h('span', { class: 'lp-set-fxn' }, lk.name));
    });
    return h('section', { class: 'lp-set-card lp-set-lks' },
      h('h3', { class: 'lp-set-ct' }, 'Looks', h('span', { class: 'lp-set-lkc' }, cur ? cur.desc : 'Custom: your own mix of the settings below')),
      h('div', { class: 'lp-set-fxs lp-set-lkg' }, ...btns));
  }

  /** The look settings on the previews; `key` and `value` stand in for a slider that is being moved. */
  function paintLook(key, value) {
    if (!demo || !setEl.pane) return;
    const vars = lookVars((k) => (k === key ? value : kopuz.settings.get(k)), root ? ownAlign || 'left' : 'left');
    for (const [k, v] of Object.entries(vars)) setEl.pane.style.setProperty(k, v);
    setEl.pane.classList.toggle('lp-glow', Number(vars['--lp-gk']) > 0);
    demo.rest = clamp(Number(vars['--lp-d1']), 0.3, 0.5);
    setEl.pane.style.setProperty('--lp-rest', String(demo.rest));
    if (key === 'originalWeight') {
      for (const it of demo.items) dropCells(it);   // other letter widths: placed anew
      if (demo.paintStill) demo.paintStill(demo.items);
    }
  }

  /** The source line being sung now, walking back from a gap or an empty line; null without timed lyrics. */
  function stageNow() {
    if (!vs || vs.plain || !vs.items || !vs.items.length || !vs.src || !vs.src.lines) return null;
    const items = vs.items;
    const lineAt = (i) => {
      const it = items[i];
      if (!it || it.kind !== 'line') return null;
      const li = vs.lines.indexOf(it);
      const ln = li >= 0 ? vs.src.lines[li] : null;
      return ln && String(ln.text || '').trim() ? { index: li, line: ln } : null;
    };
    if (vs.active < 0) {
      for (let i = 0; i < items.length; i++) { const hit = lineAt(i); if (hit) return hit; }
      return null;
    }
    for (let i = vs.active; i >= 0; i--) {
      if (items[i] && items[i].kind === 'gap') continue;   // a gap keeps the last sung line
      const hit = lineAt(i);
      if (hit) return hit;
    }
    for (let i = vs.active + 1; i < items.length; i++) { const hit = lineAt(i); if (hit) return hit; }
    return null;
  }

  /** The nearest non-empty line above or below a source line, for the stage's neighbours. */
  function neighbourLine(index, dir) {
    const lines = vs && vs.src && vs.src.lines ? vs.src.lines : [];
    for (let j = index + dir; j >= 0 && j < lines.length; j += dir) {
      const text = lines[j] && String(lines[j].text || '').trim();
      if (text) return text;
    }
    return '';
  }

  /** The song's real current line: its own units, lit by the song clock. */
  function songItem(ln, mode) {
    const pieces = [];
    const kar = karStyle();
    const el = h('div', { class: 'lp-line lp-on', ...dirOf(ln.text) }, ...unitNodes(ln.units, pieces));
    return { el, pieces, fx: kar, letters: mode !== 'word', kar: '', real: true, out: 0, len: 0, t: 0, back: 0 };
  }

  /** Time of a piece list's midpoint, for the still preview when preview animation is off. */
  function stillTime(it) {
    let s = Infinity, e = -Infinity;
    for (const pc of it.pieces) { if (pc.s < s) s = pc.s; if (pc.e > e) e = pc.e; }
    return Number.isFinite(s) && Number.isFinite(e) ? (s + e) / 2 : 0;
  }

  /**
   * Fill the stage and the effect cards and keep them playing until the page changes.
   * `cards` is a list of [effect, element]; swap() refills only the stage when the song moves on.
   */
  function startDemo(look, cards) {
    const mode = String(kopuz.settings.get('karaoke') || 'letter');
    const full = motionMode() === 'full';
    const still = kopuz.settings.get('settingsMotion') === false;
    const d = { items: [], cardItems: [], stageItems: [], key: '', text: '', last: 0, rest: 0.37, still };

    // The cards take their words once, when the page opens; swap() never changes them.
    const cardText = shortLine(sampleLine(), 14) || shortLine(SAMPLE[1], 14);
    for (const [kar, box, cardMode] of cards) {
      const it = demoItem(cardText, full ? kar : 'clean', cardMode || mode);
      box.replaceChildren(it.el);
      d.cardItems.push(it);
    }

    const near = (text, key) => h('div', { class: `lp-line lp-d1${kopuz.settings.get(key) === '0' ? ' lp-hid' : ''}`, ...dirOf(text || '') }, text || '\u00a0');

    function fillStage(force) {
      const live = stageNow();
      const key = live ? `${live.index}|${live.line.startMs}|${live.line.endMs}|${String(live.line.text || '').length}` : 'samples';
      if (!force && key === d.key) return false;   // still the same line (an instrumental gap keeps it)
      d.key = key;
      let prevText, nextText, curItem;
      if (live) {
        const ln = live.line;
        const nowText = String(ln.text || '').trim();
        d.text = nowText;
        const unitsNow = !!(ln.units && ln.units.length && mode !== 'line');
        if (unitsNow) curItem = songItem(ln, mode);
        else {
          // A line without units keeps the demo item's own loop.
          curItem = demoItem(nowText || '\u00a0', karStyle(), mode);
          curItem.loop = true;
        }
        prevText = neighbourLine(live.index, -1);
        nextText = neighbourLine(live.index, 1);
      } else {
        const [before, now, after] = SAMPLE;
        d.text = now;
        prevText = before; nextText = after;
        curItem = demoItem(now, karStyle(), mode);
        curItem.loop = true;
      }
      look.replaceChildren(near(prevText, 'linesBefore'), curItem.el, near(nextText, 'linesAfter'));
      d.stageItems = [curItem];
      d.items = d.cardItems.concat(d.stageItems);
      return true;
    }

    function paintStill(items) {
      if (demo !== d) return;
      for (const it of items) {
        if (!it.el.isConnected) continue;
        if (!it.kar && it.pieces.length && buildCells(it, it.fx, it.letters)) {
          it.kar = it.fx;
          it.el.classList.add('lp-kar');
        }
        if (!it.kar || !it.pieces.length) continue;
        const t = stillTime(it);
        for (const pc of it.pieces) setPiece(pc, t, it.kar);
      }
    }

    function tick(now) {
      if (demo !== d || !setState.open || !look.isConnected) { if (demo === d) demo = null; return; }
      kopuz.requestAnimationFrame(tick);
      if (now - d.last < Math.max(frameMs(), 16) - refreshMs / 2) return;
      d.last = now;
      const clock = LP.clock.now();
      for (const it of d.items) {
        if (!it.kar && it.pieces.length && buildCells(it, it.fx, it.letters)) {
          it.kar = it.fx;
          it.el.classList.add('lp-kar');
        }
        if (it.real) {
          // The stage's current line sings with the song's own clock.
          if (it.kar) for (const pc of it.pieces) setPiece(pc, clock, it.kar);
          continue;
        }
        if (!it.kar || !it.pieces.length) continue;
        const t = now % it.len;
        it.t = t;
        for (const pc of it.pieces) setPiece(pc, t, it.kar);
        // At the end the sung line dims and settles to what it looks like at the start of the next round.
        const back = Math.round(clamp((t - it.len + 400) / 380, 0, 1) * 20) / 20;
        if (back !== it.back) {
          it.back = back;
          it.el.style.opacity = back ? String(1 - (1 - d.rest) * back) : '';
          it.el.style.translate = back && it.fx === 'glide' ? `0 ${it.pieces[0].lift * back}px` : '';
        }
      }
    }

    fillStage(true);
    demo = d;
    d.swap = () => {
      if (demo !== d) return;
      if (fillStage(false) && still) paintStill(d.stageItems);
    };
    if (still) d.paintStill = paintStill;
    paintLook();
    if (still) {
      // After the page is in place, draw the still first frame once; no animation frames at all from this page.
      Promise.resolve().then(() => { if (demo === d && setState.open && look.isConnected) paintStill(d.items); });
    } else {
      kopuz.requestAnimationFrame(tick);
    }
  }

  function lookFocus(id) {
    if (!setEl.root) return;
    const b = setEl.root.querySelector(`.lp-set-tab[data-tab="${id}"]`);
    if (b) { try { b.focus(); } catch (_) { /* gone */ } }
  }

  function appearancePage() {
    const tabId = LOOK_TABS.some((t) => t.id === setState.look) ? setState.look : 'karaoke';
    setState.look = tabId;
    const tab = LOOK_TABS.find((t) => t.id === tabId);
    const look = h('div', { class: 'lp-demo lp-set-lookin', 'aria-hidden': 'true' });
    setEl.pinned.replaceChildren(h('section', { class: 'lp-set-look' }, look));
    setEl.pinned.hidden = false;
    const now = String(kopuz.settings.get('karaokeStyle') || 'glide');
    const chosen = KAR_STYLES.find(([id]) => id === now) || KAR_STYLES[0];
    const cards = [];
    const fx = KAR_STYLES.map(([id, name]) => {
      const box = h('span', { class: 'lp-demo lp-set-fxt', 'aria-hidden': 'true' });
      cards.push([id, box]);
      return h('button', {
        type: 'button', class: `lp-set-fx${id === now ? ' lp-on' : ''}`, 'data-fx': id, 'aria-pressed': id === now ? 'true' : 'false',
        onclick: () => { setting('karaokeStyle', id); },
      }, box, h('span', { class: 'lp-set-fxn' }, name));
    });
    const rows = [];
    for (const key of tab.keys) {
      const spec = specOf(key);
      if (!spec) continue;
      if (key === 'karaokeStyle') {
        rows.push(rowEl(spec, null));
        rows.push(h('div', { class: 'lp-set-fxwrap' },
          h('div', { class: 'lp-set-fxs' }, ...fx),
          h('div', { class: 'lp-set-fxd' }, chosen[2])));
      } else if (key === 'sungColor') {
        const curC = String(kopuz.settings.get('sungColor') || 'white');
        rows.push(rowEl(spec, h('div', { class: 'lp-set-sws', role: 'radiogroup', 'aria-label': spec.label },
          ...SUNG_COLORS.map(([id, name, c]) => h('button', {
            type: 'button', role: 'radio', class: `lp-set-sw${id === curC ? ' lp-on' : ''}`, title: name, 'aria-label': name,
            'aria-checked': id === curC ? 'true' : 'false', style: `--lp-swc:${c === 'cover' ? 'conic-gradient(#ff7eb6,#ffd36b,#6ef0c2,#79c7ff,#b99cff,#ff7eb6)' : c || 'var(--lp-t)'}`,
            onclick: () => setting('sungColor', id),
          })))));
      } else rows.push(rowEl(spec));
    }
    const pickLook = (id) => {
      if (setState.look === id) return;
      setState.look = id;
      renderAll();
      lookFocus(id);
    };
    const tabs = h('div', { class: 'lp-set-tabs', role: 'tablist', 'aria-label': 'Appearance sections' },
      ...LOOK_TABS.map((t) => h('button', {
        type: 'button', role: 'tab', 'data-tab': t.id, 'aria-selected': t.id === tabId ? 'true' : 'false',
        tabindex: t.id === tabId ? '0' : '-1',
        class: `lp-set-tab${t.id === tabId ? ' lp-on' : ''}`,
        onclick: () => pickLook(t.id),
        onkeydown: (e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          e.stopPropagation();
          const i = LOOK_TABS.findIndex((x) => x.id === tabId);
          const n = LOOK_TABS.length;
          pickLook(LOOK_TABS[(i + (e.key === 'ArrowRight' ? 1 : n - 1)) % n].id);
        },
      }, t.label)));
    const panel = card(null, rows);
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-label', tab.label);
    const looks = looksCard(cards);
    startDemo(look, cards);
    return [looks, tabs, panel];
  }

  // ---- Page, search and changed views ---------------------------------------

  function groupedCards(pageId) {
    const specs = SET_SPEC.filter((s) => s.page === pageId && !s.hidden && !s.custom);
    const groups = new Map();
    for (const s of specs) { const g = s.group || ''; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(s); }
    return [...groups].map(([g, list]) => card(g, list.map((s) => rowEl(s))));
  }

  function pageBody(id) {
    if (id === 'providers') return providersBody();
    if (id === 'ai') return aiPage();
    if (id === 'saved') return savedPage();
    if (id === 'debug') return debugPage();
    if (id === 'about') return aboutPage();
    if (id === 'appearance') return appearancePage();
    return groupedCards(id);
  }

  /** Flash one row once after a search hit or a Changed row opened its page and tab. */
  function flashRow(key) {
    if (!key || !setEl.root) return;
    const row = setEl.root.querySelector(`.lp-set-row[data-key="${key}"]`);
    if (!row) return;
    if (setFlashTimer) clearTimeout(setFlashTimer);
    row.classList.remove('lp-flash');
    void row.offsetWidth;
    row.classList.add('lp-flash');
    try { row.scrollIntoView({ block: 'center' }); } catch (_) { /* no scroll */ }
    setFlashTimer = setTimeout(() => { row.classList.remove('lp-flash'); setFlashTimer = 0; }, 1000);
  }

  const go = (page, key) => {
    setState.page = page;
    setState.query = '';
    setState.changedOnly = false;
    if (setEl.search) setEl.search.value = '';
    if (key) {
      const sp = specOf(key);
      if (sp && sp.page === page && page === 'appearance' && sp.group) setState.look = sp.group;
    }
    renderAll();
    if (setEl.main) setEl.main.scrollTop = 0;
    if (key) flashRow(key);
  };

  const setHead = (title, intro) => {
    setEl.head.replaceChildren(
      h('div', { class: 'lp-set-hdtext' }, h('h2', { class: 'lp-set-title' }, title), h('p', { class: 'lp-set-intro' }, intro)),
      setEl.close);
  };

  function renderNav() {
    const groups = [];
    for (const p of SET_PAGES) {
      let g = groups.find((x) => x[0] === p.group);
      if (!g) { g = [p.group, []]; groups.push(g); }
      g[1].push(p);
    }
    const activeTab = !setState.query && !setState.changedOnly;
    setEl.nav.replaceChildren(...groups.map(([name, pages]) => h('div', { class: 'lp-set-grp' },
      ...pages.map((p) => {
        const n = changedOnPage(p.id);
        const on = activeTab && setState.page === p.id;
        return h('button', {
          type: 'button', class: `lp-set-navb${on ? ' lp-on' : ''}`, title: p.title, 'aria-label': p.title, 'data-page': p.id,
          ...(on ? { 'aria-current': 'page' } : {}), onclick: () => go(p.id),
        },
          h('i', { class: `fa-solid ${SET_ICONS[p.id] || 'fa-circle'} lp-set-navi`, 'aria-hidden': 'true' }),
          h('span', { class: 'lp-set-navl' }, p.title),
          n ? h('span', { class: 'lp-set-count' }, String(n)) : null);
      }))));
    const total = visibleSpecs().filter(isChanged).length;
    setEl.ver.textContent = `v${PLUGIN_VERSION}`;
    setEl.foot.title = `Lyrics+ ${PLUGIN_VERSION} \u00b7 ${visibleSpecs().length} settings${total ? ` \u00b7 ${total} changed` : ''}`;
  }

  function renderSearch() {
    const q = setState.query.toLowerCase();
    setHead('Search', `Settings matching \u201c${setState.query}\u201d.`);
    const hits = [];
    for (const s of visibleSpecs()) if (`${s.label} ${s.key} ${s.desc || ''}`.toLowerCase().includes(q)) hits.push({ page: s.page, key: s.key, label: s.label });
    for (const e of EXTRA_ENTRIES) if (`${e.label} ${e.text}`.toLowerCase().includes(q)) hits.push(e);
    setEl.body.replaceChildren(...(hits.length ? hits.map((hit) => {
      const page = SET_PAGES.find((p) => p.id === hit.page);
      return h('button', { type: 'button', class: 'lp-set-hit', onclick: () => go(hit.page, hit.key) },
        h('span', { class: 'lp-set-hitl' }, hit.label), h('span', { class: 'lp-set-hitp' }, page ? page.title : hit.page));
    }) : [h('div', { class: 'lp-set-muted' }, 'No settings match.')]));
  }

  function renderChanged() {
    const specs = visibleSpecs().filter(isChanged);
    setHead('Changed', specs.length ? `${specs.length} setting${specs.length === 1 ? '' : 's'} differ from the defaults.` : 'Every setting is at its default.');
    if (!specs.length) { setEl.body.replaceChildren(h('div', { class: 'lp-set-muted' }, 'Nothing changed.')); return; }
    const byPage = new Map();
    for (const s of specs) { if (!byPage.has(s.page)) byPage.set(s.page, []); byPage.get(s.page).push(s); }
    setEl.body.replaceChildren(...[...byPage].map(([pid, list]) => {
      const p = SET_PAGES.find((x) => x.id === pid);
      return card(p ? p.title : pid, list.map((s) => {
        const row = rowEl(s);
        row.classList.add('lp-set-jump');
        row.title = 'Open this setting';
        row.addEventListener('click', (e) => {
          if (e.target.closest && e.target.closest('button,input,select,textarea,label,.lp-seg')) return;
          go(s.page, s.key);
        });
        return row;
      }));
    }));
  }

  function renderContent() {
    closePick();   // a rebuild replaces the buttons, so the panel must close cleanly with them
    if (demo) demo = null;   // the old preview loop stops at its next frame
    setEl.pinned.hidden = true;
    setEl.pinned.replaceChildren();
    const changedCount = visibleSpecs().filter(isChanged).length;
    setEl.chc.textContent = changedCount ? String(changedCount) : '';
    setEl.changed.classList.toggle('lp-on', setState.changedOnly);
    setEl.changed.setAttribute('aria-pressed', setState.changedOnly ? 'true' : 'false');
    if (setState.query) { renderSearch(); return; }
    if (setState.changedOnly) { renderChanged(); return; }
    const page = SET_PAGES.find((p) => p.id === setState.page) || SET_PAGES[0];
    setHead(page.title, page.intro);
    setEl.body.replaceChildren(...pageBody(page.id));
  }

  /** Where keyboard focus sits, in a form that survives a rebuild of the page. */
  function captureFocus() {
    const a = document.activeElement;
    if (!a || !setEl.root || !setEl.root.contains(a)) return null;
    if (a === setEl.search) return { search: true };
    if (a === setEl.changed) return { changed: true };
    const row = a.closest && a.closest('.lp-set-row[data-key]');
    if (row) {
      const k = row.dataset.key;
      if (a.dataset && a.dataset.value !== undefined) return { sel: `.lp-set-row[data-key="${k}"] [data-value="${a.dataset.value}"]` };
      if (a.matches && a.matches('input[type="range"]')) return { sel: `.lp-set-row[data-key="${k}"] input[type="range"]` };
      if (a.matches && a.matches('input[type="checkbox"]')) return { sel: `.lp-set-row[data-key="${k}"] input[type="checkbox"]` };
      if (a.matches && a.matches('select')) return { sel: `.lp-set-row[data-key="${k}"] select` };
      if (a.dataset && a.dataset.pick !== undefined) return { sel: `.lp-set-row[data-key="${k}"] .lp-set-pickb` };
      return null;
    }
    if (a.dataset && a.dataset.page) return { sel: `.lp-set-navb[data-page="${a.dataset.page}"]` };
    if (a.dataset && a.dataset.tab) return { sel: `.lp-set-tab[data-tab="${a.dataset.tab}"]` };
    if (a.dataset && a.dataset.fx) return { sel: `.lp-set-fx[data-fx="${a.dataset.fx}"]` };
    return null;
  }

  function renderAll() {
    if (!setState.built) return;
    const scroll = setEl.main ? setEl.main.scrollTop : 0;
    const focus = captureFocus();
    renderNav();
    renderContent();
    if (setEl.main) setEl.main.scrollTop = scroll;
    if (focus) {
      let el = null;
      if (focus.search) el = setEl.search;
      else if (focus.changed) el = setEl.changed;
      else if (focus.sel) { try { el = setEl.root.querySelector(focus.sel); } catch (_) { el = null; } }
      if (el && typeof el.focus === 'function') { try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); } }
      if (setEl.main) setEl.main.scrollTop = scroll;
    }
  }
  function refreshSettings() { if (setState.open) renderAll(); }

  // ---- Open, close, build ---------------------------------------------------

  function buildSettings() {
    const brand = h('div', { class: 'lp-set-brand' }, 'Lyrics+');
    setEl.search = h('input', { type: 'search', class: 'lp-set-search', placeholder: 'Search', 'aria-label': 'Search settings', oninput: (e) => { setState.query = e.target.value.trim(); setState.changedOnly = false; renderContent(); renderNav(); } });
    const sbox = h('div', { class: 'lp-set-sbox' }, h('i', { class: 'fa-solid fa-magnifying-glass', 'aria-hidden': 'true' }), setEl.search);
    setEl.chl = h('span', { class: 'lp-set-chl' }, 'Changed');
    setEl.chc = h('span', { class: 'lp-set-chc' });
    setEl.changed = h('button', { type: 'button', class: 'lp-set-changed', onclick: () => { setState.changedOnly = !setState.changedOnly; setState.query = ''; setEl.search.value = ''; renderAll(); } }, setEl.chl, setEl.chc);
    setEl.close = h('button', { type: 'button', class: 'lp-set-x', 'aria-label': 'Close settings', title: 'Close', onclick: () => closeSettings() }, h('i', { class: 'fa-solid fa-xmark' }));
    setEl.nav = h('nav', { class: 'lp-set-nav', 'aria-label': 'Settings pages' });
    setEl.ver = h('span', { class: 'lp-set-ver' });
    setEl.foot = h('div', { class: 'lp-set-foot' }, setEl.changed, setEl.ver);
    setEl.head = h('div', { class: 'lp-set-hd' });
    setEl.pinned = h('div', { class: 'lp-set-pinned', hidden: true });
    setEl.body = h('div', { class: 'lp-set-cards' });
    setEl.main = h('main', { class: 'lp-set-main' }, setEl.body);
    setEl.pane = h('div', { class: 'lp-set-pane' }, setEl.head, setEl.pinned, setEl.main);
    setEl.win = h('div', { class: 'lp-set-win' },
      h('aside', { class: 'lp-set-navwrap' },
        h('div', { class: 'lp-set-navtop' }, brand, sbox),
        setEl.nav,
        setEl.foot),
      setEl.pane);
    setEl.root = h('div', { class: 'lp-set', hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Lyrics+ settings' },
      h('div', { class: 'lp-set-back', onclick: () => closeSettings() }),
      setEl.win);
    kopuz.ui.mount(setEl.root);
    // The search box has focus while the window is open and key bindings skip inputs, so Esc is handled
    // here (a field that uses Esc itself, the bulk-paste box, prevents the default first).
    kopuz.dom.on(setEl.root, 'keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !setState.open) return;
      e.preventDefault();
      e.stopPropagation();
      closeSettings();
    });
    setState.built = true;
    renderAll();
  }

  function openSettings(page) {
    if (!setState.built) buildSettings();
    if (page && SET_PAGES.some((p) => p.id === page)) {
      setState.page = page;
      setState.query = '';
      setState.changedOnly = false;
      if (setEl.search) setEl.search.value = '';
    }
    if (setState.open) { if (page) renderAll(); return; }
    setReturn = document.activeElement;
    themeVars();
    setState.open = true;
    setEl.root.hidden = false;
    renderAll();
    if (motionMode() === 'full') {
      setEl.root.classList.remove('lp-set-in');
      void setEl.root.offsetWidth;
      setEl.root.classList.add('lp-set-in');
    } else {
      setEl.root.classList.remove('lp-set-in');
    }
    if (setEl.main) setEl.main.scrollTop = setScrollTop;   // reopen where it was left
    setEl.search.focus();
  }

  /** The window mounts under BODY, outside the element that carries Kopuz's theme class, so copy the theme's colours over. */
  const THEME_VARS = ['--surface-chrome', '--surface-chrome-raised', '--surface-field', '--text-primary', '--color-indigo-500'];
  function themeVars() {
    const src = document.querySelector('[class^="theme-"], [class*=" theme-"]');
    if (!src) return;
    const cs = getComputedStyle(src);
    for (const v of THEME_VARS) {
      const val = cs.getPropertyValue(v).trim();
      if (val) setEl.root.style.setProperty(v, val); else setEl.root.style.removeProperty(v);
    }
  }

  /** The view mounts under BODY too: copy the theme colours onto it for the rail and popovers. */
  function themeOnRoot() {
    if (!root) return;
    const src = document.querySelector('[class^="theme-"], [class*=" theme-"]');
    if (!src) return;
    const cs = getComputedStyle(src);
    for (const v of THEME_VARS) {
      const val = cs.getPropertyValue(v).trim();
      if (val) root.style.setProperty(v, val); else root.style.removeProperty(v);
    }
  }

  function closeSettings() {
    if (!setState.open) return;
    closePick();
    setState.open = false;
    if (setFlashTimer) { clearTimeout(setFlashTimer); setFlashTimer = 0; }
    if (setEl.main) setScrollTop = setEl.main.scrollTop;   // kept for the next open
    setEl.root.hidden = true;
    setEl.root.classList.remove('lp-set-in');
    if (demo) { demo = null; setEl.body.replaceChildren(); }   // the previews go; opening draws the page again
    setEl.pinned.hidden = true;
    setEl.pinned.replaceChildren();
    if (setReturn && typeof setReturn.focus === 'function') { try { setReturn.focus(); } catch (_) { /* gone */ } }
  }

  const setOpen = () => setState.open;
  const toggleSettings = () => (setState.open ? closeSettings() : openSettings());

  // ---- Preload the next song ------------------------------------------------

  /** One lookup (and optional translation) for the next queue item on a track change. No rendering. */
  async function preloadNextTrack() {
    const mode = String(kopuz.settings.get('preloadNext') || 'off');
    if (mode === 'off') return;
    try {
      const w = await kopuz.queue.get(1, 1);
      const row = w && w.items && w.items[0] && w.items[0].track;
      if (!row || !row.key || isRadio(row)) return;
      const tr = trackFromRow(row);
      const res = await LP.getLyrics(tr);
      if (mode === 'both' && res.best && res.best.lines.length) {
        LP.translate(res.best.lines.map((l) => l.text), 'translation').catch((e) => warnOnce('preload', e));
      }
    } catch (e) {
      warnOnce('preload', e);
    }
  }

  // ---- 10. View -------------------------------------------------------------
  // The view lives inside Kopuz's own lyrics places: the right panel's Lyrics tab and the
  // fullscreen view's Lyrics tab. A MutationObserver on #app-root re-attaches it whenever Kopuz
  // mounts one of those tabs (see rehome), and CSS positions it there. One rAF loop (frame) runs
  // only while the view is open, the document is visible and there is something to animate: it
  // starts on open, on a clock change and on a visibility change, and stops after 30 quiet frames
  // (paused and settled).
  // Frames are capped at the frameRate setting (a 240 Hz screen would otherwise run it 240 times
  // a second), and while playing with nothing moving the loop sleeps until the next unit or line
  // starts (at most IDLE_MAX_MS). Only a seek or play/pause wakes it early.

  const SPRING_W = 9;                                           // critically damped centring (~560 ms feel)
  const GAP_MS = 4000;                                          // instrumental gaps longer than this get dots
  const IDLE_MAX_MS = 1000;                                     // longest sleep: small clock corrections catch up by then
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const SEG = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  const graphemes = (s) => (SEG ? [...SEG.segment(s)].map((x) => x.segment) : [...s]);
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const h = (...args) => kopuz.ui.h(...args);
  kopuz.ui.addStyle(LP_CSS);

  let track = null;          // the current track (null: nothing or a radio stream)
  let open = false;          // the Lyrics+ view is shown (panelMode "plus" and a host exists)
  let host = null;           // Kopuz's Lyrics-tab wrapper the view lives in, or null
  let root = null;
  let ui = {};
  let vs = null;             // the built view: { sig, key, src, items, lines, active, pos, vel, target, written, box, stageH, plain }
  const srcInfo = { lyr: null, translation: null, phonetic: null };  // what the sources line names
  let lyrSaved = false;      // the shown lyrics came from the saved database
  let ro = null;
  let quiet = 0;
  let loops = 0;
  let rafId = 0;             // the queued frame, or 0 when the loop is stopped
  let waitTimer = 0;         // the timer before the next frame (frame cap or idle sleep), or 0
  let waitUntil = 0;         // performance.now() when that timer is due
  let refreshMs = 16.7;      // the screen's refresh interval, measured on open and every 20 s (probeRefresh)
  let probedAt = 0;          // performance.now() of that measurement
  let frameAt = 0;           // the refresh the last step was drawn for
  let odd = 0;               // steps in a row that were not a whole number of refreshes apart
  let refreshKnown = false;  // refreshMs comes from evenly spaced frames
  let frameGen = 0;          // bumped on each restart: a superseded frame callback does nothing
  let lastFrame = 0;         // performance.now() of the last frame that ran
  let dueAt = 0;             // frame time the next capped frame is due at (0: no cap pending)
  const picked = new Map();  // track key -> source id chosen in the rail's provider list
  const xl = new Map();      // track|source|lines|kind -> Promise<string[]>

  const sourceOf = (res, tr) => (picked.get(tr.key) && res.all.find((s) => s.source === picked.get(tr.key))) || res.best;
  const scrollEl = () => document.querySelector(kopuz.selectors.scroll) || document.body;
  /** full, light or off. auto (the default) is off when Windows asks for reduced motion, else full. */
  const motionMode = () => {
    const m = String(kopuz.settings.get('motion') || 'auto');
    return m === 'auto' ? (still.matches ? 'off' : 'full') : m;
  };
  /** The shortest time between two frames in ms (0: every screen refresh). light motion caps at 30 a second. */
  const frameMs = () => {
    const fps = Number(kopuz.settings.get('frameRate')) || 0; // 'display' gives 0
    const cap = motionMode() === 'light' ? (fps ? Math.min(fps, 30) : 30) : fps;
    return cap > 0 ? 1000 / cap : 0;
  };

  /** The AI settings that change a translation. A change rebuilds the view and asks again. */
  const xlSig = () => aiSig(aiConfig());

  /** Translation or pronunciation of a lyric result: one request for the whole block, memoised per AI setting. */
  function xlFor(tr, src, kind, fresh = false) {
    const k = `${tr.key}|${src.source}|${src.lines.length}|${kind}|${xlSig()}`;
    if (fresh) xl.delete(k);
    if (!xl.has(k)) {
      xlBusy(kind, 1);
      const p = LP.translate(src.lines.map((l) => l.text), kind, fresh ? { fresh: true } : undefined);
      xl.set(k, p);
      p.then(() => xlBusy(kind, -1), () => xlBusy(kind, -1));
      p.catch(() => xl.delete(k));
    }
    return xl.get(k);
  }

  /**
   * Regenerate a translation, a pronunciation or both for the current track: ignore the saved
   * rows, ask the AI again and replace them. The Convert popover calls this.
   * @param {'translation'|'pronunciation'|'both'} kind
   */
  async function regenerate(kind) {
    if (!track || !vs) return;
    if (await warnEditedTranslation(kind)) return;
    const src = vs.src;
    const FIELD = { translation: 'translation', phonetic: 'pronunciation' };
    const kinds = kind === 'both' ? ['translation', 'phonetic'] : [kind === 'pronunciation' ? 'phonetic' : 'translation'];
    for (const k of kinds) {
      const p = xlFor(track, src, k, true);
      p.catch((e) => warnOnce('regenerate', e));
      // The hand layer is dropped only once the fresh answer has arrived, so a failed call keeps it.
      if (Array.isArray(src[FIELD[k]])) p.then(async () => {
        const read = await readSong('edits', track);
        if (read && read.row) {
          const row = { ...read.row };
          delete row[FIELD[k]];
          await dbSet('edits', read.id, row, { pinned: true });
        }
        delete src[FIELD[k]];
        if (vs && vs.src === src) fetchRows(track, src, vs);
      }).catch(() => {});
    }
    fetchRows(track, src, vs);   // fill the rows from the fresh promises; they replace the saved rows
  }

  // Words are boxes of their own, and boxes stand in the line's direction, not in their text's: a line whose
  // first letter is Arabic or Hebrew says so, or its words would stand in the wrong order.
  const RTL_FIRST = /^\P{L}*[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;
  const dirOf = (text) => (RTL_FIRST.test(text) ? { dir: 'rtl' } : {});

  // Units and pieces. A piece is one word that is sung over [s, e). A unit that holds several words
  // (a phrase) is split into its words, timed by their length, so the fill moves word by word and a
  // line that wraps fills one visual line after the other. Words joined without a space (syllables)
  // stay together in one group that never breaks across lines.
  function unitNodes(units, pieces) {
    const out = [];
    let group = null;   // the current run of joined pieces
    let gap = false;    // a space is due before the next word
    const add = (txt, s, e) => {
      if (gap || !group) {
        if (gap && out.length) out.push(' ');
        group = h('span', { class: 'lp-wd' });
        out.push(group);
        gap = false;
      }
      const el = h('span', { class: 'lp-u' }, txt);
      pieces.push({ el, txt, s, e, cells: null, ph: 2, tail: 0 });
      group.appendChild(el);
    };
    units.forEach((u, i) => {
      const words = String(u.text).split(/\s+/).filter(Boolean);
      if (/^\s/.test(u.text)) gap = true;
      const lens = words.map((w) => graphemes(w).length);
      const total = lens.reduce((a, b) => a + b, 0) || 1;
      const span = Math.max(1, u.endMs - u.startMs);
      let at = u.startMs;
      words.forEach((w, j) => {
        const len = span * (lens[j] / total);
        if (j) gap = true;
        add(w, at, at + len);
        at += len;
      });
      if (/\s$/.test(u.text) || (i < units.length - 1 && !u.joinNext)) gap = true;
    });
    return out;
  }

  // Karaoke. On the current line each piece is drawn by cells, one per letter (one per word in word
  // mode). A cell lies exactly over its letter, at the place the browser itself gave that letter, and
  // the piece's own text turns see-through; so nothing shifts when a line starts or ends, whatever
  // the font's kerning. A cell is its letter, dim or lit; while it is being sung the lit one lies on top in
  // a window with a soft edge. The window slides in and its letter slides back by as much, so the light
  // crosses a letter that stands still, and nothing is drawn again: the compositor only moves layers. (A
  // moving mask position redrew the text on every frame, twice the processor time; a letter filled with
  // a gradient, background-clip:text, also comes out thinner than the other lines' text.) A cell can move
  // on its own too, and its glow is a layer that only fades. What a cell looks like depends on the time
  // only, never on the frame before, so a pause or a seek always lands right. The frame loop writes
  // the cells that change and nothing else, so the frame cap holds. (Compositor animations were tried:
  // they tick at the display's rate, 240 a second on a fast screen, whatever the cap.)

  const KAR_EDGE = 0.7;    // em: the soft edge between sung and unsung (LP_CSS .lp-c has the same)
  const KAR_PAD = 0.16;    // em: room around a letter for the parts its glyph draws outside its width (same)
  const KAR_LEAD = 70;     // ms: a letter starts to move this long before it lights up
  const CO_MIN_MS = 300;   // ms: a line still sung this long after the next starts stays lit with it
  const HELD_MS = 900;     // a word sung for this long swells and glows (Glide)
  const LINE_MS = 350;     // a line's own fade in and out
  const REST_MS = 450;     // the letters of a finished line settle in this time
  const DOTS_MS = 33;      // the dots of a pause breathe so slowly that thirty steps a second are smooth
  // Scripts whose letters join or run right to left: such a word stays one cell.
  const KAR_WHOLE = /[\u0590-\u08FF\u0900-\u0DFF\u1800-\u18AF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
  const KAR_RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
  const KAR_TAIL = { glide: 540, wave: 600, glow: 900, bounce: 480, pop: 360, jelly: 600, neon: 900, clean: 0 };   // ms a letter still changes after it lit

  // A line marked as shouted has an effect of its own: every letter slams in, trembles hard while its word
  // is held and a little until the line is over. The tremble is made from the time, like every other motion.
  const SHOUT_MS = 36;     // the letters jump to a new place this often: rough, not a smooth wobble
  const SHOUT_OUT = 260;   // ms: the trembling dies away after the line's last word
  const rough = (n) => { const v = Math.sin(n * 12.9898) * 43758.5453; return (v - Math.floor(v)) * 2 - 1; };
  const shoutsShown = () => kopuz.settings.get('shoutLines') !== false;
  const karOf = (it) => (it.shout && shoutsShown() && motionMode() === 'full' ? 'shout' : karStyle());

  /** The letter effect in use. Without full motion only the colour moves. */
  const karStyle = () => {
    const v = String(kopuz.settings.get('karaokeStyle') || 'glide');
    return motionMode() !== 'full' || KAR_TAIL[v] === undefined ? 'clean' : v;
  };

  const bell = (ms, len) => (ms <= 0 || ms >= len ? 0 : Math.sin((Math.PI * ms) / len) ** 2);
  const hop = (ms, len) => (ms <= 0 || ms >= len ? 0 : Math.sin((Math.PI * ms) / len));

  // One cell's motion at time t: up (px), size, glow (0 to 1). Kept in three variables: this runs for every moving letter of every frame.
  let karY = 0;
  let karS = 1;
  let karG = 0;
  let karX = 0;   // sideways (px) and turned (degrees): only a shouted letter
  let karR = 0;
  function karMotion(kar, pc, c, t) {
    const ms = t - c.at + KAR_LEAD;
    karY = 0;
    karS = 1;
    karG = 0;
    karX = 0;
    karR = 0;
    if (kar === 'shout') {
      const left = 1 - clamp((t - pc.over) / SHOUT_OUT, 0, 1);
      if (ms <= 0 || !left) return;
      const hit = Math.min(1, ms / 40) * Math.exp(-ms / 110);
      const held = t < pc.e ? 1 : Math.exp((pc.e - t) / 380);
      const amp = (0.014 + 0.036 * held) * left;
      const n = Math.floor(t / SHOUT_MS) * 7 + c.seed * 131;
      karX = pc.fs * amp * rough(n);
      karY = pc.fs * (amp * rough(n + 1) + 0.05 * hit);
      karR = 70 * amp * rough(n + 2);
      karS = 1 + 0.5 * hit + 0.07 * held * left;
      karG = Math.min(1, 0.3 + 0.35 * held + 0.7 * hit) * left;
    } else if (kar === 'glide') {
      // A critically damped rise: it starts and ends without a jerk and stays up until the line ends.
      karY = ms <= 0 ? 0 : pc.lift * (ms > KAR_TAIL.glide ? 1 : 1 - (1 + 0.014 * ms) * Math.exp(-0.014 * ms));
      if (pc.held) {
        const k = pc.held * bell(t - c.swell, pc.swell);
        karY += pc.fs * 0.05 * k;
        karS = 1 + 0.09 * k;
        karG = 0.7 * k;
      }
    } else if (kar === 'wave') karY = pc.fs * 0.14 * bell(ms, KAR_TAIL.wave);
    else if (kar === 'bounce') karY = pc.fs * (0.19 * hop(ms, 290) + 0.05 * hop(ms - 290, 190));
    else if (kar === 'glow') karG = ms <= KAR_LEAD ? 0 : ms > KAR_TAIL.glow ? 0 : Math.min(1, (ms - KAR_LEAD) / 130) * Math.exp(-Math.max(0, ms - 200) / 240);
    else if (kar === 'pop') {
      const k = hop(ms, 320);
      karY = pc.fs * 0.06 * k;
      karS = 1 + 0.16 * k;
    } else if (kar === 'jelly') {
      // A damped spring: it overshoots, comes back under and settles at its own size.
      if (ms > 0 && ms < KAR_TAIL.jelly) karS = 1 + 0.2 * Math.exp(-ms / 150) * Math.sin(ms / 34);
    } else if (kar === 'neon') {
      // Lights up at once, then dims to a glow that stays until the line is over.
      karG = ms <= KAR_LEAD ? 0 : ms < KAR_LEAD + 110 ? (ms - KAR_LEAD) / 110 : 0.5 + 0.5 * Math.exp(-(ms - KAR_LEAD - 110) / 260);
    }
  }

  /** Write one cell: how much of it is lit (0 to 1), up (px), size, glow. True when something changed. */
  function drawCell(c, q, y, s, g, x = 0, r = 0) {
    const st = c.el.style;
    let wrote = false;
    if (q !== c.q) {
      const state = q === 0 ? '' : q === 1 ? 'lp-lit' : 'lp-now';
      if (state !== c.state) {
        if (c.state) c.el.classList.remove(c.state);
        if (state) c.el.classList.add(state);
        c.state = state;
      }
      if (state === 'lp-now') {
        const off = (c.rtl ? 1 - q : q - 1) * 100;
        c.win.style.transform = `translateX(${off.toFixed(1)}%)`;
        c.win.firstChild.style.transform = `translateX(${(-off).toFixed(1)}%)`;
      }
      c.q = q;
      wrote = true;
    }
    if (y !== c.y || s !== c.s || x !== c.dx || r !== c.r) {
      c.y = y;
      c.s = s;
      c.dx = x;
      c.r = r;
      st.transform = x || r ? `translate(${x}px,${-y}px) rotate(${r}deg) scale(${s})` : s !== 1 ? `translateY(${-y}px) scale(${s})` : y ? `translateY(${-y}px)` : '';
      wrote = true;
    }
    if (g !== c.g) {
      c.g = g;
      if (c.glow) c.glow.style.opacity = String(g);
      wrote = true;
    }
    return wrote;
  }

  /** Draw one piece as it is at time t (ms). Returns true if it wrote. */
  function setPiece(pc, t, kar) {
    if (!pc.cells) return false;
    const ph = t < pc.s - KAR_LEAD ? -1 : t >= pc.e + pc.tail ? 1 : 0;   // not yet, now, done
    if (ph && ph === pc.ph) return false;
    if (ph !== pc.ph) {
      // The letters of a word are layers of their own only while the word is sung and moves (lp-fly): that
      // makes the motion smooth, and at rest they are drawn with the line again, sharp and on whole pixels.
      pc.ph = ph;
      pc.el.classList.toggle('lp-mv', !ph);
      pc.el.classList.toggle('lp-fly', !ph && kar !== 'clean' && kar !== 'glow' && kar !== 'neon');
    }
    const p = ph ? (ph + 1) / 2 : pc.e > pc.s ? clamp((t - pc.s) / (pc.e - pc.s), 0, 1) : 1;
    const front = p * (pc.w + KAR_EDGE + KAR_PAD);
    let moved = false;
    for (const c of pc.cells) {
      const q = p ? clamp((front - c.x + KAR_PAD) / (c.w + 2 * KAR_PAD + KAR_EDGE), 0, 1) : 0;
      karMotion(kar, pc, c, ph ? ph * 1e9 : t);
      if (drawCell(c, Math.round(q * 250) / 250, Math.round(karY * 20) / 20, Math.round(karS * 500) / 500, Math.round(karG * 50) / 50, Math.round(karX * 20) / 20, Math.round(karR * 10) / 10)) moved = true;
    }
    return moved;
  }

  /**
   * Put the cells over a line's pieces. Their places come from the laid-out text, as shares of the
   * piece's own width, so they stay right when the text size, the line's enlargement or the interface
   * size changes. Returns false when the line is not laid out.
   */
  function buildCells(it, kar, letters) {
    const range = document.createRange();
    const made = [];
    const over = Math.max(0, ...it.pieces.map((pc) => pc.e));
    let seed = 0;
    for (const pc of it.pieces) {   // read everything, then write: one layout, not one per word
      const node = pc.el.firstChild;
      const box = pc.el.getBoundingClientRect();
      if (!node || !(box.width > 0)) return false;
      const cs = getComputedStyle(pc.el);
      const fs = parseFloat(cs.fontSize) || 30;
      const lh = (parseFloat(cs.lineHeight) || fs * 1.28) * (box.width / (pc.el.offsetWidth || box.width));
      const whole = !letters || KAR_WHOLE.test(pc.txt);
      const w = pc.el.offsetWidth / fs;
      const cells = [];
      let at = 0;
      let x = 0;
      for (const g of whole ? [pc.txt] : graphemes(pc.txt)) {
        range.setStart(node, at);
        at += g.length;
        range.setEnd(node, at);
        const r = whole ? box : range.getBoundingClientRect();
        const share = r.width / box.width;
        // A word longer than the view breaks inside: its later rows keep their own row number.
        cells.push({ g, left: (r.left - box.left) / box.width, share, row: whole ? 0 : Math.max(0, Math.round((r.top + r.height / 2 - box.top) / lh - 0.5)), x: x * w, w: share * w });
        x += share;
      }
      made.push({ pc, fs, w: x * w, cells });
    }
    for (const { pc, fs, w, cells } of made) {
      const dur = pc.e - pc.s;
      pc.fs = fs;
      pc.w = w;
      pc.lift = Math.max(1, Math.round(fs * 0.09));   // whole pixels: a letter that rests raised stays sharp
      pc.held = kar === 'glide' && dur >= HELD_MS ? clamp((dur - 500) / 1400, 0.3, 1) : 0;
      pc.swell = dur * 0.8 + 200;
      pc.over = over;
      pc.ph = 2;   // not drawn yet
      pc.cells = cells.map((c, i) => {
        const rtl = KAR_RTL.test(c.g);
        const win = h('b', {}, h('b', { 'data-t': c.g }));
        const glow = kar === 'glow' || kar === 'neon' || kar === 'shout' || pc.held ? h('u', { 'data-t': c.g, style: 'opacity:0', ...(kar === 'neon' ? { class: 'lp-neon' } : kar === 'shout' ? { class: 'lp-hot' } : {}) }) : null;
        const el = h('i', {
          class: `lp-c${rtl ? ' lp-rtl' : ''}${KAR_WHOLE.test(c.g) ? ' lp-join' : ''}`, 'aria-hidden': 'true', 'data-t': c.g,
          style: `left:${(c.left * 100).toFixed(3)}%;width:calc(${(c.share * 100).toFixed(3)}% + ${2 * KAR_PAD}em)${c.row ? `;--lp-row:${c.row}` : ''}`,
        }, win, ...(glow ? [glow] : []));
        pc.el.appendChild(el);
        const from = pc.s + dur * (c.x / (w + KAR_EDGE + KAR_PAD));
        const swell = pc.s + (dur * 0.35 * i) / cells.length;
        const end = kar === 'shout' ? over + SHOUT_OUT : Math.max(from + KAR_TAIL[kar], pc.held ? swell + pc.swell : 0);
        return { el, win, glow, rtl, x: c.x, w: c.w, at: from, swell, end, seed: seed++, state: '', q: 0, y: 0, s: 1, g: 0, dx: 0, r: 0 };
      });
      pc.tail = Math.max(0, ...pc.cells.map((c) => c.end - pc.e));
    }
    return true;
  }

  function dropCells(it) {
    if (!it.kar) return;
    it.kar = '';
    it.out = 0;
    // A word that still has its letters hides its own text under them. That text takes its colour here, while nothing
    // fades yet (.lp-kar): faded in from see-through, the word would be gone for a moment and come back.
    let bare = null;
    for (const pc of it.pieces) {
      if (pc.cells) {
        if (pc.cells.every((c) => c.q >= 0.5)) pc.el.classList.add('lp-sung'); else pc.el.style.color = 'inherit';
        for (const c of pc.cells) c.el.remove();
        bare = pc.el;
      }
      pc.cells = null;
    }
    if (bare) void getComputedStyle(bare).color;
    for (const pc of it.pieces) {
      pc.el.style.color = '';
      if (pc.up) pc.el.style.transform = '';
      pc.up = 0;
      pc.el.classList.remove('lp-mv', 'lp-fly', 'lp-sung');
    }
    it.el.classList.remove('lp-kar', 'lp-out');
    it.el.style.removeProperty('--lp-rest');
  }

  /** The current line gets its cells. `from` is how bright the line was: its unsung letters ease from there. */
  function startLine(it, from) {
    if (it.kar && it.out) dropCells(it);   // it came back while it was still settling
    if (it.kar || !it.pieces.length) return;
    const kar = karOf(it);
    if (!buildCells(it, kar, dispMode() !== 'word')) return;
    it.kar = kar;
    it.from = from;
    it.since = 0;
    it.el.style.setProperty('--lp-from', String(from));
    it.rest = -1;
    setRest(it, from);
  }

  /** A line that is over: its letters settle while it dims, then its own text takes over again. */
  function endLine(it, eased) {
    if (!it.kar || it.out) return;
    if (!eased || motionMode() === 'off') { dropCells(it); return; }
    it.out = -1;   // the next frame sets the start
    it.el.classList.add('lp-out');
    it.unlit = false;
    for (const pc of it.pieces) {
      if (!pc.cells) continue;
      if (pc.ph === 1) {   // sung to its end: its own text takes over now and settles in one piece
        pc.up = pc.cells[0].y;
        for (const c of pc.cells) c.el.remove();
        pc.cells = null;
        pc.el.classList.add('lp-sung');
        if (pc.up) pc.el.style.transform = `translateY(${-pc.up}px)`;
        continue;
      }
      pc.el.classList.add('lp-mv', 'lp-fly');
      for (const c of pc.cells) {
        c.end = [c.y, c.s, c.g, c.dx, c.r];
        if (c.q < 1) it.unlit = true;
      }
    }
    vs.out.push(it);
  }

  /** The brightness of a line's unsung letters, in steps the eye does not see: each one draws the line again. */
  function setRest(it, v) {
    const step = Math.round(v * 50) / 50;
    if (step !== it.rest) { it.rest = step; it.el.style.setProperty('--lp-rest', String(step)); }
  }

  /** One frame of the lines that are fading in or settling. Returns true while there are any. */
  function stepLines(cur, now) {
    let busy = false;
    if (cur.kar && cur.from !== karRest) {
      if (!cur.since) cur.since = now;
      const k = motionMode() === 'off' ? 1 : clamp((now - cur.since) / LINE_MS, 0, 1);
      setRest(cur, cur.from + (karRest - cur.from) * k);
      if (k === 1) cur.from = karRest; else busy = true;
    }
    vs.out = vs.out.filter((it) => {
      if (!it.out) return false;
      if (it.out < 0) it.out = now;
      const k = clamp((now - it.out) / REST_MS, 0, 1);
      if (k === 1) { dropCells(it); return false; }
      const left = 1 - k * k * (3 - 2 * k);
      for (const pc of it.pieces) {
        if (pc.up) pc.el.style.transform = `translateY(${-Math.round(pc.up * left * 20) / 20}px)`;
        if (pc.cells) for (const c of pc.cells) drawCell(c, c.q, Math.round(c.end[0] * left * 20) / 20, Math.round((1 + (c.end[1] - 1) * left) * 500) / 500, Math.round(c.end[2] * left * 50) / 50, Math.round(c.end[3] * left * 20) / 20, Math.round(c.end[4] * left * 10) / 10);
      }
      // Letters the line ended before reaching: they take the line's own brightness.
      if (it.unlit) setRest(it, karRest + (1 - karRest) * k);
      return true;
    });
    return busy || vs.out.length > 0;
  }

  /**
   * One line (or one background line under it). Each line item keeps its pieces and its translation rows.
   * A plain line (plain lyrics) has no karaoke, no click-to-seek, and a blank class for an empty line.
   */
  function lineItem(vsRef, ln, i, mode, plain = false, nextStart = 0) {
    const pieces = [];
    const units = plain || mode === 'line' ? null : ln.units && ln.units.length ? ln.units : guessOn() ? guessUnits(ln, nextStart) : null;
    const kids = units ? unitNodes(units, pieces) : [ln.text];
    const duet = !!(ln.oppositeTurn || ln.agent === 'v2');
    const shout = !plain && shoutsShown() && isShout(vsRef.key, ln);
    const it = { kind: 'line', duet, shout, ln, startMs: ln.startMs, endMs: ln.endMs, pieces, kar: '', out: 0, from: 0, since: 0, top: 0, h: 0, hidAt: 0, gone: false, rows: null, el: null };
    it.rows = { t: h('div', { class: 'lp-xl', dir: 'auto' }), p: h('div', { class: 'lp-xl lp-ph', dir: 'auto' }) };
    it.rows.t.hidden = true;
    it.rows.p.hidden = true;
    const cls = `lp-line${duet ? ' lp-duet' : ''}${shout ? ' lp-shout' : ''}${plain ? ' lp-pl' : ''}${plain && !ln.text.trim() ? ' lp-blank' : ''}`;
    it.el = h('div', {
      class: cls,
      ...dirOf(ln.text),
      ...(plain ? {} : { onclick: () => goToLine(it) }),
      oncontextmenu: (e) => { e.preventDefault(); openEditor(i); },
    }, ...kids);
    if (ln.bg && ln.bg.length) {
      const bg = ln.bg[0];
      const bkids = bg.units && bg.units.length && mode !== 'line' ? unitNodes(bg.units, pieces) : [bg.text];
      it.el.appendChild(h('div', { class: 'lp-bgl', dir: 'ltr', ...dirOf(bg.text) }, ...bkids));
    }
    it.el.append(it.rows.t, it.rows.p);
    vsRef.lines[i] = it;
    return it;
  }

  const guessOn = () => kopuz.settings.get('guessWords') !== false;

  /** Sung parts of a word: its vowel groups, or its letters in scripts without them (each is a syllable there). */
  const syllables = (w) => {
    const v = w.match(/[aeiouy\u00e0-\u00ff\u0430-\u044f\u0451]+/gi);
    return v ? v.length : Math.max(1, Math.min(8, graphemes(w.replace(/[^\p{L}\p{N}]/gu, '')).length));
  };

  /**
   * Word times for a line that has only its own start and end: each word gets a share by its syllables, at
   * about a quarter of a second each, and a line with room to spare is sung at that pace and then held.
   * Null when the line has no time to share out.
   */
  function guessUnits(ln, nextStart) {
    const words = String(ln.text || '').trim().split(/\s+/).filter(Boolean);
    const end = ln.endMs > ln.startMs ? ln.endMs : nextStart > ln.startMs ? nextStart : 0;
    if (!words.length || !end) return null;
    const span = end - ln.startMs;
    const weights = words.map(syllables);
    const total = weights.reduce((a, b) => a + b, 0);
    const dur = Math.min(span, Math.max(Math.min(span, 400), Math.min(span * 0.9, total * 260 + 300)));
    let at = ln.startMs;
    return words.map((w, j) => {
      const len = (dur * weights[j]) / total;
      const u = { text: w, startMs: Math.round(at), endMs: Math.round(at + len), joinNext: false };
      at += len;
      return u;
    });
  }

  const gapItem = (startMs, endMs) => ({
    kind: 'gap', duet: false, startMs, endMs, pieces: [], top: 0, h: 0, hidAt: 0, gone: false,
    el: h('div', { class: 'lp-gap' }, h('i', null), h('i', null), h('i', null)),
  });

  // ---- Shouted lines ---------------------------------------------------------
  // The user marks them, for good, by pointing at a line or with S while it is sung. A mark is the line's text and
  // start, so it stays on its line when the song gets better timed lyrics or another source.

  const SHOUT_NEAR_MS = 6000;   // the same words this close are the same line; a chorus comes back later than that
  const plainText = (v) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const shoutAt = (list, ln) => {
    const x = plainText(ln.text);
    let best = -1;
    list.forEach((m, i) => {
      const off = Math.abs(m.t - ln.startMs);
      if (m.x === x && off < SHOUT_NEAR_MS && (best < 0 || off < Math.abs(list[best].t - ln.startMs))) best = i;
    });
    return best;
  };
  const isShout = (key, ln) => { const l = shouts.get(key); return !!l && shoutAt(l, ln) >= 0; };

  /** Give every line the look its mark asks for. A shouted line has other letters, so its cells are made anew. */
  function paintShouts() {
    if (!vs || vs.plain) return;
    let changed = false;
    for (const it of vs.items) {
      const on = it.kind === 'line' && shoutsShown() && isShout(vs.key, it.ln);
      if (it.kind !== 'line' || on === it.shout) continue;
      it.shout = on;
      it.el.classList.toggle('lp-shout', on);
      dropCells(it);
      changed = true;
    }
    if (!changed) return;
    vs.out = vs.out.filter((it) => it.kar);
    setActive(vs.active);
    kick();
  }

  async function toggleShout(it) {
    if (!it || it.kind !== 'line' || !track || !vs || vs.key !== track.key || !String(it.ln.text || '').trim()) return;
    if (!shoutsShown()) await kopuz.settings.set('shoutLines', true);
    const tr = track;
    const list = [...(shouts.get(tr.key) || [])];
    const at = shoutAt(list, it.ln);
    if (at >= 0) list.splice(at, 1); else list.push({ t: it.ln.startMs, x: plainText(it.ln.text) });
    if (list.length) shouts.set(tr.key, list); else shouts.delete(tr.key);
    paintShouts();
    syncShoutBtn(it);
    kopuz.ui.toast(at >= 0 ? 'Not a shouted line any more' : 'Marked as shouted');
    if (!await writeTrack(tr, { shout: list.length ? list : undefined })) kopuz.ui.toast('The mark could not be saved');
  }

  /** The one button that marks a line: it sits in whichever line the pointer is on. */
  function syncShoutBtn(it) {
    const label = it.shout ? 'Shouted: press to undo (S)' : 'Mark as shouted (S)';
    ui.shoutBtn.title = label;
    ui.shoutBtn.setAttribute('aria-label', label);
    ui.shoutBtn.setAttribute('aria-pressed', String(!!it.shout));
  }
  function moveShoutBtn(e) {
    if (!vs || vs.plain) return;
    const el = e.target.closest && e.target.closest('.lp-line');
    if (!el || ui.shoutBtn.parentNode === el) return;
    const it = vs.items.find((x) => x.el === el);
    if (!it || !String(it.ln.text || '').trim()) return;
    syncShoutBtn(it);
    el.appendChild(ui.shoutBtn);
  }

  /** Lines and instrumental gaps in time order. */
  function buildItems(vsRef, src, mode) {
    const items = [];
    src.lines.forEach((ln, i) => {
      const prevEnd = i ? src.lines[i - 1].endMs : 0;
      if (ln.startMs - prevEnd > GAP_MS) items.push(gapItem(prevEnd, ln.startMs));
      const nextStart = src.lines[i + 1] ? src.lines[i + 1].startMs : 0;
      const it = lineItem(vsRef, ln, i, mode, false, nextStart);
      items.push(it);
      // An empty timed line is how most LRC files write a pause: a long one shows the dots in its place.
      const blankEnd = Math.max(ln.endMs, nextStart);
      if (!String(ln.text || '').trim() && !(ln.bg && ln.bg.length) && blankEnd - ln.startMs > GAP_MS) {
        it.el.classList.add('lp-void');
        items.push(gapItem(ln.startMs + 1, blankEnd));
      }
    });
    return items;
  }

  /** Index of the last item that has started by t, or -1. */
  function activeAt(items, t) {
    let lo = 0;
    let hi = items.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].startMs <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  }

  // How much the current line is enlarged; the view needs it to reserve that line's extra height.
  let lookScale = 1;
  // How bright the line next to the current one is, and the unsung letters of the current one (0 to 1).
  let nearLight = 0.37;
  let karRest = 0.37;

  function measure() {
    if (!vs || vs.plain || !vs.items) return;
    vs.stageH = ui.stage.clientHeight;
    for (const it of vs.items) { it.top = it.el.offsetTop; it.h = it.el.offsetHeight; }
    // The enlargement is a transform, which does not change the line's layout box: reserve the extra
    // height in margins, or a wrapped current line would cover its neighbours. Only the current line
    // needs it, and only when it is enlarged.
    const active = vs.active >= 0 ? vs.items[vs.active] : null;
    if (active) {
      const pad = lookScale > 1 ? `${((lookScale - 1) * active.h / 2).toFixed(1)}px` : '0px';
      if (active.el.style.getPropertyValue('--lp-pad') !== pad) {
        active.el.style.setProperty('--lp-pad', pad);
        for (const it of vs.items) { it.top = it.el.offsetTop; it.h = it.el.offsetHeight; }
      }
    }
    if (vs.active >= -1) {
      const it = vs.items[Math.max(0, vs.active)];
      // The current line rests ~42% from the top, on a whole screen pixel: between two, all the text is a little soft.
      const px = window.devicePixelRatio || 1;
      if (it) vs.target = Math.round((vs.stageH * 0.42 - (it.top + it.h / 2)) * px) / px;
      cull();
    }
  }

  /**
   * Nothing is drawn for nobody. A line out of the view's reach, or one the limits have hidden for a while, keeps
   * its place but is no longer drawn (.lp-gone): in a long song that is nearly all of them, and each one was a
   * layer to look after on every frame. The soft edges of the view make the browser draw all of it twice, so they
   * are only on while a line is in them or on its way through (.lp-open: off). A line change starts with what is on
   * the way; `rest`, once the view stands still again, leaves only what is there.
   */
  function cull(rest = false) {
    if (!(vs.stageH > 0)) return;
    vs.tidy = rest;
    const now = performance.now();
    const lo = Math.min(vs.pos, vs.target);
    const hi = Math.max(vs.pos, vs.target);
    const reach = vs.stageH * 0.6;
    const soft = vs.stageH * 0.14 + 16;   // the edge (LP_CSS .lp-stage) and room for a line's glow
    let edge = browse || vs.first;
    for (const it of vs.items) {
      const top = it.top + lo;
      const end = it.top + it.h + hi;
      const gone = !browse && (end < -reach || top > vs.stageH + reach || (it.hidAt > 0 && (rest || now - it.hidAt > 500)));
      if (gone !== it.gone) { it.gone = gone; it.el.classList.toggle('lp-gone', gone); }
      if (!gone && !edge) edge = (top < soft && end > -16) || (end > vs.stageH - soft && top < vs.stageH + 16);
    }
    ui.stage.classList.toggle('lp-open', !edge);
  }

  /**
   * The fades of a line change. Left to itself the browser moves them at the screen's rate, 240 times a second on a
   * fast one and out of step with the loop, so nearly every step was one more drawing. They are held here and the
   * loop moves them along with everything else, one drawing for all. The dots of a pause in the singing likewise.
   */
  function holdFades() {
    const held = new Map(vs.fades.map((f) => [f.a, f]));
    vs.fades = [];
    vs.dots = [];
    for (const a of vs.box.getAnimations({ subtree: true })) {
      const end = a.effect.getComputedTiming().endTime;
      if (a.playState === 'running') a.pause();
      if (end === Infinity) vs.dots.push({ a, from: Number(a.currentTime) || 0, since: 0 });
      else vs.fades.push(held.get(a) || { a, from: Number(a.currentTime) || 0, since: 0, end });
    }
  }

  /** One frame of those fades. Returns true while there are any. */
  function stepFades(now) {
    if (!vs.fades.length) return false;
    vs.fades = vs.fades.filter((f) => {
      if (f.a.playState === 'idle') return false;   // a newer one took its place
      if (!f.since) f.since = now;
      const at = f.from + now - f.since;
      if (at >= f.end) { f.a.finish(); return false; }
      f.a.currentTime = at;
      return true;
    });
    return vs.fades.length > 0;
  }

  function stepDots(now) {
    for (const d of vs.dots) {
      d.from += d.since ? Math.min(100, now - d.since) : 0;   // they hold still while the song is paused
      d.since = now;
      if (d.a.playState !== 'idle') d.a.currentTime = d.from;
    }
  }

  // How many lines each side of the current one stays visible; Infinity shows them all.
  let showBefore = Infinity;
  let showAfter = Infinity;

  // Manual browsing (scroll reveal): while the user scrolls the lyrics themselves — the wheel, a
  // drag, or a scroll key with focus inside the view — every line shows (the limits are lifted and
  // the hidden ones fade in) and the view stops following the song, which goes on being sung in it.
  // The frame loop eases the view to vs.aim, a thin marker at the edge shows where it is, and once the
  // line being sung is out of sight a small button with its words leads back. BROWSE_IDLE_MS after the
  // last input the view returns by itself. Only these handlers set it: auto-scroll never does.
  const BROWSE_IDLE_MS = 5000;
  const BROWSE_KEY_PX = 80;
  const BROWSE_TAU = 65;      // ms in which the view covers about two thirds of the way to where it was scrolled
  const BAR_SHARE = 0.68;     // the marker's height as a share of the view (.lp-bar's top and bottom)
  let browse = false;
  let browseTimer = 0;
  let browseDrag = null;      // an in-progress pointer drag: { y, moved, at, v }
  let browseDragged = false;  // the last drag moved, so the click it ends with must not seek
  let nowKey = '';            // what the way back shows: its side and line

  function beginBrowse() {
    if (!open || !vs || vs.plain || !vs.items.length || editingNow()) return;
    if (!browse) {
      browse = true;
      vs.aim = vs.pos;
      vs.vel = 0;
      nowKey = '';
      root.classList.add('lp-browse');
      setActive(vs.active);
      kick();   // the lines that come into view fade in by the loop
    }
    if (browseTimer) kopuz.clearTimer(browseTimer);
    browseTimer = kopuz.setTimeout(endBrowse, BROWSE_IDLE_MS);
  }

  /** Forget the scrolling at once (another song, the view closes). */
  function dropBrowse() {
    if (browseTimer) kopuz.clearTimer(browseTimer);
    browseTimer = 0;
    browse = false;
    browseDrag = null;
    if (root) root.classList.remove('lp-browse', 'lp-away', 'lp-drag');
  }

  /** The idle timer fired, a line or the way back was clicked: ease to the line being sung and re-apply the limits. */
  function endBrowse() {
    if (!browse) { browseTimer = 0; return; }
    dropBrowse();
    if (vs) { setActive(activeAt(vs.items, LP.clock.now())); kick(); }
  }

  /** The view's position with item `it` at the anchor. */
  const posOf = (it) => vs.stageH * 0.42 - (it.top + it.h / 2);

  /** Scroll to `pos`, no further than the first and last line; `held`: the hand is on it, so without easing. */
  function browseTo(pos, held = false) {
    if (!browse || !Number.isFinite(pos)) return;
    vs.aim = clamp(pos, posOf(vs.items[vs.items.length - 1]), posOf(vs.items[0]));
    if (held) vs.pos = vs.aim;
    kick();
  }

  /** The marker at the edge and the way back follow the view. Runs once a frame while browsing; reads no layout. */
  function paintBrowse() {
    const first = posOf(vs.items[0]);
    const span = Math.max(1, first - posOf(vs.items[vs.items.length - 1]));
    const it = vs.items[Math.max(0, vs.active)];
    const len = vs.stageH * BAR_SHARE;
    const thumb = clamp(len * vs.stageH / (span + vs.stageH), 22, len);
    const at = (pos) => (first - pos) / span * (len - thumb);
    ui.barThumb.style.height = `${thumb.toFixed(1)}px`;
    ui.barThumb.style.transform = `translate3d(0, ${at(vs.pos).toFixed(1)}px, 0)`;
    ui.barNow.style.transform = `translate3d(0, ${(at(posOf(it)) + thumb / 2).toFixed(1)}px, 0)`;
    const top = vs.pos + it.top;
    const side = top + it.h < vs.stageH * 0.1 ? 'up' : top > vs.stageH * 0.9 ? 'down' : '';
    const key = `${side}|${vs.active}`;
    if (key === nowKey) return;
    nowKey = key;
    root.classList.toggle('lp-away', !!side);
    if (!side) return;   // the words stay while it fades out
    ui.now.dataset.side = side;
    ui.nowIcon.className = `fa-solid fa-arrow-${side}`;
    const ln = vs.src.lines[vs.lines.indexOf(it)];
    ui.nowText.textContent = ln ? ln.text.trim() : '\u266a';
  }

  /** A clicked line: the clock is there at once, so the view goes straight to it. */
  function goToLine(it) {
    seekTo(it.startMs);
    endBrowse();
  }

  /**
   * A line still being sung when the next one starts: two singers at once. Its last word ends well after the
   * next line begins (a little overlap is only how the times were rounded). -1 when there is none.
   */
  function coAt(ai, t) {
    if (ai <= 0 || !vs.items[ai]) return -1;
    const next = vs.items[ai].startMs;
    for (let i = ai - 1; i >= Math.max(0, ai - 3); i--) {
      const it = vs.items[i];
      if (it.kind !== 'line' || !it.pieces.length) continue;
      let end = 0;
      for (const pc of it.pieces) end = Math.max(end, pc.e);
      if (t < end && end > next + CO_MIN_MS) return i;
    }
    return -1;
  }

  /** Make item `ai` the active one: its letters, classes by distance (the line just before settles and dims), spring target. */
  function setActive(ai) {
    const was = vs.active;
    const wasCo = vs.co;
    vs.active = ai;
    const co = coAt(ai, LP.clock.now());
    vs.co = co;
    const cur = vs.items[ai];
    // Built before the classes change: they are measured from the line as it is laid out now.
    if (cur) startLine(cur, was === ai ? karRest : cur.el.classList.contains('lp-hid') ? 0 : nearLight);
    if (co >= 0) startLine(vs.items[co], karRest);
    vs.items.forEach((it, i) => {
      const d = ai < 0 ? 9 : i === co ? 0 : Math.abs(i - ai);
      const before = ai >= 0 && i < ai;
      const after = ai < 0 || i > ai;
      const n = ai < 0 ? i + 1 : Math.abs(i - ai);
      const hid = !browse && ((before && n > showBefore) || (after && n > showAfter));
      if (!hid) it.hidAt = 0; else if (!it.hidAt) it.hidAt = performance.now();
      const cls = `${it.kind === 'gap' ? 'lp-gap' : 'lp-line'}${it.duet ? ' lp-duet' : ''}${it.shout ? ' lp-shout' : ''}`
        + (d === 0 ? ' lp-on' : d === 1 ? ' lp-d1' : d === 2 ? ' lp-d2' : ' lp-far')
        + (before ? ' lp-pre' : '') + (after ? ' lp-post' : '') + (hid ? ' lp-hid' : '') + (it.gone ? ' lp-gone' : '')
        + (it.kar ? ' lp-kar' : '') + (it.out ? ' lp-out' : '') + (i === co ? ' lp-co' : '');
      if (it.el.className !== cls) it.el.className = cls;
      if (i !== ai && i !== co && it.kar) endLine(it, i === was || i === wasCo);
    });
    root.classList.toggle('lp-loud', !!(cur && cur.shout));
    measure();
    holdFades();
    if (ai !== was && demo && demo.swap) demo.swap();   // the settings' preview sings the same line
  }

  /** Start the loop. Does nothing while a frame is queued and has run recently; otherwise (none queued, or the queued frame never ran) it starts again. */
  function kick() {
    if (editingNow() || !open || !vs || vs.plain || !vs.items.length || document.hidden) return;
    if (rafId && performance.now() - lastFrame < 1000) return;
    if (waitTimer && waitUntil - performance.now() < 40) return; // a frame-cap wait, not an idle sleep
    if (waitTimer) kopuz.clearTimer(waitTimer);
    waitTimer = 0;
    dueAt = 0;
    frameGen += 1;
    quiet = 0;
    vs.last = 0;
    loops += 1;
    root.dataset.lpLoops = String(loops);
    schedule(0);
  }

  /** Queue the next frame: at the next screen refresh, or after `wait` ms (a timer, then the next refresh). */
  function schedule(wait) {
    const gen = frameGen;
    const go = () => { rafId = kopuz.requestAnimationFrame((now) => { if (gen === frameGen) frame(now); }); };
    if (wait > 2) {
      waitUntil = performance.now() + wait;
      waitTimer = kopuz.setTimeout(() => { waitTimer = 0; if (gen === frameGen) go(); }, wait);
    } else go();
  }

  /**
   * Measure the screen's refresh interval from a few back-to-back frames. A busy page skips refreshes, so the
   * short gaps are the true ones (the second shortest: one may be off). Run on open, and again now and then
   * while lines change: the window may have moved to another screen. Both are busy moments, when every gap can
   * be too long, so it looks again once it is calm and the shorter answer counts. Frames that come unevenly say
   * nothing about the screen: such a look is taken again. Measured too long, the cap lets too many frames
   * through and they come unevenly; frame() notices that and asks for a new measurement.
   */
  function probeRefresh() {
    probedAt = performance.now();
    const mine = probedAt;
    let best = 0;
    let again = 6;
    const look = (left) => {
      let last = 0;
      const gaps = [];
      const tick = (t) => {
        if (last) gaps.push(t - last);
        last = t;
        if (gaps.length < 7) { kopuz.requestAnimationFrame(tick); return; }
        if (mine !== probedAt) return;   // a newer measurement runs
        gaps.sort((a, b) => a - b);
        const near = gaps.filter((g) => g > 2 && g < gaps[1] * 1.15);
        const gap = near.reduce((a, b) => a + b, 0) / near.length;
        const even = near.length > 3 && near[near.length - 1] - near[0] < gap * 0.12;
        if (gap > 2 && gap < 60 && !even && !refreshKnown) {
          refreshMs = gap;   // better than nothing
          if (root) root.dataset.lpRefresh = refreshMs.toFixed(2);
        } else if (gap > 2 && gap < 60 && even) {
          best = best ? Math.min(best, gap) : gap;
          // Two, three or four times the interval known: the same screen, and a page too busy to catch each refresh.
          const by = refreshKnown ? best / refreshMs : 1;
          const same = by > 1.5 && Math.abs(by - Math.round(by)) < 0.05 * by;
          if (!refreshKnown || (!left && !same) || best < refreshMs) refreshMs = best;
          refreshKnown = true;
          if (root) root.dataset.lpRefresh = refreshMs.toFixed(2);
        }
        const next = !even && again-- > 0 ? left : left - 1;
        if (next >= 0) kopuz.setTimeout(() => { if (open) look(next); }, 1300);
      };
      kopuz.requestAnimationFrame(tick);
    };
    look(2);
  }

  function frame(now) {
    rafId = 0;
    lastFrame = performance.now();
    if (editingNow() || !open || !vs || vs.plain || document.hidden) return;
    // A frame that lands a refresh early (the timer ended before that refresh drew) waits for the next one.
    if (dueAt && now < dueAt - refreshMs / 2) { schedule(0); return; }
    // Steps can only be whole refreshes apart. When they are not, again and again, the interval is wrong: the page
    // was too busy when it measured (12.5 ms between steps is three refreshes of a 240 Hz screen, not 1.8 of 7 ms).
    const apart = (now - frameAt) / refreshMs;
    frameAt = now;
    odd = apart < 8 && Math.abs(apart - Math.round(apart)) > 0.12 ? odd + 1 : 0;
    if (odd > 8 && performance.now() - probedAt > 3000) { odd = 0; probeRefresh(); }
    let wait;
    try {
      wait = step(now);
    } catch (e) {
      // The loop stops here; the next clock change or relayout starts it again.
      warnOnce('frame', e);
      return;
    }
    // The frame cap counts whole screen refreshes, so the frames come evenly: 60 a second on a 240 Hz screen is
    // every fourth one, whatever the screen's exact rate (238.6 on one). The timer ends half a refresh before the
    // next frame is due (2.5 ms on a fast screen): on time would miss that refresh about half the time.
    if (wait < 0) { dueAt = 0; return; }
    // Scrolling is followed by the eye and the hand: it runs as fast as the screen.
    const cap = browse && vs.pos !== vs.aim ? 0 : frameMs();
    const every = cap ? Math.round(cap / refreshMs) : 0;
    dueAt = every > 1 || (cap && wait > cap) ? now + Math.max(wait, every * refreshMs) : 0;
    schedule(dueAt ? dueAt - performance.now() - Math.max(refreshMs / 2, 2.5) : wait);
  }

  /** One animation step. Returns the ms until the next step is needed (0: next frame), or -1 to stop. */
  function step(now) {
    const t = LP.clock.now();
    const mode = motionMode();
    let moved = false;
    const ai = activeAt(vs.items, t);
    if (ai !== vs.active || coAt(ai, t) !== vs.co) {
      setActive(ai);
      if (performance.now() - probedAt > 20000) probeRefresh();
      if (vs.first) { vs.pos = vs.target; vs.vel = 0; vs.first = false; }
      moved = true;
    }
    const cur = vs.items[Math.max(0, vs.active)];
    for (const pc of cur.pieces) if (setPiece(pc, t, cur.kar)) moved = true;
    const coIt = vs.co >= 0 ? vs.items[vs.co] : null;
    if (coIt) for (const pc of coIt.pieces) if (setPiece(pc, t, coIt.kar)) moved = true;
    if (stepLines(cur, now)) moved = true;
    if (stepFades(now)) moved = true;
    stepDots(now);
    if (cur.kind === 'gap' && vs.active >= 0) {
      // The dots of a pause fill one by one: how far the pause has come, in steps the eye does not see.
      const k = Math.round(clamp((t - cur.startMs) / Math.max(1, cur.endMs - cur.startMs), 0, 1) * 50) / 50;
      if (k !== cur.gp) { cur.gp = k; cur.el.style.setProperty('--lp-gp', String(k)); }
    }
    // After a sleep (or a restart) the spring is at rest: no step that frame.
    const dt = vs.last && now - vs.last < 100 ? Math.min(0.05, (now - vs.last) / 1000) : 0;
    vs.last = now;
    const goal = browse ? vs.aim : vs.target;
    if (mode === 'off') {
      vs.pos = goal;
      vs.vel = 0;
    } else if (browse) {
      if (Math.abs(vs.pos - goal) < 0.3) vs.pos = goal;
      else { vs.pos += (goal - vs.pos) * (1 - Math.exp(-dt * 1000 / BROWSE_TAU)); moved = true; }
    } else if (dt) {
      const k = vs.pos - vs.target;
      vs.vel += (-SPRING_W * SPRING_W * k - 2 * SPRING_W * vs.vel) * dt;
      vs.pos += vs.vel * dt;
      if (Math.abs(vs.pos - vs.target) < 0.05 && Math.abs(vs.vel) < 0.05) { vs.pos = vs.target; vs.vel = 0; } else moved = true;
    }
    if (vs.written === null || Math.abs(vs.pos - vs.written) > 0.05) {
      vs.box.style.transform = `translate3d(0, ${vs.pos.toFixed(1)}px, 0)`;
      vs.written = vs.pos;
    }
    if (browse) paintBrowse();
    else if (!vs.tidy && vs.pos === goal && vs.vel === 0 && !vs.fades.length) cull(true);
    if (moved || vs.pos !== goal || vs.vel !== 0) { quiet = 0; return 0; }
    if (!LP.clock.playing) return ++quiet < 30 ? 0 : -1;
    quiet = 0;
    // Playing, nothing moved: a word still filling (or its letters moving) needs frames; otherwise
    // sleep until the next word or line starts.
    let next = Infinity;
    for (const pc of coIt ? [...cur.pieces, ...coIt.pieces] : cur.pieces) {
      if (t < pc.s - KAR_LEAD) next = Math.min(next, pc.s - KAR_LEAD);
      else if (t < pc.e + pc.tail) return 0;
    }
    if (coIt) for (const pc of coIt.pieces) next = Math.min(next, pc.e);   // where it stops being sung
    const nx = vs.items[vs.active + 1];
    if (nx) next = Math.min(next, nx.startMs);
    return clamp(next - t, 0, vs.dots.length ? DOTS_MS : IDLE_MAX_MS);
  }

  /**
   * Clock re-anchored (a position or state event): animate while playing, or when the line changed
   * (a seek while paused). A sleeping loop wakes early only for a jump (seek, play or pause).
   */
  function onClock(jump) {
    if (editingNow() || !open || !vs || vs.plain) return;
    if (waitTimer && !jump) return;
    if (LP.clock.playing || activeAt(vs.items, LP.clock.now()) !== vs.active) kick();
  }

  /** Seek so that lyric time `ms` is on screen (converts back through the total offset). The view goes there at once. */
  function seekTo(ms) {
    const lead = Math.min(1000, Math.max(0, Number(kopuz.settings.get('seekLead')) || 0));
    const o = LP.clock.offsets();
    const at = Math.max(0, Math.round(ms + o.kopuz + o.source + o.track - lead));
    LP.clock.jump(at);
    kopuz.player.seek(at).catch((e) => { LP.clock.settle(); warnOnce('seek', e); });
  }

  /** A problem in the status pill. `page` is the settings page that fixes it. */
  function setChip(text, title, page) {
    railState.pillErr = text ? { text: String(text), title: title || '', page: page === undefined ? 'ai' : page } : null;
    syncPill();
  }

  function showState(text) {
    railState.pillState = text || '';
    syncPill();
  }

  function showOffset() {
    const v = LP.clock.offsets().track;
    const rec = pops.get('sync');
    if (rec && rec.offEl && !rec.el.hidden) rec.offEl.textContent = fmtOff(v);
  }

  function syncHead(tr) {
    const key = tr ? tr.key : '';
    if (key !== headKey) {
      headKey = key;
      pillDismissKey = '';   // a click hid the pill for the previous song only
      // The row may already have arrived while the view was closed: keep it for this track.
      railRow = railRowKey === key ? railRow : {};
      railState.ctView = 'main';
      railState.lrc = { q: '', results: null, busy: false, error: '', token: 0 };
    }
    syncFsBtn();
    showOffset();
    applyLook();
    syncRailButtons();
    if (railState.pop === 'synced') refreshPop('synced');
    if (railState.pop === 'convert') refreshPop('convert');
    if (railState.pop === 'sync') refreshPop('sync');
    if (railState.pop === 'track') refreshPop('track');
  }

  function place() {
    if (!root || host) return;   // inside a Kopuz host CSS positions the view (absolute, inset 0)
    const r = scrollEl().getBoundingClientRect();
    Object.assign(root.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  }

  function relayout() {
    place();
    if (root && placeAlign() !== ownAlign) { applyLook(); return; }   // the place changed its own alignment (a narrow window)
    measure();
    kick();
  }

  const FONT_OK = /^[\p{L}\p{N} ,"'._&+#!\/()\-]+$/u;
  /** The fontFamily setting as a CSS font list. Empty, or not made of safe characters, gives '' (Kopuz's font). */
  function fontFamily(value = kopuz.settings.get('fontFamily')) {
    const f = String(value || '').trim();
    if (!f) return '';
    if (f.length <= 200 && FONT_OK.test(f)) return f;
    warnOnce('font', new Error(`fontFamily "${f.slice(0, 40)}" ignored: use letters, digits, spaces and , " ' . & _ + # ! / ( ) -`));
    return '';
  }

  /** 0-10 from a "lines shown" setting; "all" (or anything else) means no limit. */
  const lineLimit = (v) => {
    const s = String(v);
    return /^(?:[0-9]|10)$/.test(s) ? Number(s) : Infinity;
  };

  /**
   * The look settings as CSS custom properties. The settings window's preview uses the same ones.
   * @param {(key: string) => any} get reads a setting
   * @param {string} here the alignment this place has of its own (LP_CSS --lp-here)
   */
  function lookVars(get, here) {
    const n = (key, lo, hi, def) => { const v = Number(get(key)); return clamp(Number.isFinite(v) ? v : def, lo, hi); };
    const align = ['left', 'center', 'right'].includes(get('align')) ? get('align') : here;
    const lead = { left: 0, center: 0.5, right: 1 }[align];
    // One number says how bright the lines around the current one are. The two nearest steps are a
    // little brighter; the line's text itself is always full, so nothing else darkens it.
    const far = n('othersBrightness', 0, 100, 25) / 100;
    // Blur of the other lines: 0 turns it off, 30 is the old look. It grows with the distance from
    // the current line (step = min(distance, 3)): the far tier keeps today's strongest blur and the
    // nearer tiers take a share of it. Both sides blur the same way.
    const bs = n('blurOthers', 0, 100, 30);
    const farPx = bs <= 30 ? 1.4 * bs / 30 : 1.4 + (12 - 1.4) * (bs - 30) / 70;
    const blurPx = (step) => `${Math.round(farPx * step / 3 * 100) / 100}px`;
    const as = n('activeScale', 100, 130, 100) / 100;
    const w = n('contentWidth', 50, 100, 82);
    return {
      '--lp-fs': String(n('fontScale', 50, 300, 100) / 100),
      '--lp-font': fontFamily(get('fontFamily')),
      '--lp-tscale': `${n('translationScale', 50, 100, 70) / 100}em`,
      '--lp-w': `${w}%`,
      '--lp-wk': String(Math.min(1, w / 82)),   // for a place with a column of its own: a share of it
      '--lp-ow': String(n('originalWeight', 300, 900, 600)),
      '--lp-pscale': `${n('pronunciationScale', 40, 100, 70) / 100}em`,
      '--lp-pop': String(n('pronunciationOpacity', 20, 100, 68) / 100),
      '--lp-top': String(n('translationOpacity', 20, 100, 80) / 100),
      '--lp-align': align,
      '--lp-duet': { left: 'right', center: 'center', right: 'left' }[align],
      '--lp-just': { left: 'flex-start', center: 'center', right: 'flex-end' }[align],
      '--lp-far': String(far),
      '--lp-d2': String(Math.min(1, far * 1.24)),
      '--lp-d1': String(Math.min(1, far * 1.5)),
      '--lp-b1': blurPx(1),
      '--lp-b2': blurPx(2),
      '--lp-bf': blurPx(3),
      '--lp-as': String(as),
      // Every line is laid out at the width the enlarged current line will have once it is scaled, so
      // the scale lands exactly on the text area's edges and the words wrap there instead of growing
      // past them. --lp-lead puts that narrower line box on the aligned edge (0 left, .5 centre,
      // 1 right); a duet line takes the opposite edge. Switching lines then only changes a transform.
      '--lp-lw': `${(100 / as).toFixed(3)}%`,
      '--lp-lead': String(lead),
      '--lp-lead-x': String(1 - lead),
      '--lp-gap': String(n('lineGap', 80, 160, 100) / 100),
      // Empty removes the property, so each line falls back to its own lyrics colour (or accent).
      '--lp-sung': sungColor(get('sungColor')) || '',
      '--lp-neon': sungColor(get('sungColor')) || '',
      '--lp-gk': String(n('glow', 0, 100, 0) / 100),
    };
  }

  let ownAlign = '';   // the place's own alignment when the look was last applied
  const placeAlign = () => getComputedStyle(root).getPropertyValue('--lp-here').trim() || 'left';
  let cellSig = '';    // what the letters of the current line were built with

  /** The look settings, applied live as custom properties and classes on the root. */
  function applyLook() {
    if (!root) return;
    const get = (k) => kopuz.settings.get(k);
    const st = root.style;
    ownAlign = placeAlign();
    const vars = lookVars(get, ownAlign);
    for (const [k, v] of Object.entries(vars)) st.setProperty(k, v);
    nearLight = Number(vars['--lp-d1']);
    karRest = clamp(nearLight, 0.3, 0.5);   // always readable, always darker than what is sung
    lookScale = Number(vars['--lp-as']);
    root.classList.toggle('lp-scaled', lookScale > 1);
    // Line visibility: how many lines each side of the current one stays on screen.
    const nb = lineLimit(get('linesBefore'));
    const na = lineLimit(get('linesAfter'));
    const countsChanged = nb !== showBefore || na !== showAfter;
    showBefore = nb;
    showAfter = na;
    if (countsChanged && vs && !vs.plain && vs.items && vs.active >= -1) setActive(vs.active);
    const blur = Number(get('blurOthers'));
    root.classList.toggle('lp-noblur', blur === 0);
    // Motion off drops the line blur, except when the blur was chosen on purpose (Blur other lines moved from 30).
    root.classList.toggle('lp-blurset', blur !== 30);
    root.classList.toggle('lp-nogap', !get('gapDots'));
    root.classList.toggle('lp-glow', Number(vars['--lp-gk']) > 0);
    const wash = washOn() && coverWash;
    root.classList.toggle('lp-washon', !!wash);
    if (wash) wash.forEach((c, i) => st.setProperty(`--lp-w${i + 1}`, c));
    root.classList.toggle('lp-nosrc', !get('showSources'));
    if (get('showSources') === false) closeSrcPop();
    root.classList.toggle('lp-mo', motionMode() === 'off');
    syncRailMode();
    syncSrcMode();
    // Another effect, font or weight: the current line's letters are placed anew.
    const sig = [karStyle(), vars['--lp-font'], vars['--lp-ow']].join('|');
    if (sig !== cellSig && vs && !vs.plain) {
      for (const it of vs.items) dropCells(it);
      vs.out = [];
      if (vs.active >= 0) setActive(vs.active);
    }
    cellSig = sig;
    measure();
    kick();
  }

  // ---- 10b. Rail, popovers and the status pill ------------------------------
  // The view has no header: a floating rail at the right edge carries the controls. In "auto" (Show
  // on hover) it shows while the pointer is over it or in the strip beside it — within RAIL_EDGE_PX of
  // the view's right edge and from RAIL_NEAR_PX above to RAIL_NEAR_PX below the rail's own height —
  // and hides RAIL_LEAVE_MS after the pointer leaves that zone, the view or the window; coming back
  // before then cancels the hide. An open popover holds it, and keyboard focus inside it after a key
  // holds it up to RAIL_CAP_MS (Controls setting: railMode). Its popovers open to the left, are built
  // on the first open, and only one is open at a time. The pill at the top left reports progress and
  // problems.

  const RAIL_HIDE_MS = 2500;          // a keyboard wake shows the rail this long before the cap check
  const RAIL_LEAVE_MS = 1000;         // hidden this long after the pointer leaves the zone, the view or the window
  const MODES = ['letter', 'word', 'line', 'plain'];
  const MODE_NAMES = { letter: 'Letter', word: 'Word', line: 'Line', plain: 'Plain' };
  const railState = {
    pop: '', ctView: 'main', pillErr: null, pillState: '',
    lrc: { q: '', results: null, busy: false, error: '', token: 0 },
  };
  const pops = new Map();             // popover id -> its record, built on first open
  const xlPending = { translation: 0, phonetic: 0 };
  let railTimer = 0;
  let railOn = false;
  let plainMode = false;              // the rail's Plain mode; the karaoke setting holds the rest
  let headKey = '';
  let railRow = {};                   // the song's tracks row, once it has loaded
  let railRowKey = '';                // the track that row belongs to
  let ctToken = 0;                    // a stale provider list must not fill a newer popover

  const fmtOff = (v) => `${v > 0 ? '+' : ''}${v} ms`;
  const dispMode = () => (plainMode ? 'plain' : String(kopuz.settings.get('karaoke') || 'letter'));
  const chev = () => h('i', { class: 'fa-solid fa-chevron-right lp-prow-c lp-chev' });
  const fmtDur = (s) => {
    const n = Math.round(Number(s) || 0);
    return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
  };

  // A rail held by keyboard focus still hides this long after the last input that woke it; only an
  // open popover holds it longer. Before this cap a click on a rail button followed by any key (Space
  // to pause, say) left the button :focus-visible and the rail over the lyrics for good.
  const RAIL_CAP_MS = 4000;
  const RAIL_EDGE_PX = 120;           // "Show on hover": a move this close to the right edge shows the rail
  const RAIL_NEAR_PX = 60;            // ... and no further than this above or below the rail's own rect
  let railKeys = false;               // the last input was a key: only then does focus inside the rail hold it
  let railIn = false;                 // the pointer is over the rail or near the right edge
  let railInputAt = 0;                // performance.now() of the last input that woke the rail

  /** The Controls setting: auto (show on hover) or always. An "edge" saved by an older version reads as auto. */
  const railMode = () => (String(kopuz.settings.get('railMode') || 'auto') === 'always' ? 'always' : 'auto');

  /** Only a move over the rail or just above or below it, near the view's right edge, counts as "over" it. */
  function railZone(e) {
    if (!root || typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return false;
    const r = root.getBoundingClientRect();
    if (e.clientX < r.right - RAIL_EDGE_PX || e.clientX > r.right + 1) return false;
    // The hidden rail keeps its layout: only opacity, visibility and the transform change, and the
    // transform is translate(8px,-50%) against translate(0,-50%), so its rect has the real height in
    // both states (the 8 px slide is horizontal) and the band needs no correction. A view too short
    // for a layout yet falls back to its own height.
    const rr = ui.rail && ui.rail.getBoundingClientRect();
    const top = rr && rr.height ? rr.top - RAIL_NEAR_PX : r.top;
    const bottom = rr && rr.height ? rr.bottom + RAIL_NEAR_PX : r.bottom;
    return e.clientY >= top && e.clientY <= bottom;
  }

  /** One timer at a time: arming again replaces the pending hide. */
  function armRail(ms) {
    if (railTimer) kopuz.clearTimer(railTimer);
    railTimer = kopuz.setTimeout(hideRail, ms);
  }

  function showRail() {
    railInputAt = performance.now();
    if (!root) return;
    if (!railOn) { root.classList.add('lp-rail-on'); railOn = true; }
  }

  /** Drop a pending hide: the pointer came back into the zone. */
  function cancelRail() {
    if (railTimer) kopuz.clearTimer(railTimer);
    railTimer = 0;
  }

  /** The pointer moved over the view: show the rail inside the zone, and hide it after leaving. */
  function railMove(e) {
    if (!root || !open) return;
    if (railMode() === 'always') { showRail(); return; }
    if (railZone(e)) {
      const back = !railIn;
      railIn = true;
      if (!railOn) { cancelRail(); showRail(); }
      else if (back) cancelRail();
      return;
    }
    if (!railIn) return;             // movement elsewhere neither shows it nor keeps it up
    railIn = false;
    if (railOn) armRail(RAIL_LEAVE_MS);
  }

  /** The pointer left the view or the window: hide the rail after the short delay unless it comes back. */
  function railLeave() {
    if (!root) return;
    railIn = false;
    if (!railOn || railMode() === 'always') return;
    armRail(RAIL_LEAVE_MS);
  }

  /** A keyboard wake (focus inside the rail): show it, then let the cap check release it. */
  function wakeRail() {
    if (!root) return;
    showRail();
    if (railMode() !== 'always') armRail(RAIL_HIDE_MS);
  }

  /** The one hide timer: an open popover or held keyboard focus keeps it, otherwise it goes away. */
  function hideRail() {
    railTimer = 0;
    if (!root || railMode() === 'always') return;
    const now = performance.now();
    const inRail = !!ui.rail && ui.rail.contains(document.activeElement);
    if (railState.pop) { armRail(500); return; }   // open for as long as it is open
    if (railKeys && inRail) {
      if (now - railInputAt < RAIL_CAP_MS) { armRail(500); return; }   // held at most this long after a key
    } else if (railIn) {
      return;                        // the pointer rests in the zone: railMove re-arms the hide on leaving
    }
    if (inRail) document.activeElement.blur();   // no keyboard focus left on a hidden button
    root.classList.remove('lp-rail-on');
    railOn = false;
  }

  function stopRail() {
    if (railTimer) kopuz.clearTimer(railTimer);
    railTimer = 0;
    railOn = false;
    railIn = false;
    if (root) root.classList.remove('lp-rail-on');
  }

  /** Apply the Controls setting to an open view: always shows the rail; auto lets it hide again. */
  function syncRailMode() {
    if (!root || !open) return;
    if (railMode() === 'always') {
      if (railTimer) kopuz.clearTimer(railTimer);
      railTimer = 0;
      root.classList.add('lp-rail-on');
      railOn = true;
    } else if (railOn && !railTimer) {
      armRail(RAIL_LEAVE_MS);
    }
  }

  // The sources line at the bottom left is a button, so it needs a pointer zone of its own: the rail
  // sits at the right edge and a user cannot reach the line through it. The line shows while the
  // pointer is in that zone or over the line itself, and hides RAIL_LEAVE_MS after it leaves; an open
  // Source popover holds it. railMode "always" keeps it.
  const SRC_ZONE_SHARE = 0.6;         // the zone spans the view's left edge to this share of its width
  const SRC_ZONE_PX = 56;             // ... and this much above the view's bottom edge
  let srcTimer = 0;
  let srcOn = false;                  // the lp-src-on class is on
  let srcIn = false;                  // the pointer is in the zone or over the line

  /** Only a move at the bottom left (or over the line) counts as "over" the sources line. */
  function srcZone(e) {
    if (!root || !ui.srcLine) return false;
    if (ui.srcLine.contains(e.target)) return true;
    if (typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return false;
    const r = root.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.left + r.width * SRC_ZONE_SHARE) return false;
    return e.clientY >= r.bottom - SRC_ZONE_PX && e.clientY <= r.bottom + 1;
  }

  /** One timer at a time: arming again replaces the pending hide. */
  function armSrc(ms) {
    if (srcTimer) kopuz.clearTimer(srcTimer);
    srcTimer = kopuz.setTimeout(hideSrc, ms);
  }

  function cancelSrc() {
    if (srcTimer) kopuz.clearTimer(srcTimer);
    srcTimer = 0;
  }

  function showSrc() {
    if (!root || !ui.srcLine) return;
    if (!srcOn) { root.classList.add('lp-src-on'); srcOn = true; }
  }

  /** The pointer moved over the view: show the sources line inside its zone, and hide it after leaving. */
  function srcMove(e) {
    if (!root || !open) return;
    if (railMode() === 'always') { showSrc(); return; }
    if (srcZone(e)) {
      srcIn = true;
      cancelSrc();
      showSrc();
      return;
    }
    if (!srcIn) return;               // movement elsewhere neither shows it nor keeps it up
    srcIn = false;
    if (srcOn) armSrc(RAIL_LEAVE_MS);
  }

  /** The pointer left the view or the window: hide the line after the short delay unless it comes back. */
  function srcLeave() {
    if (!root) return;
    srcIn = false;
    if (!srcOn || railMode() === 'always') return;
    armSrc(RAIL_LEAVE_MS);
  }

  /** The one hide timer: an open Source popover keeps it, otherwise it goes away. */
  function hideSrc() {
    srcTimer = 0;
    if (!root || railMode() === 'always') return;
    if (ui.srcPop && !ui.srcPop.hidden) { armSrc(500); return; }
    root.classList.remove('lp-src-on');
    srcOn = false;
  }

  function stopSrc() {
    if (srcTimer) kopuz.clearTimer(srcTimer);
    srcTimer = 0;
    srcOn = false;
    srcIn = false;
    if (root) root.classList.remove('lp-src-on');
  }

  /** Apply the Controls setting to the sources line: always shows it; auto lets it hide again. */
  function syncSrcMode() {
    if (!root || !open) return;
    if (railMode() === 'always') {
      cancelSrc();
      showSrc();
    } else if (srcOn && !srcTimer) {
      armSrc(RAIL_LEAVE_MS);
    }
  }

  // The pill (the "Translating…" / "Translation unavailable" chip) fades out PILL_FADE_MS after its
  // text appears. It shows again while the pointer is within PILL_HOVER_PX above it, and a click
  // hides it for the rest of the song (the next song shows it again if it is still relevant).
  const PILL_FADE_MS = 4000;
  const PILL_HOVER_PX = 40;
  let pillTimer = 0;
  let pillFaded = false;
  let pillHover = false;
  let pillLast = '';
  let pillDismissKey = '';   // the song a click hid the pill for

  function paintPill() {
    if (!ui.pill) return;
    const text = ui.pillText.textContent;
    const dismiss = !!pillDismissKey && !!track && pillDismissKey === track.key;
    ui.pill.classList.toggle('lp-faded', !!text && (dismiss || (pillFaded && !pillHover)));
  }

  // The status pill: progress ("Translation", "Pronunciation", "Lyrics") or a problem that
  // opens the settings page which fixes it.
  function syncPill() {
    if (!ui.pill) return;
    const err = railState.pillErr;
    let text = '';
    let busy = false;
    let page = '';
    let title = '';
    if (err) {
      text = err.text;
      page = err.page || '';
      title = err.title || '';
    } else if (railState.pillState === 'Loading lyrics…') {
      text = 'Lyrics';
      busy = true;
    } else if (railState.pillState) {
      text = railState.pillState;
    } else if (xlPending.translation > 0) {
      text = 'Translation';
      busy = true;
    } else if (xlPending.phonetic > 0) {
      text = 'Pronunciation';
      busy = true;
    }
    ui.pill.hidden = !text;
    if (ui.pillText.textContent !== text) ui.pillText.textContent = text;
    ui.pillSpin.hidden = !busy;
    ui.pill.classList.toggle('lp-err', !!err);
    const can = !!err && !!page;
    ui.pill.dataset.page = page;
    ui.pill.classList.toggle('lp-click', can);
    ui.pill.setAttribute('aria-disabled', can ? 'false' : 'true');
    ui.pill.tabIndex = can ? 0 : -1;
    ui.pill.title = can ? (title || 'Open the settings that fix this') : title;
    if (!text) {
      if (pillTimer) { kopuz.clearTimer(pillTimer); pillTimer = 0; }
      pillFaded = false;
      pillLast = '';
    } else if (text !== pillLast) {
      if (pillTimer) kopuz.clearTimer(pillTimer);
      pillFaded = false;
      pillLast = text;
      pillTimer = kopuz.setTimeout(() => { pillTimer = 0; pillFaded = true; paintPill(); }, PILL_FADE_MS);
    }
    paintPill();
  }

  /** The thin arc around the Convert icon, only while an AI request runs. */
  function syncArc() {
    if (!ui.convert) return;
    ui.convert.classList.toggle('lp-working', xlPending.translation + xlPending.phonetic > 0);
  }

  function xlBusy(kind, d) {
    xlPending[kind] = Math.max(0, (xlPending[kind] || 0) + d);
    syncArc();
    syncPill();
    if (d < 0 && railState.pop === 'convert') refreshPop('convert');
  }

  function syncRailButtons() {
    if (!ui.rail) return;
    for (const b of ui.rail.querySelectorAll('.lp-rb[data-rail]')) {
      const on = b.dataset.rail === railState.pop;
      b.classList.toggle('lp-on', on);
      b.setAttribute('aria-expanded', on ? 'true' : 'false');
    }
    if (ui.convert) ui.convert.classList.toggle('lp-ai', !!kopuz.settings.get('translate') || !!kopuz.settings.get('pronunciation'));
  }

  // ---- Popover plumbing ------------------------------------------------------

  function mkPop(id, label, opts = {}) {
    const rec = { id, offEl: null, backEl: null, refresh: () => [] };
    const titleEl = h('div', { class: 'lp-pop-t' });
    const back = opts.back ? h('button', {
      type: 'button', class: 'lp-pop-x', title: 'Back', 'aria-label': 'Back',
      onclick: () => opts.back(),
    }, h('i', { class: 'fa-solid fa-chevron-left' })) : null;
    const close = h('button', {
      type: 'button', class: 'lp-pop-x', title: 'Close', 'aria-label': 'Close',
      onclick: () => closePop(),
    }, h('i', { class: 'fa-solid fa-xmark' }));
    const body = h('div', { class: 'lp-pop-b' });
    const el = h('div', { class: 'lp-pop', hidden: true, role: 'dialog', 'aria-label': label, 'data-pop': id },
      h('div', { class: 'lp-pop-h' }, back, titleEl, close), body);
    Object.assign(rec, { el, body, titleEl, backEl: back });
    rec.setTitle = (t) => { titleEl.textContent = t; el.setAttribute('aria-label', t); };
    return rec;
  }

  function refreshPop(id) {
    const rec = pops.get(id);
    if (!rec || rec.el.hidden) return;
    const nodes = rec.refresh();
    if (!nodes) return;   // it has updated itself; the button just pressed keeps the focus
    rec.body.replaceChildren(...(Array.isArray(nodes) ? nodes : [nodes]).filter(Boolean));
  }

  function ensurePop(id) {
    if (pops.has(id)) return pops.get(id);
    const build = { synced: buildSynced, convert: buildConvert, sync: buildSync, size: buildSize, track: buildTrack }[id];
    if (!build) return null;
    const rec = build();
    pops.set(id, rec);
    ui.rail.appendChild(rec.el);
    return rec;
  }

  function togglePop(id) {
    if (railState.pop === id) { closePop(); return; }
    closeSrcPop();
    if (id === 'track') railState.ctView = 'main';
    const rec = ensurePop(id);
    if (!rec) return;
    for (const r of pops.values()) r.el.hidden = true;
    railState.pop = id;
    rec.el.hidden = false;
    ui.rail.classList.add('lp-open');
    wakeRail();
    refreshPop(id);
    syncRailButtons();
  }

  function closePop() {
    railState.pop = '';
    for (const r of pops.values()) r.el.hidden = true;
    if (ui.rail) ui.rail.classList.remove('lp-open');
    syncRailButtons();
    // The pointer may be over the popover, which reaches past the edge zone: let the rail go.
    if (!railIn) railLeave();
  }

  /** One row of a popover: optional icon, a label with a hint, and a check or a tail on the right. */
  function pRow(o) {
    const dis = !!o.disabled;
    return h('button', {
      type: 'button',
      class: `lp-prow${o.on ? ' lp-on' : ''}${dis ? ' lp-dis' : ''}`,
      title: o.title || o.label,
      'aria-disabled': dis ? 'true' : null,
      ...(o.attr || {}),
      onclick: (e) => { e.stopPropagation(); if (!dis && o.onclick) o.onclick(); },
    },
    o.icon === false ? null : h('span', { class: 'lp-prow-i' }, h('i', { class: `fa-solid ${o.icon || 'fa-circle'}` })),
    h('span', { class: 'lp-prow-m' },
      h('span', { class: 'lp-prow-t' }, o.label),
      o.hint ? h('span', { class: 'lp-prow-d' }, o.hint) : null),
    o.on ? h('i', { class: 'fa-solid fa-check lp-prow-c' }) : null,
    o.tail || null);
  }

  function setMode(m) {
    if (m === 'plain') { plainMode = true; loadCurrent(); return; }
    plainMode = false;
    if (String(kopuz.settings.get('karaoke')) === m) { loadCurrent(); return; }
    setting('karaoke', m);
  }

  // ---- Synced ---------------------------------------------------------------

  function buildSynced() {
    const rec = mkPop('synced', 'Synced: display mode');
    rec.refresh = () => {
      rec.setTitle('Display Mode');
      const src = vs && vs.src;
      const units = !!(src && (src.type === 'char' || src.type === 'word'));
      const timed = !!(src && src.type !== 'plain' && src.lines && src.lines.length);
      const cur = dispMode();
      const why = (m) => {
        if (m === 'plain') return '';
        if (!src) return 'No lyrics loaded';
        if (!timed) return 'This song has plain lyrics only';
        if (m !== 'line' && !units) return 'This song has line timing only';
        return '';
      };
      return [
        h('div', { class: 'lp-plist' }, ...MODES.map((m) => {
          const reason = why(m);
          return pRow({
            icon: false, label: MODE_NAMES[m], hint: reason || null, on: cur === m,
            disabled: !!reason, title: reason || `Show the lyrics as ${MODE_NAMES[m]}`,
            attr: { 'data-mode': m }, onclick: () => setMode(m),
          });
        })),
        src ? h('div', { class: 'lp-pnote' }, `This song: ${LP_NAMES[src.source] || src.source} · ${TYPE_NAMES[src.type] || src.type}`) : null,
      ];
    };
    return rec;
  }

  // ---- Convert --------------------------------------------------------------

  function buildConvert() {
    const rec = mkPop('convert', 'Convert: translation and pronunciation');
    rec.refresh = () => {
      rec.setTitle('Convert');
      const trOn = !!kopuz.settings.get('translate');
      const phOn = !!kopuz.settings.get('pronunciation');
      const served = typeof LP.lastProvider === 'function' ? LP.lastProvider() : '';
      const lang = h('select', {
        class: 'lp-psel', 'aria-label': 'Target language',
        onchange: (e) => setting('targetLang', e.target.value),
      }, ...Object.keys(LANG_NAMES).map((id) => h('option', {
        value: id, selected: id === String(kopuz.settings.get('targetLang') || 'en'),
      }, LANG_NAMES[id])));
      const regen = (kind, label) => h('button', {
        type: 'button', class: 'lp-pbtn', title: `Ask the AI again: ${label.toLowerCase()}`,
        onclick: () => { regenerate(kind).catch((e) => warnOnce('regenerate', e)); },
      }, label);
      return [
        h('div', { class: 'lp-plist' },
          pRow({ icon: false, label: 'Translate', hint: 'A translation under each line', on: trOn, title: 'Translate the lyrics', onclick: () => flip('translate') }),
          pRow({ icon: false, label: 'Pronunciation', hint: 'The lyrics in Latin letters', on: phOn, title: 'Write the pronunciation', onclick: () => flip('pronunciation') })),
        h('label', { class: 'lp-pfield' }, h('span', {}, 'Language'), lang),
        h('div', { class: 'lp-pby' }, served ? `by ${AI_NAMES[served] || served}` : 'No translation yet'),
        h('div', { class: 'lp-preg' },
          h('div', { class: 'lp-preg-t' }, 'Regenerate'),
          h('div', { class: 'lp-preg-b' }, regen('translation', 'Translation'), regen('pronunciation', 'Pronunciation'), regen('both', 'Both'))),
      ];
    };
    return rec;
  }

  // ---- Adjust Sync ----------------------------------------------------------

  function buildSync() {
    const rec = mkPop('sync', 'Adjust Sync: lyric offset for this track');
    rec.refresh = () => {
      rec.setTitle('Adjust Sync');
      rec.offEl = h('span', { class: 'lp-poff-v' }, fmtOff(LP.clock.offsets().track));
      return [
        h('div', { class: 'lp-poff' },
          h('button', { type: 'button', class: 'lp-pbtn lp-pstep', title: 'Lyrics 100 ms earlier', 'aria-label': 'Lyrics 100 ms earlier', onclick: () => nudge(-100) }, '−100'),
          rec.offEl,
          h('button', { type: 'button', class: 'lp-pbtn lp-pstep', title: 'Lyrics 100 ms later', 'aria-label': 'Lyrics 100 ms later', onclick: () => nudge(100) }, '+100')),
        h('div', { class: 'lp-pnote' }, track ? `${track.title} — ${track.artist}` : 'Nothing is playing'),
        h('button', { type: 'button', class: 'lp-pbtn lp-pwide', title: 'Reset this song\'s offset to 0 ms', onclick: () => resetOffset() }, 'Reset to 0 ms'),
      ];
    };
    return rec;
  }

  // ---- Text size ------------------------------------------------------------

  const SIZE_STEP = 10;
  const textSize = () => clamp(Number(kopuz.settings.get('fontScale')) || 100, 50, 300);
  const stepSize = (d) => setting('fontScale', clamp(Math.round(textSize() / SIZE_STEP) * SIZE_STEP + d, 60, 250));

  function buildSize() {
    const rec = mkPop('size', 'Text size: smaller or larger lyrics');
    let shown = null;
    rec.refresh = () => {
      const now = `${textSize()} %`;
      if (shown && shown.isConnected) { shown.textContent = now; return null; }
      shown = h('span', { class: 'lp-poff-v', 'aria-live': 'polite' }, now);
      rec.setTitle('Text Size');
      const step = (d, title, text) => h('button', { type: 'button', class: 'lp-pbtn lp-pstep', title, 'aria-label': title, onclick: () => stepSize(d) }, text);
      return [
        h('div', { class: 'lp-poff' },
          step(-SIZE_STEP, 'Smaller lyrics', 'A\u2212'),
          shown,
          step(SIZE_STEP, 'Larger lyrics', 'A+')),
        h('button', { type: 'button', class: 'lp-pbtn lp-pwide', title: 'Lyrics at their usual size', onclick: () => setting('fontScale', 100) }, 'Reset to 100 %'),
      ];
    };
    return rec;
  }

  async function resetOffset() {
    if (!track) return;
    await LP.setTrackOffset(track, 0);
    showOffset();
    kick();
  }

  // ---- Current Track --------------------------------------------------------

  function buildTrack() {
    const back = () => { railState.ctView = 'main'; refreshPop('track'); };
    const rec = mkPop('track', 'Current Track', { back });
    rec.refresh = () => {
      const view = railState.ctView || 'main';
      if (rec.backEl) rec.backEl.hidden = view === 'main';
      const titles = { main: 'Current Track', providers: 'Select Lyrics Provider', search: 'Search LRCLIB', background: 'Track Background' };
      rec.setTitle(titles[view] || 'Current Track');
      if (view === 'providers') return providerView();
      if (view === 'search') return searchView();
      return mainView();
    };
    return rec;
  }

  const servedName = () => {
    const pick = track && picked.get(track.key);
    if (!pick) return '';
    return pick === 'edit' ? 'Edited' : (LP_NAMES[pick] || pick);
  };



  function editRow() {
    const ok = typeof LP.openEditor === 'function';
    return pRow({
      icon: 'fa-pen-to-square', label: 'Edit Lyrics',
      hint: ok ? 'Text, timing and translation' : 'Coming soon',
      disabled: !ok, title: ok ? 'Edit the lyrics for this song' : 'Coming soon',
      onclick: () => {
        const ed = LP.openEditor;
        closePop();
        if (typeof ed === 'function') { try { if (ed() === false) kopuz.ui.toast('No lyrics to edit'); } catch (e) { warnOnce('editor', e); } }
      },
    });
  }

  /** What the sources line says: the lyrics provider and timing, then the AI provider of each layer. */
  function sourcesParts() {
    const out = [];
    const lyr = srcInfo.lyr;
    if (lyr) {
      if (lyr.source === 'edit') out.push('Lyrics · your edit');
      else out.push(`Lyrics · ${providerName(lyr.source)} · ${TYPE_NAMES[lyr.type] || lyr.type}${lyr.type === 'line' && guessOn() && dispMode() !== 'line' ? ', words guessed' : ''}${lyr.saved ? ' · saved' : ''}`);
    }
    for (const [key, label] of [['translation', 'Translation'], ['phonetic', 'Pronunciation']]) {
      const info = srcInfo[key];
      if (!info) continue;
      if (info.edited) { out.push(`${label} · your edit`); continue; }
      const name = AI_NAMES[info.provider] || info.provider;
      if (!name) { if (info.saved) out.push(`${label} · saved`); continue; }
      out.push(`${label} · ${name}${info.model ? ` · ${info.model}` : ''}${info.saved ? ' · saved' : ''}`);
    }
    return out;
  }

  /** Fill the bottom-left sources line, and the Current Track popover when it is showing its main view. */
  function syncSources() {
    const parts = sourcesParts();
    if (ui.srcLine) {
      const sig = parts.join('\u0000');
      if (ui.srcLine.dataset.lpSrc !== sig) {
        ui.srcLine.dataset.lpSrc = sig;
        ui.srcLine.replaceChildren(...parts.map((s) => h('span', {}, s)));
      }
    }
    if (railState.pop === 'track' && railState.ctView === 'main') refreshPop('track');
  }

  function mainView() {
    const tr = track;
    const served = servedName();
    const srcs = sourcesParts();
    return [
      srcs.length ? h('div', { class: 'lp-psrc' }, ...srcs.map((s) => h('div', {}, s))) : null,
      h('div', { class: 'lp-pct' },
        h('div', { class: 'lp-pct-t' }, tr ? tr.title : 'Nothing playing'),
        h('div', { class: 'lp-pct-a' }, tr ? tr.artist : '')),
      h('div', { class: 'lp-psec' },
        pRow({
          icon: 'fa-database', label: 'Select Lyrics Provider', hint: served ? `Using ${served}` : 'Auto Select',
          tail: chev(), onclick: () => { railState.ctView = 'providers'; refreshPop('track'); },
        }),
        pRow({
          icon: 'fa-magnifying-glass', label: 'Search LRCLIB', hint: 'Find another version of this song',
          tail: chev(), onclick: () => openSearch(),
        }),
        editRow()),
      h('div', { class: 'lp-pfoot' },
        h('button', { type: 'button', class: 'lp-pib', title: 'Reload lyrics', 'aria-label': 'Reload lyrics', onclick: () => reloadLyrics() }, h('i', { class: 'fa-solid fa-rotate' })),
        h('button', { type: 'button', class: 'lp-pib', title: 'Copy lyrics', 'aria-label': 'Copy lyrics', onclick: () => copyLyrics() }, h('i', { class: 'fa-solid fa-copy' }))),
    ];
  }

  // ---- The Source list -------------------------------------------------------
  // One list for both places: the rail's Current Track > Select Lyrics Provider, and the popover
  // the sources line at the bottom left opens. Every enabled source is listed, with its state for
  // this song, so a source that has nothing yet is visible and can be tried.

  /** The current song's lookup state for the list: results, per-source states, pick and chosen file. */
  async function sourceState(tr) {
    let res;
    let edit;
    let row;
    let file;
    try {
      [res, edit, row, file] = await Promise.all([LP.getLyrics(tr), readEdit(tr), trackRow(tr), readLocalFile(tr)]);
    } catch (e) {
      return null;
    }
    const pick = String(picked.get(tr.key) || row.source || '');
    // While an edit is shown, `res.all` starts with the edit and lists the real results after it.
    const list = res.best && res.best.source === 'edit' ? res.all.filter((s) => s.source !== 'edit') : res.all;
    const served = (pick && (pick === 'edit' || list.some((s) => s.source === pick)) ? pick : (res.best && res.best.source)) || '';
    return { res, list, byId: new Map(list.map((s) => [s.source, s])), sum: res.sum || {}, pick, served, edit, file };
  }

  /** A small "Remove" action for the song's chosen file, inside its row. */
  function removeFileEl(tr) {
    const kill = async (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      await removeLocalFile(tr);
      const was = String(picked.get(tr.key) || (await trackRow(tr)).source || '');
      if (was === 'local') picked.delete(tr.key);
      if (was === 'local') await writeTrack(tr, { source: undefined, lrclibId: undefined }).catch((err) => warnOnce('db pick', err));
      forgetLyrics(tr);
      await loadCurrent(true);
      refreshSourceLists();
    };
    return h('span', {
      class: 'lp-prow-x', role: 'button', tabindex: '0', title: 'Remove the file chosen for this song',
      'aria-label': 'Remove the file chosen for this song',
      onclick: (e) => { kill(e).catch((err) => warnOnce('local file', err)); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { kill(e).catch((err) => warnOnce('local file', err)); } },
    }, 'Remove');
  }

  /** The Source rows, shared by the rail popover and the sources-line popover. */
  function sourceRows(st, tr) {
    const pick = (id) => { chooseSource(id).catch((e) => warnOnce('pick', e)); };
    const out = [pRow({
      icon: false, label: 'Auto Select', hint: 'Best result from the enabled sources', on: !st.pick,
      attr: { 'data-src': 'auto' }, title: 'Clear the pick for this song', onclick: () => clearPick(),
    })];
    const ids = providerList().filter((p) => p.on).map((p) => p.id);
    if (st.pick && st.pick !== 'edit' && st.pick !== 'local' && !ids.includes(st.pick)) ids.push(st.pick);
    const seen = new Set();
    const row = (id, s) => {
      seen.add(id);
      const name = providerName(id);
      const local = id === 'local';
      const tail = local && st.file ? removeFileEl(tr) : null;
      if (s) {
        return pRow({
          icon: false, label: name, attr: { 'data-src': id }, tail,
          hint: `${TYPE_NAMES[s.type] || s.type} · ${s.lines.length} lines${local && s.file ? ` · ${s.file}` : ''}`,
          on: id === st.served, title: `Use ${name} for this song`, onclick: () => pick(id),
        });
      }
      if (st.sum[id] === 'error') {
        return pRow({
          icon: false, label: name, attr: { 'data-src': id }, tail, on: id === st.served,
          hint: 'Failed · click to try again', title: `${name} failed for this song; click to try again`,
          onclick: () => pick(id),
        });
      }
      if (id in st.sum) {
        return pRow({
          icon: false, label: name, attr: { 'data-src': id }, tail, on: id === st.served, disabled: true,
          hint: local && st.file ? `Not found · ${st.file.name}` : 'Not found',
          title: `${name} has no lyrics for this song`,
        });
      }
      return pRow({
        icon: false, label: name, attr: { 'data-src': id }, tail, on: id === st.served,
        hint: 'Check', title: `Ask ${name} for this song`, onclick: () => pick(id),
      });
    };
    for (const id of ids) out.push(row(id, st.byId.get(id)));
    for (const s of st.list) {
      if (seen.has(s.source) || s.source === 'edit') continue;
      out.push(row(s.source, s));
    }
    if (st.edit) {
      out.push(pRow({
        icon: false, label: 'Edited', attr: { 'data-src': 'edit' },
        hint: `${TYPE_NAMES[st.edit.type] || st.edit.type} · ${st.edit.lines.length} lines`,
        on: st.pick === 'edit', title: 'Use your edit for this song', onclick: () => pick('edit'),
      }));
    }
    out.push(pRow({
      icon: 'fa-folder-open', label: 'Choose a file…', attr: { 'data-src': 'file' },
      hint: 'LRC, word-timed LRC or TTML from this computer',
      title: 'Use a lyrics file for this song', onclick: () => chooseFile(),
    }));
    return out;
  }

  function providerView() {
    const box = h('div', { class: 'lp-plist' }, h('div', { class: 'lp-pempty' }, 'Loading…'));
    fillProviders(box);
    return [box, h('div', { class: 'lp-pnote' }, 'A pick is saved for this song.')];
  }

  async function fillProviders(box) {
    const token = ++ctToken;
    const tr = track;
    if (!tr) { box.replaceChildren(h('div', { class: 'lp-pempty' }, 'Nothing is playing')); return; }
    const st = await sourceState(tr);
    if (token !== ctToken || !box.isConnected) return;
    if (!st) { box.replaceChildren(h('div', { class: 'lp-pempty' }, 'Could not read the lyrics.')); return; }
    box.replaceChildren(...sourceRows(st, tr));
  }

  async function chooseSource(id) {
    const tr = track;
    if (!tr) return;
    picked.set(tr.key, id);
    await writeTrack(tr, { source: id, lrclibId: undefined }).catch((e) => warnOnce('db pick', e));
    forgetLyrics(tr);
    railState.ctView = 'main';
    await loadCurrent(true);   // a soft rebuild: no empty frame, no jump while the source changes
    refreshSourceLists();
  }

  async function clearPick() {
    const tr = track;
    if (!tr) return;
    picked.delete(tr.key);
    await writeTrack(tr, { source: undefined, lrclibId: undefined }).catch((e) => warnOnce('db pick', e));
    forgetLyrics(tr);
    railState.ctView = 'main';
    await loadCurrent(true);
    refreshSourceLists();
  }

  // ---- The sources-line popover ---------------------------------------------
  // The small sources line at the bottom left is a button: it opens the same Source list, in a small
  // popover directly above it. Built on the first open; nothing of it runs while it is closed.

  let spToken = 0;

  function buildSrcPop() {
    const closeBtn = h('button', {
      type: 'button', class: 'lp-pop-x', title: 'Close', 'aria-label': 'Close',
      onclick: () => closeSrcPop(),
    }, h('i', { class: 'fa-solid fa-xmark' }));
    const body = h('div', { class: 'lp-pop-b' });
    ui.srcPop = h('div', {
      class: 'lp-pop lp-srcpop', hidden: true, role: 'dialog', 'aria-label': 'Lyrics source', tabindex: '-1',
    }, h('div', { class: 'lp-pop-h' }, h('div', { class: 'lp-pop-t' }, 'Lyrics Source'), closeBtn), body);
    ui.srcPopBody = body;
    root.appendChild(ui.srcPop);
  }

  async function fillSrcPop() {
    if (!ui.srcPop || ui.srcPop.hidden) return;
    const tr = track;
    const token = ++spToken;
    const st = tr ? await sourceState(tr) : null;
    if (token !== spToken || !ui.srcPop || ui.srcPop.hidden) return;
    ui.srcPopBody.replaceChildren(...(st
      ? sourceRows(st, tr)
      : [h('div', { class: 'lp-pempty' }, tr ? 'Could not read the lyrics.' : 'Nothing is playing')]));
  }

  function openSrcPop() {
    if (!track) return;
    closePop();
    if (!ui.srcPop) buildSrcPop();
    ui.srcPop.hidden = false;
    ui.srcLine.setAttribute('aria-expanded', 'true');
    ui.srcLine.classList.add('lp-srcon');
    fillSrcPop();
    ui.srcPop.focus({ preventScroll: true });
  }

  function closeSrcPop() {
    if (!ui.srcPop || ui.srcPop.hidden) return;
    ui.srcPop.hidden = true;
    if (ui.srcLine) {
      ui.srcLine.setAttribute('aria-expanded', 'false');
      ui.srcLine.classList.remove('lp-srcon');
      if (ui.srcPop.contains(document.activeElement)) ui.srcLine.focus({ preventScroll: true });
    }
    // The pointer is usually over the popover, which reaches past the zone: hide the line like a leave.
    if (srcOn && !srcIn) {
      if (railMode() === 'always') showSrc();
      else armSrc(RAIL_LEAVE_MS);
    }
  }

  const toggleSrcPop = () => { if (ui.srcPop && !ui.srcPop.hidden) closeSrcPop(); else openSrcPop(); };

  /** Refresh whichever Source lists are showing. */
  function refreshSourceLists() {
    if (railState.pop === 'track' && railState.ctView === 'providers') refreshPop('track');
    if (ui.srcPop && !ui.srcPop.hidden) fillSrcPop();
  }

  // A lyrics file the user picks for this song. A chosen file is stored (unlike a sidecar file) and
  // wins over one, for any song, Jellyfin included.
  const LOCAL_FILE_MAX = 1048576;   // 1 MiB

  async function applyLocalFile(tr, file) {
    if (!tr || !file) return;
    if (Number(file.size) > LOCAL_FILE_MAX) { kopuz.ui.toast('That file is too large (1 MB max).'); return; }
    let text = '';
    try { text = typeof file.text === 'function' ? await file.text() : ''; } catch (e) { warnOnce('local file', e); }
    if (!text) { kopuz.ui.toast('Could not read that file.'); return; }
    if (!parseLocalText(text, extOf(file.name))) { kopuz.ui.toast('That file has no lyrics.'); return; }
    if (!await saveLocalFile(tr, file.name, text)) { kopuz.ui.toast('Could not save that file.'); return; }
    picked.set(tr.key, 'local');
    await writeTrack(tr, { source: 'local', lrclibId: undefined }).catch((e) => warnOnce('db pick', e));
    forgetLyrics(tr);
    await loadCurrent(true);
    refreshSourceLists();
  }

  function chooseFile() {
    if (!ui.fileIn) return;
    ui.fileIn.value = '';   // choosing the same file again must still fire a change
    ui.fileIn.click();
  }

  // LRCLIB search: the same host and client as the lrclib source, but a free-text query.
  function openSearch() {
    const tr = track;
    if (!railState.lrc.q) railState.lrc.q = tr ? `${tr.artist} ${tr.title}` : '';
    railState.ctView = 'search';
    refreshPop('track');
    if (!railState.lrc.results && !railState.lrc.busy) runSearch();
  }

  async function runSearch() {
    const lrc = railState.lrc;
    const q = String(lrc.q || '').trim();
    if (!q) return;
    const token = ++lrc.token;
    lrc.busy = true;
    lrc.error = '';
    if (railState.pop === 'track') refreshPop('track');
    try {
      const list = await getJson(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, { headers: { 'x-user-agent': UA }, timeoutMs: 8000, ttl: 3600 });
      if (token !== lrc.token) return;
      lrc.results = Array.isArray(list) ? list.filter((x) => x && (x.syncedLyrics || x.plainLyrics)) : [];
    } catch (e) {
      if (token !== lrc.token) return;
      lrc.results = [];
      lrc.error = e && e.message ? e.message : String(e);
      warnOnce('lrclib search', e);
    }
    lrc.busy = false;
    if (railState.pop === 'track' && railState.ctView === 'search') refreshPop('track');
  }

  function lrcRows() {
    const lrc = railState.lrc;
    if (lrc.busy) return [h('div', { class: 'lp-pempty' }, 'Searching…')];
    if (lrc.error) return [h('div', { class: 'lp-pempty' }, `Search failed: ${lrc.error}`)];
    if (!lrc.results || !lrc.results.length) return [h('div', { class: 'lp-pempty' }, lrc.results ? 'No results' : 'Type a query and press Search.')];
    return lrc.results.slice(0, 20).map((r) => h('button', {
      type: 'button', class: 'lp-prow lp-plrc',
      title: `${r.trackName || ''} — ${r.artistName || ''}`,
      onclick: () => { useLrclib(r).catch((e) => warnOnce('lrclib pick', e)); },
    },
    h('span', { class: 'lp-prow-m' },
      h('span', { class: 'lp-prow-t' }, String(r.trackName || '')),
      h('span', { class: 'lp-prow-d' }, [r.artistName, r.albumName].filter(Boolean).join(' · '))),
    h('span', { class: 'lp-ptag' }, `${r.syncedLyrics ? 'Synced' : 'Plain'}${r.duration ? ` · ${fmtDur(r.duration)}` : ''}`)));
  }

  function searchView() {
    const lrc = railState.lrc;
    return [
      h('div', { class: 'lp-psearch' },
        h('input', {
          type: 'search', class: 'lp-pinput', placeholder: 'artist title', 'aria-label': 'Search LRCLIB', value: lrc.q,
          oninput: (e) => { lrc.q = e.target.value; },
          onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } },
        }),
        h('button', { type: 'button', class: 'lp-pbtn', title: 'Search LRCLIB', onclick: () => runSearch() }, 'Search')),
      h('div', { class: 'lp-plist' }, ...lrcRows()),
    ];
  }

  /** Use one LRCLIB search hit for this song: the pick and the record id go in `tracks`; resolveStored fetches it by id. */
  async function useLrclib(hit) {
    const tr = track;
    if (!tr) return;
    if (!lrclibResult(hit)) { kopuz.ui.toast('That result has no lyrics.'); return; }
    picked.set(tr.key, 'lrclib');
    await writeTrack(tr, { source: 'lrclib', lrclibId: Number(hit.id) || undefined }).catch((e) => warnOnce('db pick', e));
    forgetLyrics(tr);
    railState.ctView = 'main';
    refreshPop('track');
    await loadCurrent();
  }

  async function reloadLyrics() {
    const tr = track;
    if (!tr) return;
    showState('Loading lyrics…');
    try {
      const res = await resolveLyrics(tr, enabledSources(), true);
      if (!track || track.key !== tr.key) return;
      const rd = await readSavedLyrics(tr);
      await storeLyrics(tr, { ...res, all: mergeAll(rd && rd.row.all, res.all), sum: { ...(rd && rd.row.sum), ...res.sum } });
      forgetLyrics(tr);
      showState('');
      if (!res.best) setChip('No lyrics found', 'No lyrics source returned lyrics for this track. Check the lyrics providers in Settings.', 'providers');
      else setChip('');
      railState.ctView = 'main';
      refreshPop('track');
      await loadCurrent();
    } catch (e) {
      warnOnce('reload', e);
      setChip('Lyrics failed', 'The sources could not be reached.', 'providers');
    }
  }

  function copyLyrics() {
    const src = vs && vs.src;
    if (!src || !src.lines.length) { kopuz.ui.toast('No lyrics to copy'); return; }
    copyText(src.lines.map((l) => l.text).join('\n'), 'Lyrics copied');
  }

  // ---- The rail itself -------------------------------------------------------

  function railBtn(id, icon, text, title) {
    return h('button', {
      type: 'button', class: 'lp-rb', 'data-rail': id, title, 'aria-label': title, 'aria-expanded': 'false',
      onclick: () => togglePop(id),
    }, h('span', { class: 'lp-rbic' }, h('i', { class: `fa-solid ${icon}` })), h('span', { class: 'lp-rbl' }, text));
  }

  function railAct(icon, text, title, onclick, iconEl) {
    return h('button', {
      type: 'button', class: 'lp-rb', title, 'aria-label': title,
      onclick: () => { closePop(); onclick(); },
    }, h('span', { class: 'lp-rbic' }, iconEl || h('i', { class: `fa-solid ${icon}` })), h('span', { class: 'lp-rbl' }, text));
  }

  function buildRoot() {
    ui.fsIcon = h('i', { class: 'fa-solid fa-expand' });
    ui.pillSpin = h('span', { class: 'lp-spin', 'aria-hidden': 'true' });
    ui.pillText = h('span', { class: 'lp-pill-t' });
    ui.pill = h('button', {
      type: 'button', class: 'lp-pill', hidden: true, 'aria-live': 'polite',
      onclick: () => {
        const page = ui.pill.dataset.page;
        pillDismissKey = track ? track.key : '';   // hidden for the rest of this song
        paintPill();
        if (page) openSettings(page);
      },
    }, ui.pillSpin, ui.pillText);
    ui.srcLine = h('button', {
      type: 'button', class: 'lp-src', 'aria-label': 'Change lyrics source', 'aria-expanded': 'false',
      onclick: (e) => { e.stopPropagation(); toggleSrcPop(); },
    });
    ui.fileIn = h('input', {
      type: 'file', class: 'lp-filein', accept: '.lrc,.elrc,.ttml,.txt', tabindex: '-1', 'aria-hidden': 'true',
      onchange: (e) => {
        const f = e.target.files && e.target.files[0];
        const tr = track;
        if (f && tr) applyLocalFile(tr, f).catch((err) => warnOnce('local file', err));
      },
    });
    ui.synced = railBtn('synced', 'fa-list', 'Synced', 'Synced: display mode');
    ui.convert = railBtn('convert', 'fa-language', 'Convert', 'Convert: translation and pronunciation');
    ui.sync = railBtn('sync', 'fa-clock-rotate-left', 'Adjust Sync', 'Adjust Sync: lyric offset for this track');
    ui.size = railBtn('size', 'fa-text-height', 'Text Size', 'Text size: smaller or larger lyrics');
    ui.trackBtn = railBtn('track', 'fa-music', 'Current Track', 'Current Track: source, background and search');
    ui.freqBtn = railAct('fa-wave-square', 'Frequencies', 'Frequencies: which sounds stick out (F)', () => toggleFreq());
    ui.settingsBtn = railAct('fa-sliders', 'Settings', 'Lyrics+ settings', () => openSettings());
    ui.fsBtn = railAct('fa-expand', 'Fullscreen', 'Fullscreen', () => { toggleKopuzFullscreen(); }, ui.fsIcon);
    ui.rail = h('div', { class: 'lp-rail', role: 'toolbar', 'aria-label': 'Lyrics+ controls', 'aria-orientation': 'vertical' },
      ui.synced, ui.convert, ui.sync, ui.size,
      h('div', { class: 'lp-rdiv' }),
      ui.trackBtn, ui.freqBtn,
      h('div', { class: 'lp-rdiv' }),
      ui.settingsBtn, ui.fsBtn);
    ui.stage = h('div', { class: 'lp-stage' });
    ui.shoutBtn = h('button', {
      type: 'button', class: 'lp-shb', tabindex: '-1',
      onclick: (e) => { e.stopPropagation(); const el = ui.shoutBtn.parentNode; toggleShout(vs && vs.items.find((x) => x.el === el)); },
    }, h('i', { class: 'fa-solid fa-bullhorn', 'aria-hidden': 'true' }));
    ui.barThumb = h('i');
    ui.barNow = h('b');
    ui.nowIcon = h('i', { class: 'fa-solid fa-arrow-down', 'aria-hidden': 'true' });
    ui.nowText = h('span');
    ui.now = h('button', {
      type: 'button', class: 'lp-tonow', title: 'Back to the line being sung (Esc)', onclick: () => endBrowse(),
    }, ui.nowIcon, ui.nowText);
    ui.wash = h('div', { class: 'lp-wash', 'aria-hidden': 'true' }, h('i', null), h('i', null), h('i', null));
    ui.viz = h('canvas', { class: 'lp-viz', 'aria-hidden': 'true' });
    root = h('div', { class: 'lp-root', role: 'region', 'aria-label': 'Lyrics+', tabindex: '-1' },
      ui.wash,
      ui.viz,
      ui.pill,
      ui.srcLine,
      ui.fileIn,
      ui.stage,
      buildFreq(),
      h('div', { class: 'lp-bar', 'aria-hidden': 'true' }, ui.barThumb, ui.barNow),
      ui.now,
      ui.rail);
    root.hidden = true;
    root.dataset.lpLoops = '0';
    root.dataset.lpLookups = String(lookups);
    kopuz.ui.mount(root);
    ui.switch = buildSwitch();
    kopuz.ui.mount(ui.switch);
    kopuz.dom.on(root, 'pointermove', (e) => { railMove(e); srcMove(e); }, { passive: true });
    // The faded pill shows again while the pointer is within PILL_HOVER_PX above it.
    kopuz.dom.on(root, 'pointermove', (e) => {
      if (!ui.pill || ui.pill.hidden || (!pillFaded && !pillHover)) return;
      const r = ui.pill.getBoundingClientRect();
      const over = e.clientX >= r.left - 8 && e.clientX <= r.right + 8
        && e.clientY >= r.top - PILL_HOVER_PX && e.clientY <= r.bottom + 8;
      if (over !== pillHover) { pillHover = over; paintPill(); }
    }, { passive: true });
    kopuz.dom.on(root, 'pointerleave', () => {
      railLeave();
      srcLeave();
      if (pillHover) { pillHover = false; paintPill(); }
    });
    // Scroll reveal (section 10's browse state): the wheel, a drag inside the stage and the scroll
    // keys with focus in the view start browsing; the idle timer eases back to the current line.
    kopuz.dom.on(ui.stage, 'wheel', (e) => {
      if (!open || !vs || vs.plain || editingNow() || e.ctrlKey) return;
      if (!e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      beginBrowse();
      browseTo(vs.aim - (e.deltaMode ? e.deltaY * 34 : e.deltaY));
    }, { passive: false });
    // The line under a moving pointer lights up. Not under a resting one: the lines slide past it by themselves.
    let movedAt = 0;
    let resting = 0;
    const rest = () => {
      const left = 1500 - (performance.now() - movedAt);
      resting = left > 20 ? kopuz.setTimeout(rest, left) : 0;
      if (!resting) root.classList.remove('lp-ptr');
    };
    kopuz.dom.on(ui.stage, 'pointermove', (e) => {
      if (!e.movementX && !e.movementY) return;   // Chromium sends one when the page moved under the pointer
      movedAt = performance.now();
      if (resting) return;
      root.classList.add('lp-ptr');
      resting = kopuz.setTimeout(rest, 1500);
    }, { passive: true });
    kopuz.dom.on(ui.stage, 'pointerover', moveShoutBtn, { passive: true });
    kopuz.dom.on(ui.stage, 'pointerdown', (e) => {
      if (e.button !== 0 || !open || !vs || vs.plain || editingNow()) return;
      browseDrag = { y: e.clientY, moved: false, at: e.timeStamp, v: 0 };
    });
    kopuz.dom.on(window, 'pointermove', (e) => {
      if (!browseDrag) return;
      const dy = e.clientY - browseDrag.y;
      if (!browseDrag.moved && Math.abs(dy) < 4) return;
      const drag = browseDrag;
      drag.v = dy / Math.max(4, e.timeStamp - drag.at);
      drag.moved = true;
      drag.y = e.clientY;
      drag.at = e.timeStamp;
      beginBrowse();
      if (!browse) return;
      root.classList.add('lp-drag');
      browseTo(vs.pos + dy, true);   // the words stay under the hand
    });
    const letGo = (e) => {
      const drag = browseDrag;
      browseDragged = e.type === 'pointerup' && !!(drag && drag.moved);
      browseDrag = null;
      if (!drag || !drag.moved) return;
      root.classList.remove('lp-drag');
      // Let go while moving, it runs on a little.
      if (browse && e.timeStamp - drag.at < 60) browseTo(vs.pos + drag.v * 180);
    };
    kopuz.dom.on(window, 'pointerup', letGo);
    kopuz.dom.on(window, 'pointercancel', letGo);
    // A drag must not also seek: swallow the click a drag ends with.
    kopuz.dom.on(ui.stage, 'click', (e) => {
      if (!browseDragged) return;
      browseDragged = false;
      e.preventDefault();
      e.stopPropagation();
    }, { capture: true });
    // Scroll keys, only while the view has focus (clicking a line focuses the root). Space is left to
    // Kopuz until the user is browsing, so it still pauses.
    kopuz.dom.on(root, 'keydown', (e) => {
      if (open && !editingNow() && !e.ctrlKey && !e.altKey && !e.metaKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || '')) {
        if (e.key === 'f' || e.key === 'F' || (e.key === 'Escape' && freqOpen && !browse)) {
          e.preventDefault(); e.stopPropagation(); toggleFreq(e.key === 'Escape' ? false : undefined); return;
        }
        if ((e.key === 's' || e.key === 'S') && !e.repeat && vs && !vs.plain) {
          e.preventDefault(); e.stopPropagation(); toggleShout(vs.items[vs.active]); return;
        }
      }
      if (!open || !vs || vs.plain || editingNow()) return;
      const page = ui.stage.clientHeight * 0.8;
      let dy = null;
      switch (e.key) {
        case 'ArrowUp': dy = -BROWSE_KEY_PX; break;
        case 'ArrowDown': dy = BROWSE_KEY_PX; break;
        case 'PageUp': dy = -page; break;
        case 'PageDown': dy = page; break;
        case 'Home': dy = 'home'; break;
        case 'End': dy = 'end'; break;
        case ' ': case 'Spacebar': if (browse) dy = e.shiftKey ? -page : page; break;
        case 'Escape': if (browse) { e.preventDefault(); e.stopPropagation(); endBrowse(); } return;
        default: return;
      }
      if (dy === null) return;
      e.preventDefault();
      e.stopPropagation();
      beginBrowse();
      if (!browse) return;
      if (dy === 'home') browseTo(posOf(vs.items[0]));
      else if (dy === 'end') browseTo(posOf(vs.items[vs.items.length - 1]));
      else browseTo(vs.aim - dy);
    });
    kopuz.dom.on(ui.rail, 'pointerenter', () => { railIn = true; cancelRail(); showRail(); });
    kopuz.dom.on(ui.rail, 'focusin', () => wakeRail());
    kopuz.dom.on(document.documentElement, 'pointerleave', () => { railLeave(); srcLeave(); });   // left the window
    kopuz.dom.on(window, 'blur', () => { railKeys = false; railLeave(); srcLeave(); });
    kopuz.dom.on(document, 'keydown', () => { railKeys = true; }, { capture: true, passive: true });
    kopuz.dom.on(document, 'pointerdown', () => { railKeys = false; }, { capture: true, passive: true });
    kopuz.dom.on(ui.rail, 'click', (e) => e.stopPropagation());
    // Key bindings skip inputs and selects, so Esc in the LRCLIB box or the language select is handled here.
    kopuz.dom.on(ui.rail, 'keydown', (e) => { if (e.key === 'Escape' && railState.pop) { e.preventDefault(); e.stopPropagation(); closePop(); } });
    kopuz.dom.on(document, 'click', (e) => {
      if (!railState.pop) return;
      const inRail = e.composedPath ? e.composedPath().includes(ui.rail) : ui.rail.contains(e.target);
      if (!inRail) closePop();
    });
    // A click anywhere outside the sources-line popover closes it. The view stays open.
    kopuz.dom.on(document, 'click', (e) => {
      if (!ui.srcPop || ui.srcPop.hidden) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (path.includes(ui.srcPop) || path.includes(ui.srcLine)) return;
      closeSrcPop();
    });
    ro = new ResizeObserver(relayout);
    syncPill();
    syncFsBtn();
  }

  async function nudge(d) {
    if (!track) return;
    await LP.setTrackOffset(track, LP.clock.offsets().track + d);
    showOffset();
    kick();
  }

  function flip(name) {
    const key = name === 'translate' ? 'translate' : 'pronunciation';
    kopuz.settings.set(key, !kopuz.settings.get(key)).then(() => {
      syncRailButtons();
      if (railState.pop === 'convert') refreshPop('convert');
      return loadCurrent();
    }).catch((e) => warnOnce('settings', e));
  }

  /** The fullscreen button's label and icon follow whether the view sits in Kopuz's fullscreen view. */
  function syncFsBtn() {
    if (!ui.fsBtn) return;
    const fs = !!root && root.dataset.lpPlace === 'fullscreen';
    const label = fs ? 'Exit fullscreen' : 'Fullscreen';
    ui.fsBtn.title = label;
    ui.fsBtn.setAttribute('aria-label', label);
    const text = ui.fsBtn.querySelector('.lp-rbl');
    if (text) text.textContent = fs ? 'Exit' : 'Fullscreen';
    ui.fsIcon.className = fs ? 'fa-solid fa-compress' : 'fa-solid fa-expand';
  }

  /** "plus" (the Lyrics+ view) or "kopuz" (Kopuz's own lyrics), read defensively. */
  const panelMode = () => (String(kopuz.settings.get('panelMode') || 'plus') === 'kopuz' ? 'kopuz' : 'plus');

  /** The switch Kopuz's Lyrics tab shows: two mode buttons and a gear that opens our settings. */
  function buildSwitch() {
    const modeBtn = (value, label) => h('button', {
      type: 'button', 'data-mode': value, 'aria-pressed': panelMode() === value ? 'true' : 'false',
      onclick: () => setPanelMode(value),
    }, label);
    ui.swPlus = modeBtn('plus', 'Lyrics+');
    ui.swKopuz = modeBtn('kopuz', 'Kopuz');
    const gear = h('button', {
      type: 'button', class: 'lp-switch-gear', title: 'Lyrics+ settings', 'aria-label': 'Lyrics+ settings',
      onclick: () => openSettings(),
    }, h('i', { class: 'fa-solid fa-sliders' }));
    return h('div', { class: 'lp-switch', role: 'group', 'aria-label': 'Lyrics view' }, ui.swPlus, ui.swKopuz, gear);
  }

  function syncSwitch() {
    if (!ui.swPlus) return;
    const cur = panelMode();
    ui.swPlus.setAttribute('aria-pressed', cur === 'plus' ? 'true' : 'false');
    ui.swKopuz.setAttribute('aria-pressed', cur === 'kopuz' ? 'true' : 'false');
  }

  /** Set panelMode from the switch: `settings.set` does not fire our own onChange, so apply it here. */
  function setPanelMode(m) {
    if (String(kopuz.settings.get('panelMode') || 'plus') === m) { applyMode(); return; }
    kopuz.settings.set('panelMode', m).then(() => applyMode()).catch((e) => warnOnce('settings', e));
  }

  /** Kopuz's Lyrics tab wrapper: around the fullscreen scroll box first, else the right panel's, else null. */
  function hostFor() {
    const fs = document.querySelector(kopuz.selectors.lyricsFullscreen);
    if (fs && fs.parentElement) return { host: fs.parentElement, place: 'fullscreen' };
    const rb = document.querySelector(kopuz.selectors.lyricsRightbar);
    if (rb && rb.parentElement) return { host: rb.parentElement, place: 'rightbar' };
    return { host: null, place: '' };
  }

  let rehomeId = 0;   // a queued rehome frame, or 0
  /** At most one rehome per animation frame, however many mutations Kopuz makes. */
  function scheduleRehome() {
    if (rehomeId) return;
    rehomeId = kopuz.requestAnimationFrame(() => { rehomeId = 0; rehome(); });
  }

  /**
   * Put the switch and the view into Kopuz's own lyrics place, or take them out of it. Kopuz
   * creates that wrapper when its Lyrics tab opens and destroys it on tab switch or close; the
   * observer in wiring calls this, and nothing else does.
   */
  function rehome() {
    const t = hostFor();
    const placed = t.host === host && (!t.host || (root && root.parentNode === t.host && ui.switch && ui.switch.parentNode === t.host));
    if (placed) return;   // nothing moved; mode changes call applyMode() themselves (switch, settings)
    const old = host;
    if (old && old.isConnected) {
      if (root && root.parentNode === old) old.removeChild(root);
      if (ui.switch && ui.switch.parentNode === old) old.removeChild(ui.switch);
    }
    if (old) old.classList.remove('lp-host', 'lp-host-plus');
    host = t.host;
    if (host) {
      if (!root) buildRoot();
      host.classList.add('lp-host');
      host.appendChild(ui.switch);
      host.appendChild(root);
      root.dataset.lpPlace = t.place;
    }
    applyMode();
  }

  /** Show or hide the view for the current setting and host. `open` means the Lyrics+ view is visible. */
  function applyMode() {
    if (!host) { stopView(); return; }
    const plus = panelMode() === 'plus';
    host.classList.toggle('lp-host-plus', plus);
    syncSwitch();
    syncFsBtn();
    if (plus) showView();
    else stopView();
  }

  /**
   * A stable signature of a local file's content: each line's timing and text and each word unit's
   * timing and text. The 32-bit digest is enough to notice an edit; it never leaves the page.
   */
  const localSig = (src) => fnv1a(src.lines.map((l) => `${l.startMs}-${l.endMs}|${l.text}|${(l.units || [])
    .map((u) => `${u.startMs}-${u.endMs}:${u.text}`).join(',')}`).join('\n'));

  /**
   * The view's build signature: a new one rebuilds the lines (source, karaoke mode, translation
   * flags, and a local file's type, timing and text: the same file can change while it plays, and a
   * file with the same words but better timing must rebuild too).
   */
  const sigOf = (tr, src) => [tr.key, src.source, src.lines.length, dispMode(), guessOn(),
    kopuz.settings.get('translate'), kopuz.settings.get('pronunciation'), xlSig(),
    src.source === 'local' ? `${src.type}|${localSig(src)}` : ''].join('|');

  /**
   * Build the lines for a source. `soft` (a re-check replaced the lyrics in place) keeps the
   * current scroll position, so nothing flashes or jumps; the spring eases to the new target.
   */
  function build(tr, src, soft = false) {
    dropBrowse();
    const sig = sigOf(tr, src);
    if (vs && vs.sig === sig) {
      // A failed translation is asked again: the change may be the missing key or a started local server.
      if (vs.rowsFailed) fetchRows(tr, src, vs);
      relayout();
      return;
    }
    srcInfo.lyr = { source: src.source, type: src.type, saved: lyrSaved };
    srcInfo.translation = srcInfo.phonetic = null;
    syncSources();
    LP.clock.setSourceOffset(src.offsetMs || 0);
    // A rebuild for the same track (Translate toggled, say) keeps the scroll position of a plain list.
    const scrollTop = vs && vs.plain && vs.key === tr.key && ui.box ? ui.box.scrollTop : 0;
    const keptPos = soft && vs && vs.key === tr.key ? vs.pos : null;
    ui.box && ui.box.remove();
    const plain = dispMode() === 'plain' || src.type === 'plain' || !src.lines.length;
    const box = h('div', { class: plain ? 'lp-plain' : 'lp-lines' });
    vs = { sig, key: tr.key, src, items: [], lines: [], active: -2, co: -1, pos: 0, vel: 0, target: 0, aim: 0, written: null, box, stageH: 0, plain, first: true, last: 0, out: [], fades: [], dots: [], tidy: false };
    // Plain lyrics: one item per line (rows included), no karaoke, no gaps, no frame loop.
    if (plain) vs.items = src.lines.map((ln, i) => lineItem(vs, ln, i, 'line', true));
    else vs.items = buildItems(vs, src, dispMode());
    for (const it of vs.items) box.appendChild(it.el);
    ui.box = box;
    ui.stage.appendChild(box);
    ui.stage.classList.toggle('lp-flat', plain); // a plain list starts at the top, so only its bottom edge fades
    ui.stage.classList.remove('lp-open');
    box.scrollTop = scrollTop;
    showState('');
    if (!plain) {
      vs.active = -2;
      setActive(activeAt(vs.items, LP.clock.now()));
      vs.pos = keptPos == null ? vs.target : keptPos; // a soft rebuild eases from where the view already was
      vs.first = false;
      cull();
    }
    fetchRows(tr, src, vs);
    kick();
  }

  /** Fill translation and pronunciation rows once their text arrives. Failures show a chip, never a modal. */
  function fetchRows(tr, src, token) {
    token.rowsFailed = false;
    const want = [];
    if (kopuz.settings.get('translate')) want.push(['translation', 't']);
    if (kopuz.settings.get('pronunciation')) want.push(['phonetic', 'p']);
    if (want.length) setChip('');
    for (const [kind, slot] of want) {
      // A hand-edited layer is shown as is: no AI call and no saved xlat row replaces it.
      const own = kind === 'translation' ? src.translation : src.pronunciation;
      if (Array.isArray(own) && own.length === src.lines.length) {
        src.lines.forEach((ln, i) => {
          const it = token.lines[i];
          if (!it) return;
          const text = String(own[i] || '').trim();
          const row = it.rows[slot];
          row.textContent = text;
          row.hidden = !text || text === ln.text.trim();
        });
        srcInfo[kind] = { edited: true };
        syncSources();
        measure();
        kick();
        continue;
      }
      xlFor(tr, src, kind).then((out) => {
        if (!open || vs !== token) return;
        src.lines.forEach((ln, i) => {
          const it = token.lines[i];
          if (!it) return;
          const text = String((out && out[i]) || '').trim();
          const row = it.rows[slot];
          row.textContent = text;
          row.hidden = !text || text === ln.text.trim();
        });
        srcInfo[kind] = xlFrom.get(out) || { provider: '', model: '', saved: false };
        syncSources();
        measure();
        kick();
      }).catch((err) => {
        if (!open || vs !== token) return;
        srcInfo[kind] = null;
        syncSources();
        token.rowsFailed = true;
        setChip(`${kind === 'phonetic' ? 'Pronunciation' : 'Translation'} unavailable`, err.message);
      });
    }
  }

  /** Show the lyrics of the current track (fetched once, then cached by LP). */
  async function loadCurrent(soft = false) {
    const tr = track;
    syncHead(tr);
    if (root) root.dataset.lpSid = tr ? songId(tr) : '';
    if (!tr) {
      vs = null;
      if (ui.box) ui.box.remove();
      ui.box = null;
      if (root) root.dataset.lpFrom = 'none';
      setChip('');
      srcInfo.lyr = srcInfo.translation = srcInfo.phonetic = null;
      syncSources();
      showState('Nothing is playing.');
      return;
    }
    if (!soft) {
      setChip('');
      if (!vs || vs.key !== tr.key) {
        // Another song: its predecessor's lines go now, never sung over this song while its lyrics load.
        vs = null;
        if (ui.box) ui.box.remove();
        ui.box = null;
        showState('Loading lyrics…');
      }
    }
    const res = await LP.getLyrics(tr);
    if (!open || !track || track.key !== tr.key) return;
    const src = sourceOf(res, tr);
    if (root) root.dataset.lpFrom = src ? (res.fromSaved ? 'saved' : 'net') : 'none';
    if (!src) {
      vs = null;
      if (ui.box) ui.box.remove();
      ui.box = null;
      showState('');
      setChip('No lyrics found', 'No lyrics source returned lyrics for this track. Check the lyrics providers in Settings.', 'providers');
      srcInfo.lyr = srcInfo.translation = srcInfo.phonetic = null;
      syncSources();
      return;
    }
    setChip('');
    lyrSaved = !!res.fromSaved;
    build(tr, src, soft);
  }

  /** Show the Lyrics+ view in its Kopuz host and (re)start it: the old openView without place(). */
  async function showView() {
    if (!host) return;
    if (!root) buildRoot();
    if (root.parentNode !== host) {   // applyMode before rehome placed it (a switch click, say)
      host.classList.add('lp-host');
      host.appendChild(ui.switch);
      host.appendChild(root);
    }
    root.hidden = false;
    if (open) { themeOnRoot(); applyLook(); syncPill(); return; }
    open = true;
    railState.pillState = '';
    stopRail();
    stopSrc();
    closePop();
    themeOnRoot();
    ro.observe(root);
    probeRefresh(); // the window may have moved to another screen since the last open
    applyLook();
    syncPill();
    syncViz();
    if (ed.closeP) await ed.closeP;   // a close still in flight must finish before the lines are rebuilt
    await loadCurrent();
  }

  /** Stop the view: the loop, the popovers and a running editor, as the old closeView did. */
  function stopView() {
    if (open && editingNow()) ed.closeP = closeEditor(true).catch((e) => warnOnce('edit close', e));
    dropBrowse();
    browseDragged = false;
    open = false;
    closePop();
    closeSrcPop();
    stopRail();
    stopSrc();
    if (root) root.hidden = true;
    if (ro) ro.disconnect();
    syncViz();
  }

  /** A loud, non-fatal report when Kopuz's lyrics markup is not where it should be. */
  function panelFail(sel) {
    kopuz.log(`Lyrics+: could not find Kopuz's lyrics panel (${sel})`);
    kopuz.ui.toast("Lyrics+ couldn't open Kopuz's lyrics panel in this Kopuz version");
  }

  /** The rail's fullscreen button: open Kopuz's own fullscreen view, or leave it. */
  async function toggleKopuzFullscreen() {
    try {
      if (root && root.dataset.lpPlace === 'fullscreen') {
        const close = document.querySelector(`${kopuz.selectors.fullscreen} button:has(> i.fa-chevron-down)`);
        if (!close) { panelFail(`${kopuz.selectors.fullscreen} button:has(> i.fa-chevron-down)`); return; }
        close.click();
        return;
      }
      const openFs = document.querySelector(kopuz.selectors.fullscreenToggle);
      if (!openFs) { panelFail(kopuz.selectors.fullscreenToggle); return; }
      openFs.click();
      await kopuz.ui.waitFor('.app-segmented', { timeout: 1500 });
      if (!document.querySelector(kopuz.selectors.lyricsFullscreen)) {
        const seg = document.querySelector('.app-segmented');
        const tab = seg && seg.querySelectorAll('button')[1];
        if (!tab) { panelFail('.app-segmented'); return; }
        tab.click();
      }
    } catch (e) { panelFail('.app-segmented'); }
  }

  /**
   * Ctrl+Shift+L: close Kopuz's lyrics panel when the Lyrics+ view is in it, else open it and make
   * sure its Lyrics tab shows the Lyrics+ view. Every missing step reports the selector that failed.
   */
  async function openPanel() {
    try {
      if (root && !root.hidden && root.dataset.lpPlace === 'rightbar') {
        const close = document.querySelector(`${kopuz.selectors.rightbar} button:has(> i.fa-xmark)`);
        if (!close) { panelFail(`${kopuz.selectors.rightbar} button:has(> i.fa-xmark)`); return; }
        close.click();
        return;
      }
      if (document.querySelector(kopuz.selectors.fullscreen)) {
        if (!document.querySelector(kopuz.selectors.lyricsFullscreen)) {
          const seg = document.querySelector(`${kopuz.selectors.fullscreen} .app-segmented`);
          const tab = seg && seg.querySelectorAll('button')[1];
          if (!tab) { panelFail(`${kopuz.selectors.fullscreen} .app-segmented`); return; }
          tab.click();
        }
        setPanelMode('plus');
        return;
      }
      if (!document.querySelector(kopuz.selectors.rightbar)) {
        const toggle = document.querySelector(kopuz.selectors.rightbarToggle);
        if (!toggle) { panelFail(kopuz.selectors.rightbarToggle); return; }
        toggle.click();
      }
      const rb = await kopuz.ui.waitFor(kopuz.selectors.rightbar, { timeout: 1500 });
      if (!document.querySelector(kopuz.selectors.lyricsRightbar)) {
        const header = rb.querySelector(':scope > div.border-b');
        const group = header && header.firstElementChild;
        const tab = group && group.querySelectorAll('button')[1];
        if (!tab) { panelFail(`${kopuz.selectors.rightbar} > div.border-b`); return; }
        tab.click();
      }
      setPanelMode('plus');
    } catch (e) { panelFail(kopuz.selectors.rightbar); }
  }

  // ---- 11. Editor -----------------------------------------------------------
  const btn = (label, onclick, cls = '', title = '') => h('button', {
    class: cls, type: 'button', title: title || null, 'aria-label': title || null, onclick,
  }, label);

  // The view changes in place: the karaoke loop stops, the stage is hidden and a quiet list of
  // editable lines fills the root under a slim toolbar. Built on first open and removed on close;
  // the current line is repainted only when the clock moves to another line.

  kopuz.ui.addStyle(EDITOR_CSS);

  const ed = {
    open: false, closing: false, token: 0, track: null, key: '', prevPick: '',
    lines: [], trans: null, pron: null, type: 'line', offsetMs: 0,
    sel: 0, cur: -2, undo: [], redo: [], dirty: false, version: 0, saveTimer: 0, saveChain: null,
    savedId: '', picked: false, folded: false, foldD: 0, closeP: null, tap: false, tapOff: null,
    wrap: null, tools: null, list: null, rows: [], tb: null, clockOff: null,
    paste: null, pasteTitle: null, pasteBox: null, pasteGo: null, pasteOpen: false,
    revertArm: false, revertTimer: 0,
  };
  let regenGate = null;   // the first Regenerate on a hand-edited translation

  /** True while the editor has taken the view over. Section 10's loop guards read this. */
  function editingNow() { return ed.open; }

  const fmtTime = (ms) => {
    const v = Math.max(0, Math.round(Number(ms) || 0));
    const m = Math.floor(v / 60000);
    const s = Math.floor((v % 60000) / 1000);
    const c = Math.floor((v % 1000) / 10);
    return `${m}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
  };
  /** The edit row type: word or letter while any line still has units, plain when no line is timed, else line. */
  const typeOf = (lines, prev) => (lines.some((l) => l.units && l.units.length)
    ? (prev && prev !== 'plain' ? prev : 'word')
    : (lines.every((l) => !l.startMs && !l.endMs) ? 'plain' : 'line'));

  const snapshot = () => JSON.stringify({ lines: ed.lines, trans: ed.trans, pron: ed.pron, fold: ed.folded ? ed.foldD : 0 });

  function syncTools() {
    if (!ed.tb) return;
    ed.tb.undo.disabled = !ed.undo.length;
    ed.tb.redo.disabled = !ed.redo.length;
    ed.tb.tap.classList.toggle('lp-on', ed.tap);
    ed.tb.tap.setAttribute('aria-pressed', ed.tap ? 'true' : 'false');
    ed.tb.hint.textContent = ed.tap ? 'Space stamps the selected line · Backspace goes back' : '';
  }

  function pushUndo() {
    ed.undo.push(snapshot());
    if (ed.undo.length > 100) ed.undo.shift();
    ed.redo.length = 0;
    syncTools();
  }

  function applySnap(raw) {
    let s;
    try { s = JSON.parse(raw); } catch (_) { return; }
    ed.lines = Array.isArray(s.lines) ? s.lines : [];
    ed.trans = Array.isArray(s.trans) ? s.trans : null;
    ed.pron = Array.isArray(s.pron) ? s.pron : null;
    // Undo/redo of the offset fold: put the Adjust Sync offset back or take it out again.
    if (ed.folded && !s.fold) {
      ed.folded = false;
      ck.trackOffset = ed.foldD;
      setTrackOffset(ed.track, ed.foldD).catch((e) => warnOnce('offset', e));
    } else if (!ed.folded && s.fold) {
      ed.folded = true;
      ck.trackOffset = 0;
      setTrackOffset(ed.track, 0).catch((e) => warnOnce('offset', e));
    }
    ed.sel = Math.min(ed.sel, Math.max(0, ed.lines.length - 1));
    buildRows();
    selectLine(ed.sel);
    saveSoon();
  }

  function undoEdit() {
    if (!ed.open || !ed.undo.length) return false;
    ed.redo.push(snapshot());
    applySnap(ed.undo.pop());
    syncTools();
    return true;
  }

  function redoEdit() {
    if (!ed.open || !ed.redo.length) return false;
    ed.undo.push(snapshot());
    applySnap(ed.redo.pop());
    syncTools();
    return true;
  }

  // ---- Text: lines look like text until hovered; Enter commits, Esc cancels --.

  function valueOf(i, kind) {
    if (kind === 'lyr') return String((ed.lines[i] && ed.lines[i].text) || '');
    const arr = kind === 'tr' ? ed.trans : ed.pron;
    return String((arr && arr[i]) || '');
  }
  const cleanText = (s) => String(s || '').replace(/\u00a0/g, ' ').replace(/\s*\n\s*/g, ' ').trim();

  /** A Ctrl+Z / Ctrl+Y handler that yields to the browser while a field or a changed text box has focus. */
  const undoKey = (fn) => () => {
    if (!ed.open) return false;
    const a = document.activeElement;
    if (a && a.closest && a.closest('input,textarea,select')) return false;
    if (a && a.classList && a.classList.contains('lp-ed-txt')
        && cleanText(a.textContent) !== valueOf(Number(a.dataset.i), a.dataset.kind)) return false;
    return fn();
  };

  function commitBox(box) {
    if (!box || !box.isConnected || !ed.open) return;
    const i = Number(box.dataset.i);
    const kind = box.dataset.kind;
    if (!(i >= 0) || i >= ed.lines.length) return;
    const v = cleanText(box.textContent);
    box.textContent = v;
    if (v === valueOf(i, kind)) return;
    pushUndo();
    if (kind === 'lyr') {
      const ln = ed.lines[i];
      ln.text = v;
      delete ln.units;   // new text has no word or letter timing
    } else if (kind === 'tr') {
      ed.trans = ed.trans || ed.lines.map(() => '');
      ed.trans[i] = v;
    } else {
      ed.pron = ed.pron || ed.lines.map(() => '');
      ed.pron[i] = v;
    }
    saveSoon();
  }

  function setCaretEnd(el) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    if (sel) { sel.removeAllRanges(); sel.addRange(range); }
  }

  function focusNext(i, kind) {
    const next = ed.rows[i + 1];
    if (!next) return;
    selectLine(i + 1);
    const box = kind === 'tr' ? next.tr : kind === 'ph' ? next.ph : next.lyr;
    if (!box) return;
    box.focus();
    setCaretEnd(box);
  }

  function textBox(i, kind, value) {
    const label = kind === 'lyr' ? 'Lyric line' : kind === 'tr' ? 'Translation' : 'Pronunciation';
    const box = h('div', {
      class: `lp-ed-txt lp-ed-${kind}`,
      contenteditable: 'plaintext-only',
      role: 'textbox',
      'aria-label': label,
      'data-i': String(i),
      'data-kind': kind,
      onkeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitBox(box);
          focusNext(i, kind);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          box.textContent = valueOf(i, kind);
          box.blur();
        }
      },
      onblur: () => commitBox(box),
    }, String(value == null ? '' : value));
    return box;
  }

  // ---- Line timing ----------------------------------------------------------

  function currentIndex() {
    const t = LP.clock.now();
    let i = -1;
    for (let k = 0; k < ed.lines.length; k++) if (ed.lines[k].startMs <= t) i = k;
    return i;
  }

  function paintCurrent() {
    if (!ed.open) return;
    const i = currentIndex();
    if (i === ed.cur) return;
    ed.cur = i;
    ed.rows.forEach((r, k) => r.row.classList.toggle('lp-ed-on', k === i));
  }

  /** Move one line and its units by delta ms. Clamps at zero. */
  function moveLine(ln, delta) {
    let d = Math.round(Number(delta) || 0);
    if (!d) return false;
    if (ln.startMs + d < 0) d = -ln.startMs;
    ln.startMs += d;
    ln.endMs += d;
    if (ln.endMs < ln.startMs) ln.endMs = ln.startMs;
    if (Array.isArray(ln.units)) for (const u of ln.units) { u.startMs += d; u.endMs += d; }
    if (Array.isArray(ln.bg)) for (const b of ln.bg) {
      b.startMs += d;
      b.endMs += d;
      if (Array.isArray(b.units)) for (const u of b.units) { u.startMs += d; u.endMs += d; }
    }
    return true;
  }

  /**
   * The first timing edit folds the Adjust Sync offset into the line times and resets it, so
   * the offset cannot apply twice. Runs once per editor session.
   */
  function foldOffset() {
    if (ed.folded) return;
    ed.folded = true;
    const d = Math.round(Number(ck.trackOffset) || 0);
    ed.foldD = d;
    if (d && ed.lines.length) {
      for (const ln of ed.lines) moveLine(ln, d);
      ck.trackOffset = 0;
      setTrackOffset(ed.track, 0).catch((e) => warnOnce('edit offset', e));
      refreshTimes();
      saveSoon();
    }
  }

  function refreshTimes() {
    ed.rows.forEach((r, i) => {
      const ln = ed.lines[i];
      if (!ln || !r.chip) return;
      r.chip.textContent = fmtTime(ln.startMs);
      r.chip.title = `Seek to ${fmtTime(ln.startMs)}`;
    });
  }

  function nudgeLine(i, delta) {
    if (!ed.open || !ed.lines[i]) return;
    foldOffset();
    const ln = ed.lines[i];
    let d = Math.round(Number(delta) || 0);
    if (ln.startMs + d < 0) d = -ln.startMs;
    if (!d) return;
    pushUndo();
    moveLine(ln, d);
    refreshTimes();
    saveSoon();
  }

  /** Tap sync: stamp the selected line with the current lyric time, then select the next. */
  function stampSel() {
    if (!ed.open || !ed.lines.length) return false;
    foldOffset();
    const i = ed.sel;
    const ln = ed.lines[i];
    if (!ln) return false;
    const t = Math.max(0, Math.round(LP.clock.now()));
    const d = t - ln.startMs;
    if (d) {
      pushUndo();
      moveLine(ln, d);
      if (ln.endMs <= ln.startMs) ln.endMs = ln.startMs + 800;
      refreshTimes();
      saveSoon();
    }
    if (i + 1 < ed.lines.length) selectLine(i + 1);
    return true;
  }

  function shiftAll(delta) {
    if (!ed.open || !ed.lines.length) return;
    foldOffset();
    let d = Math.round(Number(delta) || 0);
    if (!d) return;
    const min = Math.min(...ed.lines.map((l) => Number(l.startMs) || 0));
    if (min + d < 0) d = -min;
    if (!d) return;
    pushUndo();
    for (const ln of ed.lines) moveLine(ln, d);
    refreshTimes();
    saveSoon();
  }

  // ---- Rows -----------------------------------------------------------------

  function selectLine(i) {
    if (!ed.open || !ed.lines.length) return;
    const next = Math.min(ed.lines.length - 1, Math.max(0, Number(i) || 0));
    if (ed.sel !== next) {
      const old = ed.rows[ed.sel];
      if (old) old.row.classList.remove('lp-ed-sel');
      ed.sel = next;
    }
    const row = ed.rows[ed.sel];
    if (row) {
      row.row.classList.add('lp-ed-sel');
      try { row.row.scrollIntoView({ block: 'nearest' }); } catch (_) { /* old WebView */ }
    }
  }

  function buildRows() {
    if (!ed.list) return;
    const top = ed.list.scrollTop;
    ed.rows = [];
    ed.cur = -2;
    ed.list.replaceChildren();
    ed.lines.forEach((ln, i) => {
      const chip = h('button', {
        class: 'lp-ed-time', type: 'button', title: `Seek to ${fmtTime(ln.startMs)}`,
        onclick: () => { selectLine(i); seekTo(ln.startMs); },
      }, fmtTime(ln.startMs));
      // The wheel nudge is the one listener that must be able to preventDefault.
      chip.addEventListener('wheel', (e) => {
        const d = e.deltaY || e.deltaX;
        if (!d) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 50;
        nudgeLine(i, d < 0 ? -step : step);
      }, { passive: false });
      const tm = h('div', { class: 'lp-ed-tm' },
        chip,
        h('span', { class: 'lp-ed-arrows' },
          h('button', { class: 'lp-ed-arrow', type: 'button', title: '50 ms earlier', onclick: (e) => { e.stopPropagation(); nudgeLine(i, -50); } }, '−'),
          h('button', { class: 'lp-ed-arrow', type: 'button', title: '50 ms later', onclick: (e) => { e.stopPropagation(); nudgeLine(i, 50); } }, '+')));
      const body = h('div', { class: 'lp-ed-body' }, textBox(i, 'lyr', ln.text));
      if (ed.trans) body.append(textBox(i, 'tr', ed.trans[i]));
      if (ed.pron) body.append(textBox(i, 'ph', ed.pron[i]));
      const row = h('div', { class: 'lp-ed-row', onclick: () => selectLine(i) }, tm, body);
      ed.rows.push({ row, chip, lyr: body.children[0], tr: ed.trans ? body.children[1] : null, ph: ed.pron ? body.children[ed.trans ? 2 : 1] : null });
      ed.list.appendChild(row);
    });
    ed.list.scrollTop = top;
    paintCurrent();
  }

  // ---- Toolbar, paste and Revert --------------------------------------------

  function ensureEditor() {
    if (!ed.wrap) {
      ed.tools = h('div', { class: 'lp-ed-tools', role: 'toolbar', 'aria-label': 'Lyrics editor' });
      ed.list = h('div', { class: 'lp-ed-list' });
      ed.pasteTitle = h('div', { class: 'lp-ed-pastetitle' });
      ed.pasteBox = h('textarea', {
        class: 'lp-ed-pastebox', rows: '4', placeholder: 'Paste here (Ctrl+V)',
        onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); hidePaste(); } },
      });
      ed.pasteGo = btn('Apply', null, 'lp-ed-btn lp-ed-paste-go', 'Apply the pasted text');
      const pasteX = btn('Cancel', () => hidePaste(), 'lp-ed-btn lp-ed-paste-x', 'Cancel');
      ed.paste = h('div', { class: 'lp-ed-paste', hidden: true },
        ed.pasteTitle, ed.pasteBox, h('div', { class: 'lp-ed-pastebtns' }, ed.pasteGo, pasteX));
      ed.wrap = h('div', { class: 'lp-ed' }, ed.tools, ed.paste, ed.list);
      const t = {};
      t.undo = btn('Undo', () => undoEdit(), 'lp-ed-btn lp-ed-undo', 'Undo (Ctrl+Z)');
      t.redo = btn('Redo', () => redoEdit(), 'lp-ed-btn lp-ed-redo', 'Redo (Ctrl+Y)');
      t.tap = btn('Tap sync', (e) => { if (e && e.currentTarget && e.currentTarget.blur) e.currentTarget.blur(); setTap(!ed.tap); }, 'lp-ed-btn lp-ed-tap', 'Tap sync: Space stamps, Backspace goes back');
      t.lrc = btn('Paste LRC', () => pasteLrc(), 'lp-ed-btn lp-ed-lrc', 'Replace the lines from LRC or plain text');
      t.trans = btn('Paste translation', () => pasteTranslation(), 'lp-ed-btn lp-ed-trans', 'One translation line per lyric line');
      t.revert = btn('Revert', () => revertClick(), 'lp-ed-btn lp-ed-revert', 'Delete this edit and go back to the source lyrics');
      t.done = btn('Done', () => closeEditor(), 'lp-ed-btn lp-ed-done', 'Finish editing');
      t.hint = h('span', { class: 'lp-ed-hint' });
      const shift = h('span', { class: 'lp-ed-shift' }, 'Shift all',
        btn('−100', () => shiftAll(-100), 'lp-ed-btn lp-ed-mini', 'Shift every line 100 ms earlier'),
        btn('+100', () => shiftAll(100), 'lp-ed-btn lp-ed-mini', 'Shift every line 100 ms later'));
      ed.tools.append(t.undo, t.redo, t.tap, shift, t.lrc, t.trans, t.revert, t.done, t.hint);
      ed.tb = t;
    }
    if (root && ed.wrap.parentNode !== root) root.appendChild(ed.wrap);
    syncTools();
  }

  async function clipboardText() {
    try {
      if (navigator.clipboard && navigator.clipboard.readText) return String(await navigator.clipboard.readText());
    } catch (_) { /* no permission or no clipboard: fall through to the paste box */ }
    return '';
  }

  function showPaste(title, apply) {
    if (!ed.open) return;
    ensureEditor();
    ed.pasteTitle.textContent = title;
    ed.pasteBox.value = '';
    ed.paste.hidden = false;
    ed.pasteOpen = true;
    ed.pasteGo.onclick = () => {
      const text = String(ed.pasteBox.value || '');
      hidePaste();
      if (text.trim()) apply(text);
    };
    ed.pasteBox.focus();
  }

  function hidePaste() {
    ed.pasteOpen = false;
    if (ed.paste) ed.paste.hidden = true;
  }

  async function pasteLrc() {
    const text = await clipboardText();
    if (!ed.open) return;
    if (text.trim()) applyLrc(text); else showPaste('Paste LRC or plain lyrics', applyLrc);
  }

  async function pasteTranslation() {
    const text = await clipboardText();
    if (!ed.open) return;
    if (text.trim()) applyTranslation(text); else showPaste('One translation line per lyric line', applyTranslation);
  }

  /** Plain text with no timestamps keeps the old times line by line. */
  function plainRetimed(text) {
    const rows = String(text || '').replace(/\r/g, '').replace(/\s+$/, '').split('\n');
    const out = [];
    rows.forEach((raw, i) => {
      const t = raw.trim();
      const old = ed.lines[i];
      if (old) {
        const ln = JSON.parse(JSON.stringify(old));
        if (ln.text !== t) { ln.text = t; delete ln.units; }
        out.push(ln);
        return;
      }
      const prev = out[i - 1] || ed.lines[ed.lines.length - 1];
      const start = prev ? Number(prev.endMs) || Number(prev.startMs) + 3000 : 0;
      out.push({ startMs: start, endMs: start + 3000, text: t, oppositeTurn: false, background: false });
    });
    return out;
  }

  function applyLrc(text) {
    if (!ed.open || !ed.lines.length) return;
    const raw = String(text || '');
    const timed = /\[\d+:\d+(?:\.\d+)?\]/.test(raw);
    const next = timed ? lrcLines(raw) : plainRetimed(raw);
    if (!next || !next.length) { kopuz.ui.toast('No lyric lines found'); return; }
    pushUndo();
    ed.lines = next;
    if (timed) ed.offsetMs = 0;   // the pasted times are absolute: an old offset would shift them
    ed.type = typeOf(ed.lines, ed.type);
    if (ed.trans && ed.trans.length !== ed.lines.length) ed.trans = null;
    if (ed.pron && ed.pron.length !== ed.lines.length) ed.pron = null;
    ed.sel = Math.min(ed.sel, ed.lines.length - 1);
    buildRows();
    selectLine(ed.sel);
    saveSoon();
  }

  function applyTranslation(text) {
    if (!ed.open || !ed.lines.length) return;
    const rows = String(text || '').replace(/\r/g, '').replace(/\s+$/, '').split('\n');
    pushUndo();
    ed.trans = ed.lines.map((_, i) => String(rows[i] == null ? '' : rows[i]).trim());
    if (!ed.trans.some(Boolean)) ed.trans = null;
    buildRows();
    selectLine(ed.sel);
    saveSoon();
  }

  function disarmRevert() {
    if (ed.revertTimer) kopuz.clearTimer(ed.revertTimer);
    ed.revertTimer = 0;
    ed.revertArm = false;
    if (ed.tb && ed.tb.revert) { ed.tb.revert.textContent = 'Revert'; ed.tb.revert.classList.remove('lp-armed'); }
  }

  function revertClick() {
    if (!ed.open) return;
    if (!ed.revertArm) {
      ed.revertArm = true;
      ed.tb.revert.textContent = 'Revert?';
      ed.tb.revert.classList.add('lp-armed');
      ed.revertTimer = kopuz.setTimeout(disarmRevert, 5000);
      return;
    }
    disarmRevert();
    doRevert().catch((e) => warnOnce('edit revert', e));
  }

  async function doRevert() {
    const tr = ed.track;
    if (!tr) return;
    // Let a save already in flight finish, then remove the row: nothing recreates it.
    ed.dirty = false;
    ed.version += 1;
    if (ed.saveTimer) { kopuz.clearTimer(ed.saveTimer); ed.saveTimer = 0; }
    try { await ed.saveChain; } catch (_) { /* saveNow logs its own failure */ }
    // Recover the pick the edit replaced, then delete every row for this song.
    const first = await readSong('edits', tr);
    if (first && !ed.prevPick) ed.prevPick = String((first.row && first.row.prevSource) || '');
    let r; let guard = 0;
    while ((r = await readSong('edits', tr)) && guard++ < 4) await dbDelete('edits', r.id);
    if (ed.prevPick) {
      picked.set(tr.key, ed.prevPick);
      await writeTrack(tr, { source: ed.prevPick });
    } else {
      picked.delete(tr.key);
      await writeTrack(tr, { source: undefined });
    }
    forgetLyrics(tr);
    await closeEditor(false, true);
  }

  // ---- Tap sync -------------------------------------------------------------

  function setTap(on) {
    const v = !!on;
    if (ed.tap !== v) {
      ed.tap = v;
      if (ed.tapOff) {
        for (const off of ed.tapOff) { try { off(); } catch (_) { /* already gone */ } }
        ed.tapOff = null;
      }
      if (v) {
        // Bound only while tap sync is on; both pass the key through when it is off.
        ed.tapOff = [
          kopuz.keys.bind('Space', () => { if (!ed.open || !ed.tap) return false; stampSel(); return true; }),
          kopuz.keys.bind('Backspace', () => { if (!ed.open || !ed.tap) return false; selectLine(ed.sel - 1); return true; }),
        ];
      }
    }
    syncTools();
  }

  // ---- Saving ---------------------------------------------------------------

  function saveSoon() {
    if (!ed.open) return;
    ed.dirty = true;
    ed.version += 1;
    if (ed.saveTimer) kopuz.clearTimer(ed.saveTimer);
    ed.saveTimer = kopuz.setTimeout(() => {
      ed.saveTimer = 0;
      saveNow().catch((e) => warnOnce('edit save', e));
    }, 400);
    syncTools();
  }

  function saveNow() {
    const v = ed.version;
    ed.saveChain = (ed.saveChain || Promise.resolve()).catch(() => {}).then(() => doSave(v));
    return ed.saveChain;
  }

  async function doSave(v) {
    if (!ed.open || !ed.track || !ed.lines.length) return;
    const tr = ed.track;
    const lines = JSON.parse(JSON.stringify(ed.lines));
    const trans = ed.trans && ed.trans.some((t) => String(t || '').trim()) ? ed.trans.map(String) : null;
    const pron = ed.pron && ed.pron.some((t) => String(t || '').trim()) ? ed.pron.map(String) : null;
    // Saved in time order (ties keep the edited order), with the translation and pronunciation permuted
    // the same way. The editor's own list stays in the order the user sees.
    const order = lines.map((_, i) => i).sort((a, b) => (Number(lines[a].startMs) || 0) - (Number(lines[b].startMs) || 0) || a - b);
    const row = { type: typeOf(lines, ed.type), lines: order.map((i) => lines[i]), durationMs: Number(tr.durationMs) || 0 };
    if (trans) row.translation = order.map((i) => trans[i]);
    if (pron) row.pronunciation = order.map((i) => pron[i]);
    if (ed.offsetMs) row.offsetMs = Math.round(ed.offsetMs);
    if (ed.prevPick) row.prevSource = ed.prevPick;
    const id = ed.savedId || songId(tr);
    if (!await dbSet('edits', id, row, { pinned: true })) return;
    ed.savedId = id;
    if (!ed.picked) {
      picked.set(tr.key, 'edit');
      await writeTrack(tr, { source: 'edit' });
      ed.picked = true;
    }
    forgetLyrics(tr);
    if (ed.version === v) ed.dirty = false;
  }

  // ---- Open and close -------------------------------------------------------

  /** The text of one rendered row slot ('t' translation or 'p' pronunciation) per line, or null when empty. */
  const seedLayer = (items, slot) => {
    const out = items.map((it) => {
      const row = it && it.rows && it.rows[slot];
      return row && !row.hidden ? String(row.textContent || '') : '';
    });
    return out.some((s) => s.trim()) ? out : null;
  };

  function openEditor(lineIndex) {
    if (!open || !track || !vs || !vs.lines.length) return false;
    if (ed.open) { if (lineIndex != null) selectLine(lineIndex); return true; }
    closePop();
    stopRail();
    const tr = track;
    ed.open = true;
    ed.closing = false;
    ed.token += 1;
    const token = ed.token;
    ed.track = tr;
    ed.key = tr.key;
    ed.prevPick = (picked.get(tr.key) && picked.get(tr.key) !== 'edit') ? picked.get(tr.key) : '';
    ed.lines = JSON.parse(JSON.stringify(vs.src.lines || []));
    ed.type = String(vs.src.type || 'line');
    ed.offsetMs = Number(vs.src.offsetMs) || 0;
    ed.trans = Array.isArray(vs.src.translation) ? vs.src.translation.map(String) : null;
    ed.pron = Array.isArray(vs.src.pronunciation) ? vs.src.pronunciation.map(String) : null;
    // An AI translation or pronunciation on screen can be edited too: seed the layer from the shown rows.
    if (!ed.trans && kopuz.settings.get('translate')) ed.trans = seedLayer(vs.lines, 't');
    if (!ed.pron && kopuz.settings.get('pronunciation')) ed.pron = seedLayer(vs.lines, 'p');
    ed.undo = [];
    ed.redo = [];
    ed.dirty = false;
    ed.version = 0;
    ed.saveTimer = 0;
    ed.savedId = '';
    ed.picked = false;
    ed.folded = false;
    ed.foldD = 0;
    ed.cur = -2;
    ed.sel = lineIndex == null
      ? Math.max(0, currentIndex())
      : Math.min(ed.lines.length - 1, Math.max(0, Number(lineIndex) || 0));
    ensureEditor();
    root.classList.add('lp-editing');
    // Stop the karaoke loop: the queued frame and timer are dropped, and the section 10 guards stay out.
    frameGen += 1;
    if (waitTimer) { kopuz.clearTimer(waitTimer); waitTimer = 0; }
    rafId = 0;
    quiet = 0;
    ed.clockOff = LP.clock.onChange(() => { if (ed.open) paintCurrent(); });
    buildRows();
    selectLine(ed.sel);
    setTap(false);
    syncTools();
    // The saved edit replaces the source lines when it arrives (unless the user already typed).
    readSong('edits', tr).then((read) => {
      if (!ed.open || ed.token !== token || !read || ed.dirty || ed.undo.length) return;
      const row = read.row || {};
      if (Array.isArray(row.lines) && row.lines.length) ed.lines = JSON.parse(JSON.stringify(row.lines));
      ed.type = String(row.type || ed.type);
      ed.offsetMs = Number(row.offsetMs) || 0;
      ed.trans = Array.isArray(row.translation) ? row.translation.map(String) : null;
      ed.pron = Array.isArray(row.pronunciation) ? row.pronunciation.map(String) : null;
      if (!ed.prevPick) ed.prevPick = String(row.prevSource || '');
      ed.savedId = read.id;
      ed.sel = Math.min(ed.sel, Math.max(0, ed.lines.length - 1));
      buildRows();
      selectLine(ed.sel);
    }).catch((e) => warnOnce('edit read', e));
    return true;
  }

  async function closeEditor(silent, noSave) {
    if (!ed.open || ed.closing) return false;
    ed.closing = true;
    const tr = ed.track;
    try {
      if (!noSave) {
        const active = document.activeElement;
        if (active && active.classList && active.classList.contains('lp-ed-txt')) commitBox(active);
        if (ed.saveTimer) { kopuz.clearTimer(ed.saveTimer); ed.saveTimer = 0; }
        if (ed.dirty) {
          try { await saveNow(); } catch (e) { warnOnce('edit save', e); }
        }
      }
    } finally {
      ed.open = false;
      ed.token += 1;
      if (ed.clockOff) { ed.clockOff(); ed.clockOff = null; }
      setTap(false);
      disarmRevert();
      hidePaste();
      if (ed.wrap) ed.wrap.remove();
      if (root) root.classList.remove('lp-editing');
      ed.rows = [];
      ed.lines = [];
      ed.trans = null;
      ed.pron = null;
      ed.key = '';
      ed.closing = false;
      if (vs) vs.sig = '';   // the lines changed in place: the next build must not skip them
      kick();
    }
    if (!silent) {
      if (tr) forgetLyrics(tr);
      if (open && track && tr && track.key === tr.key) await loadCurrent();
    }
    return true;
  }

  /** Esc in the editor: close the paste box first, else leave the editor. */
  function editorEsc() {
    if (!ed.open) return false;
    if (ed.pasteOpen) { hidePaste(); return true; }
    closeEditor();
    return true;
  }

  /**
   * Regenerate's gate: a hand-edited layer needs a second call within 5 s. True means this call
   * only warned and must not replace anything.
   */
  async function warnEditedTranslation(kind) {
    if (kind !== 'translation' && kind !== 'pronunciation' && kind !== 'both') return false;
    if (!track) return false;
    const fields = kind === 'both' ? ['translation', 'pronunciation'] : [kind === 'pronunciation' ? 'pronunciation' : 'translation'];
    const read = await readSong('edits', track);
    const row = read && read.row;
    const hand = !!(row && fields.some((f) => Array.isArray(row[f]) && row[f].some((t) => String(t || '').trim())));
    if (!hand) return false;
    const now = Date.now();
    const armed = regenGate && regenGate.key === track.key && now - regenGate.at <= 5000;
    regenGate = { key: track.key, at: now };
    if (armed) return false;
    const what = kind === 'both' ? 'translation or pronunciation' : kind === 'pronunciation' ? 'pronunciation' : 'translation';
    kopuz.ui.toast(`This ${what} was edited by hand. Click Regenerate again within 5 s to replace it.`);
    return true;
  }

  // The other worker's rail and the E key call this.
  LP.openEditor = openEditor;
  kopuz.keys.bind('Ctrl+Z', undoKey(undoEdit), { allowInInputs: true });
  kopuz.keys.bind('Ctrl+Y', undoKey(redoEdit), { allowInInputs: true });

  kopuz.keys.bind('Ctrl+Shift+L', () => { openPanel(); });
  kopuz.keys.bind('E', () => {
    if (!open || setOpen() || editingNow()) return false;
    const active = document.activeElement;
    if (active && (active.isContentEditable || /^(input|textarea|select)$/i.test(active.tagName))) return false;
    return openEditor() ? true : false;
  });
  kopuz.keys.bind('Esc', () => {
    if (ui.srcPop && !ui.srcPop.hidden) { closeSrcPop(); return; }
    if (railState.pop) { closePop(); return; }
    if (setOpen()) { closeSettings(); return; }
    if (open && editingNow()) { editorEsc(); return; }
    return false;   // the view is not closed by Esc; Kopuz closes its own fullscreen view
  });
  // The Plugin Manager's Settings button opens our own window (manifest settingsPage: "none").
  kopuz.ui.onOpenSettings(() => openSettings());
  // Ctrl+L toggles the window (the old ivLyrics 's'). It is ignored in a text input (kopuz.keys
  // skips inputs), so it never fights typing; reopening shows the same page and scroll position.
  kopuz.keys.bind('Ctrl+L', () => { toggleSettings(); });
  kopuz.keys.bind('Ctrl+K', () => {
    if (!setOpen()) openSettings();
    setEl.search.focus();
    setEl.search.select();
  });
  kopuz.dom.on(document, 'visibilitychange', () => { if (!document.hidden) kick(); });

  // ---- 12. Player-bar strip --------------------------------------------------
  // One line in the player bar: the current lyric line (and its translation). Off by default.
  // It updates only when the line index changes, with a timer to the next line start (no rAF).

  let stripDispose = null;   // kopuz.ui.observe handle while the strip is on
  let stripEl = null;
  let stripState = null;     // { key, src, xlt } for the current track, or null
  let stripIdx = -2;
  let stripTimer = 0;
  let stripToken = 0;
  let stripSig = '';         // what stripLoad loaded for; a settings change that alters it reloads

  const stripSigNow = () => [track && track.key, enabledSources().join(','), kopuz.settings.get('translate') ? xlSig() : ''].join('|');

  function stripText() {
    if (stripTimer) kopuz.clearTimer(stripTimer);
    stripTimer = 0;
    if (!stripEl) return;
    if (!stripState || !track || track.key !== stripState.key) { stripEl.textContent = ''; stripIdx = -2; return; }
    const lines = stripState.src.lines;
    const t = LP.clock.now();
    let i = -1;
    for (let k = 0; k < lines.length && lines[k].startMs <= t; k++) i = k;
    if (i !== stripIdx) {
      stripIdx = i;
      const ln = lines[i];
      const tr = ln && stripState.xlt && kopuz.settings.get('translate') ? stripState.xlt[i] : '';
      stripEl.textContent = ln ? `${ln.text}${tr && tr !== ln.text ? ` · ${tr}` : ''}` : '';
    }
    const next = lines[i + 1];
    if (next) stripTimer = kopuz.setTimeout(stripText, Math.max(30, next.startMs - t + 15));
  }

  async function stripLoad() {
    const tr = track;
    stripState = null;
    stripIdx = -2;
    stripSig = stripSigNow();
    if (!tr) { stripText(); return; }
    const token = ++stripToken;
    const res = await LP.getLyrics(tr);
    if (token !== stripToken || !stripDispose) return;
    const src = sourceOf(res, tr);
    stripState = src && src.type !== 'plain' && src.lines.length ? { key: tr.key, src, xlt: null } : null;
    stripText();
    if (stripState && kopuz.settings.get('translate')) {
      const cur = stripState;
      xlFor(tr, src, 'translation').then((out) => {
        if (stripState !== cur) return;
        cur.xlt = out;
        stripIdx = -2;
        stripText();
      }).catch((err) => {
        if (stripState === cur) stripSig = ''; // ask again on the next settings change
        warnOnce('translate', err);
      });
    }
  }

  function stripSync() {
    if (!kopuz.settings.get('playerBarLine')) {
      if (stripDispose) stripDispose();
      stripDispose = null;
      if (stripEl) stripEl.remove();
      stripEl = null;
      stripState = null;
      if (stripTimer) kopuz.clearTimer(stripTimer);
      stripTimer = 0;
      return;
    }
    if (!stripDispose) {
      stripDispose = kopuz.ui.observe(kopuz.selectors.playerTrack, (pt) => {
        // Normal look: the matched element is .player-track and the strip goes in its title column.
        // Vaxry: the matched element is the title/progress column; its first child is the title row.
        const normal = pt.classList.contains('player-track');
        const col = normal ? pt.children[1] : pt.firstElementChild;
        if (!col) return;
        stripEl = h('div', { class: normal ? 'lp-strip' : 'lp-strip lp-strip-row' });
        col.appendChild(stripEl);
        stripIdx = -2;
        stripText();
        return () => { stripEl && stripEl.remove(); stripEl = null; };
      });
      stripLoad();
    } else if (stripSigNow() !== stripSig) {
      stripLoad();
    }
  }

  // ---- Frequency view ----------------------------------------------------------
  // A small panel over the bottom of the lyrics (F, or Frequencies on the side), for finding the sounds that stick
  // out: the helper sends 120 bands of a twelfth of an octave in dB (pink noise is flat). Drawn: the song's average,
  // the sound now, and the peaks held for a moment. "Spots" are frequencies that keep jumping above both their
  // neighbours and their own average, as harsh S and T sounds or a ringing note do; the three that do it most
  // in this song are named, to cut in an equalizer outside. Nothing runs while it is closed.

  const FQ = 120;
  const FQ_TOP = -12;
  const FQ_BOT = -96;
  const fqHz = (k) => 20 * Math.pow(2, k / 12);
  const fqLabel = (hz) => hz < 1000 ? `${Math.round(hz)} Hz` : `${(hz / 1000).toFixed(hz < 9950 ? 1 : 0)} kHz`;
  const fqName = (hz) => hz < 250 ? 'Boom' : hz < 800 ? 'Mud' : hz < 2000 ? 'Honk' : hz < 5000 ? 'Harsh' : hz < 10000 ? 'S and T' : 'Fizz';
  let freqOpen = false;
  let freqOn = false;
  let freqHold = false;
  let freqColor = '';
  let freqGot = 0;          // when fine bands last came
  let freqHover = -1;
  const fq = {
    live: new Float32Array(FQ).fill(FQ_BOT), peak: new Float32Array(FQ).fill(FQ_BOT), peakAt: new Float64Array(FQ),
    avgP: new Float64Array(FQ), avgN: 0, score: new Float32Array(FQ), spots: [], frames: 0,
  };
  const freqWanted = () => freqOpen && open && !!root && !root.hidden && LP.clock.playing && !document.hidden
    && !document.documentElement.classList.contains('ky-behind') && !!kopuz.audio;

  function freqReset() {
    fq.live.fill(FQ_BOT); fq.peak.fill(FQ_BOT); fq.avgP.fill(0); fq.score.fill(0);
    fq.avgN = 0; fq.spots = []; fq.frames = 0;
    if (ui.freqHot) paintSpots();
    if (freqOpen) drawFreq();
  }

  function toggleFreq(on) {
    freqOpen = on === undefined ? !freqOpen : !!on;
    if (!ui.freq) return;
    ui.freq.hidden = !freqOpen;
    ui.freqBtn && ui.freqBtn.classList.toggle('lp-on', freqOpen);
    if (freqOpen) { freqGot = 0; drawFreq(); }
    syncViz();
  }

  /** The canvas's size in device pixels, measured only when it changes. */
  const canvasSizes = new WeakMap();
  function canvasSize(cv) {
    let sz = canvasSizes.get(cv);
    if (!sz) {
      sz = { w: 0, h: 0 };
      canvasSizes.set(cv, sz);
      const fit = () => {
        const dpr = window.devicePixelRatio || 1;
        sz.w = Math.round(cv.clientWidth * dpr); sz.h = Math.round(cv.clientHeight * dpr);
        if (cv.width !== sz.w || cv.height !== sz.h) { cv.width = sz.w; cv.height = sz.h; }
      };
      fit();
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => { fit(); if (cv === ui.freqCv && freqOpen) drawFreq(); });
        ro.observe(cv);
        kopuz.onDispose(() => ro.disconnect());
      }
    }
    return [sz.w, sz.h];
  }

  function buildFreq() {
    ui.freqHot = h('div', { class: 'lp-fq-hot', 'aria-live': 'polite' });
    ui.freqRead = h('span', { class: 'lp-fq-read' });
    ui.freqNote = h('div', { class: 'lp-fq-note' });
    const btn = (icon, title, fn) => h('button', { type: 'button', class: 'lp-fq-b', title, 'aria-label': title, onclick: (e) => { e.stopPropagation(); fn(); } }, h('i', { class: `fa-solid ${icon}` }));
    ui.freqHoldBtn = btn('fa-pause', 'Hold the picture', () => {
      freqHold = !freqHold;
      ui.freqHoldBtn.classList.toggle('lp-on', freqHold);
      ui.freqHoldBtn.title = freqHold ? 'Go on' : 'Hold the picture';
      ui.freqHoldBtn.firstChild.className = `fa-solid ${freqHold ? 'fa-play' : 'fa-pause'}`;
    });
    ui.freqCv = h('canvas', { class: 'lp-fq-cv', 'aria-hidden': 'true' });
    kopuz.dom.on(ui.freqCv, 'pointermove', (e) => {
      const r = ui.freqCv.getBoundingClientRect();
      freqHover = r.width ? clamp(Math.round((e.clientX - r.left) / r.width * (FQ - 1)), 0, FQ - 1) : -1;
      paintRead();
      if (freqHold || !freqOn) drawFreq();
    });
    kopuz.dom.on(ui.freqCv, 'pointerleave', () => { freqHover = -1; paintRead(); if (freqHold || !freqOn) drawFreq(); });
    ui.freq = h('div', { class: 'lp-fq', hidden: true, role: 'dialog', 'aria-label': 'Frequencies', onclick: (e) => e.stopPropagation() },
      h('div', { class: 'lp-fq-top' },
        h('span', { class: 'lp-fq-t' }, 'Frequencies'),
        ui.freqHot,
        h('span', { class: 'lp-fq-sp' }),
        ui.freqRead,
        ui.freqHoldBtn,
        btn('fa-rotate-left', 'Start over for this song', () => freqReset()),
        btn('fa-xmark', 'Close (F)', () => toggleFreq(false))),
      ui.freqCv,
      ui.freqNote);
    return ui.freq;
  }

  /** What the panel says when there is nothing to draw. */
  function paintFreqState() {
    let note = '';
    if (freqOpen) {
      if (!kopuz.audio) note = 'This needs the KYopuz app.';
      else if (!LP.clock.playing) note = freqGot ? '' : 'Play a song to see it.';
    }
    ui.freqNote.textContent = note;
    ui.freqNote.hidden = !note;
  }

  function freqLook(f) {
    const now = performance.now();
    freqGot = now;
    if (!ui.freqNote.hidden) paintFreqState();
    if (freqHold) return;
    let loud = FQ_BOT;
    for (let k = 0; k < FQ; k++) {
      const raw = Number(f[k]);
      const v = Number.isFinite(raw) ? Math.max(FQ_BOT - 24, raw) : FQ_BOT - 24;
      if (v > loud) loud = v;
      fq.live[k] += (v - fq.live[k]) * (v > fq.live[k] ? 0.6 : 0.25);
      if (v >= fq.peak[k]) { fq.peak[k] = v; fq.peakAt[k] = now; } else if (now - fq.peakAt[k] > 900) fq.peak[k] = Math.max(v, fq.peak[k] - 0.6);
    }
    if (loud > -80) {
      // The average over about the last half minute, in power.
      const a = 1 / Math.min(++fq.avgN, 900);
      for (let k = 0; k < FQ; k++) fq.avgP[k] += (Math.pow(10, (Number(f[k]) || FQ_BOT) / 10) - fq.avgP[k]) * a;
      if (fq.avgN > 30) {
        // A spot: a local top that stands above its neighbours (a third of an octave each side, the closest
        // left out) and above its own average. What it scores fades over about twenty seconds.
        for (let k = 3; k < FQ - 3; k++) {
          const v = Number(f[k]);
          if (!(v > -66) || v < f[k - 1] || v < f[k + 1]) continue;
          let sum = 0; let n = 0;
          for (let j = Math.max(0, k - 5); j <= Math.min(FQ - 1, k + 5); j++) if (Math.abs(j - k) > 1) { sum += Number(f[j]) || FQ_BOT; n++; }
          const above = v - sum / n;
          const jump = v - 10 * Math.log10(fq.avgP[k] + 1e-14);
          if (above > 4 && jump > 3) fq.score[k] += Math.min(12, above - 4 + jump - 3);
        }
      }
    }
    for (let k = 0; k < FQ; k++) fq.score[k] *= 0.9988;
    if (++fq.frames % 15 === 0) pickSpots();
    drawFreq();
    if (freqHover >= 0) paintRead();
  }

  function pickSpots() {
    const order = [...fq.score.keys()].filter((k) => fq.score[k] > 40).sort((a, b) => fq.score[b] - fq.score[a]);
    const spots = [];
    for (const k of order) {
      if (spots.some((s) => Math.abs(s - k) < 4)) continue;
      spots.push(k);
      if (spots.length === 3) break;
    }
    const key = spots.join(',');
    if (key === fq.spots.join(',')) return;
    fq.spots = spots;
    paintSpots();
  }

  function paintSpots() {
    const top = fq.spots.length ? fq.score[fq.spots[0]] : 1;
    ui.freqHot.replaceChildren(...fq.spots.map((k) => {
      const hz = fqHz(k);
      const chip = h('span', { class: 'lp-fq-chip', title: `${fqLabel(hz)} keeps sticking out in this song` },
        h('b', null, fqLabel(hz)), h('span', null, fqName(hz)),
        h('i', { style: `--k:${clamp(fq.score[k] / top, 0.25, 1).toFixed(2)}` }));
      kopuz.dom.on(chip, 'pointerenter', () => { freqHover = k; paintRead(); drawFreq(); });
      kopuz.dom.on(chip, 'pointerleave', () => { freqHover = -1; paintRead(); drawFreq(); });
      return chip;
    }));
    if (!fq.spots.length && freqOpen && fq.avgN > 300) ui.freqHot.appendChild(h('span', { class: 'lp-fq-calm' }, 'Nothing sticks out'));
  }

  function paintRead() {
    if (freqHover < 0) { ui.freqRead.textContent = ''; return; }
    const k = freqHover;
    const avg = fq.avgN ? 10 * Math.log10(fq.avgP[k] + 1e-14) : NaN;
    const db = (v) => `${Math.round(v)} dB`.replace('-', '\u2212');
    ui.freqRead.textContent = `${fqLabel(fqHz(k))} \u00b7 ${fq.live[k] > FQ_BOT ? db(fq.live[k]) : '\u2013'} now`
      + (Number.isFinite(avg) && avg > FQ_BOT ? ` \u00b7 ${db(avg)} on average` : '');
  }

  function drawFreq() {
    const cv = ui.freqCv;
    if (!cv || !freqOpen) return;
    const [w, hh] = canvasSize(cv);
    if (!w || !hh) return;
    const g = cv.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    if (!freqColor) {
      const cs = getComputedStyle(root);
      freqColor = cs.getPropertyValue('--lp-sung').trim() || '#fff';
    }
    const padB = 16 * dpr;
    const ph = hh - padB;
    const X = (k) => k / (FQ - 1) * w;
    const Y = (db) => clamp((FQ_TOP - db) / (FQ_TOP - FQ_BOT), 0, 1) * ph;
    g.clearRect(0, 0, w, hh);
    // The S and T zone, barely there.
    const kOf = (hz) => 12 * Math.log2(hz / 20);
    g.fillStyle = 'rgba(255,140,110,.05)';
    g.fillRect(X(kOf(5000)), 0, X(kOf(10000)) - X(kOf(5000)), ph);
    // Grid.
    g.font = `${10 * dpr}px system-ui, sans-serif`;
    g.textBaseline = 'alphabetic';
    for (const hz of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const x = Math.round(X(kOf(hz))) + 0.5;
      g.fillStyle = /^(100|1000|10000)$/.test(String(hz)) ? 'rgba(255,255,255,.10)' : 'rgba(255,255,255,.05)';
      g.fillRect(x, 0, dpr, ph);
      g.fillStyle = 'rgba(255,255,255,.38)';
      const t = hz < 1000 ? String(hz) : `${hz / 1000}k`;
      g.fillText(t, x - g.measureText(t).width / 2, hh - 3 * dpr);
    }
    for (let db = -24; db > FQ_BOT; db -= 24) {
      g.fillStyle = 'rgba(255,255,255,.05)';
      g.fillRect(0, Math.round(Y(db)), w, dpr);
    }
    const path = (arr, close) => {
      g.beginPath();
      if (close) g.moveTo(0, ph);
      for (let k = 0; k < FQ; k++) { const x = X(k); const y = Y(arr[k]); if (k || close) g.lineTo(x, y); else g.moveTo(x, y); }
      if (close) { g.lineTo(w, ph); g.closePath(); }
    };
    // The song's average: a soft shape behind.
    if (fq.avgN) {
      const avg = Array.from(fq.avgP, (p) => 10 * Math.log10(p + 1e-14));
      g.globalAlpha = 0.12; g.fillStyle = freqColor; path(avg, true); g.fill();
      g.globalAlpha = 0.35; g.strokeStyle = freqColor; g.lineWidth = dpr; path(avg, false); g.stroke();
    }
    // Now: a line with a fade under it.
    const grad = g.createLinearGradient(0, 0, 0, ph);
    grad.addColorStop(0, freqColor); grad.addColorStop(1, 'transparent');
    g.globalAlpha = 0.22; g.fillStyle = grad; path(fq.live, true); g.fill();
    g.globalAlpha = 0.95; g.strokeStyle = freqColor; g.lineWidth = 1.5 * dpr; g.lineJoin = 'round'; path(fq.live, false); g.stroke();
    // Peaks held for a moment.
    g.globalAlpha = 0.45; g.lineWidth = dpr; g.setLineDash([2 * dpr, 3 * dpr]); path(fq.peak, false); g.stroke(); g.setLineDash([]);
    g.globalAlpha = 1;
    // Spots, and the frequency under the pointer.
    const mark = (k, colour, a) => {
      const x = Math.round(X(k)) + 0.5;
      g.globalAlpha = a; g.fillStyle = colour; g.fillRect(x - dpr / 2, 0, dpr, ph);
      g.globalAlpha = 1; g.beginPath(); g.arc(x, Y(Math.max(fq.live[k], fq.peak[k])), 3 * dpr, 0, Math.PI * 2); g.fill();
    };
    for (const k of fq.spots) mark(k, '#ff8a6b', 0.35);
    if (freqHover >= 0) mark(freqHover, '#fff', 0.5);
  }

  // ---- Sound visualizer --------------------------------------------------------
  // The helper listens to what Windows plays only while the view is on screen, the song plays, motion is on and
  // the setting asks for it (kopuz.audio.listen); the levels come as events, about 30 a second, and each one is
  // drawn at once: no frame loop of our own. Bars: a canvas along the bottom. Pulse: one number on the moving
  // colours and on the current line, which the glow and the spots use.

  let vizOn = false;
  let vizSub = null;
  let vizColor = '';
  let vizBeatEl = null;
  const vizMode = () => String(kopuz.settings.get('visualizer') || 'off');
  // Covered by other windows (KYopuz marks the page ky-behind): nobody sees the bars, so nothing is listened to.
  const coveredNow = () => document.documentElement.classList.contains('ky-behind');
  const vizWanted = () => vizMode() !== 'off' && open && !!root && !root.hidden && LP.clock.playing && !document.hidden
    && !coveredNow() && motionMode() !== 'off' && !!kopuz.audio;

  function syncViz() {
    const want = vizWanted();
    const fq = freqWanted();
    root && root.classList.toggle('lp-vizbars', want && /bars|both/.test(vizMode()));
    if (want) vizColor = '';   // the colour is read again: the setting may have changed it
    if (fq) freqColor = '';
    if (ui.freq) paintFreqState();
    if (want === vizOn && fq === freqOn) return;
    const wasViz = vizOn;
    vizOn = want;
    freqOn = fq;
    if ((want || fq) && !vizSub) vizSub = kopuz.audio.onLevels(onLevels);
    kopuz.audio && kopuz.audio.listen(want || fq, { detail: fq }).catch((e) => warnOnce('audio', e));
    if (!want && wasViz) drawLevels({ b: [], low: 0 });
  }

  function onLevels(lv) {
    if (vizOn) drawLevels(lv);
    if (freqOn && lv && Array.isArray(lv.f)) freqLook(lv.f);
  }

  function drawLevels(lv) {
    if (!root || !ui.viz) return;
    const mode = vizMode();
    const bands = Array.isArray(lv && lv.b) ? lv.b : [];
    const beat = vizOn && /pulse|both/.test(mode) ? Math.round(clamp(Number(lv && lv.low) || 0, 0, 1) * 20) / 20 : 0;
    // The pulse: on the spots and on the line being sung only, so nothing else is styled again.
    const cur = vs && !vs.plain && vs.items && vs.items[vs.active];
    const el = cur && cur.kind === 'line' ? cur.el : null;
    if (vizBeatEl && vizBeatEl !== el) vizBeatEl.style.removeProperty('--lp-beat');
    vizBeatEl = beat ? el : null;
    if (el && beat) el.style.setProperty('--lp-beat', String(beat));
    if (ui.wash) { if (beat) ui.wash.style.setProperty('--lp-beat', String(beat)); else ui.wash.style.removeProperty('--lp-beat'); }
    const cv = ui.viz;
    if (!vizOn || !/bars|both/.test(mode)) { if (cv.width) { cv.width = 0; cv.height = 0; } return; }
    const [w, hh] = canvasSize(cv);
    if (!w || !hh) return;
    const g = cv.getContext('2d');
    g.clearRect(0, 0, w, hh);
    if (!bands.length) return;
    if (!vizColor) {
      const cs = getComputedStyle(root);
      vizColor = cs.getPropertyValue('--lp-sung').trim() || cs.color || '#fff';
    }
    // The bands mirrored from the middle out: the lows in the centre, under the words.
    const n = bands.length * 2;
    const gap = Math.max(2, Math.round(w / n * 0.28));
    const bw = (w - gap * (n - 1)) / n;
    g.fillStyle = vizColor;
    for (let i = 0; i < n; i++) {
      const k = i < n / 2 ? n / 2 - 1 - i : i - n / 2;
      const v = clamp(Number(bands[k]) || 0, 0, 1);
      const bh = Math.max(bw * 0.6, v * hh);
      const x = i * (bw + gap);
      g.globalAlpha = 0.25 + 0.55 * v;
      g.beginPath();
      if (g.roundRect) g.roundRect(x, hh - bh, bw, bh, Math.min(bw / 2, 6 * dpr)); else g.rect(x, hh - bh, bw, bh);
      g.fill();
    }
    g.globalAlpha = 1;
  }

  // ---- 13. Wiring -------------------------------------------------------------

  // The database limit seen on the last settings change: a new limit trims the database at once.
  let seenSaveLimitMB = Math.min(1024, Math.max(16, Number(kopuz.settings.get('saveLimitMB')) || 256));

  /**
   * Apply a settings change, whether it came from our own window or from outside: run the
   * migrations, restyle the view, refresh the player-bar strip and any open window.
   */
  function afterSettings() {
    migrateSettings();
    if (setState.batch) return;   // a bulk edit (Reset all, Import) applies once at the end
    const limitMB = Math.min(1024, Math.max(16, Number(kopuz.settings.get('saveLimitMB')) || 256));
    if (limitMB !== seenSaveLimitMB) {
      seenSaveLimitMB = limitMB;
      trimDb().catch((e) => warnOnce('trim', e));
    }
    const wasOpen = open;
    applyMode();                  // panelMode may have changed: show, hide or re-place the view
    if (wasOpen && open) themeOnRoot();
    loadCoverTint(track);
    applyLook();
    paintShouts();
    syncViz();
    syncRailButtons();
    if (railState.pop) refreshPop(railState.pop);
    if (ui.srcPop && !ui.srcPop.hidden) fillSrcPop();
    stripSync();
    if (wasOpen && open) loadCurrent();
    refreshSettings();
  }

  kopuz.onDispose(LP.onTrack((tr) => {
    if (editingNow()) closeEditor(true);   // a track change leaves the editor and saves first
    track = tr;
    loadCoverTint(tr);
    freqReset();
    if (open) loadCurrent();
    if (stripDispose) stripLoad();
    preloadNextTrack();
  }));
  // The tracks row loads after the track: apply its background and offset when it arrives.
  kopuz.onDispose(LP.onTrackState(({ key, row }) => {
    if (!track || track.key !== key) return;
    railRow = row || {};
    railRowKey = key;
    if (open) {
      showOffset();
      applyLook();
      if (vs && vs.key === key) paintShouts();
      if (railState.pop === 'track') refreshPop('track');
    }
  }));
  // A re-check replaced the saved lyrics in place: refresh softly, with no flash or jump.
  kopuz.onDispose(LP.onLyrics((tr) => {
    if (open && track && tr && track.key === tr.key) loadCurrent(true);
    if (stripDispose) stripLoad();
  }));
  kopuz.onDispose(LP.clock.onChange(onClock));
  kopuz.onDispose(LP.clock.onChange(() => syncViz()));
  kopuz.dom.on(document, 'visibilitychange', () => syncViz());
  {
    // ky-behind comes and goes on the page's root: listening follows it.
    let covered = false;
    const mo = new MutationObserver(() => { const c = coveredNow(); if (c !== covered) { covered = c; syncViz(); } });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    kopuz.onDispose(() => mo.disconnect());
  }
  kopuz.onDispose(LP.clock.onChange(stripText));
  kopuz.settings.onChange(afterSettings);
  still.addEventListener('change', applyLook);
  kopuz.onDispose(() => still.removeEventListener('change', applyLook));
  // Kopuz builds and destroys its lyrics wrappers as its tabs open and close. Watch #app-root and
  // re-attach the view to whichever wrapper exists, at most once per frame.
  kopuz.ui.observe(kopuz.selectors.app, (app) => {
    const mo = new MutationObserver(() => scheduleRehome());
    mo.observe(app, { childList: true, subtree: true });
    return () => mo.disconnect();
  });
  // A reload while the view is open: stop the loop and the observer, which the runtime does not track.
  kopuz.onDispose(() => {
    if (ed.dirty) saveNow().catch(() => {});   // flush an unsaved edit; nothing can be awaited here
    open = false;
    if (vizOn && kopuz.audio) kopuz.audio.listen(false).catch(() => {});
    frameGen += 1;
    stopRail();
    stopSrc();
    if (ro) ro.disconnect();
    if (host) host.classList.remove('lp-host', 'lp-host-plus');   // classes on Kopuz's own element
  });
  migrateSettings();   // move aiKey, sources and aiProvider into the new settings before first use
  stripSync();
  rehome();            // Kopuz may already have a lyrics tab open when the plugin loads
  trimDb(); // one cheap check at start: only trims the database when it is over saveLimitMB
}

const LP_CSS = `
.lp-root{--lp-lit:#fff;--lp-acc:color-mix(in srgb,var(--color-indigo-500,#8b8ff5) 55%,var(--text-primary,#fff));--lp-here:left;position:fixed;z-index:60;display:flex;flex-direction:column;overflow:hidden;color:#fff;background:linear-gradient(160deg,#1b1d2a,#09090e);user-select:none}
.lp-root[hidden]{display:none!important}
.lp-rail{position:absolute;z-index:5;right:14px;top:50%;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px;border-radius:14px;background:var(--surface-chrome-raised,rgba(28,29,37,.96));border:1px solid rgba(255,255,255,.08);box-shadow:0 14px 40px rgba(0,0,0,.4);opacity:0;visibility:hidden;pointer-events:none;transform:translate(8px,-50%);transition:opacity .24s ease,transform .24s ease,visibility .24s}
.lp-root.lp-rail-on .lp-rail{opacity:1;visibility:visible;pointer-events:auto;transform:translate(0,-50%)}
.lp-root.lp-mo .lp-rail{transition:none}
.lp-src{position:absolute;z-index:4;left:16px;bottom:12px;max-width:calc(100% - 120px);display:flex;gap:14px;font-size:11px;line-height:1.4;color:var(--text-primary,#fff);opacity:0;pointer-events:none;white-space:nowrap;overflow:hidden;transition:opacity .24s ease;border:0;background:none;padding:0;font-family:inherit;text-align:left;cursor:pointer}
.lp-src span{overflow:hidden;text-overflow:ellipsis;min-width:0}
.lp-root.lp-rail-on .lp-src{opacity:.55;pointer-events:auto}
.lp-root.lp-src-on .lp-src{opacity:.55;pointer-events:auto}
.lp-root.lp-rail-on .lp-src:hover,.lp-root.lp-src-on .lp-src:hover,.lp-root .lp-src.lp-srcon{opacity:.85;pointer-events:auto}
.lp-src:focus-visible{outline:2px solid var(--color-indigo-500,#6366f1);outline-offset:3px;opacity:1}
.lp-pop.lp-srcpop{left:16px;right:auto;top:auto;bottom:38px;transform:none;width:320px;max-width:calc(100% - 32px);max-height:min(60vh,420px)}
/* One line per source, so the list leaves the lyrics above it in view. The rows are shared: .lp-pop raises the weight. */
.lp-pop.lp-srcpop .lp-prow{padding:6px 9px}
.lp-pop.lp-srcpop .lp-prow-m{flex-direction:row;align-items:baseline;justify-content:space-between;gap:10px}
.lp-pop.lp-srcpop .lp-prow-t{flex:0 0 auto}
.lp-pop.lp-srcpop .lp-prow-d{min-width:0}
.lp-pop.lp-srcpop .lp-prow[data-src="auto"] .lp-prow-d,.lp-pop.lp-srcpop .lp-prow[data-src="file"] .lp-prow-d{display:none}
.lp-prow-x{flex:0 0 auto;display:flex;align-items:center;height:20px;padding:0 7px;margin-left:2px;border-radius:6px;background:var(--surface-field,rgba(255,255,255,.08));font-size:10px;line-height:1;opacity:.75;cursor:pointer}
.lp-prow-x:hover,.lp-prow-x:focus-visible{opacity:1;background:rgba(255,255,255,.16);outline:none}
.lp-filein{display:none}
.lp-root.lp-mo .lp-src{transition:none}
.lp-root.lp-mo .lp-pill{transition:none}
.lp-root.lp-nosrc .lp-src,.lp-root.lp-editing .lp-src{display:none}
.lp-psrc{font-size:10.5px;line-height:1.45;opacity:.6;padding:2px 2px 6px}
.lp-rb{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;width:66px;padding:7px 3px 6px;border:0;border-radius:10px;background:none;color:var(--text-primary,#fff);font:inherit;font-size:9.5px;line-height:1;cursor:pointer;white-space:nowrap}
.lp-rb:hover,.lp-rb:focus-visible{background:var(--surface-field,rgba(255,255,255,.08));color:var(--text-primary,#fff);outline:none}
.lp-rb.lp-on{background:var(--surface-field,rgba(255,255,255,.12));color:var(--text-primary,#fff)}
.lp-rb:hover .lp-rbic,.lp-rb:hover .lp-rbl,.lp-rb.lp-on .lp-rbic,.lp-rb.lp-on .lp-rbl{opacity:1}
.lp-rbic{position:relative;display:flex;align-items:center;justify-content:center;width:26px;height:24px;opacity:.8}
.lp-rbic i{font-size:14px}
.lp-rb.lp-ai .lp-rbic i{color:var(--lp-acc)}
.lp-rbl{font-size:9.5px;line-height:1.2;letter-spacing:.01em;opacity:.65;max-width:62px;white-space:normal;text-align:center;overflow-wrap:normal}
.lp-rb.lp-working .lp-rbic::after{content:"";position:absolute;inset:-4px;border-radius:50%;border:2px solid transparent;border-top-color:var(--lp-acc);border-right-color:color-mix(in srgb,var(--lp-acc) 35%,transparent);animation:lp-spin .8s linear infinite}
.lp-root.lp-mo .lp-rb.lp-working .lp-rbic::after{animation:none}
.lp-rdiv{width:28px;height:1px;background:rgba(255,255,255,.1);margin:3px 0}
.lp-pill{position:absolute;z-index:6;left:16px;top:14px;display:flex;align-items:center;gap:7px;max-width:min(340px,50%);border:1px solid rgba(255,255,255,.08);border-radius:999px;background:var(--surface-chrome-raised,rgba(24,25,34,.92));color:var(--text-primary,#fff);padding:6px 11px;font:inherit;font-size:11.5px;line-height:1;box-shadow:0 6px 20px rgba(0,0,0,.25);cursor:default;text-align:left;transition:opacity .4s ease}
.lp-pill.lp-faded{opacity:0;pointer-events:none}
.lp-pill[hidden]{display:none!important}
.lp-pill.lp-click{cursor:pointer}
.lp-pill.lp-err{background:rgba(126,38,44,.92);border-color:rgba(255,120,120,.22);color:#ffe8e8}
.lp-pill-t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lp-spin{width:10px;height:10px;border-radius:50%;border:1.5px solid rgba(128,128,128,.3);border-top-color:var(--text-primary,#fff);animation:lp-spin .8s linear infinite;flex:0 0 auto}
.lp-root.lp-mo .lp-spin{animation:none}
.lp-spin[hidden]{display:none!important}
@keyframes lp-spin{to{transform:rotate(360deg)}}
.lp-pop{position:absolute;z-index:7;right:calc(100% + 12px);top:50%;transform:translateY(-50%);display:flex;flex-direction:column;width:320px;max-width:calc(100vw - 120px);max-height:min(70vh,560px);overflow:hidden;background:var(--surface-chrome-raised,#1c1d25);border:1px solid rgba(255,255,255,.08);border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.45);color:var(--text-primary,#fff)}
.lp-pop[hidden]{display:none!important}
.lp-pop-h{display:flex;align-items:center;gap:6px;padding:10px 10px 8px 12px;border-bottom:1px solid rgba(255,255,255,.07)}
.lp-pop-t{flex:1 1 auto;min-width:0;font-size:12px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp-pop-x{display:flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:8px;background:none;color:inherit;font:inherit;font-size:12px;opacity:.7;cursor:pointer;flex:0 0 auto}
.lp-pop-x:hover{background:var(--surface-field,rgba(255,255,255,.08));opacity:1}
.lp-pop-x[hidden]{display:none!important}
.lp-pop-b{padding:8px;overflow-y:auto;overscroll-behavior:contain;min-height:0}
.lp-psec,.lp-plist{display:flex;flex-direction:column;gap:1px}
.lp-prow{width:100%;display:flex;align-items:center;gap:9px;padding:8px 9px;border:0;border-radius:9px;background:none;color:inherit;font:inherit;font-size:12px;text-align:left;cursor:pointer}
.lp-prow:hover:not(.lp-dis){background:var(--surface-field,rgba(255,255,255,.07))}
.lp-prow.lp-on{background:var(--surface-field,rgba(255,255,255,.09))}
.lp-prow.lp-dis{opacity:.45;cursor:default}
.lp-prow-i{display:flex;width:20px;align-items:center;justify-content:center;opacity:.75;flex:0 0 auto}
.lp-prow-i i{font-size:12px}
.lp-prow-m{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
.lp-prow-t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp-prow-d{font-size:10.5px;line-height:1.25;opacity:.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp-prow-c{font-size:11px;opacity:.9;flex:0 0 auto;color:var(--lp-acc)}
.lp-prow-c.lp-chev{opacity:.4;color:inherit}
.lp-pnote{padding:7px 9px 4px;font-size:10.5px;line-height:1.35;opacity:.55}
.lp-pempty{padding:14px 9px;font-size:11.5px;opacity:.55;text-align:center}
.lp-pfield{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 9px;font-size:11.5px;opacity:.9}
.lp-psel{background:var(--surface-field,rgba(255,255,255,.07));border:1px solid rgba(255,255,255,.1);border-radius:8px;color:inherit;font:inherit;font-size:11.5px;padding:5px 7px;max-width:170px}
.lp-pby{padding:6px 9px 9px;font-size:10.5px;opacity:.55}
.lp-preg{margin-top:4px;padding:4px 9px 6px;border-top:1px solid rgba(255,255,255,.07)}
.lp-preg-t{margin:7px 0 6px;font-size:10px;letter-spacing:.06em;text-transform:uppercase;opacity:.45}
.lp-preg-b,.lp-pfoot{display:flex;gap:5px;flex-wrap:wrap}
.lp-pbtn{background:var(--surface-field,rgba(255,255,255,.07));border:1px solid rgba(255,255,255,.1);border-radius:8px;color:inherit;font:inherit;font-size:11.5px;padding:6px 10px;cursor:pointer}
.lp-pbtn:hover{background:rgba(255,255,255,.13)}
.lp-pwide{width:100%;margin-top:8px}
.lp-pstep{min-width:64px}
.lp-poff{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 3px}
.lp-poff-v{min-width:76px;text-align:center;font-size:16px;font-weight:700;font-variant-numeric:tabular-nums}
.lp-pct{padding:4px 9px 8px}
.lp-pct-t{font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp-pct-a{margin-top:2px;font-size:11px;opacity:.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp-pfoot{justify-content:flex-end;margin-top:6px;padding:7px 7px 3px;border-top:1px solid rgba(255,255,255,.07)}
.lp-pib{display:flex;align-items:center;justify-content:center;width:30px;height:28px;padding:0;border:0;border-radius:8px;background:none;color:inherit;opacity:.7;cursor:pointer}
.lp-pib:hover{background:var(--surface-field,rgba(255,255,255,.08));opacity:1}
.lp-ptag{font-size:9.5px;opacity:.55;white-space:nowrap;flex:0 0 auto}
.lp-psearch{display:flex;gap:5px;padding:3px 1px 7px}
.lp-pinput{flex:1 1 auto;min-width:0;background:var(--surface-field,rgba(255,255,255,.07));border:1px solid rgba(255,255,255,.1);border-radius:8px;color:inherit;font:inherit;font-size:11.5px;padding:6px 8px}
.lp-pinput:focus,.lp-psel:focus,.lp-pbtn:focus-visible,.lp-prow:focus-visible,.lp-pib:focus-visible,.lp-pop-x:focus-visible{outline:2px solid var(--color-indigo-500,#6366f1);outline-offset:1px}
.lp-stage{position:relative;z-index:1;flex:1 1 auto;min-height:0;overflow:hidden;-webkit-mask-image:linear-gradient(transparent,#000 14%,#000 86%,transparent);mask-image:linear-gradient(transparent,#000 14%,#000 86%,transparent)}
.lp-stage.lp-open{-webkit-mask-image:none;mask-image:none}
.lp-lines,.lp-plain{font-family:var(--lp-font,inherit)}
.lp-lines{position:absolute;left:0;right:0;top:0;padding:0 max(12px, calc((100% - var(--lp-w,82%)) * .5));will-change:transform;font-size:calc(30px * var(--lp-fs,1));font-weight:var(--lp-ow,600);line-height:1.28;text-align:var(--lp-align,left);text-shadow:0 1px 12px rgba(0,0,0,.6)}
.lp-line{padding:calc(.3em * var(--lp-gap,1)) 0;color:var(--lp-lit);transition:opacity .35s ease,filter .35s ease,color .35s ease,transform .35s ease;cursor:pointer;overflow-wrap:anywhere}
.lp-line.lp-d1{opacity:var(--lp-d1,.37);filter:blur(var(--lp-b1,.6px))}
.lp-line.lp-d2{opacity:var(--lp-d2,.31);filter:blur(var(--lp-b2,1px))}
.lp-line.lp-far{opacity:var(--lp-far,.25);filter:blur(var(--lp-bf,1.4px))}
.lp-root.lp-noblur .lp-line{filter:none}
/* While you scroll through the lyrics yourself every line is readable, whatever the settings. */
.lp-root.lp-browse .lp-line:not(.lp-on){opacity:max(var(--lp-far,.25),.45);filter:none}
.lp-root.lp-ptr:not(.lp-drag) .lp-line:not(.lp-on):not(.lp-pl):hover{opacity:max(var(--lp-d1,.37),.8);filter:none;transition-duration:.12s}
.lp-line:not(.lp-on):not(.lp-pl):active{scale:.985}
.lp-root.lp-drag,.lp-root.lp-drag .lp-line{cursor:grabbing}
/* Where the view is in the song (i) and where the song is (b), only while scrolling. */
.lp-bar{position:absolute;z-index:3;right:5px;top:16%;bottom:16%;width:3px;border-radius:2px;background:color-mix(in srgb,var(--lp-lit) 12%,transparent);opacity:0;pointer-events:none;transition:opacity .3s ease}
.lp-root.lp-browse .lp-bar{opacity:1;transition-duration:.12s}
.lp-bar i{position:absolute;left:0;top:0;width:3px;border-radius:2px;background:color-mix(in srgb,var(--lp-lit) 60%,transparent)}
.lp-bar b{position:absolute;left:-1px;top:-2px;width:5px;height:5px;border-radius:50%;background:var(--lp-acc)}
/* The way back: the words being sung now, at the side they went off to. */
.lp-tonow{position:absolute;z-index:5;left:50%;bottom:22px;display:flex;align-items:center;gap:8px;max-width:min(420px,calc(100% - 96px));height:30px;padding:0 14px 0 11px;border:1px solid color-mix(in srgb,var(--text-primary,#fff) 10%,transparent);border-radius:15px;background:color-mix(in srgb,var(--surface-chrome-raised,#1c1d25) 90%,transparent);color:var(--text-primary,#fff);font:inherit;font-size:12.5px;font-weight:500;line-height:1;cursor:pointer;opacity:0;visibility:hidden;transform:translate(-50%,8px);transition:opacity .2s ease,transform .2s ease,visibility .2s}
.lp-tonow[data-side="up"]{top:22px;bottom:auto;transform:translate(-50%,-8px)}
.lp-root.lp-away .lp-tonow{opacity:1;visibility:visible;transform:translate(-50%,0)}
.lp-tonow:hover{background:color-mix(in srgb,var(--text-primary,#fff) 12%,var(--surface-chrome-raised,#1c1d25))}
.lp-tonow:focus-visible{outline:2px solid var(--lp-acc);outline-offset:2px}
.lp-tonow i{flex:0 0 auto;font-size:11px;color:var(--lp-acc)}
.lp-tonow span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.5}
.lp-root.lp-mo .lp-tonow,.lp-root.lp-mo .lp-bar{transition:none}
.lp-root.lp-editing .lp-tonow,.lp-root.lp-editing .lp-bar{display:none}
.lp-line.lp-hid,.lp-gap.lp-hid{opacity:0!important;pointer-events:none}
.lp-line.lp-gone,.lp-gap.lp-gone{visibility:hidden}
.lp-root.lp-scaled .lp-line{width:var(--lp-lw,100%);margin-left:calc((100% - var(--lp-lw,100%)) * var(--lp-lead,0));transform-origin:var(--lp-align,left) center}
.lp-root.lp-scaled .lp-line.lp-duet{margin-left:calc((100% - var(--lp-lw,100%)) * var(--lp-lead-x,0));transform-origin:var(--lp-duet,right) center}
.lp-root.lp-scaled .lp-line.lp-on{transform:scale(var(--lp-as,1));margin-top:var(--lp-pad,0);margin-bottom:var(--lp-pad,0)}
.lp-line.lp-duet{text-align:var(--lp-duet,right)}
.lp-bgl{font-size:.52em;opacity:.7;margin-top:.1em;font-weight:600}
.lp-xl{font-size:var(--lp-tscale,.7em);font-weight:500;color:color-mix(in srgb,var(--lp-lit) calc(var(--lp-top,.8)*100%),transparent);margin-top:.12em;line-height:1.3}
.lp-xl.lp-ph{font-size:var(--lp-pscale,.7em);font-style:italic;color:color-mix(in srgb,var(--lp-lit) calc(var(--lp-pop,.68)*100%),transparent)}
.lp-xl[hidden]{display:none}
.lp-wd{white-space:nowrap}
.lp-u{position:relative;display:inline-block;white-space:pre}
/* The letters of the current line (buildCells). ::before is the letter, dim or lit. While it is being lit,
   b is a window with a soft edge that slides in, and the lit letter b>b slides back by as much; u is the glow. */
.lp-line.lp-kar .lp-u{color:transparent}
.lp-line.lp-kar .lp-u.lp-sung{color:var(--lp-sung,inherit)}
.lp-c{position:absolute;display:none;box-sizing:border-box;top:calc(var(--lp-row,0)*1lh - .2em);height:calc(1lh + .4em);margin-left:-.16em;padding:.2em .16em;font-style:inherit;white-space:pre;direction:ltr;text-shadow:none;pointer-events:none;user-select:none;transform-origin:50% 76%}
.lp-c.lp-rtl{direction:rtl}
.lp-c::before,.lp-c>b>b::before,.lp-c>u::before{content:attr(data-t);color:var(--lp-lit)}
.lp-c:not(.lp-lit)::before{color:color-mix(in srgb,var(--lp-lit) calc(var(--lp-rest,.37)*100%),transparent)}
/* Joined letters overlap: dimmed one by one, the joints would show as bright spots. */
.lp-c.lp-join:not(.lp-lit)::before{color:var(--lp-lit);filter:opacity(calc(var(--lp-rest,.37)*100%))}
.lp-c b,.lp-c>u{position:absolute;inset:0;font-weight:inherit;text-align:left;text-decoration:none}
.lp-c>b{display:none;visibility:hidden;right:-.7em;mask-image:linear-gradient(90deg,#000 calc(100% - .7em),transparent);will-change:transform}
.lp-c>b>b{padding:.2em .16em;will-change:transform}
.lp-c.lp-rtl>b{left:-.7em;right:0;mask-image:linear-gradient(270deg,#000 calc(100% - .7em),transparent)}
.lp-c.lp-rtl>b>b{padding-left:.86em}
.lp-u.lp-mv>.lp-c>b{display:block}
.lp-c.lp-now>b{visibility:visible}
.lp-c>u{padding:inherit}
.lp-c>u::before{color:transparent;text-shadow:0 0 .32em color-mix(in srgb,var(--lp-sung,var(--lp-lit)) 75%,transparent)}
.lp-c>u.lp-neon::before{text-shadow:0 0 .08em var(--lp-neon,#8b8ff5),0 0 .35em var(--lp-neon,#8b8ff5),0 0 .8em color-mix(in srgb,var(--lp-neon,#8b8ff5) 70%,transparent)}
/* The colour of what is sung, and its glow (Appearance > Colour). */
.lp-c.lp-lit::before,.lp-c>b>b::before{color:var(--lp-sung,var(--lp-lit))}
.lp-line.lp-on:not(.lp-kar):not(.lp-pl){color:var(--lp-sung,var(--lp-lit))}
.lp-line:not(.lp-kar) .lp-u{transition:color .5s ease}
.lp-line{position:relative}
.lp-line.lp-shout{text-transform:uppercase;font-weight:900;letter-spacing:.012em}
.lp-line.lp-shout .lp-xl{text-transform:none;font-weight:var(--lp-ow,600);letter-spacing:0}
.lp-c>u.lp-hot::before{text-shadow:0 0 .06em #ffd9b0,0 0 .26em #ff5a2c,0 0 .7em color-mix(in srgb,#ff2a12 75%,transparent)}
.lp-root:not(.lp-mo) .lp-line.lp-on.lp-shout{animation:lp-slam .5s cubic-bezier(.2,.9,.25,1)}
@keyframes lp-slam{0%{scale:1.22;rotate:-.8deg}30%{scale:.975;rotate:.5deg}55%{scale:1.02;rotate:-.2deg}100%{scale:1;rotate:0deg}}
.lp-root.lp-loud:not(.lp-browse) .lp-line:not(.lp-on):not(:hover){opacity:calc(var(--lp-d1,.37)*.45)}
.lp-shb{position:absolute;top:50%;inset-inline-end:0;width:34px;height:34px;margin-top:-17px;border:0;border-radius:50%;background:color-mix(in srgb,var(--lp-lit) 12%,transparent);color:var(--lp-lit);font-size:14px;letter-spacing:0;opacity:0;pointer-events:none;cursor:pointer;transition:opacity .15s ease,background .15s ease}
.lp-line.lp-duet>.lp-shb{inset-inline-end:auto;inset-inline-start:0}
.lp-root.lp-ptr:not(.lp-drag) .lp-line:hover>.lp-shb,.lp-shb:hover{opacity:.75;pointer-events:auto}
.lp-shb:hover{opacity:1!important;background:color-mix(in srgb,var(--lp-lit) 22%,transparent)}
.lp-shb[aria-pressed=true]{color:#ff7a4a}
.lp-glow .lp-c.lp-lit::before,.lp-glow .lp-c>b>b::before,.lp-glow .lp-line.lp-on:not(.lp-kar):not(.lp-pl),.lp-glow .lp-line.lp-kar .lp-u.lp-sung{text-shadow:0 0 calc(.5em * (var(--lp-gk,0) + .7 * var(--lp-beat,0))) color-mix(in srgb,var(--lp-sung,var(--lp-lit)) calc(min(1, var(--lp-gk,0) + .5 * var(--lp-beat,0)) * 90%),transparent)}
.lp-line.lp-kar .lp-c{display:block}
.lp-u.lp-fly>.lp-c,.lp-line.lp-out .lp-sung{will-change:transform}
.lp-u.lp-mv>.lp-c>u{will-change:opacity}
.lp-line.lp-on.lp-kar{transition:filter .35s ease,transform .35s ease}
.lp-line.lp-on.lp-kar>.lp-xl,.lp-line.lp-on.lp-kar>.lp-bgl{animation:lp-in .35s ease}
@keyframes lp-in{from{opacity:var(--lp-from,1)}}
.lp-line.lp-on{will-change:transform}
.lp-gap{height:1.4em;display:flex;justify-content:var(--lp-just,flex-start);align-items:center;gap:.45em;opacity:var(--lp-far,.25);transition:opacity .4s ease}
.lp-root.lp-nogap .lp-gap{height:0;overflow:hidden;opacity:0}
.lp-line.lp-void{display:none}
/* Moving colours from the cover (Background): three soft spots that drift. Only transforms move, so the
   compositor does it without drawing anything again; with Motion off they stand still. */
@property --lp-w1{syntax:'<color>';inherits:true;initial-value:transparent}
@property --lp-w2{syntax:'<color>';inherits:true;initial-value:transparent}
@property --lp-w3{syntax:'<color>';inherits:true;initial-value:transparent}
.lp-wash{position:absolute;inset:0;z-index:0;overflow:hidden;pointer-events:none;display:none}
.lp-root.lp-washon .lp-wash{display:block;transition:--lp-w1 1.6s ease,--lp-w2 1.6s ease,--lp-w3 1.6s ease}
.lp-wash i{position:absolute;width:75%;height:85%;border-radius:50%;background:radial-gradient(closest-side,color-mix(in srgb,var(--lp-wc) 70%,transparent),transparent);opacity:.75;will-change:transform;animation:lp-drift 40s ease-in-out infinite alternate}
.lp-wash i:nth-child(1){--lp-wc:var(--lp-w1);left:-15%;top:-20%}
.lp-wash i:nth-child(2){--lp-wc:var(--lp-w2);right:-20%;top:15%;animation-duration:48s;animation-delay:-14s}
.lp-wash i:nth-child(3){--lp-wc:var(--lp-w3);left:10%;bottom:-35%;animation-duration:56s;animation-delay:-27s}
@keyframes lp-drift{0%{transform:translate(0,0) scale(1)}50%{transform:translate(14%,9%) scale(1.18)}100%{transform:translate(-9%,13%) scale(.94)}}
.lp-root.lp-mo .lp-wash i{animation:none}
.lp-wash{scale:calc(1 + .16 * var(--lp-beat,0));transition:scale .12s ease-out}
.lp-viz{position:absolute;left:0;right:0;bottom:0;z-index:0;width:100%;height:16%;max-height:120px;pointer-events:none;display:none;-webkit-mask-image:linear-gradient(90deg,transparent,#000 18%,#000 82%,transparent);mask-image:linear-gradient(90deg,transparent,#000 18%,#000 82%,transparent)}
.lp-root.lp-vizbars .lp-viz{display:block}
.ky-behind .lp-wash i{animation-play-state:paused}
.lp-fq{position:absolute;left:max(16px,calc((100% - var(--lp-w,82%)) * .5));right:max(56px,calc((100% - var(--lp-w,82%)) * .5));bottom:18px;z-index:6;height:min(190px,34%);min-height:130px;display:flex;flex-direction:column;gap:6px;padding:10px 12px 8px;border-radius:14px;background:rgba(12,12,16,.62);border:1px solid rgba(255,255,255,.08);box-shadow:0 12px 40px rgba(0,0,0,.35);-webkit-backdrop-filter:blur(18px) saturate(1.2);backdrop-filter:blur(18px) saturate(1.2);color:#fff;font-family:system-ui,sans-serif;animation:lp-fq-in .22s ease-out}
.lp-fq[hidden]{display:none}
@keyframes lp-fq-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.lp-root.lp-mo .lp-fq{animation:none}
.lp-fq-top{display:flex;align-items:center;gap:8px;min-height:24px;font-size:12px}
.lp-fq-t{font-weight:700;letter-spacing:.02em;opacity:.75}
.lp-fq-hot{display:flex;gap:6px;min-width:0;overflow:hidden}
.lp-fq-chip{position:relative;display:inline-flex;align-items:baseline;gap:5px;padding:3px 9px 4px;border-radius:999px;background:rgba(255,138,107,.14);color:#ffb59f;white-space:nowrap;overflow:hidden;cursor:default}
.lp-fq-chip b{font-weight:700;color:#ffd2c4}
.lp-fq-chip span{opacity:.8}
.lp-fq-chip i{position:absolute;left:0;bottom:0;height:2px;width:calc(var(--k,1) * 100%);background:#ff8a6b;border-radius:2px}
.lp-fq-calm{opacity:.5}
.lp-fq-sp{flex:1 1 auto}
.lp-fq-read{opacity:.7;font-variant-numeric:tabular-nums;white-space:nowrap}
.lp-fq-b{width:24px;height:24px;border:0;border-radius:7px;background:transparent;color:inherit;opacity:.55;cursor:pointer;display:grid;place-items:center;font-size:11px}
.lp-fq-b:hover,.lp-fq-b:focus-visible{opacity:1;background:rgba(255,255,255,.1)}
.lp-fq-b.lp-on{opacity:1;color:#ffb59f}
.lp-fq-cv{flex:1 1 auto;min-height:0;width:100%;cursor:crosshair}
.lp-fq-note{position:absolute;inset:34px 0 0;display:grid;place-items:center;font-size:13px;opacity:.6;pointer-events:none}
.lp-fq-note[hidden]{display:none}
.lp-root.lp-nogap .lp-line.lp-void{display:block}
.lp-gap i{display:block;width:.42em;height:.42em;border-radius:50%;background:color-mix(in srgb,var(--lp-lit) calc(38% + 62% * var(--lp-f,1)),transparent)}
.lp-gap.lp-on{transform:scale(calc(1 + .22 * clamp(0, calc(var(--lp-gp,0) * 14 - 13), 1)));transform-origin:var(--lp-align,left) center}
.lp-gap.lp-on i:nth-child(1){--lp-f:clamp(0, calc(var(--lp-gp,0) * 3), 1)}
.lp-gap.lp-on i:nth-child(2){--lp-f:clamp(0, calc(var(--lp-gp,0) * 3 - 1), 1)}
.lp-gap.lp-on i:nth-child(3){--lp-f:clamp(0, calc(var(--lp-gp,0) * 3 - 2), 1)}
.lp-gap.lp-on{opacity:1}
.lp-gap.lp-on i{animation:lp-breathe 2.6s ease-in-out infinite}
.lp-gap.lp-on i:nth-child(2){animation-delay:.2s}
.lp-gap.lp-on i:nth-child(3){animation-delay:.4s}
@keyframes lp-breathe{0%,100%{transform:scale(.75);opacity:.7}50%{transform:scale(1.12);opacity:1}}
.lp-stage.lp-flat{-webkit-mask-image:linear-gradient(#000 86%,transparent);mask-image:linear-gradient(#000 86%,transparent)}
.lp-plain{position:absolute;inset:0;overflow-y:auto;overscroll-behavior:contain;padding:40px max(12px, calc((100% - var(--lp-w,82%)) * .5));text-align:var(--lp-align,left);font-size:calc(20px * var(--lp-fs,1));font-weight:600;line-height:1.5}
.lp-pl{padding:.25em 0;color:color-mix(in srgb,var(--lp-lit) 85%,transparent);cursor:auto}
.lp-pl.lp-blank{height:1em}
.lp-root.lp-mo .lp-line,.lp-root.lp-mo .lp-gap{transition:none!important}
.lp-root.lp-mo:not(.lp-blurset) .lp-line.lp-d1,.lp-root.lp-mo:not(.lp-blurset) .lp-line.lp-d2,.lp-root.lp-mo:not(.lp-blurset) .lp-line.lp-far{filter:none}
.lp-root.lp-mo .lp-line>*{animation:none!important}
.lp-root.lp-mo .lp-gap.lp-on i{animation:none}
.lp-strip{font-size:11px;line-height:14px;color:rgba(255,255,255,.62);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.lp-strip-row{flex:1 1 auto;min-width:0}
.lp-strip:empty{display:none}
.lp-set{--lp-t:var(--text-primary,#fff);--lp-t2:color-mix(in srgb,var(--lp-t) 66%,transparent);--lp-t3:color-mix(in srgb,var(--lp-t) 45%,transparent);--lp-fill:color-mix(in srgb,var(--lp-t) 5%,transparent);--lp-fill2:color-mix(in srgb,var(--lp-t) 9%,transparent);--lp-line:color-mix(in srgb,var(--lp-t) 7%,transparent);--lp-acc:color-mix(in srgb,var(--color-indigo-500,#6366f1) 60%,var(--text-primary,#fff));position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;color:var(--lp-t);font:inherit;font-size:12.5px}
.lp-set[hidden]{display:none!important}
.lp-set [hidden]{display:none!important}
.lp-set button,.lp-set input,.lp-set select,.lp-set textarea{font:inherit;color:inherit}
.lp-set-back{position:absolute;inset:0;background:rgba(0,0,0,.58)}
.lp-set-win{position:relative;display:flex;flex-direction:row;width:min(980px,calc(100vw - 48px));height:min(760px,calc(100vh - 48px));box-sizing:border-box;background:var(--surface-chrome,#15161c);border:1px solid color-mix(in srgb,var(--text-primary,#fff) 8%,transparent);border-radius:14px;box-shadow:0 30px 90px rgba(0,0,0,.55);overflow:hidden;font-size:12.5px;container-type:inline-size}
@keyframes lp-set-open{from{opacity:0;transform:scale(.98)}to{opacity:1;transform:scale(1)}}
.lp-set-in .lp-set-win{animation:lp-set-open 140ms ease-out}
.lp-set :focus-visible{outline:2px solid var(--lp-acc);outline-offset:2px}
/* Left column: brand, a plain search box, the pages and two quiet foot lines. */
.lp-set-navwrap{width:216px;flex:0 0 auto;display:flex;flex-direction:column;min-height:0;background:var(--lp-fill)}
.lp-set-navtop{display:flex;flex-direction:column;gap:10px;padding:18px 16px 10px}
.lp-set-brand{font-size:15px;font-weight:650;line-height:1.2;color:var(--lp-t)}
.lp-set-sbox{position:relative;display:flex;align-items:center;width:100%}
.lp-set-sbox>.fa-solid{position:absolute;left:9px;top:50%;transform:translateY(-50%);font-size:11.5px;color:var(--lp-t3);pointer-events:none}
.lp-set-search{width:100%;height:32px;box-sizing:border-box;padding:0 8px 0 28px;background:var(--lp-fill2);border:1px solid transparent;border-radius:8px;color:var(--lp-t);font-size:12.5px;outline:none}
.lp-set-search::placeholder{color:var(--lp-t3)}
.lp-set-search::-webkit-search-decoration,.lp-set-search::-webkit-search-cancel-button{-webkit-appearance:none;appearance:none}
.lp-set-search:focus-visible{border-color:var(--lp-acc);outline:none}
.lp-set-nav{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:10px;padding:2px 12px 10px;scrollbar-width:thin;scrollbar-color:var(--lp-fill2) transparent}
.lp-set-grp{display:flex;flex-direction:column;gap:2px}
.lp-set-navb{position:relative;display:flex;align-items:center;gap:10px;width:100%;height:34px;box-sizing:border-box;padding:0 10px;background:none;border:0;border-radius:8px;color:var(--lp-t2);font-size:12.5px;font-weight:400;text-align:left;cursor:pointer}
.lp-set-navb:hover{background:var(--lp-fill2);color:var(--lp-t)}
.lp-set-navb.lp-on{background:var(--lp-fill2);color:var(--lp-t);font-weight:600}
.lp-set-navb.lp-on::before{content:"";position:absolute;left:0;top:50%;width:3px;height:16px;margin-top:-8px;border-radius:2px;background:var(--lp-acc)}
.lp-set-navi{flex:0 0 16px;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;font-size:12.5px;line-height:1;color:var(--lp-t2)}
.lp-set-navb.lp-on .lp-set-navi{color:var(--lp-t)}
.lp-set-navl{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp-set-count{flex:0 0 auto;font-size:11.5px;color:var(--lp-t3);font-variant-numeric:tabular-nums}
.lp-set-foot{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 16px 14px}
.lp-set-changed{display:inline-flex;align-items:center;gap:5px;margin-left:-4px;padding:4px 4px;background:none;border:0;border-radius:6px;color:var(--lp-t2);font-size:11.5px;cursor:pointer}
.lp-set-changed:hover{color:var(--lp-t)}
.lp-set-changed.lp-on{color:var(--lp-acc)}
.lp-set-chc{color:var(--lp-t3);font-variant-numeric:tabular-nums}
.lp-set-chc:empty{display:none}
.lp-set-ver{font-size:11.5px;color:var(--lp-t3)}
/* Small windows keep the page icons only. */
@container (max-width:719.5px){
.lp-set-navwrap{width:56px}
.lp-set-navtop{padding:14px 8px 8px;align-items:center}
.lp-set-brand,.lp-set-sbox,.lp-set-navl,.lp-set-count,.lp-set-foot{display:none}
.lp-set-nav{padding:2px 8px 10px;align-items:center}
.lp-set-grp{align-items:center}
.lp-set-navb{width:40px;padding:0;justify-content:center}
}
/* Right column: a fixed head, then the only scrolling part. */
.lp-set-pane{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column}
.lp-set-hd{flex:0 0 auto;display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:22px 24px 14px}
.lp-set-hdtext{min-width:0}
.lp-set-title{margin:0;font-size:20px;font-weight:650;line-height:1.25;color:var(--lp-t)}
.lp-set-intro{margin:5px 0 0;font-size:12.5px;line-height:1.45;color:var(--lp-t2);max-width:70ch}
.lp-set-x{flex:0 0 auto;width:32px;height:32px;box-sizing:border-box;padding:0;display:inline-flex;align-items:center;justify-content:center;background:var(--lp-fill);border:0;border-radius:50%;color:var(--lp-t2);font-size:12.5px;line-height:1;cursor:pointer}
.lp-set-x:hover{background:var(--lp-fill2);color:var(--lp-t)}
.lp-set-pinned{flex:0 0 auto;padding:0 24px 4px}
.lp-set-main{flex:1 1 auto;min-width:0;min-height:0;overflow-y:auto;padding:4px 24px 28px;overscroll-behavior:contain}
.lp-set-main::-webkit-scrollbar{width:8px}
.lp-set-main::-webkit-scrollbar-thumb{background:var(--lp-fill2);border-radius:4px}
.lp-set-main::-webkit-scrollbar-track{background:transparent}
.lp-set-cards{display:flex;flex-direction:column;gap:0;min-width:0}
/* A section is a quiet title over one rounded group of rows. */
.lp-set-card{background:none;border:0;border-radius:0;overflow:visible;min-width:0}
.lp-set-ct{margin:20px 2px 8px;padding:0;font-size:12.5px;font-weight:600;color:var(--lp-t2);text-transform:none;letter-spacing:0}
.lp-set-cards>.lp-set-card:first-child>.lp-set-ct{margin-top:10px}
.lp-set-rows{position:relative;background:var(--lp-fill);border-radius:12px;overflow:hidden}
.lp-set-rows>*+*{position:relative}
.lp-set-rows>*+*::before{content:"";position:absolute;left:16px;right:16px;top:0;height:1px;background:var(--lp-line);pointer-events:none}
.lp-set-row{display:flex;align-items:center;gap:16px;min-height:48px;box-sizing:border-box;padding:10px 16px}
.lp-set-rmain{flex:1 1 auto;min-width:0}
.lp-set-rt{display:flex;align-items:center;gap:6px;min-width:0}
.lp-set-rlbl{font-size:13.5px;font-weight:500;line-height:1.3;color:var(--lp-t)}
.lp-set-rd{margin-top:2px;font-size:12.5px;line-height:1.4;color:var(--lp-t2);max-width:56ch}
.lp-set-rc{flex:0 0 auto;display:flex;align-items:center;gap:10px}
.lp-set-rc:empty{display:none}
.lp-set-reset{display:inline-flex;align-items:center;justify-content:center;padding:3px 4px;background:none;border:0;border-radius:5px;color:var(--lp-t3);font-size:11.5px;line-height:1;cursor:pointer}
.lp-set-reset:hover{color:var(--lp-acc)}
@keyframes lp-set-flash{0%{background:color-mix(in srgb,var(--lp-acc) 24%,transparent)}100%{background:transparent}}
.lp-set-row.lp-flash{animation:lp-set-flash 1s ease-out}
.lp-set-jump{cursor:pointer}
.lp-set-jump:hover{background:var(--lp-fill2)}
/* Controls share one height and one quiet fill. */
.lp-set-sw{position:relative;display:inline-flex;align-items:center;flex:0 0 auto;cursor:pointer}
.lp-set-sw input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.lp-set-swtr{position:relative;display:block;width:36px;height:20px;border-radius:10px;background:var(--lp-fill2);transition:background .14s ease}
.lp-set-swtr::after{content:"";position:absolute;left:2px;top:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.35);transition:transform .14s ease}
.lp-set-sw input:checked+.lp-set-swtr{background:var(--lp-acc)}
.lp-set-sw input:checked+.lp-set-swtr::after{transform:translateX(16px)}
.lp-set-sw input:focus-visible+.lp-set-swtr{outline:2px solid var(--lp-acc);outline-offset:2px}
.lp-seg,.lp-set-tabs{display:inline-flex;align-items:center;gap:2px;height:30px;box-sizing:border-box;padding:2px;background:var(--lp-fill2);border-radius:8px;vertical-align:middle}
.lp-seg-b,.lp-set-tab{appearance:none;display:inline-flex;align-items:center;justify-content:center;height:26px;box-sizing:border-box;padding:0 11px;background:none;border:0;border-radius:6px;color:var(--lp-t2);font-size:12.5px;font-weight:400;line-height:1;white-space:nowrap;cursor:pointer}
.lp-seg-b:hover,.lp-set-tab:hover{color:var(--lp-t)}
.lp-seg-b.lp-on,.lp-set-tab.lp-on{background:color-mix(in srgb,var(--lp-t) 15%,transparent);color:var(--lp-t);font-weight:600}
.lp-set-tabs{align-self:flex-start;margin-bottom:14px}
.lp-set-selwrap{position:relative;display:inline-flex;align-items:center}
select.lp-set-sel{appearance:none;-webkit-appearance:none;height:30px;box-sizing:border-box;padding:0 28px 0 10px;background:var(--lp-fill2);border:1px solid transparent;border-radius:8px;color:var(--lp-t);font-size:12.5px;cursor:pointer;max-width:280px;text-overflow:ellipsis}
select.lp-set-sel:hover{border-color:var(--lp-line)}
.lp-set-selwrap::after{content:"▾";position:absolute;right:10px;top:50%;transform:translateY(-52%);font-size:11.5px;line-height:1;color:var(--lp-t3);pointer-events:none}
.lp-set-txt{height:30px;box-sizing:border-box;padding:0 10px;background:var(--lp-fill2);border:1px solid transparent;border-radius:8px;color:var(--lp-t);font-size:12.5px;max-width:300px}
.lp-set-txt:hover{border-color:var(--lp-line)}
.lp-set-range{appearance:none;-webkit-appearance:none;width:180px;height:30px;margin:0;background:transparent;cursor:pointer;--v:0%}
.lp-set-range::-webkit-slider-runnable-track{height:4px;border-radius:2px;background:linear-gradient(to right,var(--lp-acc) 0,var(--lp-acc) var(--v),var(--lp-fill2) var(--v),var(--lp-fill2) 100%)}
.lp-set-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;margin-top:-5px;border:0;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.4)}
.lp-set-range:focus-visible{border-radius:8px}
.lp-set-num{font-variant-numeric:tabular-nums;font-size:12.5px;color:var(--lp-t2)}
output.lp-set-num{min-width:5em;text-align:right;color:var(--lp-t)}
.lp-set-btn,.lp-set-addbtn{display:inline-flex;align-items:center;justify-content:center;height:30px;box-sizing:border-box;padding:0 12px;background:var(--lp-fill2);border:0;border-radius:8px;color:var(--lp-t);font-size:12.5px;line-height:1;white-space:nowrap;cursor:pointer}
.lp-set-btn:hover,.lp-set-addbtn:hover{background:color-mix(in srgb,var(--lp-t) 15%,transparent)}
.lp-set-btn:disabled{opacity:.5;cursor:default}
.lp-set-btn.lp-danger{color:color-mix(in srgb,#e5484d 72%,var(--lp-t))}
.lp-set-btn.lp-armed{background:color-mix(in srgb,#e5484d 26%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,#e5484d 55%,transparent)}
.lp-set-btns{display:flex;flex-wrap:wrap;gap:8px}
.lp-set-mini{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;background:var(--lp-fill2);border:0;border-radius:6px;color:var(--lp-t2);font-size:11.5px;line-height:1;cursor:pointer}
.lp-set-mini:hover:not(:disabled){color:var(--lp-t);background:color-mix(in srgb,var(--lp-t) 15%,transparent)}
.lp-set-mini:disabled{opacity:.3;cursor:default}
.lp-set-muted{font-size:11.5px;line-height:1.45;color:var(--lp-t3)}
.lp-set-cards>.lp-set-muted{padding:12px 2px}
.lp-set-rows>.lp-set-muted{padding:11px 16px}
.lp-set-field{display:flex;align-items:center;gap:10px;min-width:0;font-size:12.5px;color:var(--lp-t2)}
.lp-set-field input,.lp-set-addkey input{flex:1 1 200px;min-width:0;max-width:340px;height:30px;box-sizing:border-box;padding:0 10px;background:var(--lp-fill2);border:1px solid transparent;border-radius:8px;color:var(--lp-t);font-size:12.5px}
.lp-set-field input:hover,.lp-set-addkey input:hover{border-color:var(--lp-line)}
.lp-set-field input::placeholder,.lp-set-addkey input::placeholder{color:var(--lp-t3)}
/* Searchable picker panel. */
.lp-set-pickb{display:inline-flex;align-items:center;justify-content:space-between;gap:8px;height:30px;box-sizing:border-box;min-width:160px;max-width:300px;padding:0 10px;background:var(--lp-fill2);border:1px solid transparent;border-radius:8px;color:var(--lp-t);font-size:12.5px;text-align:left;cursor:pointer}
.lp-set-pickb:hover{border-color:var(--lp-line)}
.lp-set-pickb[aria-expanded="true"]{border-color:var(--lp-acc)}
.lp-set-picklbl{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lp-set-pickchev{flex:0 0 auto;font-size:11.5px;line-height:1;color:var(--lp-t3)}
.lp-set-pick{position:absolute;z-index:5;display:flex;flex-direction:column;gap:6px;width:340px;max-width:calc(100vw - 32px);max-height:360px;box-sizing:border-box;padding:8px;background:var(--surface-chrome,#15161c);border:1px solid var(--lp-line);border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.45);color:var(--lp-t);font-size:12.5px;overflow:hidden}
.lp-set-pickw{width:420px}
.lp-set-picks{width:100%;height:30px;box-sizing:border-box;padding:0 10px;background:var(--lp-fill2);border:1px solid transparent;border-radius:8px;color:var(--lp-t);font-size:12.5px;outline:none}
.lp-set-picks:focus-visible{border-color:var(--lp-acc);outline:none}
.lp-set-pickcount{font-size:11.5px;color:var(--lp-t3);padding:0 2px;font-variant-numeric:tabular-nums}
.lp-set-pickmsg{font-size:12.5px;color:var(--lp-t2);padding:2px}
.lp-set-pickcount:empty,.lp-set-pickmsg:empty{display:none}
.lp-set-picklist{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:1px;overscroll-behavior:contain;scrollbar-width:thin}
.lp-set-pickrow{position:relative;display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:7px;color:var(--lp-t);font-size:12.5px;cursor:pointer;content-visibility:auto;contain-intrinsic-size:auto 28px}
.lp-set-pickrow.lp-set-pickfr{contain-intrinsic-size:auto 52px}
.lp-set-pickrow:hover{background:var(--lp-fill2)}
.lp-set-pickrow.lp-set-pickon{background:var(--lp-fill2)}
.lp-set-pickrow[aria-selected="true"]{box-shadow:inset 2px 0 0 var(--lp-acc)}
.lp-set-picktext{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lp-set-pickt{flex:0 0 auto;margin-left:auto;font-size:11.5px;line-height:1.4;padding:1px 8px;border-radius:999px;border:1px solid var(--lp-acc);background:color-mix(in srgb,var(--lp-acc) 14%,transparent);color:var(--lp-t);white-space:nowrap}
.lp-set-pickfont{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px}
.lp-set-pickprev{font-size:20px;line-height:1.2;color:var(--lp-t);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp-set-pickname{font-size:11.5px;color:var(--lp-t3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* Provider order and the provider table. */
.lp-set-chain{display:flex;flex-wrap:wrap;gap:6px;padding:12px 16px}
.lp-set-chip{background:var(--lp-fill2);border-radius:999px;padding:3px 10px;font-size:11.5px;color:var(--lp-t2)}
.lp-set-chip.lp-off{opacity:.5;text-decoration:line-through}
.lp-set-table{display:flex;flex-direction:column}
.lp-set-prow{position:relative;display:grid;grid-template-columns:16px 22px minmax(110px,1fr) auto 34px 56px;align-items:center;gap:8px;min-height:44px;box-sizing:border-box;padding:8px 16px}
.lp-set-prow+.lp-set-prow::before{content:"";position:absolute;left:16px;right:16px;top:0;height:1px;background:var(--lp-line);pointer-events:none}
.lp-set-phead{min-height:32px;padding-top:10px;padding-bottom:4px;font-size:11.5px;color:var(--lp-t3)}
.lp-set-handle{display:inline-flex;align-items:center;justify-content:center;font-size:12.5px;color:var(--lp-t3);cursor:grab}
.lp-set-pos{font-size:11.5px;color:var(--lp-t3)}
.lp-set-pname{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:500;color:var(--lp-t)}
button.lp-set-pname{padding:0;background:none;border:0;text-align:left;line-height:1.3}
.lp-set-pnameb{cursor:pointer;color:var(--lp-t2)}
.lp-set-pnameb:hover{color:var(--lp-acc)}
.lp-set-types{display:flex;gap:8px;justify-content:flex-start}
.lp-set-tcol,.lp-set-dot{width:2.4em;text-align:center}
.lp-set-phead .lp-set-tcol{color:var(--lp-t3)}
.lp-set-dot{color:var(--lp-t3);opacity:.5}
.lp-set-cb{display:inline-flex;align-items:center;justify-content:center}
.lp-set-cb input{width:15px;height:15px;margin:0;accent-color:var(--lp-acc);cursor:pointer}
.lp-set-phead .lp-set-cb{font-size:11.5px;color:var(--lp-t3)}
.lp-set-move{display:flex;gap:2px;justify-content:flex-end}
/* AI cards: one rounded panel each, closed ones show only their head line. */
.lp-set-card.lp-set-aip{background:var(--lp-fill);border-radius:12px;margin-bottom:10px}
.lp-set-aipoff .lp-set-pname{color:var(--lp-t2)}
.lp-set-aihead{display:grid;grid-template-columns:16px 22px minmax(100px,1fr) minmax(60px,auto) 34px 56px;align-items:center;gap:8px;min-height:46px;box-sizing:border-box;padding:8px 16px}
.lp-set-aip:not(.lp-set-aipoff) .lp-set-aihead{box-shadow:inset 0 -1px 0 var(--lp-line)}
.lp-set-aihead .lp-set-status{justify-self:end;max-width:170px;font-size:11.5px;color:var(--lp-t3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lp-set-aibody{display:flex;flex-direction:column;gap:10px;padding:12px 16px 14px 62px}
.lp-set-aibody .lp-set-status{color:var(--lp-t3);font-size:11.5px}
.lp-set-aibody .lp-set-muted{padding:0}
.lp-set-modelrow .lp-set-pickb{flex:1 1 200px;min-width:0;max-width:340px}
.lp-set-keylist{display:flex;flex-direction:column;gap:4px}
.lp-set-keyrow{display:flex;align-items:center;gap:6px;min-height:28px;font-size:12.5px}
.lp-set-key{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:4px 8px;background:var(--lp-fill2);border-radius:6px;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;color:var(--lp-t2)}
.lp-set-keyb{display:inline-flex;align-items:center;justify-content:center;padding:4px 5px;background:none;border:0;border-radius:6px;color:var(--lp-t2);font-size:11.5px;line-height:1;cursor:pointer}
.lp-set-keyb:hover{color:var(--lp-t);background:var(--lp-fill2)}
.lp-set-addkey{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.lp-set-navwrap-hint{margin:14px 2px 10px!important;padding:0!important;font-size:11.5px;color:var(--lp-t3)}
/* Saved data, debug and about rows. */
.lp-set-sizes{display:flex;flex-direction:column;gap:2px;padding:12px 16px 10px}
.lp-set-sizerow{display:flex;justify-content:space-between;gap:12px;font-size:12.5px;color:var(--lp-t2);padding:3px 0}
.lp-set-rows>.lp-set-btns{padding:12px 16px}
.lp-set-kv{display:flex;align-items:baseline;justify-content:space-between;gap:16px;font-size:12.5px;line-height:1.45;padding:10px 16px}
.lp-set-kv>span:first-child{color:var(--lp-t)}
.lp-set-kv>span:last-child{min-width:0;text-align:right;color:var(--lp-t2);overflow-wrap:anywhere}
.lp-set-warn{padding:8px 16px;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;line-height:1.45;color:var(--lp-t2);overflow-wrap:anywhere}
.lp-set-exportbox,.lp-set-importbox{display:block;width:calc(100% - 32px);max-width:calc(100% - 32px);box-sizing:border-box;margin:12px 16px 2px;padding:10px 12px;background:var(--lp-fill2);border:1px solid var(--lp-line);border-radius:8px;color:var(--lp-t2);font-family:ui-monospace,Consolas,monospace;font-size:11.5px;line-height:1.45}
.lp-set-exportbox{max-height:180px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.lp-set-importbox{min-height:110px;resize:vertical}
.lp-set-rows>.lp-set-btns:last-child{padding-top:10px}
/* Search hits sit straight on the page. */
.lp-set-hit{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;box-sizing:border-box;margin-bottom:6px;padding:10px 14px;background:var(--lp-fill);border:0;border-radius:10px;color:var(--lp-t);font-size:13.5px;font-weight:500;text-align:left;cursor:pointer}
.lp-set-hit:hover{background:var(--lp-fill2)}
.lp-set-hitp{flex:0 0 auto;font-size:11.5px;font-weight:400;color:var(--lp-t3)}
/* Appearance stage and effect cards (the preview draws with the lyrics' own classes). */
.lp-demo{--lp-lit:var(--lp-t);display:block;font-family:var(--lp-font,inherit);font-weight:var(--lp-ow,600);line-height:1.28;text-align:var(--lp-align,left)}
.lp-demo .lp-line{cursor:inherit;transition:none}
.lp-set-look{position:relative;display:flex;align-items:center;justify-content:center;height:172px;box-sizing:border-box;border-radius:14px;background:linear-gradient(135deg,color-mix(in srgb,var(--lp-acc) 20%,transparent),var(--lp-fill));overflow:hidden}
.lp-set-lookin{display:flex;flex-direction:column;justify-content:center;width:100%;height:100%;padding:0 max(12px,calc((100% - var(--lp-w,82%)) / 2));box-sizing:border-box;font-size:calc(20px * var(--lp-fs,1));overflow:hidden;-webkit-mask-image:linear-gradient(transparent,#000 20%,#000 80%,transparent);mask-image:linear-gradient(transparent,#000 20%,#000 80%,transparent)}
.lp-set-lookin .lp-line{padding:calc(.3em * var(--lp-gap,1)) 0;box-sizing:border-box;width:var(--lp-lw,100%);margin-left:calc((100% - var(--lp-lw,100%)) * var(--lp-lead,0))}
.lp-set-lookin .lp-line.lp-on{transform:scale(var(--lp-as,1));transform-origin:var(--lp-align,left) center}
.lp-set-lookin .lp-line:not(.lp-on){white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp-set-fxwrap{display:flex;flex-direction:column}
.lp-set-rows>.lp-set-row+.lp-set-fxwrap::before{display:none}
.lp-set-fxs{display:grid;grid-template-columns:repeat(auto-fit,minmax(82px,1fr));gap:10px;padding:12px 16px}
.lp-set-fx{display:flex;flex-direction:column;min-width:0;padding:0;background:var(--lp-fill2);border:1px solid transparent;border-radius:10px;color:var(--lp-t);font-size:12.5px;text-align:left;cursor:pointer;overflow:hidden}
.lp-set-fx:hover{border-color:var(--lp-line)}
.lp-set-fx.lp-on{border-color:var(--lp-acc);background:color-mix(in srgb,var(--lp-acc) 12%,transparent)}
.lp-set-fxt{display:flex;align-items:center;justify-content:center;height:46px;padding:0 8px;box-sizing:border-box;font-size:13.5px;white-space:nowrap;overflow:hidden}
.lp-set-fxt .lp-line{padding:0}
.lp-set-fxn{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:0 9px 9px;font-size:12.5px;font-weight:500}
.lp-set-fx.lp-on .lp-set-fxn{font-weight:600}
.lp-set-fx.lp-on .lp-set-fxn::after{content:"✓";color:var(--lp-acc);font-weight:600}
.lp-set-fxd{padding:2px 16px 12px;font-size:12.5px;line-height:1.45;color:var(--lp-t2)}
.lp-set-lks .lp-set-ct{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.lp-set-lkc{font-size:12px;font-weight:400;color:var(--lp-t3)}
.lp-set-lkg{grid-template-columns:repeat(auto-fill,minmax(104px,1fr));padding-top:4px}
.lp-set-lkt{display:flex;align-items:center;height:52px;padding:0 10px;box-sizing:border-box;font-size:14.5px;white-space:nowrap;overflow:hidden;justify-content:var(--lp-just,flex-start)}
.lp-set-lkt[style*="--lp-align: center"],.lp-set-lkt[style*="--lp-align:center"]{justify-content:center}
.lp-set-lkt .lp-line{padding:0}
.lp-set-sws{display:flex;flex-wrap:wrap;gap:7px;justify-content:flex-end;max-width:300px}
.lp-set-sw{width:24px;height:24px;padding:0;border-radius:50%;border:2px solid transparent;background:var(--lp-swc);box-shadow:inset 0 0 0 1px rgba(0,0,0,.25);cursor:pointer;outline-offset:2px}
.lp-set-sw:hover{transform:scale(1.1)}
.lp-set-sw.lp-on{border-color:var(--lp-t);box-shadow:0 0 0 2px var(--lp-acc)}
/* ---- Inside Kopuz's own lyrics places ------------------------------------ */
/* Only our own nodes and two classes on the wrapper; Kopuz's nodes are hidden, never restyled. */
.lp-host-plus > :not(.lp-root):not(.lp-switch){visibility:hidden !important}
.lp-host .lp-root{position:absolute;inset:0;width:auto;height:auto;background:transparent}
.lp-switch{position:absolute;z-index:70;top:8px;right:8px;display:flex;align-items:center;gap:1px;padding:4px;border-radius:8px;background:rgba(255,255,255,.1)}
.lp-switch button{font:inherit;font-size:12px;font-weight:500;color:rgba(255,255,255,.5);background:none;border:0;border-radius:6px;padding:6px 16px;cursor:pointer;white-space:nowrap}
.lp-switch button:hover{color:rgba(255,255,255,.8)}
.lp-switch button[aria-pressed="true"]{background:rgba(255,255,255,.2);color:#fff}
.lp-switch .lp-switch-gear{padding:6px 10px}
.lp-host .lp-root{--lp-here:center}
.lp-host .lp-pill{top:52px}
[data-lp-place="rightbar"] .lp-lines,[data-lp-place="rightbar"] .lp-plain{font-size:calc(18px * var(--lp-fs,1))}
[data-lp-place="fullscreen"] .lp-lines,[data-lp-place="fullscreen"] .lp-plain{font-size:calc(24px * var(--lp-fs,1))}
/* The right panel is 320px: the rail keeps its auto-hide but drops its text labels. */
[data-lp-place="rightbar"] .lp-rbl{display:none}
`;

// The editor takes the view over: no rail or header, no karaoke stage, just the toolbar and the list.
const EDITOR_CSS = `
.lp-root.lp-editing .lp-pill,.lp-root.lp-editing .lp-rail{display:none!important}
.lp-root.lp-editing .lp-stage{display:none!important}
.lp-ed{position:relative;z-index:4;display:flex;flex-direction:column;flex:1 1 auto;min-height:0;color:#fff;user-select:text}
.lp-ed[hidden]{display:none!important}
.lp-ed-tools{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:8px 14px;border-bottom:1px solid rgba(255,255,255,.08);background:rgba(12,12,18,.62)}
.lp-ed-btn{padding:5px 10px;font-size:12px}
.lp-ed-btn:disabled{opacity:.35;cursor:default}
.lp-ed-shift{display:inline-flex;align-items:center;gap:3px;font-size:11px;opacity:.72;padding:0 4px}
.lp-ed-mini{padding:3px 7px;font-variant-numeric:tabular-nums}
.lp-ed-hint{font-size:11px;opacity:.6}
.lp-ed-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:10px max(12px, calc((100% - var(--lp-w,82%)) * .5)) 28px;font-family:var(--lp-font,inherit);font-size:calc(16px * var(--lp-fs,1));font-weight:600;line-height:1.35}
.lp-ed-row{display:flex;gap:10px;align-items:flex-start;padding:3px 6px;border-radius:8px;opacity:.55;transition:opacity .15s,background-color .15s}
.lp-ed-row:hover,.lp-ed-row:focus-within{opacity:1;background:rgba(255,255,255,.05)}
.lp-ed-row.lp-ed-on{opacity:1}
.lp-ed-row.lp-ed-sel{box-shadow:inset 3px 0 0 rgba(255,255,255,.5);background:rgba(255,255,255,.04)}
.lp-ed-tm{flex:0 0 auto;display:flex;align-items:center;gap:2px;padding-top:.12em}
.lp-ed-time{background:none;border:0;color:inherit;font:11px ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums;opacity:.62;padding:2px 4px;border-radius:5px;cursor:pointer}
.lp-ed-time:hover{background:rgba(255,255,255,.12);opacity:1}
.lp-ed-arrows{display:inline-flex;gap:1px;visibility:hidden;opacity:.8}
.lp-ed-row:hover .lp-ed-arrows,.lp-ed-row:focus-within .lp-ed-arrows{visibility:visible}
.lp-ed-arrow{background:none;border:0;color:inherit;font:12px/1 inherit;padding:1px 3px;border-radius:4px;cursor:pointer;opacity:.7}
.lp-ed-arrow:hover{background:rgba(255,255,255,.12);opacity:1}
.lp-ed-body{flex:1 1 auto;min-width:0}
.lp-ed-txt{white-space:pre-wrap;overflow-wrap:anywhere;border-radius:4px;padding:0 3px;outline:none;cursor:text}
.lp-ed-txt:hover{background:rgba(255,255,255,.06)}
.lp-ed-txt:focus{background:rgba(255,255,255,.11);box-shadow:0 0 0 1px rgba(255,255,255,.22)}
.lp-ed-tr{font-size:var(--lp-tscale,.7em);font-weight:500;opacity:var(--lp-top,.72);margin-top:.06em}
.lp-ed-ph{font-size:var(--lp-pscale,.7em);font-weight:500;font-style:italic;opacity:var(--lp-pop,.62);margin-top:.04em}
.lp-ed-paste{display:flex;flex-direction:column;gap:6px;padding:10px 14px;border-bottom:1px solid rgba(255,255,255,.08);background:rgba(0,0,0,.32)}
.lp-ed-paste[hidden]{display:none!important}
.lp-ed-pastetitle{font-size:12px;opacity:.75}
.lp-ed-pastebox{width:100%;box-sizing:border-box;min-height:84px;max-height:200px;resize:vertical;background:var(--surface-field,rgba(255,255,255,.06));border:1px solid rgba(255,255,255,.12);border-radius:8px;color:inherit;font:12px/1.4 ui-monospace,Consolas,monospace;padding:8px}
.lp-ed-pastebtns{display:flex;gap:6px}
.lp-ed .lp-armed{background:rgba(220,60,60,.32);border-color:rgba(255,120,120,.4)}
`;
