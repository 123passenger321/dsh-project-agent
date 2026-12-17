/**
 * Session-reading context builders for the context-packer bundle.
 *
 * `createSessionContext(services)` wraps the Host `sessionQuery` read API and
 * turns session surfaces into markdown fragments plus structured metadata that
 * `index.js` can compose into one context pack.
 *
 * Design constraints (see the module contract):
 * - plain ESM, dependency-free (only `./shared.js`), no top-level side effects;
 * - every method is total: per-source failures are reported through the
 *   returned `errors` array instead of thrown exceptions;
 * - cancellation is the one failure that rejects: when the effective
 *   `AbortSignal` is aborted, the abort reason is re-thrown;
 * - markdown is UTF-8 / LF, normalized with `normalizeText()`, and every
 *   rendered fragment is size-bounded.
 */

import {
  clamp,
  isText,
  isoDate,
  normalizeText,
  truncateHead,
  inline,
} from './shared.js';

const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_DIGEST_CHARS = 12_000;
const DEFAULT_SEARCH_CHARS = 16_000;
const DEFAULT_SEARCH_SESSIONS = 8;
const DEFAULT_SEARCH_SNIPPETS = 5;
const DEFAULT_SEARCH_EVENTS = 50;
const TITLE_CHARS = 120;
const USER_INLINE_CHARS = 400;
const ASSISTANT_INLINE_CHARS = 700;
const MATCH_SNIPPET_CHARS = 240;
const SEARCH_SNIPPET_CHARS = 400;
const TRANSCRIPT_MESSAGE_CHARS = 4_000;
const TOOL_RESULT_CHARS = 600;
/* Hard guards so a pathologically large surface cannot blow Host memory. */
const MAX_DIGEST_MESSAGES = 300;
const MAX_TRANSCRIPT_MESSAGES = 400;
const MAX_TOOL_LINES = 500;

/* ------------------------------------------------------------------ */
/* small, total helpers                                                */
/* ------------------------------------------------------------------ */

function isObject(value) {
  return typeof value === 'object' && value !== null;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function finiteOrNull(value) {
  return finiteNumber(value);
}

function stringId(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function makeAbortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function isAborted(signal) {
  return Boolean(signal) && signal.aborted === true;
}

function abortReason(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  return makeAbortError();
}

function throwIfAborted(signal) {
  if (isAborted(signal)) throw abortReason(signal);
}

/** Re-throw cancellation, otherwise return so the caller can report the error. */
function rethrowIfAborted(signal, error) {
  if (isAborted(signal)) throw abortReason(signal);
  return error;
}

function errorText(error) {
  if (error instanceof Error) return isText(error.message) ? normalizeText(error.message) : error.name;
  if (typeof error === 'string') return normalizeText(error);
  if (isText(String(error))) return normalizeText(String(error));
  return 'unknown error';
}

/** One-line string, hard capped to `maxChars` (ellipsis included). */
function clipText(value, maxChars) {
  const text = typeof value === 'string' ? normalizeText(value).replace(/\s+/gu, ' ') : '';
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

function collapseLines(value) {
  return typeof value === 'string' ? value.replace(/\n+/gu, ' ⏎ ') : '';
}

function codeSpan(value) {
  return `\`${value}\``;
}

function dedupeConsecutive(values) {
  const out = [];
  for (const value of values) {
    if (out.length > 0 && out[out.length - 1] === value) continue;
    out.push(value);
  }
  return out;
}

/**
 * Keep the head of `text` within `maxChars` and append the standard
 * `…[truncated N chars ...]` marker without exceeding `maxChars` overall.
 */
function fitMarkdown(full, maxChars, label) {
  const text = typeof full === 'string' ? full : '';
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : text.length;
  if (text.length <= limit) return { markdown: text, truncated: false };
  const suffixFor = (omitted) => `\n…[truncated ${omitted} chars${label ? ` of ${label}` : ''}]`;
  let keep = limit;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = suffixFor(text.length - keep);
    const overflow = keep + suffix.length - limit;
    if (overflow <= 0) break;
    keep = Math.max(0, keep - overflow);
  }
  // Prefer a line boundary when that does not discard much content.
  if (keep > 0) {
    const newline = text.lastIndexOf('\n', keep - 1);
    if (newline > 0 && keep - newline <= 240) keep = newline;
  }
  const suffix = suffixFor(text.length - keep);
  let markdown = text.slice(0, keep) + suffix;
  if (markdown.length > limit) markdown = markdown.slice(0, limit);
  return { markdown, truncated: true };
}

/* ------------------------------------------------------------------ */
/* surface parsing                                                     */
/* ------------------------------------------------------------------ */

function seqOf(event) {
  const seq = isObject(event) ? event.seq : undefined;
  return typeof seq === 'number' && Number.isFinite(seq) ? seq : Number.MAX_SAFE_INTEGER;
}

/** Defensively sort a surface snapshot ascending by `seq`, without mutating it. */
function sortedEvents(snapshot) {
  const raw = isObject(snapshot) && Array.isArray(snapshot.events) ? snapshot.events : [];
  const entries = raw.map((event, index) => ({ event, index, seq: seqOf(event) }));
  entries.sort((a, b) => (a.seq === b.seq ? a.index - b.index : a.seq - b.seq));
  return entries.map((entry) => entry.event);
}

/** `data` is the message for `user/message`; assistant/tool results nest `data.message`. */
function messageOf(data) {
  if (!isObject(data)) return {};
  if (isObject(data.message)) return data.message;
  return data;
}

/** Text blocks only. Reasoning/image/file blocks are never rendered. */
function contentText(content) {
  if (typeof content === 'string') return normalizeText(content);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === 'text' && isText(block.text)) parts.push(block.text);
  }
  return normalizeText(parts.join('\n'));
}

const RUNTIME_INJECTION_MARKERS = [
  'Current runtime context.',
  'Time sampled while preparing turn',
  'Elapsed since the preceding',
  '<system-reminder>',
  'Team message from ',
  'Background subagent ',
  'Its closing message:',
]

/**
 * True when a `user/message` is a harness runtime-context injection rather than
 * a human request. These records are replayed history for the model, not task
 * instructions, and they would dominate a context pack with boilerplate.
 */
function isRuntimeInjectedUserText(text) {
  const head = String(text).trimStart();
  return RUNTIME_INJECTION_MARKERS.some((marker) => head.startsWith(marker));
}

function analyzeSurface(snapshot) {
  const events = sortedEvents(snapshot);
  const users = [];
  const assistants = [];
  const calls = [];
  let firstTime = null;
  let newestTime = null;

  for (const event of events) {
    if (!isObject(event)) continue;
    const time = finiteNumber(event.time);
    if (time !== null) {
      if (firstTime === null || time < firstTime) firstTime = time;
      if (newestTime === null || time > newestTime) newestTime = time;
    }
    if (event.type === 'user/message') {
      const text = contentText(messageOf(event.data).content);
      if (text && !isRuntimeInjectedUserText(text)) users.push(text);
    } else if (event.type === 'assistant/message') {
      const message = messageOf(event.data);
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!isObject(block) || block.type !== 'tool-call') continue;
          const callId = stringId(block.id);
          const name = isText(block.name) ? normalizeText(block.name) : 'unknown';
          calls.push({ id: callId, name });
        }
      }
      const text = contentText(message.content);
      if (text) assistants.push(text);
    }
  }

  const nameById = new Map();
  for (const call of calls) {
    if (call.id && !nameById.has(call.id)) nameById.set(call.id, call.name);
  }

  const results = [];
  for (const event of events) {
    if (!isObject(event) || event.type !== 'tool/result') continue;
    const data = isObject(event.data) ? event.data : {};
    const message = isObject(data.message) ? data.message : {};
    const source = isObject(message.source) ? message.source : {};
    const callId = stringId(source.callId) || stringId(data.callId);
    const name = callId && nameById.has(callId) ? nameById.get(callId) : 'unknown';
    const error = isObject(data.error) ? data.error : undefined;
    const isError = message.isError === true || error !== undefined;
    const code = error && isText(error.code) ? normalizeText(error.code) : '';
    results.push({
      callId,
      name,
      isError,
      code,
      text: contentText(message.content),
    });
  }

  return { events, users, assistants, calls, results, firstTime, newestTime };
}

/** Aggregated tool activity: `name × count (errors: n)` plus distinct error codes. */
function aggregateToolActivity(analysis) {
  const order = [];
  const seen = new Set();
  const callsByName = new Map();
  for (const call of analysis.calls) {
    if (!seen.has(call.name)) {
      seen.add(call.name);
      order.push(call.name);
    }
    callsByName.set(call.name, (callsByName.get(call.name) ?? 0) + 1);
  }
  const resultsByName = new Map();
  const errorsByName = new Map();
  const codes = [];
  const seenCodes = new Set();
  for (const result of analysis.results) {
    if (!seen.has(result.name)) {
      seen.add(result.name);
      order.push(result.name);
    }
    resultsByName.set(result.name, (resultsByName.get(result.name) ?? 0) + 1);
    if (result.isError) {
      errorsByName.set(result.name, (errorsByName.get(result.name) ?? 0) + 1);
      if (result.code && !seenCodes.has(result.code)) {
        seenCodes.add(result.code);
        codes.push(result.code);
      }
    }
  }
  const items = order.map((name) => {
    const calls = callsByName.get(name) ?? 0;
    return {
      name,
      count: calls > 0 ? calls : resultsByName.get(name) ?? 0,
      errors: errorsByName.get(name) ?? 0,
    };
  });
  return { items, codes };
}

/* ------------------------------------------------------------------ */
/* factory                                                             */
/* ------------------------------------------------------------------ */

/**
 * Build the session-context helpers over the Host `sessionQuery` service.
 *
 * @param {{ sessionQuery?: object, signal?: AbortSignal }} [services]
 */
export function createSessionContext(services) {
  const serviceBag = isObject(services) ? services : {};
  const sessionQuery = isObject(serviceBag.sessionQuery) ? serviceBag.sessionQuery : undefined;

  /** Optional service-wide AbortSignal, used when a method gets no own signal. */
  function serviceSignal() {
    const signal = serviceBag.signal;
    return isObject(signal) && typeof signal.aborted === 'boolean' ? signal : undefined;
  }

  function signalFor(options) {
    const own = isObject(options) && isObject(options.signal) ? options.signal : undefined;
    return own ?? serviceSignal();
  }

  function getMethod(name) {
    if (!sessionQuery) return undefined;
    const fn = sessionQuery[name];
    return typeof fn === 'function' ? fn.bind(sessionQuery) : undefined;
  }

  /** `exec` argument for search APIs that take `{ signal }`. */
  function execFor(signal) {
    return signal ? { signal } : undefined;
  }

  async function fetchTitles(ids, signal, errors, scope) {
    const titles = new Map();
    if (ids.length === 0) return titles;
    const readTitleSnapshots = getMethod('readTitleSnapshots');
    if (!readTitleSnapshots) {
      errors.push(`${scope}: sessionQuery.readTitleSnapshots is unavailable`);
      return titles;
    }
    throwIfAborted(signal);
    let snapshots;
    try {
      snapshots = await readTitleSnapshots(ids, signal);
    } catch (error) {
      rethrowIfAborted(signal, error);
      errors.push(`${scope}: readTitleSnapshots failed: ${errorText(error)}`);
      return titles;
    }
    if (!Array.isArray(snapshots)) return titles;
    for (const entry of snapshots) {
      if (!isObject(entry) || entry.status !== 'fulfilled') continue; // tolerate rejected entries
      const value = isObject(entry.value) ? entry.value : {};
      const sessionId = stringId(entry.sessionId) || stringId(value.session?.id);
      if (!sessionId) continue;
      const titleSnapshot = isObject(value.title) ? value.title : undefined;
      if (titleSnapshot && isText(titleSnapshot.title)) {
        const title = clipText(titleSnapshot.title, TITLE_CHARS);
        if (title) titles.set(sessionId, title);
      }
    }
    return titles;
  }

  /** Read one surface for list-level metadata; never throws for per-session errors. */
  async function readSurfaceFacts(sessionId, signal, errors, scope) {
    const readSurface = getMethod('readSurface');
    if (!readSurface) return null;
    throwIfAborted(signal);
    try {
      const snapshot = await readSurface(sessionId);
      return analyzeSurface(snapshot);
    } catch (error) {
      rethrowIfAborted(signal, error);
      errors.push(`${scope}: readSurface(${sessionId}) failed: ${errorText(error)}`);
      return null;
    }
  }

  /**
   * Read the surface + title for one session and compute its frame facts.
   * Returns `null` when the surface itself is unreadable (already reported).
   */
  async function loadSession(sessionId, signal, errors, scope) {
    const id = stringId(sessionId);
    const readSurface = getMethod('readSurface');
    if (!readSurface) {
      errors.push(`${scope}: sessionQuery.readSurface is unavailable`);
      return null;
    }
    throwIfAborted(signal);
    let snapshot;
    try {
      snapshot = await readSurface(id);
    } catch (error) {
      rethrowIfAborted(signal, error);
      errors.push(`${scope}(${id}): readSurface failed: ${errorText(error)}`);
      return null;
    }
    throwIfAborted(signal);

    const analysis = analyzeSurface(snapshot);
    const header = isObject(snapshot) && isObject(snapshot.session) ? snapshot.session : {};
    const inheritedEventCount = finiteNumber(isObject(snapshot) ? snapshot.inheritedEventCount : undefined) ?? 0;

    let title = null;
    const readTitle = getMethod('readTitle');
    if (readTitle) {
      try {
        const titleSnapshot = await readTitle(id, signal);
        if (isObject(titleSnapshot) && isText(titleSnapshot.title)) {
          title = clipText(titleSnapshot.title, TITLE_CHARS) || null;
        }
      } catch (error) {
        rethrowIfAborted(signal, error);
        errors.push(`${scope}(${id}): readTitle failed: ${errorText(error)}`);
      }
    }
    throwIfAborted(signal);
    if (!title && analysis.users.length > 0) {
      title = clipText(analysis.users[analysis.users.length - 1], TITLE_CHARS) || null;
    }

    const createdAt = finiteOrNull(header.createdAt) ?? analysis.firstTime;
    return {
      id,
      analysis,
      title,
      createdAt,
      updatedAt: analysis.newestTime ?? createdAt,
      cwd: isText(header.cwd) ? normalizeText(header.cwd) : null,
      inheritedEventCount,
    };
  }

  /**
   * List sessions as pack sources.
   *
   * @param {{ query?: string, cwd?: string, limit?: number,
   *           includeSubagents?: boolean, excludeIds?: string[],
   *           signal?: AbortSignal }} [options]
   */
  async function listSources(options) {
    const opts = isObject(options) ? options : {};
    const signal = signalFor(opts);
    const errors = [];
    const limit = clamp(opts.limit, 1, 100, DEFAULT_LIST_LIMIT);
    const includeSubagents = opts.includeSubagents === true;
    const excluded = new Set(
      Array.isArray(opts.excludeIds)
        ? opts.excludeIds.filter((value) => typeof value === 'string' && value.length > 0)
        : [],
    );
    const cwdFilter = isText(opts.cwd) ? normalizeText(opts.cwd) : null;
    const query = isText(opts.query) ? normalizeText(opts.query) : '';
    const searchUsed = query.length > 0;
    const sessions = [];
    throwIfAborted(signal);

    const collect = (items, { dropSubagents, filterCwd }) => {
      const out = [];
      for (const item of items) {
        if (!isObject(item)) continue;
        const header = isObject(item.header) ? item.header : item;
        const id = stringId(header.id);
        if (!id || excluded.has(id)) continue;
        if (dropSubagents && !includeSubagents && header.origin === 'subagent') continue;
        if (filterCwd) {
          const cwd = isText(header.cwd) ? normalizeText(header.cwd) : '';
          if (cwd !== cwdFilter) continue;
        }
        const matchSnippet =
          isObject(item.bestMatch) && isText(item.bestMatch.snippet)
            ? clipText(item.bestMatch.snippet, MATCH_SNIPPET_CHARS)
            : null;
        out.push({ id, header, record: item, matchSnippet });
      }
      return out;
    };

    let candidates = [];
    if (searchUsed) {
      const searchSessions = getMethod('searchSessions');
      if (!searchSessions) {
        errors.push('listSources: sessionQuery.searchSessions is unavailable');
        return { sessions, searchUsed, errors };
      }
      let found;
      try {
        found = await searchSessions({ query, limit }, execFor(signal));
      } catch (error) {
        rethrowIfAborted(signal, error);
        errors.push(`listSources: searchSessions failed: ${errorText(error)}`);
        return { sessions, searchUsed, errors };
      }
      throwIfAborted(signal);
      const items = isObject(found) && Array.isArray(found.items) ? found.items : [];
      candidates = collect(items.slice(0, limit), { dropSubagents: false, filterCwd: false });
    } else {
      const listSessions = getMethod('listSessions');
      if (!listSessions) {
        errors.push('listSources: sessionQuery.listSessions is unavailable');
        return { sessions, searchUsed, errors };
      }
      let found;
      try {
        found = await listSessions(signal);
      } catch (error) {
        rethrowIfAborted(signal, error);
        errors.push(`listSources: listSessions failed: ${errorText(error)}`);
        return { sessions, searchUsed, errors };
      }
      throwIfAborted(signal);
      const records = Array.isArray(found) ? found : [];
      candidates = collect(records, { dropSubagents: true, filterCwd: cwdFilter !== null }).slice(0, limit);
    }

    const titles = await fetchTitles(candidates.map((candidate) => candidate.id), signal, errors, 'listSources');
    throwIfAborted(signal);

    for (const candidate of candidates) {
      throwIfAborted(signal);
      const analysis = await readSurfaceFacts(candidate.id, signal, errors, 'listSources');
      const fallbackTitle =
        analysis && analysis.users.length > 0
          ? clipText(analysis.users[analysis.users.length - 1], TITLE_CHARS) || null
          : null;
      sessions.push({
        id: candidate.id,
        title: titles.get(candidate.id) ?? fallbackTitle,
        createdAt: finiteOrNull(candidate.header.createdAt) ?? (analysis ? analysis.firstTime : null),
        updatedAt: (analysis ? analysis.newestTime : null) ?? finiteOrNull(candidate.header.createdAt),
        cwd: isText(candidate.header.cwd) ? normalizeText(candidate.header.cwd) : null,
        live: candidate.record.live === true,
        persisted: candidate.record.persisted === true,
        origin: isText(candidate.header.origin) ? normalizeText(candidate.header.origin) : null,
        agentPreset: isText(candidate.header.agentPreset) ? normalizeText(candidate.header.agentPreset) : null,
        parentSession: isText(candidate.header.parentSession) ? normalizeText(candidate.header.parentSession) : null,
        matchSnippet: candidate.matchSnippet,
      });
    }

    return { sessions, searchUsed, errors };
  }

  /**
   * Condensed markdown digest for one session.
   *
   * @param {string} sessionId
   * @param {{ maxChars?: number, includeToolActivity?: boolean,
   *           signal?: AbortSignal }} [options]
   */
  async function digestSession(sessionId, options) {
    const opts = isObject(options) ? options : {};
    const signal = signalFor(opts);
    const errors = [];
    const maxChars = clamp(opts.maxChars, 500, 200_000, DEFAULT_DIGEST_CHARS);
    const includeToolActivity = opts.includeToolActivity !== false;
    const id = stringId(sessionId);
    throwIfAborted(signal);

    const loaded = await loadSession(id, signal, errors, 'digestSession');
    if (!loaded) {
      const markdown = `### Session ${codeSpan(id)} (${codeSpan(id)})\n`;
      return {
        id,
        title: null,
        createdAt: null,
        updatedAt: null,
        cwd: null,
        inheritedEventCount: 0,
        messageCount: 0,
        userMessages: 0,
        assistantMessages: 0,
        toolCalls: 0,
        toolErrors: 0,
        markdown,
        chars: markdown.length,
        truncated: false,
        errors,
      };
    }

    const { analysis } = loaded;
    const userBullets = dedupeConsecutive(analysis.users)
      .slice(0, MAX_DIGEST_MESSAGES)
      .map((text) => `- ${inline(text, USER_INLINE_CHARS)}`);
    const assistantBullets = analysis.assistants
      .slice(0, MAX_DIGEST_MESSAGES)
      .map((text) => `- ${collapseLines(truncateHead(text, ASSISTANT_INLINE_CHARS).text)}`);
    const activity = aggregateToolActivity(analysis);
    const toolErrors = analysis.results.reduce((count, result) => (result.isError ? count + 1 : count), 0);
    const messageCount = userBullets.length + assistantBullets.length;

    const lines = [];
    lines.push(`### Session ${codeSpan(loaded.title ?? id)} (${codeSpan(id)})`);
    lines.push(
      `- created: ${isoDate(loaded.createdAt) ?? 'unknown'}, cwd: ${codeSpan(loaded.cwd ?? '?')}, ` +
        `messages: ${messageCount}, tool calls: ${analysis.calls.length} (errors: ${toolErrors})`,
    );
    if (userBullets.length > 0) lines.push('', '**User requests**', ...userBullets);
    if (assistantBullets.length > 0) lines.push('', '**Assistant messages**', ...assistantBullets);
    if (includeToolActivity && (activity.items.length > 0 || activity.codes.length > 0)) {
      lines.push('', '**Tool activity**');
      for (const item of activity.items) {
        const errorSuffix = item.errors > 0 ? ` (errors: ${item.errors})` : '';
        lines.push(`- ${codeSpan(item.name)} × ${item.count}${errorSuffix}`);
      }
      if (activity.codes.length > 0) {
        lines.push(`- error codes: ${activity.codes.map((code) => codeSpan(code)).join(', ')}`);
      }
    }

    const fitted = fitMarkdown(`${lines.join('\n')}\n`, maxChars, 'this session');
    return {
      id,
      title: loaded.title,
      createdAt: loaded.createdAt,
      updatedAt: loaded.updatedAt,
      cwd: loaded.cwd,
      inheritedEventCount: loaded.inheritedEventCount,
      messageCount,
      userMessages: userBullets.length,
      assistantMessages: assistantBullets.length,
      toolCalls: analysis.calls.length,
      toolErrors,
      markdown: fitted.markdown,
      chars: fitted.markdown.length,
      truncated: fitted.truncated,
      errors,
    };
  }

  /**
   * Chronological transcript for the `context_read` tool.
   *
   * @param {string} sessionId
   * @param {{ maxChars?: number, includeToolActivity?: boolean,
   *           signal?: AbortSignal }} [options]
   */
  async function transcriptSession(sessionId, options) {
    const opts = isObject(options) ? options : {};
    const signal = signalFor(opts);
    const errors = [];
    const maxChars = clamp(opts.maxChars, 500, 200_000, DEFAULT_DIGEST_CHARS);
    const includeToolActivity = opts.includeToolActivity !== false;
    const id = stringId(sessionId);
    throwIfAborted(signal);

    const loaded = await loadSession(id, signal, errors, 'transcriptSession');
    if (!loaded) {
      const markdown = `# Session ${id} (${codeSpan(id)})\n`;
      return {
        id,
        title: null,
        createdAt: null,
        updatedAt: null,
        cwd: null,
        inheritedEventCount: 0,
        markdown,
        chars: markdown.length,
        truncated: false,
        errors,
      };
    }

    const { analysis } = loaded;
    const users = analysis.users.slice(0, MAX_TRANSCRIPT_MESSAGES);
    const assistants = analysis.assistants.slice(0, MAX_TRANSCRIPT_MESSAGES);
    const results = analysis.results.slice(0, MAX_TOOL_LINES);

    const lines = [];
    lines.push(`# Session ${loaded.title ?? id} (${codeSpan(id)})`);
    lines.push(`- created: ${isoDate(loaded.createdAt) ?? 'unknown'}, cwd: ${codeSpan(loaded.cwd ?? '?')}`);
    if (users.length > 0) {
      lines.push('', '## User');
      for (const text of users) lines.push('', truncateHead(text, TRANSCRIPT_MESSAGE_CHARS).text);
    }
    if (assistants.length > 0) {
      lines.push('', '## Assistant');
      for (const text of assistants) lines.push('', truncateHead(text, TRANSCRIPT_MESSAGE_CHARS).text);
    }
    if (includeToolActivity && results.length > 0) {
      lines.push('', '## Tool calls / results');
      for (const result of results) {
        const status = result.isError ? `ERROR${result.code ? ` ${result.code}` : ''}` : 'ok';
        const body = result.text ? inline(result.text, TOOL_RESULT_CHARS) : '(no output)';
        lines.push(`- ${codeSpan(result.name)} ${status} — ${body}`);
      }
    }

    const fitted = fitMarkdown(`${lines.join('\n')}\n`, maxChars);
    return {
      id,
      title: loaded.title,
      createdAt: loaded.createdAt,
      updatedAt: loaded.updatedAt,
      cwd: loaded.cwd,
      inheritedEventCount: loaded.inheritedEventCount,
      markdown: fitted.markdown,
      chars: fitted.markdown.length,
      truncated: fitted.truncated,
      errors,
    };
  }

  /**
   * Markdown "matches" section built from `searchSessions` + `searchEvents`.
   *
   * @param {{ query?: string, limit?: number, maxSessions?: number,
   *           maxSnippetsPerSession?: number, maxChars?: number,
   *           signal?: AbortSignal }} [options]
   */
  async function searchDigest(options) {
    const opts = isObject(options) ? options : {};
    const signal = signalFor(opts);
    const errors = [];
    const query = isText(opts.query) ? normalizeText(opts.query) : '';
    const maxSessions = clamp(opts.maxSessions, 1, 20, DEFAULT_SEARCH_SESSIONS);
    const maxSnippets = clamp(opts.maxSnippetsPerSession, 1, 20, DEFAULT_SEARCH_SNIPPETS);
    const eventLimit = clamp(opts.limit, 1, 200, DEFAULT_SEARCH_EVENTS);
    const maxChars = clamp(opts.maxChars, 500, 200_000, DEFAULT_SEARCH_CHARS);
    const empty = { query: '', sessions: [], markdown: '', chars: 0, errors };
    if (!query) {
      empty.errors.push('searchDigest: query is required');
      return empty;
    }
    throwIfAborted(signal);

    const searchSessions = getMethod('searchSessions');
    if (!searchSessions) {
      errors.push('searchDigest: sessionQuery.searchSessions is unavailable');
      return { query, sessions: [], markdown: '', chars: 0, errors };
    }
    let found;
    try {
      found = await searchSessions({ query, limit: maxSessions }, execFor(signal));
    } catch (error) {
      rethrowIfAborted(signal, error);
      errors.push(`searchDigest: searchSessions failed: ${errorText(error)}`);
      return { query, sessions: [], markdown: '', chars: 0, errors };
    }
    throwIfAborted(signal);

    const hits = isObject(found) && Array.isArray(found.items) ? found.items.slice(0, maxSessions) : [];
    const picked = [];
    const seenIds = new Set();
    for (const hit of hits) {
      if (!isObject(hit)) continue;
      const header = isObject(hit.header) ? hit.header : hit;
      const id = stringId(header.id);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      picked.push({ id, header, hit });
    }

    const titles = await fetchTitles(picked.map((entry) => entry.id), signal, errors, 'searchDigest');
    throwIfAborted(signal);

    const sessions = [];
    const searchEvents = getMethod('searchEvents');
    for (const entry of picked) {
      throwIfAborted(signal);
      const fallbackSnippet =
        isObject(entry.hit.bestMatch) && isText(entry.hit.bestMatch.snippet)
          ? clipText(entry.hit.bestMatch.snippet, SEARCH_SNIPPET_CHARS)
          : '';
      const snippets = [];
      let header = entry.header;
      if (searchEvents) {
        try {
          const result = await searchEvents({ sessionId: entry.id, query, limit: eventLimit }, execFor(signal));
          if (isObject(result) && isObject(result.session)) header = result.session;
          const items = isObject(result) && Array.isArray(result.items) ? result.items : [];
          for (const item of items) {
            if (snippets.length >= maxSnippets) break;
            const snippet = isObject(item) && isText(item.snippet) ? clipText(item.snippet, SEARCH_SNIPPET_CHARS) : '';
            if (snippet && !snippets.includes(snippet)) snippets.push(snippet);
          }
        } catch (error) {
          rethrowIfAborted(signal, error);
          errors.push(`searchDigest: searchEvents(${entry.id}) failed: ${errorText(error)}`);
        }
      }
      throwIfAborted(signal);
      if (snippets.length === 0 && fallbackSnippet) snippets.push(fallbackSnippet);
      sessions.push({
        id: entry.id,
        title: titles.get(entry.id) ?? null,
        createdAt: finiteOrNull(header.createdAt) ?? null,
        cwd: isText(header.cwd) ? normalizeText(header.cwd) : null,
        snippets: snippets.slice(0, maxSnippets),
      });
    }

    const lines = [`### Matches for "${clipText(query, 200)}"`];
    for (const session of sessions) {
      const date = isoDate(session.createdAt) ?? 'unknown';
      lines.push(`#### ${session.title ?? session.id} (${codeSpan(session.id)}, ${date}, cwd ${codeSpan(session.cwd ?? '?')})`);
      if (session.snippets.length === 0) {
        lines.push('- (no snippet returned)');
      } else {
        for (const snippet of session.snippets) lines.push(`- ${snippet}`);
      }
      lines.push('');
    }
    const fitted = fitMarkdown(`${lines.join('\n')}`, maxChars);
    return { query, sessions, markdown: fitted.markdown, chars: fitted.markdown.length, errors };
  }

  return { listSources, digestSession, searchDigest, transcriptSession };
}
