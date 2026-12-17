/**
 * 工作痕迹（append-only JSONL）。
 *
 * 用户诉求：“我没有看到这个插件的工作痕迹”。所以每次下载、每次网络切换、
 * 每次 GitHub 检索都写一条可读记录，插件页面和 github_activity 工具都能查到。
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'

const MAX_KEEP = 500

export function createLedger({ dir, logger = null, keep = MAX_KEEP } = {}) {
  const root = dir || path.join(process.env.DSH_HOME || '.', 'github-downloader')
  const file = path.join(root, 'activity.jsonl')
  const memory = []
  let loaded = false
  let queue = Promise.resolve()
  let counter = 0

  async function ensureDir() {
    await fsp.mkdir(root, { recursive: true })
  }

  function push(entry) {
    memory.push(entry)
    if (memory.length > keep) memory.splice(0, memory.length - keep)
  }

  async function load() {
    if (loaded) return
    loaded = true
    try {
      const text = await fsp.readFile(file, 'utf8')
      const known = new Set(memory.map((entry) => JSON.stringify(entry)))
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          const key = JSON.stringify(parsed)
          if (known.has(key)) continue
          known.add(key)
          push(parsed)
        } catch {
          /* 坏行跳过 */
        }
      }
      if (memory.length > keep) memory.splice(0, memory.length - keep)
    } catch {
      /* 还没有痕迹文件 */
    }
  }

  async function trimIfNeeded() {
    counter += 1
    if (counter % 50 !== 0) return
    try {
      const stat = await fsp.stat(file)
      if (stat.size < 1.5 * 1024 * 1024) return
      const text = await fsp.readFile(file, 'utf8')
      const lines = text.split(/\r?\n/).filter(Boolean).slice(-keep)
      await fsp.writeFile(file, lines.join('\n') + '\n', 'utf8')
    } catch {
      /* 裁剪失败不影响记录 */
    }
  }

  /** 追加一条；写入是串行的，失败只记日志。 */
  function append(event) {
    const entry = { at: new Date().toISOString(), ...event }
    push(entry)
    queue = queue
      .then(async () => {
        await ensureDir()
        await fsp.appendFile(file, JSON.stringify(entry) + '\n', 'utf8')
        await trimIfNeeded()
      })
      .catch((error) => {
        try {
          logger?.warn?.('[github-downloader] 写工作痕迹失败：' + String(error?.message || error))
        } catch {
          /* 忽略 */
        }
      })
    return queue
  }

  async function tail(limit = 50, { kind = '' } = {}) {
    await load()
    const size = Math.max(1, Math.min(500, Number(limit) || 50))
    const filtered = kind ? memory.filter((item) => item.kind === kind) : memory
    return filtered.slice(-size).reverse()
  }

  async function flush() {
    await queue.catch(() => {})
  }

  return { file, dir: root, append, tail, flush, loaded: () => loaded }
}
