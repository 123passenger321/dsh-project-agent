#!/usr/bin/env node
/**
 * cowork 专属模式安装器。
 *
 * 做三件事，把 cowork 包挂进指定的 DSH profile：
 *   1) profile 的 package.json：dependencies 加 "@local/cowork": "link:<workspace>"，
 *      并把 "@local/cowork" 追加进 dsh.profile.bundles（去重、保留顺序）；
 *   2) profile 的 node_modules/@local 下建一个指向 workspace 的目录链接
 *      （Windows 用 junction，其它平台用 dir 符号链接）；
 *   3) 可选（--default）：把 profile cordis.patch.yml 里 agent-preset-registry 的
 *      selectedDefault 改成 cowork。
 *
 * 约定：纯 ESM、零第三方依赖、不使用 child_process；所有改动前先备份；
 *      所有面向用户的输出为简体中文；路径统一显示绝对路径。
 *
 * 导出：planInstall / checkInstall / applyInstall / uninstall
 * CLI：node install.mjs [--dsh-home <目录>] [--profile <名称>] [--workspace <目录>]
 *                      [--default] [--dry-run] [--check] [--uninstall] [--json] [--help]
 */
import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, realpath, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const BUNDLE_NAME = '@local/cowork'
const DEFAULT_PROFILE = 'desktop'
const SELECTED_DEFAULT_VALUE = 'cowork'

/** 安装器可预期的失败：带稳定错误码与中文说明。 */
export class InstallError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'InstallError'
    this.code = code
  }
}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

function toPosixPath(value) {
  return value.replace(/\\/g, '/')
}

// ------------------------------------------------------------ 路径与上下文

async function realpathOr(target) {
  try {
    return await realpath(target)
  } catch {
    return path.resolve(target)
  }
}

/**
 * 归一化安装参数。
 * @param {{dshHome?:string, profile?:string, workspace?:string, setDefault?:boolean, dryRun?:boolean}} [options]
 */
async function resolveContext(options) {
  const opts = options === undefined || options === null ? {} : options
  if (!isPlainObject(opts)) throw new InstallError('bad-options', '安装参数必须是对象')
  const envHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const dshHome = path.resolve(opts.dshHome ? String(opts.dshHome) : envHome || path.join(os.homedir(), '.dsh'))
  const profile = String(opts.profile || DEFAULT_PROFILE).trim() || DEFAULT_PROFILE
  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const workspace = await realpathOr(opts.workspace ? String(opts.workspace) : scriptDir)
  const profileDir = path.join(dshHome, 'profiles', profile)
  return {
    dshHome,
    profile,
    workspace,
    profileDir,
    profilePath: path.join(profileDir, 'package.json'),
    patchPath: path.join(profileDir, 'cordis.patch.yml'),
    linkDir: path.join(profileDir, 'node_modules', '@local'),
    linkPath: path.join(profileDir, 'node_modules', '@local', 'cowork'),
    linkTarget: 'link:' + toPosixPath(workspace),
    setDefault: opts.setDefault === true,
    dryRun: opts.dryRun === true,
  }
}

// ------------------------------------------------------------ profile 读写

async function readProfileFile(ctx) {
  let text
  try {
    text = await readFile(ctx.profilePath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new InstallError(
        'profile-missing',
        '找不到 profile 的 package.json：' + ctx.profilePath + '（profile「' + ctx.profile + '」不存在，请确认 --dsh-home 与 --profile 是否正确）',
      )
    }
    throw new InstallError('profile-read', '读取 profile 的 package.json 失败：' + ctx.profilePath + '（' + errorText(error) + '）')
  }
  let pkg
  try {
    pkg = JSON.parse(text)
  } catch (error) {
    throw new InstallError('profile-json', 'profile 的 package.json 不是合法 JSON：' + ctx.profilePath + '（' + errorText(error) + '）')
  }
  if (!isPlainObject(pkg)) throw new InstallError('profile-json', 'profile 的 package.json 顶层必须是对象：' + ctx.profilePath)
  return { text, pkg }
}

/** 确保 dsh.profile.bundles / dependencies 存在（只用于安装，不动别处）。 */
function ensureInstallStructure(pkg) {
  if (!isPlainObject(pkg.dsh)) pkg.dsh = {}
  if (!isPlainObject(pkg.dsh.profile)) pkg.dsh.profile = {}
  if (!Array.isArray(pkg.dsh.profile.bundles)) pkg.dsh.profile.bundles = []
  if (!isPlainObject(pkg.dependencies)) pkg.dependencies = {}
  return pkg
}

function bundleListOf(pkg) {
  if (!isPlainObject(pkg) || !isPlainObject(pkg.dsh) || !isPlainObject(pkg.dsh.profile)) return null
  return Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : null
}

// ------------------------------------------------------------ 备份

function backupStamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return (
    String(date.getFullYear()) +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    '-' +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  )
}

/** 备份到 <文件名>.cowork-backup-<时间戳>；同名已存在时追加 -2、-3…，绝不覆盖旧备份。 */
async function backupOnce(filePath) {
  const dir = path.dirname(filePath)
  const base = path.basename(filePath) + '.cowork-backup-' + backupStamp(new Date())
  let candidate = path.join(dir, base)
  let index = 2
  while (existsSync(candidate)) {
    candidate = path.join(dir, base + '-' + index)
    index += 1
  }
  await copyFile(filePath, candidate)
  return candidate
}

// ------------------------------------------------------------ 链接

async function pathState(target) {
  try {
    return { exists: true, stats: await lstat(target) }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false }
    throw error
  }
}

function normalizeForCompare(value) {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 检查 <profile>/node_modules/@local/cowork 的状态：missing | linked | other | broken。 */
async function inspectLink(ctx) {
  const target = await realpathOr(ctx.workspace)
  const state = await pathState(ctx.linkPath)
  if (!state.exists) return { state: 'missing' }
  try {
    const actual = await realpath(ctx.linkPath)
    if (normalizeForCompare(actual) === normalizeForCompare(target)) return { state: 'linked', actual }
    return { state: 'other', actual }
  } catch {
    return { state: 'broken' }
  }
}

/** 只删除链接本身，绝不递归删除目标目录。 */
async function removeLink(linkPath) {
  try {
    await unlink(linkPath)
    return
  } catch (error) {
    if (error && error.code === 'ENOENT') return
    if (error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EISDIR')) {
      await rmdir(linkPath)
      return
    }
    throw error
  }
}

// ------------------------------------------------------------ 预设行 / 默认模式

/** 校验 workspace 自带的 cordis.patch.yml 是否含 cowork 预设行。 */
async function inspectPresetRow(ctx) {
  const presetPath = path.join(ctx.workspace, 'cordis.patch.yml')
  let text
  try {
    text = await readFile(presetPath, 'utf8')
  } catch {
    return { name: 'preset', status: 'missing', detail: '找不到预设文件：' + presetPath }
  }
  const hasRow = /id:[ \t]*preset-cowork/.test(text)
  const hasPlugin = /name:[ \t]*'@local\/cowork'/.test(text) || /name:[ \t]*"@local\/cowork"/.test(text)
  if (hasRow && hasPlugin) {
    return { name: 'preset', status: 'ok', detail: '预设文件包含 preset-cowork 行：' + presetPath }
  }
  const missing = []
  if (!hasRow) missing.push('preset-cowork 行')
  if (!hasPlugin) missing.push('@local/cowork 插件行')
  return { name: 'preset', status: 'missing', detail: '预设文件缺少' + missing.join('、') + '：' + presetPath }
}

/**
 * 把 agent-preset-registry 之后那一行 selectedDefault 的值替换成 value。
 * 找不到 agent-preset-registry 或其后没有 selectedDefault 时返回 { ok:false }。
 */
function replaceSelectedDefault(text, value) {
  const registry = /agent-preset-registry/.exec(text)
  if (!registry || registry.index === undefined) return { ok: false, text }
  const start = registry.index
  const rest = text.slice(start)
  const nextRow = /\n(?=-[ \t])/.exec(rest)
  const end = nextRow && nextRow.index !== undefined ? start + nextRow.index : text.length
  const window = text.slice(start, end)
  const linePattern = /^([ \t]*selectedDefault:[ \t]*)([^\r\n]*)$/m
  if (!linePattern.test(window)) return { ok: false, text }
  let unchanged = false
  const updatedWindow = window.replace(linePattern, (match, prefix) => {
    if (match === prefix + value) unchanged = true
    return prefix + value
  })
  if (unchanged) return { ok: true, text, unchanged: true }
  return { ok: true, text: text.slice(0, start) + updatedWindow + text.slice(end) }
}

async function planDefaultStep(ctx) {
  let text
  try {
    text = await readFile(ctx.patchPath, 'utf8')
  } catch (error) {
    return {
      name: 'default',
      status: 'skip',
      detail: 'profile 没有 cordis.patch.yml，无法设置默认模式（安装本身会照常完成）：' + ctx.patchPath,
    }
  }
  const replaced = replaceSelectedDefault(text, SELECTED_DEFAULT_VALUE)
  if (!replaced.ok) {
    return {
      name: 'default',
      status: 'skip',
      detail: '未在 cordis.patch.yml 的 agent-preset-registry 后找到 selectedDefault，无法设置默认模式（安装本身会照常完成）',
    }
  }
  if (replaced.unchanged) {
    return { name: 'default', status: 'ok', detail: 'selectedDefault 已是 ' + SELECTED_DEFAULT_VALUE + '，无需修改：' + ctx.patchPath }
  }
  return {
    name: 'default',
    status: 'will',
    detail: '将把 agent-preset-registry 的 selectedDefault 设为 ' + SELECTED_DEFAULT_VALUE + '：' + ctx.patchPath,
  }
}

async function applyDefaultStep(ctx) {
  let text
  try {
    text = await readFile(ctx.patchPath, 'utf8')
  } catch (error) {
    return {
      name: 'default',
      status: 'skip',
      detail: 'profile 没有 cordis.patch.yml，无法设置默认模式（安装本身已成功）：' + ctx.patchPath,
    }
  }
  const replaced = replaceSelectedDefault(text, SELECTED_DEFAULT_VALUE)
  if (!replaced.ok) {
    return {
      name: 'default',
      status: 'skip',
      detail: '未在 cordis.patch.yml 的 agent-preset-registry 后找到 selectedDefault，无法设置默认模式（安装本身已成功）',
    }
  }
  if (replaced.unchanged) {
    return { name: 'default', status: 'ok', detail: 'selectedDefault 已是 ' + SELECTED_DEFAULT_VALUE + '，无需修改：' + ctx.patchPath }
  }
  const backupPath = await backupOnce(ctx.patchPath)
  await writeFile(ctx.patchPath, replaced.text, 'utf8')
  const written = await readFile(ctx.patchPath, 'utf8')
  if (written !== replaced.text) {
    await copyFile(backupPath, ctx.patchPath)
    throw new InstallError('default-failed', '写入 cordis.patch.yml 后校验失败，已回滚到备份：' + backupPath)
  }
  return {
    name: 'default',
    status: 'ok',
    detail: '已把 agent-preset-registry 的 selectedDefault 设为 ' + SELECTED_DEFAULT_VALUE + '（备份：' + backupPath + '）',
  }
}

// ------------------------------------------------------------ 安装计划

/**
 * 只读地推导安装将做哪些事，不写任何文件。
 * @returns {Promise<{ok:boolean, action:string, profilePath:string, workspace:string, steps:object[], dryRun?:boolean}>}
 */
export async function planInstall(options = {}) {
  const ctx = await resolveContext(options)
  let pkg
  try {
    pkg = (await readProfileFile(ctx)).pkg
  } catch (error) {
    if (!(error instanceof InstallError)) throw error
    return {
      ok: false,
      action: 'install',
      profilePath: ctx.profilePath,
      workspace: ctx.workspace,
      steps: [{ name: 'profile', status: 'missing', detail: error.message }],
      dryRun: true,
    }
  }

  const steps = []
  steps.push({ name: 'profile', status: 'ok', detail: 'profile 的 package.json 存在：' + ctx.profilePath })

  const dependency = isPlainObject(pkg.dependencies) ? pkg.dependencies[BUNDLE_NAME] : undefined
  if (dependency === ctx.linkTarget) {
    steps.push({ name: 'dependencies', status: 'ok', detail: 'dependencies 已包含 ' + BUNDLE_NAME + ' = ' + ctx.linkTarget })
  } else {
    steps.push({
      name: 'dependencies',
      status: 'will',
      detail: '将写入 dependencies["' + BUNDLE_NAME + '"] = "' + ctx.linkTarget + '"',
    })
  }

  const bundles = bundleListOf(pkg) || []
  if (bundles.includes(BUNDLE_NAME)) {
    steps.push({ name: 'bundles', status: 'ok', detail: 'dsh.profile.bundles 已包含 ' + BUNDLE_NAME })
  } else {
    steps.push({ name: 'bundles', status: 'will', detail: '将把 ' + BUNDLE_NAME + ' 追加到 dsh.profile.bundles' })
  }

  const link = await inspectLink(ctx)
  if (link.state === 'linked') {
    steps.push({ name: 'node_modules', status: 'ok', detail: 'node_modules 链接已就绪：' + ctx.linkPath + ' -> ' + ctx.workspace })
  } else if (link.state === 'missing') {
    steps.push({ name: 'node_modules', status: 'will', detail: '将创建 node_modules 链接：' + ctx.linkPath + ' -> ' + ctx.workspace })
  } else if (link.state === 'other') {
    steps.push({
      name: 'node_modules',
      status: 'will',
      detail: '已有链接指向其它位置（' + link.actual + '），将删除后重建为：' + ctx.workspace,
    })
  } else {
    steps.push({ name: 'node_modules', status: 'will', detail: '已有链接无法解析，将删除后重建：' + ctx.workspace })
  }

  steps.push(await inspectPresetRow(ctx))
  if (ctx.setDefault) steps.push(await planDefaultStep(ctx))

  const ok = steps.every((step) => step.status !== 'missing' && step.status !== 'error')
  return { ok, action: 'install', profilePath: ctx.profilePath, workspace: ctx.workspace, steps, dryRun: true }
}

// ------------------------------------------------------------ 安装

/**
 * 真正执行安装（dryRun 时等价于 planInstall）。
 */
export async function applyInstall(options = {}) {
  const ctx = await resolveContext(options)
  if (ctx.dryRun) return planInstall(options)

  const { pkg } = await readProfileFile(ctx)
  const steps = []
  steps.push({ name: 'profile', status: 'ok', detail: 'profile 的 package.json 存在：' + ctx.profilePath })

  // 1) 先备份，再改 package.json。
  const backupPath = await backupOnce(ctx.profilePath)
  ensureInstallStructure(pkg)
  const bundles = pkg.dsh.profile.bundles
  const dependency = pkg.dependencies[BUNDLE_NAME]
  const dependencyChanged = dependency !== ctx.linkTarget
  const bundleMissing = !bundles.includes(BUNDLE_NAME)
  if (dependencyChanged) pkg.dependencies[BUNDLE_NAME] = ctx.linkTarget
  if (bundleMissing) bundles.push(BUNDLE_NAME)

  if (dependencyChanged || bundleMissing) {
    const nextText = JSON.stringify(pkg, null, 2) + '\n'
    await writeFile(ctx.profilePath, nextText, 'utf8')
    let verifyPkg
    try {
      verifyPkg = JSON.parse(await readFile(ctx.profilePath, 'utf8'))
    } catch (error) {
      await copyFile(backupPath, ctx.profilePath)
      throw new InstallError('verify-failed', '写入后 package.json 无法解析，已回滚到备份 ' + backupPath + '（' + errorText(error) + '）')
    }
    const verifyDep = isPlainObject(verifyPkg.dependencies) ? verifyPkg.dependencies[BUNDLE_NAME] : undefined
    const verifyBundles = bundleListOf(verifyPkg)
    if (verifyDep !== ctx.linkTarget || !Array.isArray(verifyBundles) || !verifyBundles.includes(BUNDLE_NAME)) {
      await copyFile(backupPath, ctx.profilePath)
      throw new InstallError('verify-failed', '写入后校验失败（依赖或 bundles 未就位），已回滚到备份：' + backupPath)
    }
    steps.push({
      name: 'dependencies',
      status: 'ok',
      detail: (dependencyChanged
        ? '已写入 dependencies["' + BUNDLE_NAME + '"] = "' + ctx.linkTarget + '"'
        : 'dependencies 已包含 ' + BUNDLE_NAME + '，无需修改') + '（备份：' + backupPath + '）',
    })
    steps.push({
      name: 'bundles',
      status: 'ok',
      detail: bundleMissing
        ? '已把 ' + BUNDLE_NAME + ' 追加到 dsh.profile.bundles（当前 ' + bundles.length + ' 个）'
        : 'dsh.profile.bundles 已包含 ' + BUNDLE_NAME + '，未重复追加',
    })
  } else {
    steps.push({ name: 'dependencies', status: 'ok', detail: 'dependencies 已包含 ' + BUNDLE_NAME + '，无需修改（备份：' + backupPath + '）' })
    steps.push({ name: 'bundles', status: 'ok', detail: 'dsh.profile.bundles 已包含 ' + BUNDLE_NAME + '，未重复追加' })
  }

  // 2) node_modules 链接。
  const linkNote = await applyLink(ctx)
  steps.push(linkNote)

  // 3) bundle 自带的预设行（缺失只提示，不阻塞 profile 写入）。
  steps.push(await inspectPresetRow(ctx))

  // 3) 默认模式（可选）。
  if (ctx.setDefault) steps.push(await applyDefaultStep(ctx))

  return { ok: true, action: 'install', profilePath: ctx.profilePath, workspace: ctx.workspace, steps }
}

async function applyLink(ctx) {
  const current = await inspectLink(ctx)
  if (current.state === 'linked') {
    return { name: 'node_modules', status: 'ok', detail: 'node_modules 链接已就绪：' + ctx.linkPath + ' -> ' + ctx.workspace }
  }
  const notes = []
  if (current.state === 'other') notes.push('已有链接指向其它位置（' + current.actual + '），已删除后重建')
  if (current.state === 'broken') notes.push('已有链接无法解析，已删除后重建')
  await mkdir(ctx.linkDir, { recursive: true })
  if (current.state === 'other' || current.state === 'broken') await removeLink(ctx.linkPath)
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  try {
    await symlink(ctx.workspace, ctx.linkPath, linkType)
  } catch (error) {
    throw new InstallError(
      'link-failed',
      '创建 node_modules 链接失败：' + ctx.linkPath + ' -> ' + ctx.workspace + '（' + errorText(error) + '）',
    )
  }
  return {
    name: 'node_modules',
    status: 'ok',
    detail: '已创建 node_modules 链接：' + ctx.linkPath + ' -> ' + ctx.workspace + (notes.length > 0 ? '；' + notes.join('；') : ''),
  }
}

// ------------------------------------------------------------ 检查

function linkCheckStep(current, ctx) {
  if (current.state === 'linked') {
    return { name: 'node_modules', status: 'ok', detail: 'node_modules 链接正确：' + ctx.linkPath + ' -> ' + ctx.workspace }
  }
  if (current.state === 'missing') {
    return { name: 'node_modules', status: 'missing', detail: 'node_modules 链接不存在：' + ctx.linkPath }
  }
  if (current.state === 'broken') {
    return { name: 'node_modules', status: 'missing', detail: 'node_modules 链接无法解析（可能已损坏）：' + ctx.linkPath }
  }
  return {
    name: 'node_modules',
    status: 'missing',
    detail: 'node_modules 链接指向 ' + current.actual + '，应为 ' + ctx.workspace,
  }
}

/**
 * 只读检查安装状态，不写任何文件。
 * @returns {Promise<{ok:boolean, action:string, profilePath:string, workspace:string, steps:object[]}>}
 */
export async function checkInstall(options = {}) {
  const ctx = await resolveContext(options)
  const steps = []
  let pkg = null
  try {
    pkg = (await readProfileFile(ctx)).pkg
    steps.push({ name: 'profile', status: 'ok', detail: 'profile 的 package.json 存在：' + ctx.profilePath })
  } catch (error) {
    if (!(error instanceof InstallError)) throw error
    steps.push({ name: 'profile', status: 'missing', detail: error.message })
  }

  const dependency = pkg && isPlainObject(pkg.dependencies) ? pkg.dependencies[BUNDLE_NAME] : undefined
  if (dependency === ctx.linkTarget) {
    steps.push({ name: 'dependencies', status: 'ok', detail: 'dependencies 含链接：' + BUNDLE_NAME + ' = ' + ctx.linkTarget })
  } else if (dependency === undefined) {
    steps.push({ name: 'dependencies', status: 'missing', detail: 'dependencies 缺少 ' + BUNDLE_NAME })
  } else {
    steps.push({
      name: 'dependencies',
      status: 'missing',
      detail: 'dependencies 中 ' + BUNDLE_NAME + ' 为 ' + String(dependency) + '，应为 ' + ctx.linkTarget,
    })
  }

  const bundles = bundleListOf(pkg)
  if (!bundles) {
    steps.push({ name: 'bundles', status: 'missing', detail: 'profile 缺少 dsh.profile.bundles 数组' })
  } else if (bundles.includes(BUNDLE_NAME)) {
    steps.push({ name: 'bundles', status: 'ok', detail: 'dsh.profile.bundles 含 ' + BUNDLE_NAME })
  } else {
    steps.push({ name: 'bundles', status: 'missing', detail: 'dsh.profile.bundles 缺少 ' + BUNDLE_NAME })
  }

  steps.push(linkCheckStep(await inspectLink(ctx), ctx))
  steps.push(await inspectPresetRow(ctx))

  const ok = steps.every((step) => step.status === 'ok')
  return { ok, action: 'check', profilePath: ctx.profilePath, workspace: ctx.workspace, steps }
}

// ------------------------------------------------------------ 卸载

async function describeUninstall(ctx) {
  const steps = []
  let pkg
  try {
    pkg = (await readProfileFile(ctx)).pkg
    steps.push({ name: 'profile', status: 'ok', detail: 'profile 的 package.json 存在：' + ctx.profilePath })
  } catch (error) {
    if (!(error instanceof InstallError)) throw error
    return {
      ok: false,
      action: 'uninstall',
      profilePath: ctx.profilePath,
      workspace: ctx.workspace,
      steps: [{ name: 'profile', status: 'missing', detail: error.message }],
      dryRun: true,
    }
  }
  const hasDependency = isPlainObject(pkg.dependencies) && pkg.dependencies[BUNDLE_NAME] !== undefined
  const bundles = bundleListOf(pkg)
  const hasBundle = Array.isArray(bundles) && bundles.includes(BUNDLE_NAME)
  steps.push(
    hasDependency
      ? { name: 'dependencies', status: 'will', detail: '将删除 dependencies["' + BUNDLE_NAME + '"]' }
      : { name: 'dependencies', status: 'skip', detail: 'dependencies 本就不含 ' + BUNDLE_NAME },
  )
  steps.push(
    hasBundle
      ? { name: 'bundles', status: 'will', detail: '将从 dsh.profile.bundles 删除 ' + BUNDLE_NAME }
      : { name: 'bundles', status: 'skip', detail: 'dsh.profile.bundles 本就不含 ' + BUNDLE_NAME },
  )
  const link = await inspectLink(ctx)
  if (link.state === 'linked') {
    steps.push({ name: 'node_modules', status: 'will', detail: '将删除指向本 workspace 的 node_modules 链接：' + ctx.linkPath })
  } else if (link.state === 'missing') {
    steps.push({ name: 'node_modules', status: 'skip', detail: 'node_modules 链接本就不存在' })
  } else if (link.state === 'broken') {
    steps.push({ name: 'node_modules', status: 'will', detail: '将删除无法解析的 node_modules 链接：' + ctx.linkPath })
  } else {
    steps.push({
      name: 'node_modules',
      status: 'skip',
      detail: '链接指向其它位置（' + link.actual + '），不是本 workspace，将保留',
    })
  }
  return { ok: true, action: 'uninstall', profilePath: ctx.profilePath, workspace: ctx.workspace, steps, dryRun: true }
}

/**
 * 卸载：删除依赖、bundles 条目与 node_modules 链接（只删指向本 workspace 的）。
 * 幂等；备份保留。
 */
export async function uninstall(options = {}) {
  const ctx = await resolveContext(options)
  if (ctx.dryRun) return describeUninstall(ctx)

  const steps = []
  let pkg
  try {
    pkg = (await readProfileFile(ctx)).pkg
    steps.push({ name: 'profile', status: 'ok', detail: 'profile 的 package.json 存在：' + ctx.profilePath })
  } catch (error) {
    if (!(error instanceof InstallError)) throw error
    return {
      ok: false,
      action: 'uninstall',
      profilePath: ctx.profilePath,
      workspace: ctx.workspace,
      steps: [{ name: 'profile', status: 'missing', detail: error.message }],
    }
  }

  const hasDependency = isPlainObject(pkg.dependencies) && pkg.dependencies[BUNDLE_NAME] !== undefined
  const bundles = bundleListOf(pkg)
  const hasBundle = Array.isArray(bundles) && bundles.includes(BUNDLE_NAME)
  let backupPath = null

  if (hasDependency || hasBundle) {
    backupPath = await backupOnce(ctx.profilePath)
    if (hasDependency) delete pkg.dependencies[BUNDLE_NAME]
    if (hasBundle) pkg.dsh.profile.bundles = bundles.filter((item) => item !== BUNDLE_NAME)
    await writeFile(ctx.profilePath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    try {
      JSON.parse(await readFile(ctx.profilePath, 'utf8'))
    } catch (error) {
      await copyFile(backupPath, ctx.profilePath)
      throw new InstallError('verify-failed', '写入后 package.json 无法解析，已回滚到备份：' + backupPath + '（' + errorText(error) + '）')
    }
  }

  steps.push(
    hasDependency
      ? { name: 'dependencies', status: 'ok', detail: '已从 dependencies 删除 ' + BUNDLE_NAME + '（备份：' + backupPath + '）' }
      : { name: 'dependencies', status: 'skip', detail: 'dependencies 本就不含 ' + BUNDLE_NAME },
  )
  steps.push(
    hasBundle
      ? { name: 'bundles', status: 'ok', detail: '已从 dsh.profile.bundles 删除 ' + BUNDLE_NAME }
      : { name: 'bundles', status: 'skip', detail: 'dsh.profile.bundles 本就不含 ' + BUNDLE_NAME },
  )

  const link = await inspectLink(ctx)
  if (link.state === 'linked') {
    await removeLink(ctx.linkPath)
    steps.push({ name: 'node_modules', status: 'ok', detail: '已删除 node_modules 链接：' + ctx.linkPath })
  } else if (link.state === 'missing') {
    steps.push({ name: 'node_modules', status: 'skip', detail: 'node_modules 链接本就不存在' })
  } else if (link.state === 'broken') {
    await removeLink(ctx.linkPath)
    steps.push({ name: 'node_modules', status: 'ok', detail: '已删除无法解析的 node_modules 链接：' + ctx.linkPath })
  } else {
    steps.push({
      name: 'node_modules',
      status: 'skip',
      detail: '链接指向其它位置（' + link.actual + '），不是本 workspace，已保留',
    })
  }
  steps.push({ name: 'backup', status: 'skip', detail: backupPath ? '备份已保留：' + backupPath : '本次无需改 package.json，未生成备份' })

  return { ok: true, action: 'uninstall', profilePath: ctx.profilePath, workspace: ctx.workspace, steps }
}

// ------------------------------------------------------------ CLI

const STATUS_LABELS = {
  ok: '就绪',
  will: '将执行',
  skip: '跳过',
  missing: '缺失',
  error: '错误',
}

const STEP_LABELS = {
  profile: 'profile 文件',
  dependencies: '依赖',
  bundles: 'bundles',
  node_modules: 'node_modules 链接',
  preset: '预设行',
  default: '默认模式',
  backup: '备份',
}

const ACTION_LABELS = {
  install: '安装',
  check: '检查',
  uninstall: '卸载',
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status
}

function stepLabel(name) {
  return STEP_LABELS[name] || name
}

function serializeResult(result) {
  return {
    ok: result.ok === true,
    action: result.action,
    profilePath: result.profilePath,
    workspace: result.workspace,
    steps: Array.isArray(result.steps) ? result.steps.map((step) => ({ name: step.name, status: step.status, detail: step.detail })) : [],
  }
}

function printResult(result, flags) {
  const actionLabel = ACTION_LABELS[result.action] || result.action
  if (result.action === 'check') {
    console.log(result.ok ? '检查完成：安装状态全部就绪。' : '检查完成：存在未就绪项。')
  } else {
    if (result.ok) console.log(actionLabel + '完成。')
    else console.log(actionLabel + '未完成。')
  }
  console.log('profile：' + result.profilePath)
  console.log('workspace：' + result.workspace)
  for (const step of result.steps) {
    console.log(' - [' + statusLabel(step.status) + '] ' + stepLabel(step.name) + '：' + step.detail)
  }
  if (result.ok && result.action === 'install' && !flags.dryRun) {
    console.log('下一步：重启 DSH，在会话的模式选择器里选择「Cowork」即可进入专属模式。')
  }
}

function printHelp() {
  console.log('cowork 专属模式安装器')
  console.log('')
  console.log('用法：node install.mjs [选项]')
  console.log('')
  console.log('选项：')
  console.log('  --dsh-home <目录>    DSH 主目录（默认 $DSH_HOME，否则 ~/.dsh）')
  console.log('  --profile <名称>     profile 名称（默认 desktop）')
  console.log('  --workspace <目录>   cowork 包目录（默认 install.mjs 所在目录）')
  console.log('  --default            把 agent-preset-registry 的 selectedDefault 设为 cowork')
  console.log('  --dry-run            只打印将执行的操作，不写任何文件')
  console.log('  --check              只检查安装状态，不写任何文件')
  console.log('  --uninstall          卸载（删除依赖、bundles 条目与 node_modules 链接）')
  console.log('  --json               以 JSON 输出结果')
  console.log('  --help, -h           显示本帮助')
}

function parseArgs(argv) {
  const flags = {
    dshHome: undefined,
    profile: undefined,
    workspace: undefined,
    setDefault: false,
    dryRun: false,
    check: false,
    uninstall: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]
    const eqIndex = raw.indexOf('=')
    const flag = eqIndex >= 0 ? raw.slice(0, eqIndex) : raw
    const inlineValue = eqIndex >= 0 ? raw.slice(eqIndex + 1) : undefined
    const takeValue = (name) => {
      if (inlineValue !== undefined) {
        if (inlineValue === '') throw new InstallError('bad-arg', '参数 ' + name + ' 需要一个值')
        return inlineValue
      }
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('-')) throw new InstallError('bad-arg', '参数 ' + name + ' 需要一个值')
      i += 1
      return next
    }
    switch (flag) {
      case '--dsh-home':
        flags.dshHome = takeValue('--dsh-home')
        break
      case '--profile':
        flags.profile = takeValue('--profile')
        break
      case '--workspace':
        flags.workspace = takeValue('--workspace')
        break
      case '--default':
        flags.setDefault = true
        break
      case '--dry-run':
        flags.dryRun = true
        break
      case '--check':
        flags.check = true
        break
      case '--uninstall':
        flags.uninstall = true
        break
      case '--json':
        flags.json = true
        break
      case '--help':
      case '-h':
        flags.help = true
        break
      default:
        throw new InstallError('bad-arg', '未知参数：' + raw + '（用 --help 查看用法）')
    }
  }
  return flags
}

async function main(argv) {
  let flags
  try {
    flags = parseArgs(argv)
  } catch (error) {
    console.error('错误：' + errorText(error))
    return 1
  }
  if (flags.help) {
    printHelp()
    return 0
  }
  const options = {
    dshHome: flags.dshHome,
    profile: flags.profile || DEFAULT_PROFILE,
    workspace: flags.workspace,
    setDefault: flags.setDefault,
    dryRun: flags.dryRun,
  }
  const action = flags.check ? 'check' : flags.uninstall ? 'uninstall' : 'install'
  try {
    let result
    if (flags.check) result = await checkInstall(options)
    else if (flags.uninstall) result = await uninstall(options)
    else result = await applyInstall(options)
    if (flags.json) console.log(JSON.stringify(serializeResult(result), null, 2))
    else printResult(result, flags)
    return result.ok === true ? 0 : 1
  } catch (error) {
    const message = error instanceof InstallError ? error.message : errorText(error)
    let profilePath = ''
    let workspace = ''
    try {
      const ctx = await resolveContext(options)
      profilePath = ctx.profilePath
      workspace = ctx.workspace
    } catch {
      // 参数本身有问题时保持空路径即可。
    }
    if (flags.json) {
      console.log(JSON.stringify({ ok: false, action, profilePath, workspace, steps: [], error: message }, null, 2))
    } else {
      console.error('错误：' + message)
    }
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error('错误：' + errorText(error))
      process.exitCode = 1
    })
}
