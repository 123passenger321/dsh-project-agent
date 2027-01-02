#!/usr/bin/env node
/**
 * dsh-sync.mjs — DSH 升级后，自动把本仓库的「项目总管」预设与自写插件同步到新版本。
 *
 * 幂等，可重复运行：
 *   1. 读取本机已安装的 DSH 版本与内置模板（经 DSH_INSTALL_DIR / app.asar）。
 *   2. 用新版内置创造模式（cordis）预设重建 preset/cordis.patch.yml（保留 persona.md、技能目录、cowork 条件行）。
 *   3. 若 forge-github-win-fix 仍在且新版内置 forge-github 仍有 Windows 换行 bug，则重打补丁并更新依赖；
 *      若上游已修复，只报告「不再需要」。
 *   4. 更新文档里的 DSH 版本号、preset 版本、.dsh-version；扫描插件是否用了已移除的 DSH API；
 *      运行校验（预设 persona 同步等）。--push 时提交并推送到 GitHub。
 *
 * 用法：
 *   node tools/dsh-sync.mjs --check              只检查，不写文件
 *   node tools/dsh-sync.mjs                      同步到本机 DSH 版本
 *   node tools/dsh-sync.mjs --push               同步后提交并推送 GitHub
 *   node tools/dsh-sync.mjs --version 0.4.0-rc.2 指定目标版本（仍需本机模板）
 *   node tools/dsh-sync.mjs --dsh-dir <path>     指定 DSH 安装目录（@deepseek-ai/dsh 包目录）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VERSION_FILE = path.join(ROOT, '.dsh-version')
const FORGE_DIR = path.join(ROOT, 'forge-github-win-fix')
const argv = process.argv.slice(2)
const flag = (name) => argv.includes('--' + name)
const opt = (name) => { const i = argv.indexOf('--' + name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined }
const CHECK = flag('check')
const PUSH = flag('push')
const FULL = flag('full')
const readIf = (p) => { try { return fs.readFileSync(p, 'utf8') } catch { return null } }
const write = (p, txt) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, txt, 'utf8') }
const log = (s) => process.stdout.write(s + '\n')

// ---------- 1. 找到本机 DSH 安装，读取版本和内置文件 ----------
const DSH_FILES = {
  pkg: 'package.json',
  forgePkg: '../../@deepseek-ai/dsh-experimental-forge-github/package.json',
  forgeLib: '../../@deepseek-ai/dsh-experimental-forge-github/lib/index.js',
  forgeTs: '../../@deepseek-ai/dsh-experimental-forge-github/src/gh.ts',
  presetTemplate: '../../@deepseek-ai/dsh-web-app/presets/cordis.patch.yml',
}
const isAsarPath = (p) => /\.asar([\\/]|$)/i.test(p)
function findDshDir() {
  const names = ['DeepSeek Harness', 'deepseek-harness', 'DeepSeek-Harness']
  const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles, '/Applications', path.join(os.homedir(), '.local', 'share')].filter(Boolean)
  const out = []
  if (opt('dsh-dir')) out.push(opt('dsh-dir'))
  if (process.env.DSH_INSTALL_DIR) out.push(process.env.DSH_INSTALL_DIR)
  for (const r of roots) for (const n of names) out.push(path.join(r, n, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  for (const c of [...out]) {
    if (!c) continue
    if (/app\.asar$/i.test(c)) out.push(path.join(c, 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    else if (!c.includes('@deepseek-ai')) out.push(path.join(c, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  for (const c of out) if (c && (readIf(path.join(c, 'package.json')) || isAsarPath(c))) return c
  return null
}
function readDshFiles(dshDir, names) {
  const out = {}
  let direct = true
  for (const [k, relPath] of Object.entries(names)) {
    try { out[k] = fs.readFileSync(path.join(dshDir, relPath), 'utf8') } catch { direct = false; break }
  }
  if (direct) return out
  let installDir = null
  const m = dshDir.match(/^(.*\.[Aa][Ss][Aa][Rr])([\\/]|$)/)
  if (m) installDir = path.dirname(path.dirname(m[1]))
  const exes = []
  if (process.env.DSH_EXE) exes.push(process.env.DSH_EXE)
  if (installDir) {
    try {
      for (const f of fs.readdirSync(installDir)) if (/\.exe$/i.test(f)) exes.push(path.join(installDir, f))
      exes.sort((a, b) => Number(/harness|deepseek|dsh/i.test(b)) - Number(/harness|deepseek|dsh/i.test(a)))
    } catch {}
  }
  const exe = exes.find((e) => fs.existsSync(e))
  if (!exe) throw new Error('找不到 DSH Electron 可执行文件来读取 app.asar（可用 DSH_EXE 指定）')
  const tmp = path.join(os.tmpdir(), 'dsh-sync-read-' + process.pid + '.json')
  const payload = JSON.stringify({ dshDir, names, tmp })
  const probe = 'const fs=require("fs"),path=require("path");const p=' + payload + ';const out={};for(const k of Object.keys(p.names)){try{out[k]=fs.readFileSync(path.join(p.dshDir,p.names[k]),"utf8")}catch(e){out[k]=null}}fs.writeFileSync(p.tmp,JSON.stringify(out),"utf8")'
  const r = spawnSync(exe, ['-e', probe], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 60000 })
  let json = null
  try { json = JSON.parse(readIf(tmp) || 'null') } catch {}
  try { fs.unlinkSync(tmp) } catch {}
  if (!json) throw new Error('读取 DSH 安装文件失败：' + String((r.stderr || r.error || 'unknown')).slice(0, 300))
  return json
}
function currentTargetVersion() {
  const fromFile = readIf(VERSION_FILE)
  if (fromFile && fromFile.trim()) return fromFile.trim()
  const forgePkg = readIf(path.join(FORGE_DIR, 'package.json'))
  if (forgePkg) {
    try { const deps = JSON.parse(forgePkg).dependencies || {}; const v = Object.values(deps).find((x) => typeof x === 'string' && /^\d+\.\d+\.\d+/.test(x)); if (v) return v } catch {}
  }
  const readme = readIf(path.join(ROOT, 'README.md'))
  const mm = readme && readme.match(/DSH Desktop 或 Web \*\*([0-9][0-9a-zA-Z.\-]*)\*\*/)
  return mm ? mm[1] : '0.0.0'
}

// ---------- 2. preset 生成 ----------
const HEADER = [
  '# Agent presets project (项目总管) and review (代码评审): two @deepseek-ai/dsh-agent-preset declarations.',
  '# Tool surface mirrors the built-in Creator (cordis) preset, plus the bundled project-lead and code-review skills',
  '# and an optional @local/cowork row (mounted only when that package resolves).',
  '# Edits saved from the Web editor override the matching row config.plugins by id.',
].join('\n')
const PROJECT_SKILL_DIR = "                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@local/dsh-project-agent/package.json')), 'skills')"
const COWORK_ROW = [
  '          - id: cowork-tools',
  "            name: '@local/cowork'",
  '            disabled: !!js "(() => { try { process.getBuiltinModule(\'node:module\').createRequire(ctx.baseUrl).resolve(\'@local/cowork\'); return false; } catch { return true; } })()"',
  '            config:',
  "              outputDir: '.cowork'",
  "              defaultMode: 'auto'",
  "              baseConfig: 'cowork.mode.json'",
].join('\n')
function personaBlock(personaMd) {
  const body = personaMd.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')
  return ['          - id: persona', "            name: '@deepseek-ai/dsh-persona'", '            config:', '              prefix: |-', ...body.map((l) => (l.length ? '                ' + l : ''))].join('\n')
}
function replacePersona(t, personaMd) {
  const pStart = t.indexOf('          - id: persona\n')
  if (pStart < 0) throw new Error('创造模式模板里找不到 persona 行')
  const pNext = t.slice(pStart + 1).search(/\n          - id: /)
  if (pNext < 0) throw new Error('创造模式模板里 persona 后面找不到下一个插件')
  return t.slice(0, pStart) + personaBlock(personaMd) + '\n' + t.slice(pStart + 1 + pNext + 1)
}
function buildReviewPreset(projectText, reviewPersonaMd) {
  const start = projectText.indexOf('    - id: preset-project\n')
  if (start < 0) throw new Error('项目总管预设里找不到 preset-project 行')
  let block = projectText.slice(start)
  const swap = (from, to, label) => {
    if (!block.includes(from)) throw new Error('评审预设生成失败：找不到 ' + label)
    block = block.replace(from, to)
  }
  swap('    - id: preset-project\n', '    - id: preset-review\n', 'preset-project 行')
  swap('        id: project\n', '        id: review\n', 'config.id: project')
  swap('        name: 项目总管\n', '        name: 代码评审\n', 'name: 项目总管')
  swap('        description: 端到端交付的项目总管：先做能力匹配，复杂任务默认组队，以真实产物核验并带证据交付。\n', '        description: 代码评审模式：先定范围与取证，按严重度输出带证据的 findings，并复用防幻觉纪律。\n', '项目总管描述')
  swap('        order: 6\n', '        order: 7\n', 'order: 6')
  block = replacePersona(block, reviewPersonaMd)
  return block
}
function buildPreset(template, personaMd, reviewPersonaMd) {
  let t = template.replace(/\r\n/g, '\n')
  t = t.replace(/^(?:#[^\n]*\n)+(?=- insert:)/, HEADER + '\n')
  if (!t.includes('- id: preset-cordis')) throw new Error('创造模式模板结构变了：找不到 preset-cordis')
  t = t.replace('    - id: preset-cordis\n', '    - id: preset-project\n')
  if (!t.includes('        id: cordis\n')) throw new Error('创造模式模板结构变了：找不到 id: cordis')
  t = t.replace('        id: cordis\n', '        id: project\n        name: 项目总管\n        description: 端到端交付的项目总管：先做能力匹配，复杂任务默认组队，以真实产物核验并带证据交付。\n')
  if (!t.includes('        order: 5\n')) throw new Error('创造模式模板结构变了：找不到 order: 5')
  t = t.replace('        order: 5\n', '        order: 6\n')
  t = replacePersona(t, personaMd)
  const sfIdx = t.indexOf('          - id: skill-filesystem\n')
  if (sfIdx < 0) throw new Error('创造模式模板里找不到 skill-filesystem 行')
  const sfEndRel = t.slice(sfIdx + 10).search(/\n          - id: /)
  const sfEnd = sfEndRel < 0 ? t.length : sfIdx + 10 + sfEndRel + 1
  let sfBlock = t.slice(sfIdx, sfEnd)
  if (!sfBlock.includes("resolve('@local/dsh-project-agent/package.json')")) {
    const mi = sfBlock.indexOf("resolve('@deepseek-ai/dsh-agent-preset/package.json')")
    if (mi < 0) throw new Error('skill-filesystem 行结构变了：找不到内置技能目录表达式')
    const lineEnd = sfBlock.indexOf('\n', mi)
    sfBlock = sfBlock.slice(0, lineEnd + 1) + PROJECT_SKILL_DIR + '\n' + sfBlock.slice(lineEnd + 1)
  }
  t = t.slice(0, sfIdx) + sfBlock + t.slice(sfEnd)
  const pmIdx = t.indexOf('          - id: tool-plugin-manager\n')
  if (pmIdx < 0) throw new Error('创造模式模板里找不到 tool-plugin-manager 行')
  if (!t.includes('id: cowork-tools')) t = t.slice(0, pmIdx) + COWORK_ROW + '\n' + t.slice(pmIdx)
  if (!reviewPersonaMd || !reviewPersonaMd.trim()) throw new Error('缺少 preset/review-persona.md，无法生成代码评审预设')
  const projectText = t.endsWith('\n') ? t : t + '\n'
  return projectText + buildReviewPreset(projectText, reviewPersonaMd)
}
function validatePersonaOf(text, expected, label, problems) {
  const ls = text.split('\n')
  const pi = ls.findIndex((l) => l.trim() === 'prefix: |-')
  if (pi < 0) { problems.push(label + '缺少 persona prefix: |-'); return }
  const body = []
  for (let i = pi + 1; i < ls.length; i++) {
    const l = ls[i]
    if (/^          - id: /.test(l)) break
    body.push(l.startsWith('                ') ? l.slice(16) : l.trim() === '' ? '' : l)
  }
  if (body.join('\n').replace(/\n+$/, '') !== expected.replace(/\r\n/g, '\n').replace(/\n+$/, '')) problems.push(label + ' persona 与源文件不一致')
}
function validatePreset(text, personaMd, reviewPersonaMd) {
  const problems = []
  const reviewStart = text.indexOf('    - id: preset-review\n')
  const projectBlock = reviewStart < 0 ? text : text.slice(0, reviewStart)
  const reviewBlock = reviewStart < 0 ? '' : text.slice(reviewStart)
  validatePersonaOf(projectBlock, personaMd, '', problems)
  if (!projectBlock.includes('id: cowork-tools')) problems.push('缺少 cowork-tools 行')
  if (!projectBlock.includes("resolve('@local/dsh-project-agent/package.json')")) problems.push('skill-filesystem 缺少项目技能目录')
  if (!projectBlock.includes('id: tool-cordis')) problems.push('缺少 tool-cordis（创造模式工具面）')
  if (reviewStart < 0) problems.push('缺少 preset-review 声明')
  else {
    validatePersonaOf(reviewBlock, reviewPersonaMd, '代码评审', problems)
    if (!reviewBlock.includes('        id: review\n')) problems.push('preset-review 的 config.id 不是 review')
    if (!reviewBlock.includes('        order: 7\n')) problems.push('preset-review 缺少 order: 7')
    if (!reviewBlock.includes("resolve('@local/dsh-project-agent/package.json')")) problems.push('preset-review 缺少项目技能目录')
  }
  if (text.includes('preset-ptc') || text.includes('tool-registry-ptc')) problems.push('残留 PTC 预设内容')
  return { problems }
}
const presetIdsOf = (text) => [...text.matchAll(/^ +- id: ([a-z0-9-]+)$/gm)].map((m) => m[1])

// ---------- 3. forge-github-win-fix ----------
const NORMALIZE_BLOCK = [
  '/**',
  "* Normalize gh arguments before the process is spawned.",
  "* On Windows, Node.js rejects arguments that contain line breaks when the",
  "* child is started without a shell. GraphQL treats whitespace as",
  "* insignificant, so query= arguments get their line breaks replaced by",
  "* spaces. Every other argument is left untouched, and platforms other than",
  "* Windows keep all arguments unchanged.",
  "* @param {readonly string[]} args - arguments passed to gh.",
  "* @param {string} [platform] - defaults to the current platform; injectable for tests.",
  "* @returns {readonly string[]} arguments to pass to the child process.",
  '*/',
  'function normalizeGhArgs(args, platform = process.platform) {',
  '\tif (platform !== "win32") return args;',
  '\tlet changed = false;',
  '\tconst normalized = args.map((arg) => {',
  '\t\tif (typeof arg !== "string" || !arg.startsWith("query=") || !/[\\r\\n]/.test(arg)) return arg;',
  '\t\tchanged = true;',
  '\t\treturn arg.replace(/\\r?\\n/g, " ");',
  '\t});',
  '\treturn changed ? normalized : args;',
  '}',
  '',
].join('\n')
function patchForgeLib(lib) {
  let out = lib
  if (!out.includes('normalizeGhArgs')) {
    const i = out.indexOf('function ghRunner(config)')
    if (i < 0) throw new Error('新版 forge-github 找不到 ghRunner(config)')
    const docStart = out.lastIndexOf('/**', i)
    out = out.slice(0, docStart > 0 ? docStart : i) + NORMALIZE_BLOCK + out.slice(docStart > 0 ? docStart : i)
    if (!out.includes('execa(config.ghCommand, args,')) throw new Error('新版 forge-github 找不到 execa(config.ghCommand, args,')
    out = out.replace('execa(config.ghCommand, args,', 'execa(config.ghCommand, normalizeGhArgs(args),')
    out = out.replace(/export \{ ([^}]*) \};/, (m, names) => names.includes('normalizeGhArgs') ? m : 'export { ' + names + ', normalizeGhArgs };')
  }
  return out
}
function runPnpmInstall(dir) {
  const p = process.execPath
  const guess = path.resolve(path.dirname(p), '..', '..', 'pnpm', 'bin', 'pnpm.mjs')
  const tryRun = (exe, args) => { const r = spawnSync(exe, args, { cwd: dir, env: { ...process.env, CI: 'true' }, encoding: 'utf8', timeout: 240000 }); if (r.status !== 0) log('  ' + exe + ' 失败: ' + String(r.stderr || r.stdout || '').slice(-300)); return r.status === 0 }
  if (fs.existsSync(guess)) return tryRun(p, [guess, 'install', '--prod', '--no-frozen-lockfile', '--reporter=append-only'])
  if (process.env.DSH_PNPM) return tryRun(process.env.DSH_PNPM, ['install', '--prod', '--no-frozen-lockfile'])
  return tryRun('pnpm', ['install', '--prod', '--no-frozen-lockfile']) || tryRun('npm', ['install', '--omit=dev'])
}
function syncForge(files, newVersion) {
  const report = []
  let changed = false
  if (!fs.existsSync(FORGE_DIR)) return { skipped: '目录不存在（已下线），跳过', changed }
  if (!files || !files.forgeLib || !files.forgeTs) return { skipped: '读不到内置 forge-github 源码，跳过', changed }
  const fixed = !/query=/.test(files.forgeTs) || /graphqlCall[\s\S]{0,600}--input/.test(files.forgeTs)
  if (fixed) return { skipped: '上游已修复（GraphQL 改走 stdin），本修复包不再需要，可删除目录与对应 bundle', changed }
  const lib = patchForgeLib(files.forgeLib)
  const libPath = path.join(FORGE_DIR, 'index.js')
  if (readIf(libPath) !== lib) { if (!CHECK) write(libPath, lib); report.push('index.js 已按新版内置 lib 重打补丁'); changed = true }
  let bpkg = {}
  try { bpkg = JSON.parse(files.forgePkg || '{}') } catch {}
  const pkgPath = path.join(FORGE_DIR, 'package.json')
  const pkg = JSON.parse(readIf(pkgPath))
  const imports = [...lib.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).filter((n) => !n.startsWith('node:'))
  for (const name of imports) {
    const spec = (bpkg.dependencies && bpkg.dependencies[name]) || (bpkg.peerDependencies && bpkg.peerDependencies[name]) || null
    if (spec) pkg.dependencies[name] = spec
    else if (!pkg.dependencies[name]) pkg.dependencies[name] = name.startsWith('@deepseek-ai/') ? newVersion : '*'
  }
  for (const [name, spec] of Object.entries(pkg.dependencies)) {
    if (name.startsWith('@deepseek-ai/') && typeof spec === 'string' && /^\d+\.\d+\.\d+-rc\./.test(spec)) pkg.dependencies[name] = newVersion
  }
  const nextPkg = JSON.stringify(pkg, null, 2) + '\n'
  if (readIf(pkgPath) !== nextPkg) {
    if (!CHECK) write(pkgPath, nextPkg)
    report.push('package.json 依赖已更新为 ' + newVersion)
    changed = true
    if (!CHECK) report.push(runPnpmInstall(FORGE_DIR) ? 'pnpm 依赖已安装' : 'pnpm 安装失败，请手动安装')
  }
  return { report: report.join('；'), changed }
}

// ---------- 4. 文档版本替换 / API 扫描 ----------
const DOC_FILES = ['README.md', 'plugins/README.md', 'tools/README.md', 'preset/README.md', 'preset/docs/DETAIL.md', 'preset/skills/automation-workbench/SKILL.md', 'forge-github-win-fix/README.md', 'forge-github-win-fix/docs/DETAIL.md']
const REMOVED_API_PATTERNS = [
  [/agent\/request-error/g, 'agent/request-error 已移除 → agent/request-finish'],
  [/agentCarrier\s*\(/g, 'agentCarrier 已移除 → scopeTarget(agent, agent)'],
  [/dsh-agent-tool-presentation/g, 'dsh-agent-tool-presentation 已移除 → 直接用 tool-registry-*'],
  [/\bSTRUCTURED_OUTPUT\b|\boutputSchema\b/g, 'subagent structured output 已移除'],
  [/ctx\.(?:on|once)\([^\n]*,\s*(?:true|false)\s*\)/g, 'ctx.on 第三参数布尔值已废弃 → EventOptions 对象'],
  [/\bexecutionMode\b|\bscriptPersistence\b|\breplScoped\b/g, 'PTC executionMode/scriptPersistence/replScoped 已移除'],
  [/sessionDirectory\s*\(|effectiveSessionDirectory\s*\(/g, 'sessionDirectory 已移除 → session.workingDirectory()'],
]
function scanPlugins() {
  const hits = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(?:js|mjs|cjs)$/.test(e.name)) {
        const t = readIf(p) || ''
        for (const [re, msg] of REMOVED_API_PATTERNS) { re.lastIndex = 0; if (re.test(t)) hits.push(path.relative(ROOT, p) + ' :: ' + msg) }
      }
    }
  }
  const plugins = path.join(ROOT, 'plugins')
  if (fs.existsSync(plugins)) walk(plugins)
  return [...new Set(hits)]
}

// ---------- 主流程 ----------
log('dsh-sync · 仓库: ' + ROOT)
let dshDir = null, files = null, localVersion = null
try {
  dshDir = findDshDir()
  if (dshDir) { files = readDshFiles(dshDir, DSH_FILES); try { localVersion = JSON.parse(files.pkg || '{}').version || null } catch {} }
} catch (e) { log('读取 DSH 安装失败: ' + e.message) }
if (!dshDir || !files || !files.presetTemplate) { log('未找到本机 DSH 安装或内置创造模式（cordis）模板（可用 DSH_EXE / DSH_INSTALL_DIR / --dsh-dir 指定）'); process.exit(1) }
const newVersion = opt('version') || localVersion
if (!newVersion) { log('无法确定目标 DSH 版本（可用 --version 指定）'); process.exit(1) }
const oldVersion = currentTargetVersion()
log('DSH 版本: ' + oldVersion + ' -> ' + newVersion + (localVersion && localVersion !== newVersion ? '（本机安装 ' + localVersion + '）' : '') + (dshDir ? '\nDSH 目录: ' + dshDir : ''))
if (CHECK) log('模式: --check（不写文件）')
let changed = false
const report = []
const personaPath = path.join(ROOT, 'preset', 'persona.md')
const reviewPersonaPath = path.join(ROOT, 'preset', 'review-persona.md')
const presetPath = path.join(ROOT, 'preset', 'cordis.patch.yml')
const personaMd = readIf(personaPath) || ''
const reviewPersonaMd = readIf(reviewPersonaPath) || ''
if (files && files.presetTemplate) {
  const curPreset = readIf(presetPath) || ''
  let nextPreset = curPreset
  try {
    nextPreset = buildPreset(files.presetTemplate, personaMd, reviewPersonaMd)
    if (nextPreset !== curPreset) {
      const before = new Set(presetIdsOf(curPreset)), after = new Set(presetIdsOf(nextPreset))
      const added = [...after].filter((x) => !before.has(x)), removed = [...before].filter((x) => !after.has(x))
      if (!CHECK) write(presetPath, nextPreset)
      report.push('preset 已按新版创造模式（cordis）模板重建' + (added.length ? '；新增: ' + added.join(', ') : '') + (removed.length ? '；移除: ' + removed.join(', ') : ''))
      changed = true
    } else report.push('preset 已与新版创造模式（cordis）模板一致')
  } catch (e) { report.push('preset 重建失败: ' + e.message) }
  const v = validatePreset(CHECK ? curPreset : nextPreset, personaMd, reviewPersonaMd)
  if (v.problems.length) report.push('预设校验问题: ' + v.problems.join('; '))
} else report.push('未能读取新版创造模式（cordis）模板，跳过 preset 重建')
const forgeRes = syncForge(files, newVersion)
if (forgeRes.changed) changed = true
if (forgeRes.skipped) report.push('forge-github-win-fix: ' + forgeRes.skipped)
if (forgeRes.report) report.push('forge-github-win-fix: ' + forgeRes.report)
if (oldVersion !== newVersion) {
  let n = 0; const touched = []
  for (const relFile of DOC_FILES) {
    const p = path.join(ROOT, relFile); const t = readIf(p)
    if (!t || !t.includes(oldVersion)) continue
    if (!CHECK) write(p, t.split(oldVersion).join(newVersion))
    n += (t.split(oldVersion).length - 1); touched.push(relFile)
  }
  if (n > 0) { report.push('文档版本号替换 ' + oldVersion + ' → ' + newVersion + '（' + n + ' 处: ' + touched.join(', ') + '）'); changed = true }
}
if (changed) {
  const pkgPath = path.join(ROOT, 'preset', 'package.json')
  const pkg = JSON.parse(readIf(pkgPath))
  const m = String(pkg.version || '0.0.0').match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (m) pkg.version = m[1] + '.' + m[2] + '.' + (Number(m[3]) + 1)
  if (!CHECK) write(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  report.push('preset/package.json → ' + pkg.version)
}
if ((readIf(VERSION_FILE) || '').trim() !== newVersion) { if (!CHECK) write(VERSION_FILE, newVersion + '\n'); report.push('.dsh-version → ' + newVersion); changed = true }
const hits = scanPlugins()
report.push(hits.length ? '插件 API 自检发现 ' + hits.length + ' 处可能需要迁移:\n  ' + hits.slice(0, 30).join('\n  ') : '插件 API 自检: 未命中已移除的 DSH API 模式')
if (FULL && !forgeRes.skipped && fs.existsSync(path.join(FORGE_DIR, 'test'))) {
  const r = spawnSync(process.execPath, ['--test'], { cwd: FORGE_DIR, encoding: 'utf8', timeout: 120000 })
  report.push('forge-github-win-fix 测试: ' + (r.status === 0 ? '通过' : '失败'))
}
for (const line of report) log('- ' + line)
log(changed ? (CHECK ? '检查完成：需要同步' : '同步完成') : '无需改动')
if (PUSH && !CHECK) {
  const git = (a) => spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' })
  const st = git(['status', '--porcelain'])
  if (!(st.stdout || '').trim()) log('git: 没有可提交的改动')
  else {
    git(['add', '-A'])
    const c = git(['commit', '-m', 'Update to DSH ' + newVersion + ': sync preset, plugins, docs'])
    log('git commit: ' + (c.status === 0 ? 'ok' : String(c.stderr || c.stdout || '').slice(0, 300)))
    const p = git(['push', 'origin', 'HEAD'])
    log('git push: ' + (p.status === 0 ? 'ok' : String(p.stderr || p.stdout || '').slice(0, 300)))
  }
}
