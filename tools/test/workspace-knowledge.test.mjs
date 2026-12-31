import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildKnowledge, writeKnowledge, checkKnowledge, parseArgs, main, INDEX_FILE, FACTS_FILE } from '../workspace-knowledge.mjs'

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-test-'))
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n\nDemo project.\n')
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'rules\n')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.2.3', scripts: { test: 'node --test' } }, null, 2))
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export const x = 1\n')
  return dir
}

test('buildKnowledge records key files, manifests and tree', () => {
  const dir = fixture()
  try {
    const kb = buildKnowledge(dir)
    assert.ok(kb.keyFiles.some((f) => f.path === 'package.json' && f.sha256.length === 64))
    assert.ok(kb.keyFiles.some((f) => f.path === 'README.md'))
    assert.ok(kb.manifests.some((m) => m.source === 'package.json' && m.fields.some(([k, v]) => k === 'script:test' && v === 'node --test')))
    assert.ok(kb.indexText.includes('# 工作区知识包'))
    assert.ok(kb.indexText.includes('demo'))
    assert.ok(kb.directories.some(([name]) => name === 'src/'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('writeKnowledge + checkKnowledge detect drift', () => {
  const dir = fixture()
  try {
    const kb = buildKnowledge(dir)
    const out = writeKnowledge(dir, kb)
    assert.ok(fs.existsSync(path.join(out.dir, INDEX_FILE)))
    assert.ok(fs.existsSync(path.join(out.dir, FACTS_FILE)))
    assert.equal(checkKnowledge(dir).fresh, true)
    fs.writeFileSync(path.join(dir, 'README.md'), '# Demo changed\n')
    const r = checkKnowledge(dir)
    assert.equal(r.fresh, false)
    assert.ok(r.changed.includes('README.md'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('checkKnowledge reports missing pack and parseArgs works', () => {
  const dir = fixture()
  try {
    assert.equal(checkKnowledge(dir).missingPack, true)
    const a = parseArgs(['--workspace', dir, '--check'])
    assert.equal(a.workspace, dir)
    assert.equal(a.check, true)
    assert.equal(a.print, false)
    assert.equal(main(['--workspace', dir, '--check']), 1)
    assert.equal(main(['--workspace', dir]), 0)
    assert.equal(main(['--workspace', dir, '--check']), 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
