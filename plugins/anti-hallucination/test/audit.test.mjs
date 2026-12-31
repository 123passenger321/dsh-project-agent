import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractClaims, auditText, renderAudit, normalizeConfig, buildKnowledgeContext, PROMPT_TEXT } from '../index.js'

test('extractClaims finds paths, numbers, commands and urls', () => {
  const text = '读取 `tools/workspace-knowledge.mjs` 第 42 行，90% 通过，见 https://example.com/a ，运行 `node tools/workspace-knowledge.mjs --check`。'
  const claims = extractClaims(text)
  const kinds = new Set(claims.map((c) => c.kind))
  for (const k of ['path', 'number', 'command', 'url']) assert.ok(kinds.has(k), k)
  assert.ok(claims.some((c) => c.kind === 'path' && c.value === 'tools/workspace-knowledge.mjs'))
  assert.ok(claims.some((c) => c.kind === 'command' && c.value.includes('node tools/workspace-knowledge.mjs --check')))
  assert.ok(claims.some((c) => c.kind === 'url' && c.value === 'https://example.com/a'))
  assert.ok(claims.some((c) => c.kind === 'number' && c.value === '90%'))
})

test('extractClaims ignores version numbers', () => {
  const claims = extractClaims('DSH 版本 0.4.0-rc.2 与 preset 0.1.5')
  assert.equal(claims.filter((c) => c.kind === 'number').length, 0)
})

test('auditText verifies claims present in evidence', () => {
  const r = auditText('文件 src/app.js 共 42 行，运行 node test.js 通过，90% 覆盖率，见 https://example.com/x', {
    evidence: [{ tool: 'pwsh', args: 'node test.js', text: 'src/app.js 42 lines\n90% coverage\nhttps://example.com/x' }],
  })
  assert.ok(r.total >= 4)
  assert.equal(r.unverifiedCount, 0)
  assert.equal(r.verified, r.total)
})

test('auditText flags claims not backed by evidence', () => {
  const r = auditText('读取 C:\\missing\\file.txt，共 123 个，见 https://nope.example/z', {
    evidence: [],
    cwd: os.tmpdir(),
  })
  assert.ok(r.unverifiedCount >= 2)
  const text = renderAudit(r)
  assert.ok(text.includes('未验证'))
  assert.ok(text.includes('https://nope.example/z'))
  assert.ok(text.includes('C:\\missing\\file.txt'))
})

test('auditText verifies existing workspace file path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-audit-'))
  try {
    fs.mkdirSync(path.join(dir, 'src'))
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const x = 1\n')
    const r = auditText('见 src/app.js', { cwd: dir, evidence: [] })
    assert.equal(r.unverifiedCount, 0)
    assert.equal(r.claims[0].status, 'verified')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeConfig keeps defaults and respects switches', () => {
  const c = normalizeConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.workspaceKnowledge, true)
  assert.equal(c.maxKnowledgeChars, 2400)
  const d = normalizeConfig({ enabled: false, workspaceKnowledge: false, maxKnowledgeChars: 600, promptOrder: 50 })
  assert.equal(d.enabled, false)
  assert.equal(d.workspaceKnowledge, false)
  assert.equal(d.maxKnowledgeChars, 600)
  assert.equal(d.promptOrder, 50)
})

test('PROMPT_TEXT and knowledge wrapper carry the key rules', () => {
  for (const k of ['未验证', 'ask_user_question', 'evidence_audit', 'logprobs', '防漂移']) assert.ok(PROMPT_TEXT.includes(k), k)
  const ctx = buildKnowledgeContext('# 知识包\n- `a.md`', 100)
  assert.ok(ctx.includes('工作区知识包'))
  assert.ok(ctx.includes('`a.md`'))
})
