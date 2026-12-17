import http from 'node:http'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { crc32 } from '../lib/zip.mjs'

export async function makeTempDir(prefix = 'ghd-test-') {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

export async function removeDir(dir) {
  // 插件关闭时异步落盘工作痕迹，清理目录可能撞上 ENOTEMPTY；重试几次即可。
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 })
}

function localHeader(name, data, crc) {
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(0x0800, 6)
  header.writeUInt16LE(0, 8)
  header.writeUInt16LE(0, 10)
  header.writeUInt16LE(0, 12)
  header.writeUInt32LE(crc, 14)
  header.writeUInt32LE(data.length, 18)
  header.writeUInt32LE(data.length, 22)
  header.writeUInt16LE(Buffer.byteLength(name), 26)
  header.writeUInt16LE(0, 28)
  return header
}

function centralHeader(name, data, crc, offset) {
  const header = Buffer.alloc(46)
  header.writeUInt32LE(0x02014b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(20, 6)
  header.writeUInt16LE(0x0800, 8)
  header.writeUInt16LE(0, 10)
  header.writeUInt16LE(0, 12)
  header.writeUInt16LE(0, 14)
  header.writeUInt32LE(crc, 16)
  header.writeUInt32LE(data.length, 20)
  header.writeUInt32LE(data.length, 24)
  header.writeUInt16LE(Buffer.byteLength(name), 28)
  header.writeUInt16LE(0, 30)
  header.writeUInt16LE(0, 32)
  header.writeUInt16LE(0, 34)
  header.writeUInt16LE(0, 36)
  header.writeUInt32LE((0o100644 << 16) >>> 0, 38)
  header.writeUInt32LE(offset, 42)
  return header
}

/** 测试用 zip 构造器（只用 store 方法，足够验证中央目录与 CRC）。 */
export function makeZip(files) {
  const localChunks = []
  const centralChunks = []
  let offset = 0
  for (const file of files) {
    const name = file.name
    const data = Buffer.from(file.data, 'utf8')
    const crc = crc32(data)
    const local = localHeader(name, data, crc)
    localChunks.push(local, Buffer.from(name, 'utf8'), data)
    centralChunks.push(centralHeader(name, data, crc, offset), Buffer.from(name, 'utf8'))
    offset += local.length + Buffer.byteLength(name) + data.length
  }
  const central = Buffer.concat(centralChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localChunks, central, eocd])
}

const RAW_A = 'hello raw\n'
const API_A = 'hello api\n'
const GIST_A = 'gist a\n'
const GIST_B = 'gist b\n'

export async function startMockGitHub() {
  const calls = []
  const zip = makeZip([
    { name: 'r-main/src/a.txt', data: 'zip a\n' },
    { name: 'r-main/src/sub/b.txt', data: 'zip b\n' },
    { name: 'r-main/README.md', data: 'readme\n' },
    { name: 'r-main/../evil.txt', data: 'evil' },
  ])
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const origin = 'http://' + req.headers.host
    const p = url.pathname
    calls.push({ method: req.method, path: p, search: url.search, auth: req.headers.authorization || '' })
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type })
      res.end(body)
    }
    const json = (body) => send(200, JSON.stringify(body))

    if (p === '/raw/o/r/main/src/a.txt' || p === '/raw/o/r/main/a.txt') return send(200, RAW_A, 'text/plain; charset=utf-8')
    if (p === '/raw/o/r/main/missing.txt') return send(404, JSON.stringify({ message: 'Not Found' }))
    if (p === '/api/repos/o/r') {
      return json({ full_name: 'o/r', default_branch: 'main', private: false, size: 12, description: 'demo repo', stargazers_count: 3, updated_at: '2026-01-01T00:00:00Z' })
    }
    if (p === '/api/repos/o/r/contents/a.txt') {
      return json({ type: 'file', name: 'a.txt', path: 'a.txt', size: API_A.length, encoding: 'base64', content: Buffer.from(API_A).toString('base64') })
    }
    if (p === '/api/repos/o/r/contents/src') {
      return json([{ type: 'file', name: 'a.txt', path: 'src/a.txt' }])
    }
    if (p === '/api/repos/o/r/git/trees/main') {
      return json({
        sha: 'tree-sha',
        truncated: false,
        tree: [
          { path: 'src/a.txt', type: 'blob', size: API_A.length, sha: 'sha-a' },
          { path: 'src/sub/b.txt', type: 'blob', size: 7, sha: 'sha-b' },
          { path: 'README.md', type: 'blob', size: 5, sha: 'sha-c' },
        ],
      })
    }
    if (p === '/api/repos/o/r/git/blobs/sha-a') return json({ encoding: 'base64', content: Buffer.from(API_A).toString('base64') })
    if (p === '/api/repos/o/r/git/blobs/sha-b') return json({ encoding: 'base64', content: Buffer.from('api b\n').toString('base64') })
    if (p === '/codeload/o/r/zip/main' || p === '/codeload/o/r/zip/refs/heads/main') return send(200, zip, 'application/zip')
    if (p === '/api/repos/o/r/releases/latest') {
      return json({
        tag_name: 'v1.0',
        name: 'First release',
        published_at: '2026-01-01T00:00:00Z',
        assets: [
          { name: 'tool.zip', size: 5, url: origin + '/api/repos/o/r/releases/assets/1', browser_download_url: origin + '/assets/tool.zip', download_count: 4 },
          { name: 'notes.txt', size: 5, browser_download_url: origin + '/assets/notes.txt', download_count: 1 },
        ],
      })
    }
    if (p === '/api/repos/o/r/releases/assets/1') return send(200, 'ASSET', 'application/octet-stream')
    if (p === '/assets/tool.zip') return send(200, 'ASSET', 'application/octet-stream')
    if (p === '/assets/notes.txt') return send(200, 'NOTES', 'text/plain')
    if (p === '/api/gists/g1') {
      return json({
        id: 'g1',
        files: {
          'a.txt': { filename: 'a.txt', raw_url: origin + '/gistraw/a.txt', content: GIST_A },
          'b.txt': { filename: 'b.txt', raw_url: origin + '/gistraw/b.txt', content: GIST_B },
        },
      })
    }
    if (p === '/gistraw/a.txt') return send(200, GIST_A, 'text/plain; charset=utf-8')
    if (p === '/gistraw/b.txt') return send(200, GIST_B, 'text/plain; charset=utf-8')
    if (p === '/api/search/repositories') {
      return json({
        total_count: 1,
        items: [
          {
            full_name: 'o/agent-demo',
            html_url: 'https://github.com/o/agent-demo',
            description: 'DSH agent preset and skill pack for demo tasks',
            stargazers_count: 5,
            updated_at: '2026-01-01T00:00:00Z',
            topics: ['dsh', 'agent'],
            default_branch: 'main',
          },
        ],
      })
    }
    return send(404, JSON.stringify({ message: 'Not Found: ' + p }))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    base: 'http://127.0.0.1:' + address.port,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

export function basesOf(mock) {
  return {
    api: mock.base + '/api',
    raw: mock.base + '/raw',
    codeload: mock.base + '/codeload',
    web: mock.base,
  }
}
