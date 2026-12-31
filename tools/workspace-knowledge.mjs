#!/usr/bin/env node
/**
 * workspace-knowledge.mjs — 为工作区生成可核验的知识包（.dsh/knowledge/INDEX.md + facts.json）。
 *
 * 用法：
 *   node tools/workspace-knowledge.mjs [--workspace <dir>]       生成/刷新
 *   node tools/workspace-knowledge.mjs --print                   只打印，不写文件
 *   node tools/workspace-knowledge.mjs --check                   检查知识包是否过期（过期退出码 1）
 *   node tools/workspace-knowledge.mjs --workspace <dir> --check
 *
 * 零第三方依赖，只用 Node 内置模块。知识包只保存「事实快照」：来源路径、内容哈希、清单摘要；
 * 引用前以当前文件/命令为准，过期后重新运行本脚本。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const SCHEMA = 'dsh-workspace-knowledge/v1'
export const KNOWLEDGE_DIR = path.join('.dsh', 'knowledge')
export const INDEX_FILE = 'INDEX.md'
export const FACTS_FILE = 'facts.json'

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.venv', 'venv',
  '__pycache__', '.next', '.turbo', '.cache', '.idea', '.vscode', '.dsh',
  'tmp', '.tmp', 'target', 'vendor',
])
const PRIORITY_NAMES = new Set([
  'README.md', 'README.zh.md', 'readme.md', 'AGENTS.md', 'CLAUDE.md', 'package.json',
  'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'Makefile', '.dsh-version',
  'tsconfig.json', 'setup.py', 'setup.cfg', 'pom.xml', 'build.gradle',
])
const BINARY_FILE_RE = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|7z|rar|exe|dll|so|dylib|pyc|class|jar|mp4|mp3|wav|avi|bin|pt|pth|onnx|parquet|db|sqlite|woff2?|ttf|eot)$/i
const MAX_KEY_FILES = 40
const MAX_HASH_BYTES = 4 * 1024 * 1024
const MAX_TEXT_BYTES = 256 * 1024

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function clip(s, n) {
  const text = String(s == null ? '' : s)
  return text.length > n ? text.slice(0, n) + '…' : text
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '?'
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}

function walkTree(root, { maxFiles = 400, maxEntries = 3000 } = {}) {
  const dirs = new Map()
  const files = []
  const extCount = new Map()
  let totalFiles = 0
  let entriesSeen = 0
  let truncated = false
  const queue = [{ abs: root, rel: '', depth: 0 }]
  while (queue.length) {
    const { abs, rel, depth } = queue.shift()
    let entries
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { continue }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (++entriesSeen > maxEntries) { truncated = true; break }
      const childRel = rel ? rel + '/' + ent.name : ent.name
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue
        if (depth < 2) {
          dirs.set(childRel + '/', 0)
          queue.push({ abs: path.join(abs, ent.name), rel: childRel, depth: depth + 1 })
        }
      } else if (ent.isFile()) {
        totalFiles += 1
        const ext = path.extname(ent.name).toLowerCase() || '(无扩展名)'
        extCount.set(ext, (extCount.get(ext) || 0) + 1)
        if (files.length < maxFiles) files.push(childRel)
        for (const key of dirs.keys()) {
          if (childRel.startsWith(key)) dirs.set(key, dirs.get(key) + 1)
        }
      }
    }
    if (entriesSeen > maxEntries) break
  }
  return { dirs: [...dirs.entries()], files, totalFiles, extCount, truncated }
}

function pickKeyFiles(files) {
  const scored = []
  for (const rel of files) {
    const base = path.basename(rel)
    const depth = rel.split('/').length - 1
    let score = 0
    if (PRIORITY_NAMES.has(base)) score += 100
    else if (/^readme(\.|$)/i.test(base)) score += 90
    else if (/^(AGENTS|CLAUDE)\.md$/i.test(base)) score += 95
    else if (/\.md$/i.test(base) && depth <= 1) score += 60
    else if (/^docs?\//.test(rel) && /\.(md|txt)$/i.test(rel)) score += 40
    else if (/\.(config\.(js|ts|mjs|cjs)|toml|ya?ml|json)$/i.test(base) && depth <= 1) score += 20
    if (BINARY_FILE_RE.test(rel)) score -= 100
    if (depth === 0) score += 5
    if (score > 0) scored.push({ rel, score, depth })
  }
  scored.sort((a, b) => b.score - a.score || a.depth - b.depth || a.rel.localeCompare(b.rel))
  return scored.slice(0, MAX_KEY_FILES).map((x) => x.rel)
}

function readTextLimited(abs, maxBytes = MAX_TEXT_BYTES) {
  try {
    const st = fs.statSync(abs)
    if (!st.isFile() || st.size > maxBytes) return null
    return fs.readFileSync(abs, 'utf8')
  } catch {
    return null
  }
}

function extractManifest(rel, content) {
  const base = path.basename(rel)
  const out = { kind: 'manifest', source: rel, fields: [] }
  if (base === 'package.json') {
    try {
      const j = JSON.parse(content)
      if (j.name) out.fields.push(['name', String(j.name)])
      if (j.version) out.fields.push(['version', String(j.version)])
      if (j.description) out.fields.push(['description', clip(j.description, 200)])
      if (j.main) out.fields.push(['main', String(j.main)])
      if (j.scripts && typeof j.scripts === 'object') {
        for (const [k, v] of Object.entries(j.scripts).slice(0, 20)) {
          out.fields.push(['script:' + k, String(v)])
        }
      }
    } catch { /* 非 JSON 或损坏的 package.json 跳过 */ }
  } else if (base === 'pyproject.toml') {
    for (const key of ['name', 'version', 'description']) {
      const m = content.match(new RegExp('^' + key + '\\s*=\\s*["\']([^"\']+)["\']', 'm'))
      if (m) out.fields.push([key, m[1]])
    }
    const idx = content.indexOf('[project.scripts]')
    if (idx >= 0) {
      const block = content.slice(idx, idx + 1600).split(/\r?\n/).slice(1)
      for (const line of block) {
        if (/^\s*\[/.test(line)) break
        const m = line.match(/^\s*([\w.-]+)\s*=\s*["\']([^"\']+)["\']/)
        if (m) out.fields.push(['script:' + m[1], m[2]])
      }
    }
  } else if (base === 'Makefile') {
    const targets = [...content.matchAll(/^([A-Za-z0-9_.-]+):(?!=)/gm)]
      .map((m) => m[1]).filter((t) => !t.startsWith('.')).slice(0, 15)
    if (targets.length) out.fields.push(['targets', targets.join(', ')])
  } else if (base === 'requirements.txt') {
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    if (lines.length) out.fields.push(['packages', lines.length + ' (' + lines.slice(0, 8).join(', ') + ')'])
  } else if (/^readme/i.test(base)) {
    const heading = content.split(/\r?\n/).find((l) => /^#\s+/.test(l))
    if (heading) out.fields.push(['heading', heading.replace(/^#\s+/, '').trim()])
    const para = content.split(/\r?\n/).find((l) => l.trim() && !/^#/.test(l) && !/^[|>`-]/.test(l.trim()))
    if (para) out.fields.push(['summary', clip(para.trim(), 200)])
  } else if (base === '.dsh-version') {
    const v = content.trim()
    if (v) out.fields.push(['dsh', clip(v, 60)])
  }
  return out.fields.length ? out : null
}

function keyFileEntry(root, rel) {
  const abs = path.join(root, rel)
  const st = fs.statSync(abs)
  let hash = ''
  if (st.size <= MAX_HASH_BYTES) {
    try { hash = sha256(fs.readFileSync(abs)) } catch { hash = '' }
  }
  return { path: rel, bytes: st.size, mtime: st.mtime.toISOString(), sha256: hash }
}

function gitInfo(root) {
  const run = (args) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 5000 })
    return r.status === 0 ? (r.stdout || '').trim() : ''
  }
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!branch) return null
  const head = run(['log', '-1', '--format=%h %s'])
  const recent = run(['log', '-5', '--format=%h %ad %s', '--date=short']).split(/\r?\n/).filter(Boolean)
  const dirty = run(['status', '--short']).split(/\r?\n/).filter(Boolean)
  return { branch, head, recent, dirty: dirty.length, dirtySample: dirty.slice(0, 5) }
}

export function buildKnowledge(workspace, opts = {}) {
  const root = path.resolve(workspace)
  const tree = walkTree(root, { maxFiles: opts.maxFiles || 400 })
  const keyPaths = pickKeyFiles(tree.files)
  const keyFiles = []
  const manifests = []
  for (const rel of keyPaths) {
    try { keyFiles.push(keyFileEntry(root, rel)) } catch { continue }
    const text = readTextLimited(path.join(root, rel))
    if (!text) continue
    const m = extractManifest(rel, text)
    if (m) manifests.push(m)
  }
  const kb = {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    workspace: path.basename(root) || root,
    keyFiles,
    directories: tree.dirs,
    totalFiles: tree.totalFiles,
    truncated: tree.truncated,
    extensions: [...tree.extCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12),
    manifests,
    git: gitInfo(root),
  }
  kb.indexText = renderIndex(kb)
  return kb
}

export function renderIndex(kb) {
  const lines = []
  lines.push('# 工作区知识包 · ' + kb.workspace)
  lines.push('')
  lines.push('> 由 tools/workspace-knowledge.mjs 生成于 ' + kb.generatedAt + '（schema ' + kb.schema + '）。')
  lines.push('> 这是生成时的工作区事实快照，带来源与内容哈希；引用前以当前文件/命令为准，过期后重新运行脚本。')
  lines.push('')
  lines.push('## 关键文件')
  if (!kb.keyFiles.length) lines.push('- （未发现关键文件）')
  for (const f of kb.keyFiles) {
    const hash = f.sha256 ? 'sha256:' + f.sha256.slice(0, 12) : '未哈希（文件过大）'
    lines.push('- `' + f.path + '` — ' + formatBytes(f.bytes) + '，' + hash + '，' + f.mtime)
  }
  if (kb.manifests.length) {
    lines.push('')
    lines.push('## 清单摘要')
    for (const m of kb.manifests) {
      lines.push('### `' + m.source + '`')
      for (const [k, v] of m.fields) lines.push('- ' + k + ': ' + v)
    }
  }
  lines.push('')
  lines.push('## 目录概览')
  if (kb.directories.length) {
    for (const [dir, count] of kb.directories.slice(0, 60)) lines.push('- `' + dir + '`（文件 ' + count + '）')
  } else {
    lines.push('- （根目录下没有可列出的子目录）')
  }
  const ext = kb.extensions.map(([e, n]) => e + '×' + n).join('，') || '无'
  lines.push('- 共扫描 ' + kb.totalFiles + ' 个文件' + (kb.truncated ? '（已截断）' : '') + '；扩展名：' + ext)
  if (kb.git) {
    lines.push('')
    lines.push('## Git')
    lines.push('- 分支：' + kb.git.branch)
    if (kb.git.head) lines.push('- HEAD：' + kb.git.head)
    lines.push('- 未提交改动：' + kb.git.dirty + ' 个文件' + (kb.git.dirty ? '（' + kb.git.dirtySample.join('；') + '）' : ''))
    if (kb.git.recent.length) {
      lines.push('- 最近提交：')
      for (const c of kb.git.recent) lines.push('  - ' + c)
    }
  }
  return lines.join('\n') + '\n'
}

export function writeKnowledge(workspace, kb) {
  const dir = path.join(path.resolve(workspace), KNOWLEDGE_DIR)
  fs.mkdirSync(dir, { recursive: true })
  const index = path.join(dir, INDEX_FILE)
  const facts = path.join(dir, FACTS_FILE)
  fs.writeFileSync(index, kb.indexText, 'utf8')
  const { indexText, ...factsData } = kb
  fs.writeFileSync(facts, JSON.stringify(factsData, null, 2) + '\n', 'utf8')
  return { dir, index, facts }
}

export function checkKnowledge(workspace) {
  const root = path.resolve(workspace)
  const factsPath = path.join(root, KNOWLEDGE_DIR, FACTS_FILE)
  let facts
  try { facts = JSON.parse(fs.readFileSync(factsPath, 'utf8')) } catch {
    return { fresh: false, missingPack: true, changed: [], missing: [], generatedAt: null }
  }
  const changed = []
  const missing = []
  for (const f of facts.keyFiles || []) {
    const abs = path.join(root, f.path)
    try {
      const st = fs.statSync(abs)
      const hash = st.size <= MAX_HASH_BYTES ? sha256(fs.readFileSync(abs)) : ''
      if (!hash || hash !== f.sha256) changed.push(f.path)
    } catch {
      missing.push(f.path)
    }
  }
  return {
    fresh: changed.length === 0 && missing.length === 0,
    missingPack: false,
    changed,
    missing,
    generatedAt: facts.generatedAt || null,
  }
}

const HELP = [
  '用法: node tools/workspace-knowledge.mjs [--workspace <dir>] [--print] [--check] [--max-files N]',
  '  --workspace <dir>  目标工作区（默认当前目录）',
  '  --print            只打印 INDEX.md，不写文件',
  '  --check            检查知识包是否过期（过期退出码 1）',
  '  --max-files N      最多扫描文件数（默认 400）',
].join('\n')

export function parseArgs(argv) {
  const out = { workspace: process.cwd(), print: false, check: false, maxFiles: 400, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--workspace' || a === '-w') out.workspace = argv[++i] || out.workspace
    else if (a === '--print') out.print = true
    else if (a === '--check') out.check = true
    else if (a === '--max-files') out.maxFiles = Number(argv[++i]) || 400
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help) { console.log(HELP); return 0 }
  if (args.check) {
    const r = checkKnowledge(args.workspace)
    if (r.missingPack) {
      console.log('尚未生成知识包：node tools/workspace-knowledge.mjs --workspace <dir>')
      return 1
    }
    if (r.fresh) { console.log('知识包新鲜（生成于 ' + r.generatedAt + '）'); return 0 }
    console.log('知识包已过期（生成于 ' + r.generatedAt + '）')
    if (r.changed.length) console.log('已变化：' + r.changed.join(', '))
    if (r.missing.length) console.log('已缺失：' + r.missing.join(', '))
    console.log('重新生成：node tools/workspace-knowledge.mjs --workspace <dir>')
    return 1
  }
  const kb = buildKnowledge(args.workspace, { maxFiles: args.maxFiles })
  if (args.print) { process.stdout.write(kb.indexText); return 0 }
  const out = writeKnowledge(args.workspace, kb)
  console.log('知识包已生成：' + out.index + '（关键文件 ' + kb.keyFiles.length + ' 个，共扫描 ' + kb.totalFiles + ' 个文件）')
  return 0
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (isMain) process.exitCode = main()
