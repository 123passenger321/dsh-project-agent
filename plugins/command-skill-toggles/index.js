/**
 * dsh-command-skill-toggles —— 指令/技能开关面板的 Host 半边。
 *
 * 面板本身在 client.js（浏览器端）。这里只负责一件事：**把开关状态落盘**，
 * 让宿主侧（例如 @nanmicoder/dsh-agent-teams 的指令 handler 与文本手势边界）
 * 能读到"某个指令已被停用"，从而真的拒绝执行，而不是只从菜单里消失。
 *
 *   GET  /api/command-skill-toggles   → { ok, file, exists, state }
 *   POST /api/command-skill-toggles   → 写入 state，返回落盘后的 state
 *
 * 落盘位置：%DSH_HOME%/command-skill-toggles.json（DSH_HOME 缺省 ~/.dsh），原子写。
 * 读不到文件 = 全部启用（fail-open）：没装这个插件、或还没动过开关的环境行为不变。
 *
 * 约束（笔记 bcca4b89）：页面 fetch 必须注册在 Connection 的 exact Fetch 路由上，
 * 且必须用 ctx.inject(['connection'], …) 等服务就绪再注册；用 webServer 会在插件行
 * 先于 web 行激活时静默丢路由，页面表现为 404。
 */
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-command-skill-toggles'

/** 浏览器侧读写的路由（与 client.js 的 API 常量一致）。 */
export const API_PATH = '/api/command-skill-toggles'
/** 落盘状态的结构版本。 */
const STATE_VERSION = 1
/** 与 client.js 的 DEFAULTS_VERSION 一致：旧结构升级时重置为全部启用。 */
const DEFAULTS_VERSION = 2
/** 请求体上限。 */
const MAX_BODY_BYTES = 64 * 1024
/** 单个名单上限（防御异常输入）。 */
const MAX_NAMES = 500
/** 单个名字上限。 */
const MAX_NAME_CHARS = 200

/**
 * 开关状态文件路径。
 *
 * 宿主侧拦截（dsh-agent-teams 的补丁）读的是同一个路径，两边都只看这一个文件，
 * 所以改路径必须两边一起改。
 */
export function toggleStateFile() {
  const home = (process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'command-skill-toggles.json')
}

/** 生成 JSON 响应。 */
function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** 规范化一个停用名单：只留非空字符串、去重、限长。 */
function normalizeNames(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (name === '' || name.length > MAX_NAME_CHARS) continue
    seen.add(name)
    if (seen.size >= MAX_NAMES) break
  }
  return Array.from(seen)
}

/** 空状态（全部启用）。 */
function emptyState() {
  return { version: STATE_VERSION, defaultsVersion: DEFAULTS_VERSION, commands: [], skills: [], updatedAt: null }
}

/** 把任意输入收敛成可落盘的状态对象。 */
function normalizeState(input) {
  const source = input && typeof input === 'object' ? input : {}
  return {
    version: STATE_VERSION,
    defaultsVersion: DEFAULTS_VERSION,
    commands: normalizeNames(source.commands),
    skills: normalizeNames(source.skills),
    updatedAt: new Date().toISOString(),
  }
}

/**
 * 读状态。
 * @returns {Promise<{exists: boolean, state: object}>} 文件不存在时 exists=false、state 为空状态。
 */
export async function readToggleState() {
  const file = toggleStateFile()
  let raw
  try {
    raw = await fsp.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, state: emptyState() }
    throw new Error(`读取开关状态失败：${error?.message ?? error}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 文件坏了：当作"没有状态"，让下一次 POST 覆盖它，不要让页面一直报错。
    return { exists: false, state: emptyState() }
  }
  const state = normalizeState(parsed)
  // 保留文件里记录的时间，方便页面与排查；normalizeState 给的是"现在"。
  state.updatedAt = typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null
  state.defaultsVersion = Number.isSafeInteger(parsed?.defaultsVersion) ? parsed.defaultsVersion : DEFAULTS_VERSION
  return { exists: true, state }
}

/** 原子写：临时文件 + rename。 */
export async function writeToggleState(input) {
  const file = toggleStateFile()
  const state = normalizeState(input)
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await fsp.rename(tmp, file)
  return state
}

/** /api/command-skill-toggles 的请求处理。 */
export async function handleFetch(request) {
  const method = (request.method || 'GET').toUpperCase()
  try {
    if (method === 'GET' || method === 'HEAD') {
      const { exists, state } = await readToggleState()
      return json(200, { ok: true, file: toggleStateFile(), exists, state })
    }
    if (method !== 'POST') return json(405, { ok: false, error: `不支持的请求方法：${method}` })

    const raw = await request.text()
    if (raw.length > MAX_BODY_BYTES) return json(413, { ok: false, error: '请求体过大。' })
    let payload
    try {
      payload = raw ? JSON.parse(raw) : {}
    } catch {
      return json(400, { ok: false, error: '请求体不是合法 JSON。' })
    }
    // 兼容两种写法：直接给状态对象，或 { state: {...} }。
    const body = payload && typeof payload === 'object' && payload.state && typeof payload.state === 'object'
      ? payload.state
      : payload
    const state = await writeToggleState(body)
    return json(200, { ok: true, file: toggleStateFile(), exists: true, state })
  } catch (error) {
    return json(500, { ok: false, error: `开关状态操作失败：${error?.message ?? error}` })
  }
}

/**
 * Host 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  // 必须等 connection 就绪再注册，否则插件行先于 web/runtime 行激活时会静默丢路由。
  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: API_PATH,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: handleFetch,
        }),
      'dsh-command-skill-toggles: /api/command-skill-toggles',
    )
  })
}
