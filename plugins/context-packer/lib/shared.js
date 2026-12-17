/**
 * Shared string/format helpers for the context-packer bundle.
 *
 * This module is deliberately dependency-free (plain ESM, no imports) so the
 * Host plugin loads without resolving any DSH package.
 */

/** Clamp a number into a range, falling back for non-finite input. */
export function clamp(value, min, max, fallback = min) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** True for a trimmed non-empty string. */
export function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Human-readable byte size. */
export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/** ISO-8601 timestamp without milliseconds, or `undefined`. */
export function isoDate(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined;
  try {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/u, 'Z');
  } catch {
    return undefined;
  }
}

/** Local `YYYY-MM-DD HH:mm` stamp used in generated file names. */
export function fileStamp(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** Normalize line endings and trim trailing whitespace on each line. */
export function normalizeText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\r\n?/gu, '\n').replace(/[ \t]+$/gmu, '').replace(/\n{4,}/gu, '\n\n\n').trim();
}

/** Keep the head of `text` within `maxChars`, appending an explicit marker. */
export function truncateHead(text, maxChars) {
  const s = typeof text === 'string' ? text : '';
  if (!Number.isFinite(maxChars) || s.length <= maxChars) return { text: s, truncated: false };
  const keep = Math.max(0, Math.trunc(maxChars));
  return { text: `${s.slice(0, keep)}\n…[truncated ${s.length - keep} chars]`, truncated: true };
}

/** Keep head and tail of `text` within `maxChars`. */
export function truncateMiddle(text, maxChars) {
  const s = typeof text === 'string' ? text : '';
  if (!Number.isFinite(maxChars) || s.length <= maxChars) return { text: s, truncated: false };
  const budget = Math.max(0, Math.trunc(maxChars) - 48);
  const head = Math.ceil(budget * 0.6);
  const tail = budget - head;
  const omitted = s.length - head - tail;
  return {
    text: `${s.slice(0, head)}\n…[truncated ${omitted} chars]…\n${s.slice(s.length - tail)}`,
    truncated: true,
  };
}

/** Approximately estimate tokens for a mixed Chinese/English text. */
export function estimateTokens(chars) {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 3.2);
}

/** Split a total budget into integer shares by weights (largest remainder). */
export function splitBudget(total, weights) {
  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sum = clean.reduce((a, b) => a + b, 0);
  if (sum <= 0 || !Number.isFinite(total) || total <= 0) return clean.map(() => 0);
  const raw = clean.map((w) => (total * w) / sum);
  const out = raw.map((n) => Math.floor(n));
  let rest = Math.trunc(total) - out.reduce((a, b) => a + b, 0);
  const order = raw
    .map((n, i) => ({ i, frac: n - Math.floor(n) }))
    .sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (rest <= 0) break;
    out[i] += 1;
    rest -= 1;
  }
  return out;
}

/** Escape a string for use inside a single-line markdown bullet. */
export function inline(text, maxChars = 200) {
  const s = normalizeText(text).replace(/\n+/gu, ' ⏎ ');
  const cut = truncateHead(s, maxChars);
  return cut.text;
}

/** Safe markdown fenced code block for arbitrary text. */
export function fence(text, lang = '') {
  const body = typeof text === 'string' ? text : '';
  const longest = Math.max(3, ...(body.match(/`+/gu) ?? ['']).map((m) => m.length + 1));
  const ticks = '`'.repeat(longest);
  return `${ticks}${lang}\n${body}\n${ticks}`;
}

/** Relative display path (forward slashes) of `path` under `root`, else the absolute path. */
export function displayPath(path, root) {
  if (typeof path !== 'string') return '';
  const p = path.replace(/\\/gu, '/');
  if (typeof root !== 'string' || !root) return p;
  const r = root.replace(/\\/gu, '/').replace(/\/+$/u, '');
  if (p === r) return '.';
  if (p.startsWith(`${r}/`)) return p.slice(r.length + 1);
  return p;
}

/** A simple case-insensitive glob matcher (`*`, `**`, `?`) for relative paths. */
export function globToRegExp(glob) {
  let out = '';
  const g = String(glob).replace(/\\/gu, '/');
  for (let i = 0; i < g.length; i += 1) {
    const ch = g[i];
    if (ch === '*') {
      if (g[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (g[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/gu, '\\$&');
    }
  }
  return new RegExp(`^${out}$`, 'iu');
}

/** True when `name` matches any glob in `globs`. */
export function matchesAnyGlob(name, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return false;
  return globs.some((glob) => {
    try {
      return globToRegExp(glob).test(name);
    } catch {
      return false;
    }
  });
}
