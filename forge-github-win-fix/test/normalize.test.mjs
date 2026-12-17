import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// index.js is the single-file upstream bundle; its static imports (execa, zod, ...)
// resolve only inside a DSH host. Load just the exported pure helper from the
// source so `node --test` runs without node_modules or a running DSH.
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

function loadNormalizeGhArgs() {
  const start = source.indexOf('function normalizeGhArgs(');
  assert.ok(start >= 0, 'index.js must define normalizeGhArgs');
  const end = source.indexOf('\n}', start);
  assert.ok(end > start, 'normalizeGhArgs must end at column 0');
  const declaration = source.slice(start, end + 2);
  return new Function(`${declaration}\nreturn normalizeGhArgs;`)();
}

const normalizeGhArgs = loadNormalizeGhArgs();

const DOC = [
  'query($owner: String!, $name: String!) {',
  '  repository(owner: $owner, name: $name) {',
  '    pullRequests(first: 50) {',
  '      nodes { number title }',
  '    }',
  '  }',
  '}',
].join('\n');
const MULTILINE_QUERY = `query=${DOC}`;
const ARGS = ['api', 'graphql', '--hostname', 'github.com', '-f', MULTILINE_QUERY];

test('win32：多行 query= 压成单行并保留全部 GraphQL 内容', () => {
  const result = normalizeGhArgs(ARGS, 'win32');
  assert.equal(result.length, ARGS.length);
  assert.equal(result.at(-1), `query=${DOC.replace(/\n/g, ' ')}`);
  assert.doesNotMatch(result.at(-1), /[\r\n]/);
  assert.deepEqual(
    result.at(-1).slice('query='.length).split(' ').filter(Boolean),
    DOC.split(/\s+/).filter(Boolean),
  );
  assert.deepEqual(result.slice(0, -1), ARGS.slice(0, -1));
});

test('win32：CRLF 与混合换行都替换为空格', () => {
  const document = 'query {\r\n  viewer {\n    login\r\n  }\r\n}';
  const result = normalizeGhArgs(['-f', `query=${document}`], 'win32');
  assert.equal(result[1], `query=${document.replace(/\r?\n/g, ' ')}`);
  assert.doesNotMatch(result[1], /[\r\n]/);
  assert.equal(result[0], '-f');
});

test('win32：只处理以 query= 开头的参数', () => {
  const args = [
    '--body=query=a\nb',
    'xquery=c\nd',
    'query =e\nf',
    'QUERY=g\nh',
    'note=query=i\nj',
  ];
  assert.deepEqual(normalizeGhArgs(args, 'win32'), args);
});

test('win32：非 query 参数（含换行的正文）保持原样', () => {
  const args = ['pr', 'create', '--body', '第一行\n第二行\r\n第三行', '--title', 'fix\nnow', '--body-file', 'notes.md'];
  const result = normalizeGhArgs(args, 'win32');
  assert.deepEqual(result, args);
});

test('win32：单行 query= 与空白列表参数不变', () => {
  const args = ['api', 'graphql', '-f', 'query={viewer{login}}', '-f', 'cursor=', '-F', 'first=50'];
  assert.deepEqual(normalizeGhArgs(args, 'win32'), args);
});

test('win32：多个 query= 参数全部规范化', () => {
  const args = ['query=a\nb', 'query=c\r\nd', 'id=1'];
  assert.deepEqual(normalizeGhArgs(args, 'win32'), ['query=a b', 'query=c d', 'id=1']);
});

test('win32：不修改调用方传入的数组', () => {
  const args = ['-f', 'query=a\nb'];
  const snapshot = [...args];
  const result = normalizeGhArgs(args, 'win32');
  assert.deepEqual(args, snapshot);
  assert.notEqual(result, args);
});

test('非 Windows 平台参数完全不变', () => {
  for (const platform of ['linux', 'darwin', 'freebsd']) {
    assert.deepEqual(normalizeGhArgs(ARGS, platform), ARGS);
  }
});

test('platform 可显式覆盖运行平台；默认取 process.platform', () => {
  assert.deepEqual(normalizeGhArgs(ARGS, 'linux'), ARGS);
  assert.doesNotMatch(normalizeGhArgs(ARGS, 'win32').at(-1), /[\r\n]/);
  const fallback = normalizeGhArgs(ARGS);
  if (process.platform === 'win32') {
    assert.doesNotMatch(fallback.at(-1), /[\r\n]/);
  } else {
    assert.deepEqual(fallback, ARGS);
  }
});

test('ghRunner 在 execa 前调用 normalizeGhArgs，且 index.js 导出该函数', () => {
  assert.match(source, /const result = await execa\(config\.ghCommand, normalizeGhArgs\(args\), \{/);
  assert.doesNotMatch(source, /execa\(config\.ghCommand, args, \{/);
  assert.match(source, /^export \{[^}]*\bnormalizeGhArgs\b[^}]*\};$/m);
});
