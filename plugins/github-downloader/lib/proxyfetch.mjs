/**
 * 旧的代理辅助子进程（已停用）：2026-12-19 移除 Clash 兜底后插件不再调用它；
 * 文件保留只为不破坏旧包文件清单与单元测试。原本用于在 Node 24 的 NODE_USE_ENV_PROXY=1 下通过 HTTP 代理请求，
 * 把响应体写入文件，并把状态/头/字节数/SHA-256 以 JSON 打到 stdout。
 *
 * 为什么不直接在主进程里 fetch：DSH 宿主可能是 Node 22（undici 不认代理），
 * 而 Node 24 才在 fetch 里支持 NODE_USE_ENV_PROXY。插件把这一小段隔离到子进程，
 * 代理能力就与宿主 Node 版本解耦。
 *
 * 由 lib/proxy.mjs 调用；不要被插件直接 import。
 */
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'

function parseArgs(argv) {
  const out = { headers: {}, timeoutMs: 60000, url: '', out: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--url') {
      out.url = String(argv[++i] || '')
    } else if (key === '--out') {
      out.out = String(argv[++i] || '')
    } else if (key === '--timeout') {
      out.timeoutMs = Math.max(1000, Number(argv[++i]) || 60000)
    } else if (key === '--header') {
      const value = String(argv[++i] || '')
      const index = value.indexOf(':')
      if (index > 0) out.headers[value.slice(0, index).trim()] = value.slice(index + 1).trim()
    }
  }
  return out
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n')
}

const args = parseArgs(process.argv.slice(2))
if (!args.url || !args.out) {
  emit({ ok: false, error: 'proxyfetch: 缺少 --url 或 --out' })
  process.exit(4)
}

const controller = new AbortController()
const timer = setTimeout(() => controller.abort(new Error('timeout')), args.timeoutMs)

try {
  const response = await fetch(args.url, { headers: args.headers, redirect: 'follow', signal: controller.signal })
  const headers = Object.fromEntries(response.headers.entries())
  if (!response.ok) {
    let body = ''
    try {
      body = await response.text()
    } catch {
      body = ''
    }
    emit({ ok: false, status: response.status, headers, body: body.slice(0, 4000) })
    finished = true
  } else {
    const handle = await open(args.out, 'w')
    const hash = createHash('sha256')
    let bytes = 0
    const totalBytes = Number(headers['content-length'] || 0)
    let lastReport = 0
    try {
      if (!response.body) throw new Error('响应没有 body')
      for await (const chunk of response.body) {
        await handle.write(chunk)
        hash.update(chunk)
        bytes += chunk.length
        if (bytes - lastReport >= 262144) {
          lastReport = bytes
          process.stderr.write('progress ' + bytes + ' ' + totalBytes + '\n')
        }
      }
    } finally {
      await handle.close().catch(() => {})
    }
    emit({ ok: true, status: response.status, headers, bytes, sha256: hash.digest('hex'), totalBytes })
  }
} catch (error) {
  emit({
    ok: false,
    status: 0,
    error: controller.signal.aborted ? 'timeout' : String(error && error.message ? error.message : error),
  })
} finally {
  clearTimeout(timer)
}
