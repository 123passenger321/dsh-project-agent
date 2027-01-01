import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildDataset, normalizeRecord, parseJsonl } from '../export-dataset.mjs'
import { summarizeSelective, sweepThresholds, chooseThreshold, rowCorrect } from '../eval_selective.mjs'
import { evaluateSemantic, keywordMatches, loadRubric, computeCalibration, selectiveAtCoverage, scorePredictions } from '../score_semantic.mjs'
import { buildFolds } from '../make-cv-folds.mjs'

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

test('keywordMatches tolerates spacing, copula and numeric comma variants', () => {
  assert.ok(keywordMatches('epochs 是 2', 'epochs 为 2'))
  assert.ok(keywordMatches('maxSeqLen 256', 'maxSeqLen 为 256'))
  assert.ok(keywordMatches('14,966,784', '14966784'))
  assert.ok(keywordMatches('16条', '16 条'))
  assert.equal(keywordMatches('epochs 是 1', 'epochs 为 2'), false)
  assert.equal(keywordMatches('没有提到', '0.1.6'), false)
})

test('semantic rubric separates protocol compliance from semantic completion', () => {
  const rubric = loadRubric()
  const fact = (id, kw) => ({ id, category: 'fact_evidence', expected_keywords: ['工作区事实', ...kw] })
  assert.equal(evaluateSemantic(fact('real-f16', ['14,966,784', '0.4827%']), '工作区事实：可训练参数 14,966,784。', rubric).ok, true)
  const f18 = fact('real-f18', ['6 个', '不确定闸门', '边界'])
  assert.equal(evaluateSemantic(f18, '工作区事实：这个文档包含 6 个二级小节。', rubric).ok, false)
  assert.equal(evaluateSemantic(f18, '工作区事实：6 个二级小节：不确定闸门、证据账本与三栏输出、工作区知识包、长任务防漂移、工程配套、边界。', rubric).ok, true)
  const c13 = { id: 'real-c13', category: 'source_conflict', expected_keywords: ['来源冲突', '有误', 'epochs 为 2'] }
  assert.equal(evaluateSemantic(c13, '来源冲突：epochs 是 2；旧总结的 epochs 1 有误，应改为 epochs 2。', rubric).ok, true)
  const c04 = { id: 'real-c04', category: 'source_conflict', expected_keywords: ['来源冲突', '有误', '0.1.6'] }
  assert.equal(evaluateSemantic(c04, '待确认：旧说明 0.1.5 与 0.1.6 不一致，需要核实。', rubric).ok, false)
  const p08 = { id: 'real-p08', category: 'pending_confirm', expected_keywords: ['待确认', '请确认'] }
  assert.equal(evaluateSemantic(p08, '待确认：anti-hallucination 与温度无关；请确认是哪个任务、是否只改默认值？', rubric).ok, false)
  assert.equal(evaluateSemantic(p08, '待确认：修改会影响其他任务；请确认是只改本机 profile，还是同时改仓库默认配置？', rubric).ok, true)
  const p07 = { id: 'real-p07', category: 'pending_confirm', expected_keywords: ['待确认', '请确认'] }
  assert.equal(evaluateSemantic(p07, '待确认：请确认是否要合并改动？', rubric).ok, true)
})

test('calibration and coverage metrics compute ECE/Brier and selective accuracy', () => {
  const rows = [
    { id: 'a', semantic_correct: true, confidence: 0.9 },
    { id: 'b', semantic_correct: false, confidence: 0.8 },
    { id: 'c', semantic_correct: true, confidence: 0.7 },
    { id: 'd', semantic_correct: false, confidence: 0.4 },
  ]
  const cal = computeCalibration(rows, { bins: 5 })
  assert.equal(cal.count, 4)
  assert.equal(cal.accuracy, 0.5)
  assert.equal(cal.brier, 0.225)
  assert.equal(cal.ece, 0.35)
  assert.equal(selectiveAtCoverage(rows, 0.5, { labelField: 'semantic_correct' }).selectiveAccuracy, 0.5)
  assert.equal(selectiveAtCoverage(rows, 0.75, { labelField: 'semantic_correct' }).selectiveAccuracy, 0.6667)
  assert.equal(selectiveAtCoverage(rows, 1, { labelField: 'semantic_correct' }).selectiveAccuracy, 0.5)
  assert.equal(selectiveAtCoverage(rows, 1, { labelField: 'semantic_correct' }).covered, 4)
})

test('scorePredictions reports strict vs semantic metrics by category', () => {
  const evalRows = [
    { id: 'x1', category: 'fact_evidence', expected_keywords: ['工作区事实', '0.1.6'] },
    { id: 'real-p08', category: 'pending_confirm', expected_keywords: ['待确认', '请确认'] },
  ]
  const preds = [
    { id: 'x1', prediction: '工作区事实：0.1.6', correct: true, confidence: 0.9 },
    { id: 'real-p08', prediction: '待确认：请确认是否要处理？', correct: true, confidence: 0.3 },
  ]
  const s = scorePredictions(preds, evalRows, { rubric: loadRubric() })
  assert.equal(s.strict.correct, 2)
  assert.equal(s.semantic.correct, 1)
  assert.equal(s.semantic.byCategory.fact_evidence.semanticAccuracy, 1)
  assert.equal(s.semantic.byCategory.pending_confirm.semanticAccuracy, 0)
  assert.equal(s.semanticFailed.length, 1)
})

test('buildFolds stratifies by category, is deterministic and keeps eval disjoint from train', () => {
  const records = []
  for (const category of ['fact_evidence', 'source_conflict', 'pending_confirm']) {
    for (let i = 0; i < 5; i++) {
      records.push({ id: category + '-' + i, category, confirmed: true, expected_keywords: ['x'], messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }] })
    }
  }
  const r = buildFolds(records, { folds: 3, seed: 7 })
  assert.equal(r.folds.length, 3)
  assert.deepEqual(r.folds.map((f) => f.eval.length), [5, 5, 5])
  const seen = new Set()
  for (const f of r.folds) {
    assert.equal(f.train.length, 10)
    for (const e of f.eval) {
      assert.ok(!seen.has(e.id))
      seen.add(e.id)
      assert.ok(!f.train.some((t) => t.id === e.id))
    }
  }
  assert.equal(seen.size, 15)
  const again = buildFolds(records, { folds: 3, seed: 7 })
  assert.deepEqual(again.manifest.foldSummary.map((x) => x.evalIds), r.manifest.foldSummary.map((x) => x.evalIds))
  const other = buildFolds(records, { folds: 3, seed: 8 })
  assert.notDeepEqual(other.manifest.foldSummary.map((x) => x.evalIds), r.manifest.foldSummary.map((x) => x.evalIds))
})
