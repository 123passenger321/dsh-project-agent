/**
 * Offline tests for lib/session-context.js.
 *
 * Run: node test/session-context.test.mjs
 * Uses a fake `sessionQuery` service only; no filesystem, no network.
 */

import assert from 'node:assert/strict';
import process from 'node:process';

import { createSessionContext } from '../lib/session-context.js';

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const HEADER = {
  s1: {
    version: 1,
    id: 's1',
    createdAt: 1_700_000_000_000,
    cwd: 'C:/work/proj',
    isSeeded: false,
    agentPreset: 'coder',
  },
  s2: {
    version: 1,
    id: 's2',
    createdAt: 1_699_900_000_000,
    cwd: 'C:/work/proj',
    isSeeded: false,
  },
  s3: {
    version: 1,
    id: 's3',
    createdAt: 1_699_800_000_000,
    cwd: 'C:/other',
    isSeeded: true,
    origin: 'subagent',
    delegationDepth: 1,
    parentSession: 's1',
  },
};

const RECORDS = [
  { header: HEADER.s1, live: true, persisted: true },
  { header: HEADER.s2, live: false, persisted: true },
  { header: HEADER.s3, live: false, persisted: true },
];

const TITLES = {
  s1: { title: 'Fix login retry', messageSeqs: [1], source: 'auto', eventSeq: 1, updatedAt: 1_700_000_000_100 },
  s3: { title: 'Research task', messageSeqs: [1], source: 'auto', eventSeq: 1, updatedAt: 1_699_800_000_100 },
};

const SURFACES = {
  s1: {
    session: HEADER.s1,
    inheritedEventCount: 2,
    capturedThroughSeq: 10,
    events: [
      {
        type: 'user/message',
        seq: 1,
        time: 1_700_000_000_100,
        data: { role: 'user', content: [{ type: 'text', text: 'Please fix the login retry loop' }] },
      },
      {
        type: 'assistant/message',
        seq: 2,
        time: 1_700_000_000_200,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'SECRET_REASONING' },
              { type: 'text', text: 'Looking at the retry code.' },
              { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"login.js"}' },
            ],
          },
        },
      },
      {
        type: 'tool/result',
        seq: 3,
        time: 1_700_000_000_300,
        data: {
          message: {
            role: 'tool',
            content: [{ type: 'text', text: 'retry loop at line 42' }],
            source: { kind: 'tool', callId: 'c1' },
          },
        },
      },
      {
        type: 'assistant/message',
        seq: 4,
        time: 1_700_000_000_400,
        data: {
          message: {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'c2', name: 'edit_file', arguments: '{}' }],
          },
        },
      },
      {
        type: 'tool/result',
        seq: 5,
        time: 1_700_000_000_500,
        data: {
          message: { role: 'tool', content: [], isError: true, source: { kind: 'tool', callId: 'c2' } },
          error: { name: 'ToolError', code: 'EACCES' },
        },
      },
      {
        type: 'user/message',
        seq: 6,
        time: 1_700_000_000_600,
        data: { role: 'user', content: [{ type: 'text', text: '请检查缓存' }] },
      },
      {
        type: 'user/message',
        seq: 7,
        time: 1_700_000_000_700,
        data: { role: 'user', content: [{ type: 'text', text: '请检查缓存' }] },
      },
      { type: 'developer/message', seq: 8, time: 1_700_000_000_800, data: { content: [] } },
      {
        type: 'assistant/message',
        seq: 9,
        time: 1_700_000_000_900,
        data: {
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
        },
      },
      {
        type: 'tool/result',
        seq: 10,
        time: 1_700_000_001_000,
        data: {
          message: {
            role: 'tool',
            content: [{ type: 'text', text: 'orphan result' }],
            source: { kind: 'tool', callId: 'cZZ' },
          },
        },
      },
    ],
  },
  s2: {
    session: HEADER.s2,
    inheritedEventCount: 0,
    capturedThroughSeq: 3,
    // Deliberately out of order: the module must sort by seq.
    events: [
      {
        type: 'user/message',
        seq: 3,
        time: 1_699_900_000_300,
        data: { role: 'user', content: [{ type: 'text', text: 'Latest request UNIQUE_LATEST' }] },
      },
      {
        type: 'user/message',
        seq: 1,
        time: 1_699_900_000_100,
        data: { role: 'user', content: [{ type: 'text', text: 'First request' }] },
      },
      {
        type: 'assistant/message',
        seq: 2,
        time: 1_699_900_000_200,
        data: {
          message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] },
        },
      },
    ],
  },
  s3: {
    session: HEADER.s3,
    inheritedEventCount: 1,
    capturedThroughSeq: 1,
    events: [
      {
        type: 'user/message',
        seq: 1,
        time: 1_699_800_000_100,
        data: { role: 'user', content: [{ type: 'text', text: 'Subagent secret work' }] },
      },
    ],
  },
};

const LONG_SNIPPET = 'x'.repeat(500);

const BIG_SURFACE = {
  session: { version: 1, id: 'big', createdAt: 1_650_000_000_000, cwd: 'C:/big', isSeeded: false },
  inheritedEventCount: 0,
  capturedThroughSeq: 2,
  events: [
    {
      type: 'user/message',
      seq: 1,
      time: 1_650_000_000_100,
      data: { role: 'user', content: [{ type: 'text', text: `BIGUSER ${'detail '.repeat(400)}` }] },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1_650_000_000_200,
      data: {
        message: { role: 'assistant', content: [{ type: 'text', text: `BIGASSISTANT ${'answer '.repeat(400)}` }] },
      },
    },
  ],
};

const SEARCH_HITS = [
  {
    header: HEADER.s1,
    live: true,
    persisted: true,
    bestMatch: {
      sessionId: 's1',
      seq: 1,
      type: 'user/message',
      time: 1_700_000_000_100,
      surface: true,
      snippet: '  fix  the LOGIN   retry loop  ',
    },
  },
  {
    header: HEADER.s2,
    live: false,
    persisted: true,
    bestMatch: {
      sessionId: 's2',
      seq: 3,
      type: 'user/message',
      time: 1_699_900_000_300,
      surface: true,
      snippet: 'Latest request UNIQUE_LATEST',
    },
  },
];

const EVENT_HITS = [
  { sessionId: 's1', seq: 1, type: 'user/message', time: 1_700_000_000_100, surface: true, snippet: '  retry   loop  ' },
  { sessionId: 's1', seq: 2, type: 'assistant/message', time: 1_700_000_000_200, surface: true, snippet: LONG_SNIPPET },
  { sessionId: 's1', seq: 3, type: 'user/message', time: 1_700_000_000_300, surface: true, snippet: 'third retry' },
  { sessionId: 's1', seq: 4, type: 'user/message', time: 1_700_000_000_400, surface: true, snippet: 'fourth retry' },
  { sessionId: 's1', seq: 5, type: 'user/message', time: 1_700_000_000_500, surface: true, snippet: 'fifth retry' },
  { sessionId: 's1', seq: 6, type: 'user/message', time: 1_700_000_000_600, surface: true, snippet: 'sixth retry' },
  { sessionId: 's1', seq: 7, type: 'user/message', time: 1_700_000_000_700, surface: true, snippet: 'seventh retry' },
];

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === 'object' && value !== null) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = clone(entry);
    return out;
  }
  return value;
}

function createFakeSessionQuery() {
  const calls = {
    listSessions: [],
    readSurface: [],
    readTitle: [],
    readTitleSnapshots: [],
    searchSessions: [],
    searchEvents: [],
  };
  const sessionQuery = {
    async listSessions(signal) {
      calls.listSessions.push(signal);
      return clone(RECORDS);
    },
    async readSurface(sessionId) {
      calls.readSurface.push(sessionId);
      if (sessionId === 's3') throw new Error('surface boom s3');
      const surface = SURFACES[sessionId];
      if (!surface) return { session: {}, inheritedEventCount: 0, capturedThroughSeq: null, events: [] };
      return clone(surface);
    },
    async readTitle(sessionId, signal) {
      calls.readTitle.push({ sessionId, signal });
      return clone(TITLES[sessionId]);
    },
    async readTitleSnapshots(sessionIds, signal) {
      calls.readTitleSnapshots.push({ ids: [...sessionIds], signal });
      return sessionIds.map((sessionId) => {
        if (sessionId === 's2') return { sessionId, status: 'rejected', reason: new Error('title rejected') };
        return { sessionId, status: 'fulfilled', value: { session: HEADER[sessionId], title: TITLES[sessionId] } };
      });
    },
    async searchSessions(request, exec) {
      calls.searchSessions.push({ request, exec });
      return { items: clone(SEARCH_HITS) };
    },
    async searchEvents(request, exec) {
      calls.searchEvents.push({ request, exec });
      if (request.sessionId === 's2') throw new Error('search-events-boom');
      return { items: clone(EVENT_HITS), session: clone(HEADER.s1) };
    },
  };
  return { sessionQuery, calls };
}

/* ------------------------------------------------------------------ */
/* check harness                                                       */
/* ------------------------------------------------------------------ */

let checks = 0;

function check(label, fn) {
  try {
    fn();
  } catch (error) {
    console.error(`not ok - ${label}`);
    throw error;
  }
  checks += 1;
}

async function checkAsync(label, fn) {
  try {
    await fn();
  } catch (error) {
    console.error(`not ok - ${label}`);
    throw error;
  }
  checks += 1;
}

async function expectRejects(label, promise, pattern) {
  await checkAsync(label, async () => {
    let rejected = false;
    try {
      await promise;
    } catch (error) {
      rejected = true;
      assert.match(String(error && error.message !== undefined ? error.message : error), pattern);
    }
    assert.equal(rejected, true, 'expected the promise to reject');
  });
}

/* ------------------------------------------------------------------ */
/* tests                                                               */
/* ------------------------------------------------------------------ */

async function main() {
  const fake = createFakeSessionQuery();
  const ctx = createSessionContext({ sessionQuery: fake.sessionQuery });
  const { calls } = fake;
  const bigCtx = createSessionContext({
    sessionQuery: {
      async readSurface() {
        return clone(BIG_SURFACE);
      },
      async readTitle() {
        return undefined;
      },
    },
  });

  /* 1. listSources — plain listing ------------------------------------ */
  const list = await ctx.listSources({});
  check('listSources returns exact top-level keys', () => {
    assert.deepEqual(Object.keys(list).sort(), ['errors', 'searchUsed', 'sessions']);
  });
  check('listSources hides subagents by default', () => {
    assert.deepEqual(list.sessions.map((session) => session.id), ['s1', 's2']);
  });
  check('listSources searchUsed=false', () => assert.equal(list.searchUsed, false));
  check('listSources has no errors for readable sessions', () => assert.deepEqual(list.errors, []));

  const first = list.sessions[0];
  check('listSources session keys are exact', () => {
    assert.deepEqual(
      Object.keys(first).sort(),
      [
        'id',
        'title',
        'createdAt',
        'updatedAt',
        'cwd',
        'live',
        'persisted',
        'origin',
        'agentPreset',
        'parentSession',
        'matchSnippet',
      ].sort(),
    );
  });
  check('listSources title comes from readTitleSnapshots', () => assert.equal(first.title, 'Fix login retry'));
  check('listSources createdAt from header', () => assert.equal(first.createdAt, 1_700_000_000_000));
  check('listSources updatedAt is newest event time', () => assert.equal(first.updatedAt, 1_700_000_001_000));
  check('listSources cwd', () => assert.equal(first.cwd, 'C:/work/proj'));
  check('listSources live/persisted flags', () => {
    assert.equal(first.live, true);
    assert.equal(first.persisted, true);
  });
  check('listSources agentPreset', () => assert.equal(first.agentPreset, 'coder'));
  check('listSources matchSnippet null without query', () => assert.equal(first.matchSnippet, null));
  check('listSources origin/parentSession null when absent', () => {
    assert.equal(first.origin, null);
    assert.equal(first.parentSession, null);
  });

  const second = list.sessions[1];
  check('listSources title fallback uses newest user request (seq-sorted)', () => {
    assert.equal(second.title, 'Latest request UNIQUE_LATEST');
  });
  check('listSources fallback createdAt from header', () => assert.equal(second.createdAt, 1_699_900_000_000));

  /* 2. listSources — includeSubagents + error isolation ---------------- */
  const withSubagents = await ctx.listSources({ includeSubagents: true });
  check('includeSubagents keeps the subagent session', () => {
    assert.deepEqual(withSubagents.sessions.map((session) => session.id), ['s1', 's2', 's3']);
  });
  check('subagent metadata is surfaced', () => {
    const subagent = withSubagents.sessions[2];
    assert.equal(subagent.origin, 'subagent');
    assert.equal(subagent.parentSession, 's1');
    assert.equal(subagent.title, 'Research task');
  });
  check('unreadable surface is isolated into errors', () => {
    assert.equal(withSubagents.errors.length, 1);
    assert.match(withSubagents.errors[0], /readSurface\(s3\) failed/u);
    assert.match(withSubagents.errors[0], /surface boom s3/u);
  });
  check('failed surface falls back to header createdAt for updatedAt', () => {
    assert.equal(withSubagents.sessions[2].updatedAt, 1_699_800_000_000);
  });

  /* 3. listSources — filters and clamps ------------------------------- */
  const byCwd = await ctx.listSources({ cwd: 'C:/work/proj', includeSubagents: true });
  check('cwd filter is exact', () => {
    assert.deepEqual(byCwd.sessions.map((session) => session.id), ['s1', 's2']);
    assert.deepEqual(byCwd.errors, []);
  });
  const excluded = await ctx.listSources({ excludeIds: ['s2'] });
  check('excludeIds drops ids', () => assert.deepEqual(excluded.sessions.map((session) => session.id), ['s1']));
  const limitLow = await ctx.listSources({ limit: 0 });
  check('limit clamps up to 1', () => assert.equal(limitLow.sessions.length, 1));
  const limitHigh = await ctx.listSources({ limit: 500 });
  check('limit clamps to available sessions', () => assert.equal(limitHigh.sessions.length, 2));

  /* 4. listSources — query mode --------------------------------------- */
  const byQuery = await ctx.listSources({ query: 'retry' });
  check('query mode sets searchUsed', () => assert.equal(byQuery.searchUsed, true));
  check('query mode keeps hit order', () => {
    assert.deepEqual(byQuery.sessions.map((session) => session.id), ['s1', 's2']);
  });
  check('query mode normalizes matchSnippet', () => {
    assert.equal(byQuery.sessions[0].matchSnippet, 'fix the LOGIN retry loop');
  });
  check('query mode gets title via snapshots', () => assert.equal(byQuery.sessions[0].title, 'Fix login retry'));
  check('query mode falls back to surface title when snapshot rejected', () => {
    assert.equal(byQuery.sessions[1].title, 'Latest request UNIQUE_LATEST');
  });
  check('searchSessions request shape', () => {
    const last = calls.searchSessions[calls.searchSessions.length - 1];
    assert.equal(last.request.query, 'retry');
    assert.equal(last.request.limit, 20);
  });

  const listAgain = await ctx.listSources({});
  check('listSources is deterministic', () => assert.deepEqual(listAgain, list));

  /* 5. digestSession — happy path ------------------------------------- */
  const digest = await ctx.digestSession('s1');
  check('digest returns exact keys', () => {
    assert.deepEqual(
      Object.keys(digest).sort(),
      [
        'id',
        'title',
        'createdAt',
        'updatedAt',
        'cwd',
        'inheritedEventCount',
        'messageCount',
        'userMessages',
        'assistantMessages',
        'toolCalls',
        'toolErrors',
        'markdown',
        'chars',
        'truncated',
        'errors',
      ].sort(),
    );
  });
  check('digest counts', () => {
    assert.equal(digest.userMessages, 2, 'consecutive duplicate user messages are deduped');
    assert.equal(digest.assistantMessages, 2);
    assert.equal(digest.messageCount, 4);
    assert.equal(digest.toolCalls, 2);
    assert.equal(digest.toolErrors, 1);
  });
  check('digest inheritedEventCount', () => assert.equal(digest.inheritedEventCount, 2));
  check('digest heading', () => {
    assert.ok(digest.markdown.startsWith('### Session `Fix login retry` (`s1`)\n'));
  });
  check('digest metadata line', () => {
    assert.ok(
      digest.markdown.includes(
        '- created: 2023-11-14T22:13:20Z, cwd: `C:/work/proj`, messages: 4, tool calls: 2 (errors: 1)',
      ),
    );
  });
  check('digest user requests section', () => {
    assert.ok(digest.markdown.includes('**User requests**'));
    assert.ok(digest.markdown.includes('- Please fix the login retry loop'));
  });
  check('digest dedupes consecutive identical user messages', () => {
    assert.equal((digest.markdown.match(/请检查缓存/gu) ?? []).length, 1);
  });
  check('digest assistant section', () => {
    assert.ok(digest.markdown.includes('**Assistant messages**'));
    assert.ok(digest.markdown.includes('- Looking at the retry code.'));
  });
  check('digest never renders reasoning', () => assert.ok(!digest.markdown.includes('SECRET_REASONING')));
  check('digest maps tool names from call ids', () => assert.ok(digest.markdown.includes('`read_file` × 1')));
  check('digest attributes tool errors', () => {
    assert.ok(digest.markdown.includes('`edit_file` × 1 (errors: 1)'));
  });
  check('digest lists distinct error codes once', () => {
    assert.ok(digest.markdown.includes('- error codes: `EACCES`'));
    assert.equal((digest.markdown.match(/EACCES/gu) ?? []).length, 1);
  });
  check('digest defaults unknown tool names', () => assert.ok(digest.markdown.includes('`unknown` × 1')));
  check('digest omits tool result text', () => assert.ok(!digest.markdown.includes('retry loop at line 42')));
  check('digest chars matches markdown length', () => assert.equal(digest.chars, digest.markdown.length));
  check('digest not truncated by default', () => assert.equal(digest.truncated, false));
  check('digest markdown is LF only', () => assert.ok(!digest.markdown.includes('\r')));
  check('digest has no errors', () => assert.deepEqual(digest.errors, []));

  /* 6. digestSession — tool activity toggle --------------------------- */
  const digestNoTools = await ctx.digestSession('s1', { includeToolActivity: false });
  check('includeToolActivity=false omits the subsection', () => {
    assert.ok(!digestNoTools.markdown.includes('**Tool activity**'));
    assert.equal(digestNoTools.toolCalls, 2, 'counts are still reported');
    assert.equal(digestNoTools.toolErrors, 1);
  });

  /* 7. digestSession — budget truncation ------------------------------ */
  const digestTiny = await bigCtx.digestSession('big', { maxChars: 500 });
  check('digest truncates to the budget', () => {
    assert.equal(digestTiny.truncated, true);
    assert.ok(digestTiny.chars <= 500, `chars=${digestTiny.chars}`);
    assert.equal(digestTiny.chars, digestTiny.markdown.length);
  });
  check('digest appends the session truncation marker', () => {
    assert.match(digestTiny.markdown, /…\[truncated \d+ chars of this session\]$/u);
  });
  const digestClamped = await ctx.digestSession('s1', { maxChars: 1 });
  check('digest maxChars clamps to 500 minimum', () => assert.ok(digestClamped.chars <= 500));

  /* 8. digestSession — error isolation --------------------------------- */
  const digestBroken = await ctx.digestSession('s3');
  check('digest isolates readSurface failures', () => {
    assert.equal(digestBroken.id, 's3');
    assert.equal(digestBroken.errors.length, 1);
    assert.match(digestBroken.errors[0], /digestSession\(s3\): readSurface failed/u);
    assert.ok(digestBroken.markdown.includes('`s3`'));
    assert.equal(digestBroken.chars, digestBroken.markdown.length);
    assert.equal(digestBroken.truncated, false);
    assert.equal(digestBroken.title, null);
    assert.equal(digestBroken.messageCount, 0);
  });

  /* 9. digestSession — sorted chronology + title fallback -------------- */
  const digestS2 = await ctx.digestSession('s2');
  check('digest title falls back to newest user request', () => {
    assert.equal(digestS2.title, 'Latest request UNIQUE_LATEST');
  });
  check('digest renders user requests in seq order', () => {
    const firstIndex = digestS2.markdown.indexOf('- First request');
    const latestIndex = digestS2.markdown.indexOf('- Latest request UNIQUE_LATEST');
    assert.ok(firstIndex >= 0 && latestIndex >= 0);
    assert.ok(firstIndex < latestIndex);
  });
  check('digest s2 counts', () => {
    assert.equal(digestS2.userMessages, 2);
    assert.equal(digestS2.assistantMessages, 1);
    assert.equal(digestS2.toolCalls, 0);
    assert.equal(digestS2.toolErrors, 0);
    assert.ok(!digestS2.markdown.includes('**Tool activity**'));
  });

  /* 10. transcriptSession --------------------------------------------- */
  const transcript = await ctx.transcriptSession('s1');
  check('transcript returns exact keys', () => {
    assert.deepEqual(
      Object.keys(transcript).sort(),
      ['id', 'title', 'createdAt', 'updatedAt', 'cwd', 'inheritedEventCount', 'markdown', 'chars', 'truncated', 'errors'].sort(),
    );
  });
  check('transcript omits digest count fields', () => {
    for (const key of ['messageCount', 'userMessages', 'assistantMessages', 'toolCalls', 'toolErrors']) {
      assert.ok(!(key in transcript), `unexpected key ${key}`);
    }
  });
  check('transcript heading', () => assert.ok(transcript.markdown.startsWith('# Session Fix login retry (`s1`)\n')));
  check('transcript sections', () => {
    for (const heading of ['## User', '## Assistant', '## Tool calls / results']) {
      assert.ok(transcript.markdown.includes(heading), `missing ${heading}`);
    }
  });
  check('transcript keeps tool result text', () => {
    assert.ok(transcript.markdown.includes('`read_file` ok — retry loop at line 42'));
  });
  check('transcript renders tool error code', () => {
    assert.ok(transcript.markdown.includes('`edit_file` ERROR EACCES — (no output)'));
  });
  check('transcript maps unknown call ids', () => {
    assert.ok(transcript.markdown.includes('`unknown` ok — orphan result'));
  });
  check('transcript never renders reasoning', () => assert.ok(!transcript.markdown.includes('SECRET_REASONING')));
  check('transcript keeps non-ASCII text verbatim', () => {
    assert.equal((transcript.markdown.match(/请检查缓存/gu) ?? []).length, 2, 'transcripts do not dedupe');
  });
  check('transcript chars matches markdown length', () => assert.equal(transcript.chars, transcript.markdown.length));
  check('transcript is not truncated by default', () => assert.equal(transcript.truncated, false));
  check('transcript markdown is LF only', () => assert.ok(!transcript.markdown.includes('\r')));

  const transcriptTiny = await bigCtx.transcriptSession('big', { maxChars: 500 });
  check('transcript truncates to the budget', () => {
    assert.equal(transcriptTiny.truncated, true);
    assert.ok(transcriptTiny.chars <= 500);
    assert.match(transcriptTiny.markdown, /…\[truncated \d+ chars\]$/u);
  });
  const transcriptNoTools = await ctx.transcriptSession('s1', { includeToolActivity: false });
  check('transcript can omit tool activity', () => {
    assert.ok(!transcriptNoTools.markdown.includes('## Tool calls / results'));
  });
  const transcriptBroken = await ctx.transcriptSession('s3');
  check('transcript isolates readSurface failures', () => {
    assert.equal(transcriptBroken.errors.length, 1);
    assert.match(transcriptBroken.errors[0], /transcriptSession\(s3\): readSurface failed/u);
    assert.ok(transcriptBroken.markdown.startsWith('# Session s3'));
    assert.equal(transcriptBroken.chars, transcriptBroken.markdown.length);
  });

  /* 11. searchDigest -------------------------------------------------- */
  const search = await ctx.searchDigest({ query: 'retry' });
  check('searchDigest exact top-level keys', () => {
    assert.deepEqual(Object.keys(search).sort(), ['query', 'sessions', 'markdown', 'chars', 'errors'].sort());
  });
  check('searchDigest echoes the query', () => assert.equal(search.query, 'retry'));
  check('searchDigest sessions', () => {
    assert.deepEqual(search.sessions.map((session) => session.id), ['s1', 's2']);
  });
  check('searchDigest session keys are exact', () => {
    assert.deepEqual(Object.keys(search.sessions[0]).sort(), ['id', 'title', 'createdAt', 'cwd', 'snippets'].sort());
  });
  check('searchDigest caps snippets per session', () => assert.equal(search.sessions[0].snippets.length, 5));
  check('searchDigest normalizes snippets', () => assert.equal(search.sessions[0].snippets[0], 'retry loop'));
  check('searchDigest hard-caps snippets at 400 chars', () => {
    assert.equal(search.sessions[0].snippets[1].length, 400);
    assert.ok(search.sessions[0].snippets[1].endsWith('…'));
  });
  check('searchDigest falls back to bestMatch snippet', () => {
    assert.deepEqual(search.sessions[1].snippets, ['Latest request UNIQUE_LATEST']);
  });
  check('searchDigest isolates per-session search failures', () => {
    assert.equal(search.errors.length, 1);
    assert.match(search.errors[0], /searchEvents\(s2\) failed/u);
    assert.match(search.errors[0], /search-events-boom/u);
  });
  check('searchDigest markdown heading', () => {
    assert.equal(search.markdown.split('\n')[0], '### Matches for "retry"');
  });
  check('searchDigest session subheading', () => {
    assert.ok(search.markdown.includes('#### Fix login retry (`s1`, 2023-11-14T22:13:20Z, cwd `C:/work/proj`)'));
  });
  check('searchDigest snippet bullets are bounded', () => {
    for (const line of search.markdown.split('\n')) {
      if (line.startsWith('- ')) assert.ok(line.length <= 402, `snippet line too long: ${line.length}`);
    }
  });
  check('searchDigest chars matches markdown length', () => assert.equal(search.chars, search.markdown.length));
  check('searchDigest createdAt from search event session header', () => {
    assert.equal(search.sessions[0].createdAt, 1_700_000_000_000);
  });

  const searchAgain = await ctx.searchDigest({ query: 'retry' });
  check('searchDigest is deterministic', () => assert.deepEqual(searchAgain, search));

  const searchEmpty = await ctx.searchDigest({});
  check('searchDigest requires a query', () => {
    assert.deepEqual(searchEmpty.sessions, []);
    assert.equal(searchEmpty.markdown, '');
    assert.equal(searchEmpty.errors.length, 1);
  });

  const searchTiny = await ctx.searchDigest({ query: 'retry', maxChars: 500 });
  check('searchDigest respects maxChars', () => {
    assert.ok(searchTiny.chars <= 500);
    assert.equal(searchTiny.chars, searchTiny.markdown.length);
  });

  /* 12. cancellation -------------------------------------------------- */
  const preAborted = new AbortController();
  preAborted.abort(new Error('cancelled by test'));
  await expectRejects(
    'pre-aborted signal rejects listSources',
    ctx.listSources({ signal: preAborted.signal }),
    /cancelled by test/u,
  );

  const midAbort = new AbortController();
  const abortingCtx = createSessionContext({
    sessionQuery: {
      async readSurface() {
        midAbort.abort(new Error('mid-flight abort'));
        throw new Error('surface failed anyway');
      },
      async readTitle() {
        return undefined;
      },
    },
  });
  await expectRejects(
    'in-flight abort is re-thrown, not swallowed',
    abortingCtx.digestSession('s1', { signal: midAbort.signal }),
    /mid-flight abort/u,
  );

  /* 13. signal forwarding --------------------------------------------- */
  const forward = new AbortController();
  await ctx.digestSession('s1', { signal: forward.signal });
  check('signal is forwarded to readTitle', () => {
    assert.equal(calls.readTitle[calls.readTitle.length - 1].signal, forward.signal);
  });
  const listSignal = new AbortController();
  await ctx.listSources({ signal: listSignal.signal });
  check('signal is forwarded to listSessions', () => {
    assert.equal(calls.listSessions[calls.listSessions.length - 1], listSignal.signal);
  });
  const searchSignal = new AbortController();
  await ctx.listSources({ query: 'retry', signal: searchSignal.signal });
  check('signal is forwarded to searchSessions as exec.signal', () => {
    const last = calls.searchSessions[calls.searchSessions.length - 1];
    assert.equal(last.exec.signal, searchSignal.signal);
  });
  const serviceSignal = new AbortController();
  const serviceCtx = createSessionContext({ sessionQuery: fake.sessionQuery, signal: serviceSignal.signal });
  await serviceCtx.digestSession('s1');
  check('factory-level signal is used as default', () => {
    assert.equal(calls.readTitle[calls.readTitle.length - 1].signal, serviceSignal.signal);
  });

  /* 14. degraded / malformed inputs ----------------------------------- */
  const bare = createSessionContext();
  await checkAsync('factory works without services', async () => {
    const result = await bare.listSources({});
    assert.deepEqual(result.sessions, []);
    assert.equal(result.errors.length, 1);
    const digestBare = await bare.digestSession('x');
    assert.match(digestBare.errors[0], /readSurface is unavailable/u);
    assert.equal(digestBare.chars, digestBare.markdown.length);
    const transcriptBare = await bare.transcriptSession('x');
    assert.equal(transcriptBare.errors.length, 1);
    const searchBare = await bare.searchDigest({ query: 'x' });
    assert.equal(searchBare.errors.length, 1);
  });

  const titleBroken = createSessionContext({
    sessionQuery: {
      async listSessions() {
        return [RECORDS[0]];
      },
      async readTitleSnapshots() {
        throw new Error('titles boom');
      },
      async readSurface(sessionId) {
        return clone(SURFACES[sessionId]);
      },
    },
  });
  const titleBrokenResult = await titleBroken.listSources({});
  check('readTitleSnapshots failure is isolated', () => {
    assert.equal(titleBrokenResult.errors.length, 1);
    assert.match(titleBrokenResult.errors[0], /titles boom/u);
    assert.equal(titleBrokenResult.sessions.length, 1);
    assert.equal(titleBrokenResult.sessions[0].title, '请检查缓存');
  });

  const searchBroken = createSessionContext({
    sessionQuery: {
      async searchSessions() {
        throw new Error('search boom');
      },
    },
  });
  const searchBrokenResult = await searchBroken.listSources({ query: 'x' });
  check('searchSessions failure is isolated', () => {
    assert.deepEqual(searchBrokenResult.sessions, []);
    assert.equal(searchBrokenResult.searchUsed, true);
    assert.equal(searchBrokenResult.errors.length, 1);
    assert.match(searchBrokenResult.errors[0], /search boom/u);
  });

  const malformed = createSessionContext({
    sessionQuery: {
      async readSurface() {
        return { events: [null, {}, { type: 'user/message', seq: 1, time: 5, data: {} }] };
      },
      async readTitle() {
        return undefined;
      },
    },
  });
  const malformedDigest = await malformed.digestSession('mx');
  check('malformed surface data never throws', () => {
    assert.deepEqual(malformedDigest.errors, []);
    assert.equal(malformedDigest.userMessages, 0);
    assert.equal(malformedDigest.assistantMessages, 0);
    assert.equal(malformedDigest.title, null);
    assert.equal(malformedDigest.createdAt, 5);
    assert.ok(malformedDigest.markdown.includes('`mx`'));
    assert.equal(malformedDigest.chars, malformedDigest.markdown.length);
  });
}

main()
  .then(() => {
    console.log(`ok ${checks} checks`);
  })
  .catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  });
