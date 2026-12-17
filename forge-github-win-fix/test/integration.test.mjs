/** Windows integration test: fake gh shim (.cmd) + patched provider (skipped on other platforms). */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundleDir = path.resolve(here, '..');
const isWindows = process.platform === 'win32';

async function loadBundle() {
  const execaPath = path.join(bundleDir, 'node_modules', 'execa', 'index.js');
  const { execa } = await import(pathToFileURL(execaPath).href);
  const mod = await import(pathToFileURL(path.join(bundleDir, 'index.js')).href);
  return { execa, mod };
}

function makeCtx() {
  const holder = {};
  const ctx = {
    forge: { register(provider) { holder.provider = provider; return { replace() {} }; } },
    on() {},
    inject() {},
    effect() {},
  };
  return { ctx, holder };
}

test('Windows: multi-line query arg fails raw execa(.cmd) but succeeds through the patched provider', { skip: !isWindows }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-win-fix-'));
  const fakeCmd = path.join(tmp, 'fake-gh.cmd');
  const body = JSON.stringify({ data: {
    review: { issueCount: 1 }, authored: { issueCount: 2 }, involved: { issueCount: 3 },
    viewer: { login: 'tester' }, search: { issueCount: 0, nodes: [] },
  } });
  fs.writeFileSync(fakeCmd, ['@echo off', 'echo ' + body, ''].join('\r\n'), 'utf8');
  try {
    const { execa, mod } = await loadBundle();
    // 1) reproduce the original failure: execa + .cmd shim + multi-line query argument
    let rawErr = null;
    try {
      await execa(fakeCmd, ['api', 'graphql', '-f', 'query=query($q: String!) {\n  viewer { login }\n}'], { reject: false });
    } catch (error) { rawErr = error; }
    assert.ok(rawErr && /line break/i.test(String(rawErr.message)), 'expected the Windows line-break error');
    // 2) patched provider with the same shim
    const { ctx, holder } = makeCtx();
    mod.apply(ctx, mod.Config({ ghCommand: fakeCmd }));
    const signal = new AbortController().signal;
    const counts = await holder.provider.countForViewer('github.com', signal);
    assert.ok(counts instanceof Map);
    assert.deepEqual([...counts], [['review-requested', 1], ['authored', 2], ['involved', 3]]);
    const list = await holder.provider.listForViewer({
      host: 'github.com', filter: 'review-requested', state: 'open', order: 'updated',
      repository: null, author: null, limit: 10,
    }, signal);
    assert.equal(list.viewer, 'tester');
    assert.equal(list.total, 0);
    // 3) a missing gh returns a failure object instead of throwing the line-break TypeError
    const second = makeCtx();
    mod.apply(second.ctx, mod.Config({ ghCommand: 'gh-not-installed-xyz' }));
    const failure = await second.holder.provider.countForViewer('github.com', signal);
    assert.equal(failure instanceof Map, false);
    assert.equal(typeof failure.code, 'string');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
