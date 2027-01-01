#!/usr/bin/env node
// 把已确认问答导出为按类别分层的 K 折交叉验证数据集（零依赖）。
// 每折输出 fold-<n>/train.jsonl、fold-<n>/eval.jsonl，并在 out-dir 写 manifest.json。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { normalizeRecord, parseJsonl } from './export-dataset.mjs'

export function seededRandom(seed) {
  let t = (Number(seed) >>> 0)
  return () => {
    t += 0x6D2B79F5
    let r = Math.imul(t ^ (t >>> 15), 1 | t)
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r)
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
}

export function seededShuffle(list, seed) {
  const arr = [...list]
  const rand = seededRandom(seed)
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

function sortById(a, b) {
  const x = String(a.id ?? '')
  const y = String(b.id ?? '')
  return x < y ? -1 : x > y ? 1 : 0
}

export function buildFolds(rawRecords, opts = {}) {
  const k = Number.isInteger(opts.folds) && opts.folds >= 2 ? opts.folds : 5
  const seed = Number.isFinite(Number(opts.seed)) ? Number(opts.seed) : 42
  const stratifyField = typeof opts.stratifyField === 'string' && opts.stratifyField.trim() ? opts.stratifyField.trim() : 'category'
  const valid = []
  let invalid = 0, skippedUnconfirmed = 0
  ;(rawRecords || []).forEach((raw, i) => {
    const n = normalizeRecord(raw, i)
    if (!n.ok) { invalid += 1; return }
    if (!n.record.confirmed) { skippedUnconfirmed += 1; return }
    const rec = { ...n.record }
    const g = typeof raw?.[stratifyField] === 'string' ? raw[stratifyField].trim() : ''
    if (g) rec[stratifyField] = g
    valid.push(rec)
  })
  if (valid.length < k) throw new Error('有效记录数 ' + valid.length + ' 少于折数 ' + k)
  const groups = new Map()
  for (const r of valid) {
    const g = r[stratifyField] || '__all__'
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g).push(r)
  }
  const foldBuckets = Array.from({ length: k }, () => [])
  const groupNames = [...groups.keys()].sort()
  groupNames.forEach((g, gi) => {
    const shuffled = seededShuffle(groups.get(g), seed + gi * 1009)
    // 按类别轮换起始折，类别样本数不能被折数整除时各折总量仍尽量均衡。
    shuffled.forEach((r, i) => foldBuckets[(i + gi) % k].push(r))
  })
  const byField = (list) => {
    const out = {}
    for (const r of list) { const g = r[stratifyField] || '__all__'; out[g] = (out[g] || 0) + 1 }
    return out
  }
  const folds = foldBuckets.map((bucket, idx) => {
    const evalRows = [...bucket].sort(sortById)
    const evalSet = new Set(evalRows)
    const trainRows = valid.filter((r) => !evalSet.has(r))
    return { fold: idx + 1, train: trainRows, eval: evalRows }
  })
  const manifest = {
    schema: 'dsh-lora-cv-folds/v1',
    generatedAt: new Date().toISOString(),
    seed,
    folds: k,
    stratifyField,
    total: valid.length,
    invalid,
    skippedUnconfirmed,
    foldSummary: folds.map((f) => ({
      fold: f.fold,
      trainCount: f.train.length,
      evalCount: f.eval.length,
      evalByCategory: byField(f.eval),
      trainByCategory: byField(f.train),
      evalIds: f.eval.map((r) => r.id),
      trainIds: f.train.map((r) => r.id),
    })),
  }
  return { folds, manifest }
}

export function writeFolds(result, outDir) {
  for (const f of result.folds) {
    const dir = path.join(outDir, 'fold-' + f.fold)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'train.jsonl'), f.train.map((r) => JSON.stringify(r)).join('\n') + (f.train.length ? '\n' : ''), 'utf8')
    fs.writeFileSync(path.join(dir, 'eval.jsonl'), f.eval.map((r) => JSON.stringify(r)).join('\n') + (f.eval.length ? '\n' : ''), 'utf8')
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(result.manifest, null, 2) + '\n', 'utf8')
}

export function parseArgs(argv) {
  const a = { input: '', outDir: '', folds: 5, seed: 42, stratifyField: 'category' }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--input') a.input = argv[++i] || ''
    else if (k === '--out-dir') a.outDir = argv[++i] || ''
    else if (k === '--folds') a.folds = Number(argv[++i])
    else if (k === '--seed') a.seed = Number(argv[++i])
    else if (k === '--stratify') a.stratifyField = argv[++i] || 'category'
    else if (k === '--help' || k === '-h') a.help = true
  }
  return a
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help || !args.input || !args.outDir) {
    console.error('用法: node tools/lora/make-cv-folds.mjs --input <qa.jsonl> --out-dir <dir> [--folds 5] [--seed 42] [--stratify category]')
    return 2
  }
  const text = fs.readFileSync(args.input, 'utf8')
  const { rows, errors } = parseJsonl(text)
  if (errors.length) { console.error('JSONL 解析失败: ' + JSON.stringify(errors.slice(0, 3))); return 1 }
  if (!Number.isInteger(args.folds) || args.folds < 2) { console.error('--folds 必须为 >=2 的整数'); return 2 }
  const result = buildFolds(rows, { folds: args.folds, seed: args.seed, stratifyField: args.stratifyField })
  result.manifest.source = path.basename(args.input)
  result.manifest.inputSha256 = crypto.createHash('sha256').update(text).digest('hex')
  fs.mkdirSync(args.outDir, { recursive: true })
  writeFolds(result, args.outDir)
  const summary = { ok: true, outDir: args.outDir, folds: args.folds, total: result.manifest.total, skippedUnconfirmed: result.manifest.skippedUnconfirmed, invalid: result.manifest.invalid, evalCounts: result.folds.map((f) => f.eval.length), evalByCategory: result.folds.map((f) => f.eval.reduce((o, r) => { const g = r[args.stratifyField] || '__all__'; o[g] = (o[g] || 0) + 1; return o }, {})) }
  console.log(JSON.stringify(summary))
  return 0
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  try { process.exitCode = runCli() } catch (e) { console.error(String(e.message || e)); process.exitCode = 1 }
}
