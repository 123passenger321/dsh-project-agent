/**
 * Offline tests for lib/local-context.js.
 *
 * The fake `fs` service is implemented over real files in `node:os.tmpdir()`
 * and mirrors the Host contract: resolve/stat/readText/readByteRange/listDir/
 * processPath. Run with the bundled node:
 *
 *   node context-packer/test/local-context.test.mjs
 */

import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLocalContext } from '../lib/local-context.js';

let checks = 0;
function ok(condition, message) {
  assert.ok(condition, message);
  checks += 1;
}
function eq(actual, expected, message) {
  assert.equal(actual, expected, message);
  checks += 1;
}
function deepEq(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
  checks += 1;
}

/** Fake Host fs service backed by real files (no writes outside the temp dir). */
function createFakeFs() {
  const targets = new Map();
  const keyOf = (absolute) => (process.platform === 'win32' ? absolute.toLowerCase() : absolute);

  function register(absolute) {
    const canonical = path.resolve(absolute);
    const key = keyOf(canonical);
    targets.set(key, canonical);
    return { targetKey: key, displayPath: canonical };
  }
  function absOf(target) {
    if (typeof target === 'string') return path.resolve(target);
    if (!target || typeof target !== 'object') throw new TypeError('invalid fs target');
    if (typeof target.targetKey === 'string' && targets.has(target.targetKey)) return targets.get(target.targetKey);
    if (typeof target.displayPath === 'string' && target.displayPath.length > 0) return target.displayPath;
    throw new TypeError('unknown fs target');
  }
  function checkAbort(signal) {
    if (signal && signal.aborted) {
      throw Object.assign(new Error('operation aborted'), { name: 'AbortError' });
    }
  }

  return {
    async resolve(input, options = {}) {
      checkAbort(options.signal);
      const abs = path.resolve(options.cwd || process.cwd(), String(input ?? ''));
      return register(abs);
    },
    async stat(target, signal) {
      checkAbort(signal);
      const abs = absOf(target);
      try {
        const stats = await fsp.stat(abs);
        const type = stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other';
        return { version: stats.mtimeMs, type, size: stats.size };
      } catch (error) {
        if (error && error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async readText(target, signal) {
      checkAbort(signal);
      const buffer = await fsp.readFile(absOf(target));
      if (buffer.includes(0)) {
        throw Object.assign(new Error('file contains NUL bytes'), { name: 'BinaryEncodingError' });
      }
      const text = buffer.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(buffer)) {
        throw Object.assign(new Error('file is not valid UTF-8'), { name: 'BinaryEncodingError' });
      }
      return text;
    },
    async readByteRange(target, range, signal) {
      checkAbort(signal);
      const abs = absOf(target);
      const offset = Math.max(0, Math.trunc(range && range.offset ? range.offset : 0));
      const length = Math.max(1, Math.trunc(range && range.length ? range.length : 1));
      const handle = await fsp.open(abs, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const read = await handle.read(buffer, 0, length, offset);
        return new Uint8Array(buffer.subarray(0, read.bytesRead));
      } finally {
        await handle.close();
      }
    },
    async listDir(target, signal) {
      checkAbort(signal);
      const abs = absOf(target);
      const dirents = await fsp.readdir(abs, { withFileTypes: true });
      const entries = [];
      for (const dirent of dirents) {
        const childAbs = path.join(abs, dirent.name);
        const stats = await fsp.stat(childAbs);
        entries.push({
          name: dirent.name,
          type: stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other',
          target: register(childAbs),
          version: stats.mtimeMs,
          size: stats.isFile() ? stats.size : undefined,
        });
      }
      // Deliberately reverse order: the module must sort deterministically itself.
      entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
      return entries;
    },
    processPath(target) {
      return absOf(target);
    },
  };
}

const slash = (value) => value.replace(/\\/gu, '/');

let tmp;
try {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctx-local-'));
  const context = createLocalContext({ fs: createFakeFs() });

  // ---------------------------------------------------------------- fixtures
  await fsp.writeFile(path.join(tmp, 'notes.md'), 'hello world\nsecond line\n', 'utf8');
  await fsp.writeFile(path.join(tmp, 'crlf.txt'), 'alpha\r\nbeta\r\n', 'utf8');
  await fsp.writeFile(path.join(tmp, 'big.txt'), 'A'.repeat(20000), 'utf8');
  await fsp.writeFile(path.join(tmp, 'unicode.txt'), '汉'.repeat(3000), 'utf8');
  await fsp.writeFile(path.join(tmp, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'utf8');

  await fsp.mkdir(path.join(tmp, 'subtree', 'deep', 'deeper'), { recursive: true });
  await fsp.writeFile(path.join(tmp, 'subtree', 'a.txt'), 'subtree file\n', 'utf8');
  await fsp.writeFile(path.join(tmp, 'subtree', 'deep', 'deep.txt'), 'deep file\n', 'utf8');
  await fsp.writeFile(path.join(tmp, 'subtree', 'deep', 'deeper', 'deepest.txt'), 'deepest file\n', 'utf8');

  await fsp.mkdir(path.join(tmp, 'node_modules'), { recursive: true });
  await fsp.writeFile(path.join(tmp, 'node_modules', 'junk.txt'), 'junk\n', 'utf8');
  await fsp.mkdir(path.join(tmp, '.git'), { recursive: true });
  await fsp.writeFile(path.join(tmp, '.git', 'config.txt'), 'git config\n', 'utf8');

  await fsp.mkdir(path.join(tmp, 'tools'), { recursive: true });
  await fsp.writeFile(path.join(tmp, 'tools', 'huge-large.txt'), 'H'.repeat(4000), 'utf8');
  await fsp.writeFile(path.join(tmp, 'tools', 'binary.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

  await fsp.mkdir(path.join(tmp, 'many'), { recursive: true });
  for (let index = 0; index < 8; index += 1) {
    const body = `content ${index}\n`.padEnd(400, 'x');
    await fsp.writeFile(path.join(tmp, 'many', `file-${index}.txt`), body, 'utf8');
  }

  // ------------------------------------------------------------- readFile
  const small = await context.readFile('notes.md', { cwd: tmp, maxChars: 8000 });
  eq(small.path, 'notes.md', 'relative read displays cwd-relative path');
  eq(small.absolutePath, path.resolve(tmp, 'notes.md'), 'absolutePath is canonical');
  eq(small.text, 'hello world\nsecond line', 'text is normalized to LF and trimmed');
  eq(small.binary, false, 'text file is not binary');
  eq(small.truncated, false, 'small read is not truncated');
  eq(small.bytes, Buffer.byteLength('hello world\nsecond line\n'), 'bytes reports real file size');
  eq(small.chars, small.text.length, 'chars matches text length');
  ok(
    ['path', 'absolutePath', 'bytes', 'text', 'chars', 'truncated', 'binary'].every((key) => key in small),
    'readFile result exposes the documented keys',
  );

  const missing = await context.readFile('does-not-exist.txt', { cwd: tmp });
  eq(missing.text, null, 'missing file has null text');
  ok(typeof missing.error === 'string' && missing.error.length > 0, 'missing file reports an error string');
  eq(missing.binary, false, 'missing file is not reported binary');

  const asDirectory = await context.readFile('subtree', { cwd: tmp });
  ok(/not a regular file/u.test(asDirectory.error), 'directory read reports not a regular file');
  eq(asDirectory.text, null, 'directory read has null text');

  const binary = await context.readFile('image.png', { cwd: tmp });
  eq(binary.binary, true, 'binary png is flagged binary');
  eq(binary.text, null, 'binary png has null text');
  ok(typeof binary.error === 'string', 'binary read carries an explanatory error');

  const crlf = await context.readFile('crlf.txt', { cwd: tmp });
  eq(crlf.text, 'alpha\nbeta', 'CRLF input is normalized to LF');
  ok(!crlf.text.includes('\r'), 'normalized text has no carriage returns');

  const cut = await context.readFile('big.txt', { cwd: tmp, maxChars: 500, maxBytes: 1024 * 1024 });
  ok(cut.truncated, 'maxChars cut marks truncated');
  ok(cut.text.includes('…[truncated'), 'maxChars cut appends the shared truncation marker');
  ok(cut.chars <= 500 + 64, 'maxChars cut keeps text bounded');

  const oversized = await context.readFile('big.txt', { cwd: tmp, maxChars: 200, maxBytes: 1024 });
  eq(oversized.bytes, 20000, 'oversized read still reports full byte size');
  eq(oversized.truncated, true, 'oversized read is truncated');
  eq(oversized.binary, false, 'oversized text file is not binary');
  ok(oversized.text.length <= 200 + 64, 'oversized read decodes a bounded prefix only');

  const unicodeCut = await context.readFile('unicode.txt', { cwd: tmp, maxChars: 200, maxBytes: 1024 });
  ok(!unicodeCut.text.includes('\uFFFD'), 'partial UTF-8 tail replacement character is trimmed');
  eq(unicodeCut.binary, false, 'oversized UTF-8 text stays text');
  ok(unicodeCut.text.length > 0, 'oversized UTF-8 read returns some text');

  const outsideCwd = await context.readFile(path.resolve(tmp, 'notes.md'), { cwd: path.join(tmp, 'subtree') });
  eq(outsideCwd.path, slash(path.resolve(tmp, 'notes.md')), 'path outside cwd is displayed as absolute with /');
  ok(!outsideCwd.path.includes('\\'), 'displayed path never contains backslashes');

  // --------------------------------------------------------- collectFiles
  const collected = await context.collectFiles(['.'], { cwd: tmp, maxFiles: 200, maxDepth: 4 });
  const collectedPaths = collected.files.map((entry) => entry.path);
  ok(collectedPaths.includes('notes.md'), 'walk finds root files');
  ok(collectedPaths.includes('subtree/a.txt'), 'walk descends into directories');
  ok(collectedPaths.includes('subtree/deep/deeper/deepest.txt'), 'walk reaches maxDepth levels');
  ok(collectedPaths.includes('many/file-0.txt'), 'walk finds sibling directory files');
  ok(!collectedPaths.some((entry) => entry.includes('node_modules')), 'default excludes drop node_modules');
  ok(!collectedPaths.some((entry) => entry.includes('.git')), 'default excludes drop .git');
  ok(!collectedPaths.some((entry) => entry.endsWith('.png')), 'binary extension png is skipped');
  ok(!collectedPaths.some((entry) => entry.endsWith('.bin')), 'binary extension bin is skipped');
  ok(collected.errors.length === 0, 'clean walk reports no errors');
  ok(collected.directories >= 3, 'walk counts visited directories');
  ok(collected.visited >= collected.files.length, 'walk counts visited entries');
  ok(collected.files.every((entry) => typeof entry.depth === 'number' && entry.depth >= 0), 'files carry depth');
  ok(
    collected.files.every((entry) => typeof entry.absolutePath === 'string' && path.isAbsolute(entry.absolutePath)),
    'absolutePath is an absolute native path',
  );

  const collectedAgain = await context.collectFiles(['.'], { cwd: tmp, maxFiles: 200, maxDepth: 4 });
  deepEq(collectedAgain.files, collected.files, 'directory walk is deterministic across runs');

  const shallow = await context.collectFiles(['subtree'], { cwd: tmp, maxDepth: 1 });
  deepEq(shallow.files.map((entry) => entry.path), ['subtree/a.txt'], 'maxDepth 1 only lists direct children');
  eq(shallow.truncated, false, 'depth limiting is not truncation');

  const depthTwo = await context.collectFiles(['subtree'], { cwd: tmp, maxDepth: 2 });
  deepEq(
    depthTwo.files.map((entry) => entry.path),
    ['subtree/a.txt', 'subtree/deep/deep.txt'],
    'maxDepth 2 stops before the third level',
  );

  const capped = await context.collectFiles(['many'], { cwd: tmp, maxFiles: 3 });
  eq(capped.files.length, 3, 'maxFiles caps the collected list');
  eq(capped.truncated, true, 'maxFiles cutoff marks truncated');

  const tooLarge = await context.collectFiles(['tools'], { cwd: tmp, maxFileBytes: 1024 });
  eq(tooLarge.files.length, 1, 'oversized file is metadata-only and binary is skipped');
  eq(tooLarge.files[0].path, 'tools/huge-large.txt', 'too-large entry keeps its display path');
  eq(tooLarge.files[0].bytes, 4000, 'too-large entry keeps real byte size');
  eq(tooLarge.files[0].skippedReason, 'too-large', 'too-large entry carries skippedReason');
  ok(!('text' in tooLarge.files[0]), 'too-large entry is not read');

  const withBinary = await context.collectFiles(['tools/binary.bin'], { cwd: tmp, skipBinary: false });
  deepEq(withBinary.files.map((entry) => entry.path), ['tools/binary.bin'], 'skipBinary false keeps binary files');

  // index.js tree mode passes maxFileBytes: 1; the spec clamp (>=1024) must not throw.
  const treeMode = await context.collectFiles(['subtree'], { cwd: tmp, maxFileBytes: 1 });
  eq(treeMode.errors.length, 0, 'tree-mode maxFileBytes below the clamp floor is safe');
  ok(treeMode.files.length >= 3, 'tree mode still lists metadata for every file');

  const skippedBinary = await context.collectFiles(['image.png'], { cwd: tmp });
  eq(skippedBinary.files.length, 0, 'explicit binary path is skipped by default');
  eq(skippedBinary.errors.length, 0, 'binary skip is not an error');

  const customExcludes = await context.collectFiles(['.'], { cwd: tmp, maxFiles: 100, excludes: ['*.md'] });
  ok(!customExcludes.files.some((entry) => entry.path.endsWith('.md')), 'custom excludes replace the default list');

  const deduped = await context.collectFiles(['notes.md', '.', slash(path.resolve(tmp, 'notes.md'))], {
    cwd: tmp,
    maxFiles: 200,
    maxDepth: 4,
  });
  eq(
    deduped.files.filter((entry) => entry.path === 'notes.md').length,
    1,
    'duplicate inputs are de-duplicated by targetKey',
  );

  const isolated = await context.collectFiles(['does-not-exist.txt', 'notes.md'], { cwd: tmp });
  deepEq(isolated.files.map((entry) => entry.path), ['notes.md'], 'missing input does not stop the walk');
  eq(isolated.errors.length, 1, 'missing input is isolated into errors');
  ok(/not found/u.test(isolated.errors[0]), 'missing input error explains the cause');

  // -------------------------------------------------------- renderSection
  const section = await context.renderSection(collected.files, { cwd: tmp, maxChars: 4000, perFileChars: 300 });
  ok(section.markdown.startsWith('## Local files'), 'section starts with the Local files heading');
  ok(section.markdown.includes('### File excerpts'), 'section has the File excerpts subheading');
  ok(section.markdown.includes('#### notes.md'), 'section includes a per-file excerpt heading');
  ok(section.markdown.includes('```'), 'section uses fenced code blocks');
  ok(section.includedFiles > 0, 'section counts included files');
  ok(section.chars === section.markdown.length, 'section chars matches markdown length');
  ok(section.chars <= 4000, 'section respects maxChars');
  ok(!section.markdown.includes('\r'), 'section markdown is LF-only');

  const metadataEntry = {
    path: 'virtual/big.dat',
    absolutePath: path.resolve(tmp, 'big.txt'),
    bytes: 9000,
    depth: 1,
    skippedReason: 'too-large',
  };
  const metadataSection = await context.renderSection([metadataEntry], { cwd: tmp, maxChars: 24000 });
  ok(metadataSection.markdown.includes('too-large'), 'metadata-only entry renders a skip note');
  eq(metadataSection.skippedFiles, 1, 'metadata-only entry counts as skipped');
  eq(metadataSection.includedFiles, 0, 'metadata-only entry is not counted as included');

  const manyCollected = await context.collectFiles(['many'], { cwd: tmp, maxFiles: 100 });
  const tightSection = await context.renderSection(manyCollected.files, {
    cwd: tmp,
    maxChars: 1000,
    perFileChars: 200,
  });
  ok(tightSection.chars <= 1000, 'tight budget section stays within maxChars');
  ok(tightSection.skippedFiles > 0, 'tight budget skips files');
  ok(tightSection.markdown.includes('files skipped for budget'), 'tight budget appends the skipped note');
  ok(tightSection.errors.length === 0, 'budget skipping is not an error');

  const emptySection = await context.renderSection([], { cwd: tmp });
  ok(emptySection.markdown.startsWith('## Local files'), 'empty section still renders the heading');
  eq(emptySection.includedFiles, 0, 'empty section includes nothing');
  eq(emptySection.chars, emptySection.markdown.length, 'empty section chars matches markdown length');

  // ------------------------------------------------------------- readMany
  const many = await context.readMany(['notes.md', 'crlf.txt', 'does-not-exist.txt'], {
    cwd: tmp,
    maxCharsPerFile: 500,
    maxTotalChars: 2000,
  });
  ok(many.markdown.includes('#### notes.md'), 'readMany emits a heading per readable file');
  ok(many.markdown.includes('#### crlf.txt'), 'readMany includes the second file');
  ok(!many.markdown.includes('\r'), 'readMany markdown is LF-only');
  eq(many.chars, many.markdown.length, 'readMany chars matches markdown length');
  eq(many.errors.length, 1, 'readMany isolates the missing file into errors');
  eq(many.truncated, false, 'readMany reports no truncation when everything fits');

  const tightMany = await context.readMany(['many/file-0.txt', 'many/file-1.txt'], {
    cwd: tmp,
    maxCharsPerFile: 300,
    maxTotalChars: 500,
  });
  eq(tightMany.truncated, true, 'readMany marks truncation when the total budget cuts output');
  ok(tightMany.chars <= 500, 'readMany respects maxTotalChars');
  ok(tightMany.errors.length >= 1, 'readMany reports the dropped file in errors');

  // --------------------------------------------------------------- abort
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    context.readFile('notes.md', { cwd: tmp, signal: controller.signal }),
    (error) => error && error.name === 'AbortError',
  );
  checks += 1;
  await assert.rejects(
    context.collectFiles(['.'], { cwd: tmp, signal: controller.signal }),
    (error) => error && error.name === 'AbortError',
  );
  checks += 1;

  console.log(`ok ${checks} checks`);
} catch (error) {
  console.error('FAIL:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
} finally {
  if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
}
