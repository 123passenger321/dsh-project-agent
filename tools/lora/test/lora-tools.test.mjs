import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildDataset, normalizeRecord, parseJsonl } from '../export-dataset.mjs'
import { summarizeSelective, sweepThresholds, chooseThreshold, rowCorrect } from '../eval_selective.mjs'

test('normalizeRecord accepts messages/question/prompt shapes', () => {
  assert.ok(normalizeRecord({ messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }] }).ok)
  assert.ok(normalizeRecord({ question: 'q', answer: 'a' }).ok)
  assert.ok(normalizeRecord({ prompt: 'q', response: 'a' }).ok)
  assert.equal(normalizeRecord({ question: 'q' }).ok, false)
  assert.equal(normalizeRecord({ messages: [{ role: 'assistant', content: '' }] }).ok, false)
})

test('buildDataset skips unconfirmed unless explicitly allowed and marks demoOnly', () => {
  const rows = [
    { question: 'q1', answer: 'a1', confirmed: true },
    { question: 'q2', answer: 'a2', confirmed: false, demo: true },
    { question: 'q3', answer: 'a3', confirmed: true },
    { question: 'q4', answer: 'a4', confirmed: true },
  ]
  const strict = buildDataset(rows, { evalRatio: 0.25, seed: 1 })
  assert.equal(strict.train.length + strict.eval.length, 3)
  assert.equal(strict.manifest.skippedUnconfirmed, 1)
  assert.equal(strict.manifest.demoOnly, false)
  const demo = buildDataset(rows, { evalRatio: 0.25, seed: 1, allowUnconfirmed: true })
  assert.equal(demo.train.length + demo.eval.length, 4)
  assert.equal(demo.manifest.unconfirmedIncluded, 1)
  assert.equal(demo.manifest.demoOnly, true)
  assert.ok(demo.train.length >= 1 && demo.eval.length >= 1)
})

test('parseJsonl reports line numbers for bad JSON', () => {
  const r = parseJsonl('{"a":1}\nnot-json\n{}\n')
  assert.equal(r.rows.length, 2)
  assert.equal(r.errors[0].line, 2)
})

test('summarizeSelective computes coverage, selective accuracy and abstention', () => {
  const rows = [
    { correct: true, confidence: 0.9 },
    { correct: true, confidence: 0.8 },
    { correct: false, confidence: 0.7 },
    { correct: true, confidence: 0.4 },
    { correct: false, confidence: 0.2 },
  ]
  const s = summarizeSelective(rows, 0.75)
  assert.equal(s.total, 5)
  assert.equal(s.covered, 2)
  assert.equal(s.coverage, 0.4)
  assert.equal(s.selectiveAccuracy, 1)
  assert.equal(s.overallAccuracy, 0.6)
  assert.equal(s.abstentionRate, 0.6)
  const sweep = sweepThresholds(rows)
  assert.ok(sweep.length >= 2)
  const chosen = chooseThreshold(sweep, 0.6)
  assert.equal(chosen.threshold, 0.7)
  assert.equal(chosen.coverage, 0.6)
})

test('rowCorrect accepts booleans/0-1 and falls back to exact reference match', () => {
  assert.equal(rowCorrect({ correct: 1 }), true)
  assert.equal(rowCorrect({ correct: 'false' }), false)
  assert.equal(rowCorrect({ prediction: '未验证：没有证据。', reference: '未验证：没有证据' }), true)
  assert.equal(rowCorrect({ prediction: 'x', reference: 'y' }), false)
})

test('demo dataset is labeled unconfirmed/demo and has 20 records', () => {
  const p = new URL('../data/demo-anti-hallucination.jsonl', import.meta.url)
  const text = fs.readFileSync(p, 'utf8')
  const { rows, errors } = parseJsonl(text)
  assert.equal(errors.length, 0)
  assert.equal(rows.length, 20)
  assert.ok(rows.every((r) => r.demo === true && r.confirmed === false))
  const ds = buildDataset(rows, { evalRatio: 0.2, seed: 42, allowUnconfirmed: true })
  assert.equal(ds.manifest.demoOnly, true)
  assert.equal(ds.train.length + ds.eval.length, 20)
  assert.ok(ds.eval.length >= 1)
})

test('confirmed real candidate dataset has 60 confirmed records across 3 categories', () => {
  const p = new URL('../data/real-candidate-anti-hallucination.jsonl', import.meta.url)
  const { rows, errors } = parseJsonl(fs.readFileSync(p, 'utf8'))
  assert.equal(errors.length, 0)
  assert.equal(rows.length, 60)
  assert.ok(rows.every((r) => r.confirmed === true && r.demo !== true))
  const counts = {}
  for (const r of rows) counts[r.category] = (counts[r.category] || 0) + 1
  assert.deepEqual(counts, { fact_evidence: 20, source_conflict: 20, pending_confirm: 20 })
  const ds = buildDataset(rows, { evalRatio: 0.2, seed: 42 })
  assert.equal(ds.manifest.confirmedCount, 60)
  assert.equal(ds.manifest.unconfirmedIncluded, 0)
  assert.equal(ds.manifest.demoOnly, false)
  assert.equal(ds.train.length + ds.eval.length, 60)
  assert.ok(ds.eval.length >= 1)
})
