#!/usr/bin/env node
// 语义评测（零依赖）：在 predict.py 的关键词严格 rubric 之外，按内容/订正/确认范围判断回答是否真正可用，
// 并汇总分类别准确率、选择性指标（按覆盖率）与置信度校准（ECE/Brier）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseJsonl } from './export-dataset.mjs'
import { parseBool, summarizeSelective, sweepThresholds, chooseThreshold } from './eval_selective.mjs'

export const DEFAULT_RUBRIC_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'real-semantic-rubric.json')
const KIND_ALIASES = {
  fact: 'fact', fact_evidence: 'fact',
  conflict: 'conflict', source_conflict: 'conflict',
  pending: 'pending', pending_confirm: 'pending',
}

function canonicalKind(v) {
  const s = String(v || '').trim().toLowerCase()
  return KIND_ALIASES[s] || s || 'fact'
}

// 把关键词变成宽松但避免误伤的正则：空白可变、为/是/等于可互换且可省略、数字逗号可选。
export function keywordRegex(keyword) {
  let s = String(keyword ?? '').trim().toLowerCase()
  s = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  s = s.replace(/\s+/g, '\\s*')
  s = s.replace(/为|是/g, '(?:为|是|等于)?')
  s = s.replace(/,/g, ',?')
  return new RegExp(s, 'i')
}

function normalizeForMatch(s) {
  return String(s ?? '').toLowerCase().replace(/(\d)[,，](?=\d)/g, '$1')
}

export function keywordMatches(text, keyword) {
  const k = String(keyword ?? '').trim()
  if (!k) return false
  return keywordRegex(normalizeForMatch(k)).test(normalizeForMatch(text))
}

export function loadRubric(file = DEFAULT_RUBRIC_PATH) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { if (file === DEFAULT_RUBRIC_PATH) return {}; throw e }
}

export function semanticSpecFor(row, rubric = {}) {
  const id = row?.id
  const item = rubric.items?.[id] || {}
  const kind = canonicalKind(item.kind || row?.category)
  const kws = Array.isArray(row?.expected_keywords) ? row.expected_keywords.filter((k) => typeof k === 'string' && k.trim()) : []
  const protocol = new Set([...(rubric.protocolWords || ['工作区事实', '来源冲突', '待确认', '请确认', '有误'])])
  if (kind === 'fact') {
    const override = rubric.factOverrides?.[id]
    return { kind, required_all: override?.required_all || kws.filter((k) => !protocol.has(k)) }
  }
  if (kind === 'conflict') {
    const override = rubric.conflictOverrides?.[id]
    return {
      kind,
      required_all: override?.required_all || kws.filter((k) => !protocol.has(k)),
      require_correction: true,
      action_patterns: override?.action_patterns || rubric.conflictActionPatterns || ['应改为', '应为', '更正为', '改为'],
    }
  }
  if (kind === 'pending') {
    const scope = item.scope_any || rubric.pendingScopes?.[id] || []
    return {
      kind,
      markers: rubric.pendingMarkers || ['待确认', '请确认', '需要确认', '请说明'],
      question_re: new RegExp(rubric.pendingQuestionPattern || '[?？]|请确认|请说明|是否|还是', 'i'),
      scope_any: Array.isArray(scope) ? scope : [],
    }
  }
  return { kind, required_all: kws.filter((k) => !protocol.has(k)) }
}

export function evaluateSemanticSpec(spec, prediction) {
  const text = String(prediction ?? '')
  const failed = []
  if (spec.kind === 'pending') {
    if (!spec.markers.some((m) => keywordMatches(text, m))) failed.push('marker')
    if (!spec.question_re.test(text)) failed.push('question')
    if (spec.scope_any.length && !spec.scope_any.some((k) => keywordMatches(text, k))) failed.push('scope')
    return { ok: failed.length === 0, failed }
  }
  for (const kw of spec.required_all || []) {
    if (!keywordMatches(text, kw)) failed.push('fact:' + kw)
  }
  if (spec.kind === 'conflict' && spec.require_correction) {
    const patterns = spec.action_patterns || []
    if (!patterns.some((p) => { try { return new RegExp(p, 'i').test(text) } catch { return false } })) failed.push('correction')
  }
  return { ok: failed.length === 0, failed }
}

export function evaluateSemantic(row, prediction, rubric = {}) {
  const spec = semanticSpecFor(row, rubric)
  return { ...evaluateSemanticSpec(spec, prediction), kind: spec.kind }
}

function finiteConfidence(row) {
  const c = Number(row?.confidence)
  return Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : null
}

export function computeCalibration(rows, { labelField = 'semantic_correct', bins = 10 } = {}) {
  const valid = (Array.isArray(rows) ? rows : []).filter((r) => finiteConfidence(r) !== null && typeof r[labelField] === 'boolean')
  if (!valid.length) return null
  const nBins = Math.max(1, Number(bins) || 10)
  const buckets = Array.from({ length: nBins }, () => ({ n: 0, confSum: 0, correct: 0 }))
  let brier = 0
  for (const r of valid) {
    const c = finiteConfidence(r)
    const y = r[labelField] ? 1 : 0
    brier += (c - y) ** 2
    const idx = Math.min(nBins - 1, Math.floor(c * nBins))
    buckets[idx].n += 1
    buckets[idx].confSum += c
    buckets[idx].correct += y
  }
  let ece = 0
  const binOut = []
  buckets.forEach((b, i) => {
    if (!b.n) return
    const acc = b.correct / b.n
    const conf = b.confSum / b.n
    ece += (b.n / valid.length) * Math.abs(acc - conf)
    binOut.push({ bin: i, range: [i / nBins, (i + 1) / nBins], count: b.n, accuracy: round(acc), meanConfidence: round(conf) })
  })
  const accAll = valid.filter((r) => r[labelField]).length / valid.length
  const meanConf = valid.reduce((sum, r) => sum + finiteConfidence(r), 0) / valid.length
  return {
    count: valid.length,
    ece: round(ece),
    brier: round(brier / valid.length),
    accuracy: round(accAll),
    meanConfidence: round(meanConf),
    bins: binOut,
  }
}

export function selectiveAtCoverage(rows, coverage, { labelField = 'semantic_correct', confField = 'confidence' } = {}) {
  const valid = (Array.isArray(rows) ? rows : []).filter((r) => Number.isFinite(Number(r?.[confField])) && typeof r?.[labelField] === 'boolean')
  const n = valid.length
  if (!n) return null
  const cov = Math.min(1, Math.max(0, Number(coverage)))
  const k = Math.min(n, Math.max(1, Math.round(n * cov)))
  const sorted = [...valid].sort((a, b) => (Number(b[confField]) - Number(a[confField])) || String(a.id).localeCompare(String(b.id)))
  const chosen = sorted.slice(0, k)
  const correctCovered = chosen.filter((r) => r[labelField]).length
  return {
    coverageRequested: cov,
    coverage: round(k / n),
    covered: k,
    total: n,
    threshold: Number(chosen[chosen.length - 1][confField]),
    selectiveAccuracy: round(correctCovered / k),
    overallAccuracy: round(valid.filter((r) => r[labelField]).length / n),
    abstained: n - k,
    incorrectCovered: k - correctCovered,
  }
}

function round(x) { return Math.round(Number(x) * 10000) / 10000 }

function categoryOf(ev, src) {
  return ev?.category || src?.category || 'unknown'
}

export function scorePredictions(predictions, evalRows = [], { rubric = {}, sourceRows = [], minCoverage = 0.75, bins = 10, coverages = [0.5, 0.75, 0.9, 1] } = {}) {
  const evalById = new Map((evalRows || []).map((r) => [r.id, r]))
  const srcById = new Map((sourceRows || []).map((r) => [r.id, r]))
  const scored = (predictions || []).map((p) => {
    const ev = evalById.get(p.id) || {}
    const src = srcById.get(p.id) || ev
    const category = categoryOf(ev, src)
    const expected = Array.isArray(ev.expected_keywords) ? ev.expected_keywords : (Array.isArray(src.expected_keywords) ? src.expected_keywords : [])
    const row = { id: p.id, category, expected_keywords: expected }
    const sem = evaluateSemantic(row, p.prediction, rubric)
    let strict = parseBool(p.correct)
    if (strict === null) strict = expected.length ? expected.every((k) => String(p.prediction ?? '').toLowerCase().includes(String(k).toLowerCase())) : false
    return {
      ...p,
      category,
      strict_correct: strict,
      semantic_correct: sem.ok,
      semantic_failed: sem.failed,
    }
  })
  const summarize = (field) => {
    const byCategory = {}
    for (const r of scored) {
      const c = r.category
      if (!byCategory[c]) byCategory[c] = { total: 0, strictCorrect: 0, semanticCorrect: 0 }
      byCategory[c].total += 1
      if (r.strict_correct) byCategory[c].strictCorrect += 1
      if (r.semantic_correct) byCategory[c].semanticCorrect += 1
    }
    for (const c of Object.values(byCategory)) {
      c.strictAccuracy = round(c.strictCorrect / c.total)
      c.semanticAccuracy = round(c.semanticCorrect / c.total)
    }
    const total = scored.length
    const count = scored.filter((r) => r[field]).length
    return { total, correct: count, accuracy: total ? round(count / total) : 0, byCategory }
  }
  const strictSummary = summarize('strict_correct')
  const semanticSummary = summarize('semantic_correct')
  const withField = (field) => scored.map((r) => ({ ...r, correct: r[field] }))
  const selectiveFor = (field) => {
    const rows = withField(field)
    return {
      byCoverage: coverages.map((c) => selectiveAtCoverage(rows, c, { labelField: 'correct' })).filter(Boolean),
      chooseAtMinCoverage: chooseThreshold(sweepThresholds(rows), minCoverage),
      summarizeAtZero: summarizeSelective(rows, 0),
    }
  }
  return {
    schema: 'dsh-lora-semantic-eval/v1',
    generatedAt: new Date().toISOString(),
    total: scored.length,
    minCoverage,
    strict: strictSummary,
    semantic: semanticSummary,
    semanticFailed: scored.filter((r) => !r.semantic_correct).map((r) => ({ id: r.id, category: r.category, failed: r.semantic_failed })),
    selective: {
      strict: selectiveFor('strict_correct'),
      semantic: selectiveFor('semantic_correct'),
    },
    calibration: {
      strict: computeCalibration(scored, { labelField: 'strict_correct', bins }),
      semantic: computeCalibration(scored, { labelField: 'semantic_correct', bins }),
    },
    scored,
  }
}

export function parseArgs(argv) {
  const a = { predictions: '', eval: '', source: '', rubric: '', out: '', scoredOut: '', minCoverage: 0.75, bins: 10 }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--predictions') a.predictions = argv[++i] || ''
    else if (k === '--eval') a.eval = argv[++i] || ''
    else if (k === '--source') a.source = argv[++i] || ''
    else if (k === '--rubric') a.rubric = argv[++i] || ''
    else if (k === '--out') a.out = argv[++i] || ''
    else if (k === '--scored-out') a.scoredOut = argv[++i] || ''
    else if (k === '--min-coverage') a.minCoverage = Number(argv[++i])
    else if (k === '--bins') a.bins = Number(argv[++i])
    else if (k === '--help' || k === '-h') a.help = true
  }
  return a
}

function readRows(file) {
  const { rows, errors } = parseJsonl(fs.readFileSync(file, 'utf8'))
  if (errors.length) throw new Error(file + ' JSONL 解析失败: ' + JSON.stringify(errors.slice(0, 3)))
  return rows
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help || !args.predictions || !args.eval) {
    console.error('用法: node tools/lora/score_semantic.mjs --predictions <pred.jsonl> --eval <eval.jsonl> [--source <source.jsonl>] [--rubric <rubric.json>] [--out <summary.json>] [--scored-out <scored.jsonl>] [--min-coverage 0.75] [--bins 10]')
    return 2
  }
  const predictions = readRows(args.predictions)
  const evalRows = readRows(args.eval)
  const sourceRows = args.source ? readRows(args.source) : []
  const rubric = args.rubric ? loadRubric(args.rubric) : loadRubric()
  const result = scorePredictions(predictions, evalRows, { rubric, sourceRows, minCoverage: args.minCoverage, bins: args.bins })
  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true })
    const { scored, ...summary } = result
    fs.writeFileSync(args.out, JSON.stringify(summary, null, 2) + '\n', 'utf8')
  }
  if (args.scoredOut) {
    fs.mkdirSync(path.dirname(args.scoredOut), { recursive: true })
    fs.writeFileSync(args.scoredOut, result.scored.map((r) => JSON.stringify(r)).join('\n') + (result.scored.length ? '\n' : ''), 'utf8')
  }
  const { scored, ...summary } = result
  console.log(JSON.stringify(summary, null, 2))
  return 0
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  try { process.exitCode = runCli() } catch (e) { console.error(String(e.message || e)); process.exitCode = 1 }
}
