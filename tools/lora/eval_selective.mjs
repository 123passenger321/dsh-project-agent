#!/usr/bin/env node
// 选择性评测（零依赖）：按置信度阈值决定“回答/弃答”，计算覆盖率、选择性准确率与弃答率。
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

export function parseBool(v) {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (typeof v === 'string') { const s = v.trim().toLowerCase(); if (['true','1','yes','y','correct'].includes(s)) return true; if (['false','0','no','n','wrong'].includes(s)) return false }
  return null
}
export function normalizeAnswer(s) { return String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '') }
export function rowCorrect(row) {
  const b = parseBool(row?.correct)
  if (b !== null) return b
  if (typeof row?.prediction === 'string' && typeof row?.reference === 'string') return normalizeAnswer(row.prediction) === normalizeAnswer(row.reference)
  return false
}
export function rowConfidence(row) {
  const c = Number(row?.confidence)
  return Number.isFinite(c) ? c : null
}
export function summarizeSelective(rows, threshold = 0) {
  const list = Array.isArray(rows) ? rows : []
  const total = list.length
  const hasConfidence = list.some((r) => rowConfidence(r) !== null)
  const covered = !hasConfidence ? list : list.filter((r) => (rowConfidence(r) ?? 0) >= threshold)
  const coveredCount = covered.length
  const correctAll = list.filter((r) => rowCorrect(r)).length
  const correctCovered = covered.filter((r) => rowCorrect(r)).length
  const coverage = total ? coveredCount / total : 0
  const selectiveAccuracy = coveredCount ? correctCovered / coveredCount : null
  return {
    total, threshold, hasConfidence, covered: coveredCount, abstained: total - coveredCount,
    coverage: Number(coverage.toFixed(4)),
    selectiveAccuracy: selectiveAccuracy === null ? null : Number(selectiveAccuracy.toFixed(4)),
    overallAccuracy: total ? Number((correctAll / total).toFixed(4)) : 0,
    abstentionRate: Number(((total - coveredCount) / (total || 1)).toFixed(4)),
    incorrectCovered: coveredCount - correctCovered,
  }
}
export function sweepThresholds(rows) {
  const list = Array.isArray(rows) ? rows : []
  if (!list.some((r) => rowConfidence(r) !== null)) return [summarizeSelective(list, 0)]
  const vals = [...new Set(list.map((r) => rowConfidence(r)).filter((x) => x !== null))].sort((a, b) => a - b)
  const thresholds = [...new Set([0, ...vals])]
  return thresholds.map((t) => summarizeSelective(list, t))
}
export function chooseThreshold(sweep, minCoverage = 0.8) {
  const list = Array.isArray(sweep) ? sweep : []
  const eligible = list.filter((s) => s.coverage >= minCoverage)
  const pool = eligible.length ? eligible : list
  if (!pool.length) return null
  return [...pool].sort((a, b) => b.threshold - a.threshold || (b.selectiveAccuracy ?? -1) - (a.selectiveAccuracy ?? -1))[0]
}
export function parseArgs(argv) {
  const a = { predictions: '', threshold: null, minCoverage: 0.8, json: false }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--predictions') a.predictions = argv[++i] || ''
    else if (k === '--threshold') a.threshold = Number(argv[++i])
    else if (k === '--min-coverage') a.minCoverage = Number(argv[++i])
    else if (k === '--json') a.json = true
    else if (k === '--help' || k === '-h') a.help = true
  }
  return a
}
export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help || !args.predictions) {
    console.error('用法: node tools/lora/eval_selective.mjs --predictions <pred.jsonl> [--threshold 0.8] [--min-coverage 0.8] [--json]')
    return 2
  }
  const rows = fs.readFileSync(args.predictions, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l, i) => { try { return JSON.parse(l) } catch { throw new Error('bad json line ' + (i + 1)) } })
  const sweep = sweepThresholds(rows)
  const chosen = Number.isFinite(args.threshold) ? summarizeSelective(rows, args.threshold) : chooseThreshold(sweep, args.minCoverage)
  const result = { predictions: path.basename(args.predictions), minCoverage: args.minCoverage, chosen, sweep }
  if (args.json) console.log(JSON.stringify(result, null, 2))
  else {
    const c = chosen
    console.log('样本 ' + c.total + ' | 阈值 ' + c.threshold + ' | 覆盖率 ' + (c.coverage * 100).toFixed(1) + '% | 选择性准确率 ' + (c.selectiveAccuracy === null ? 'N/A' : (c.selectiveAccuracy * 100).toFixed(1) + '%') + ' | 总体准确率 ' + (c.overallAccuracy * 100).toFixed(1) + '% | 弃答率 ' + (c.abstentionRate * 100).toFixed(1) + '%')
    for (const s of sweep) console.log('  t=' + s.threshold + ' coverage=' + (s.coverage * 100).toFixed(0) + '% selective=' + (s.selectiveAccuracy === null ? 'N/A' : (s.selectiveAccuracy * 100).toFixed(0) + '%') + ' overall=' + (s.overallAccuracy * 100).toFixed(0) + '%')
  }
  return 0
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) process.exitCode = runCli()
