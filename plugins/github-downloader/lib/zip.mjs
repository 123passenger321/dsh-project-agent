import { inflateRawSync } from 'node:zlib'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { fail } from './errors.mjs'
import { resolveInside, safeArchiveRel } from './safe.mjs'

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let value = i
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[i] = value >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function need(buffer, offset, size, what) {
  if (offset < 0 || offset + size > buffer.length) fail('github/invalid-zip', 'zip 文件损坏（' + what + ' 越界）。')
}

function u16(buffer, offset) {
  need(buffer, offset, 2, 'u16')
  return buffer.readUInt16LE(offset)
}

function u32(buffer, offset) {
  need(buffer, offset, 4, 'u32')
  return buffer.readUInt32LE(offset)
}

function findEocd(buffer) {
  const min = Math.max(0, buffer.length - 65557)
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset
  }
  fail('github/invalid-zip', '不是有效的 zip 文件（找不到目录结尾 EOCD）。')
}

/** 读取 zip 中央目录（只解析，不解压）。 */
export function listZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) fail('github/invalid-zip', 'zip 文件为空或格式不对。')
  const eocd = findEocd(buffer)
  const total = u16(buffer, eocd + 10)
  const cdSize = u32(buffer, eocd + 12)
  const cdOffset = u32(buffer, eocd + 16)
  if (total === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    fail('github/zip64-unsupported', '这个 zip 用了 ZIP64 格式（超大包），请改用 git 方式下载。')
  }
  need(buffer, cdOffset, cdSize, 'central directory')
  const entries = []
  let cursor = cdOffset
  for (let index = 0; index < total; index += 1) {
    if (u32(buffer, cursor) !== 0x02014b50) fail('github/invalid-zip', 'zip 中央目录条目损坏。')
    const flags = u16(buffer, cursor + 8)
    const method = u16(buffer, cursor + 10)
    const crc = u32(buffer, cursor + 16)
    const compressedSize = u32(buffer, cursor + 20)
    const uncompressedSize = u32(buffer, cursor + 24)
    const nameLength = u16(buffer, cursor + 28)
    const extraLength = u16(buffer, cursor + 30)
    const commentLength = u16(buffer, cursor + 32)
    const external = u32(buffer, cursor + 38)
    const localOffset = u32(buffer, cursor + 42)
    need(buffer, cursor + 46, nameLength, 'entry name')
    const name = buffer.slice(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    const mode = (external >>> 16) & 0xffff
    const symlink = (mode & 0o170000) === 0o120000
    entries.push({
      name,
      directory: name.endsWith('/'),
      symlink,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localOffset,
      flags,
    })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function readEntryData(buffer, entry) {
  const local = entry.localOffset
  if (u32(buffer, local) !== 0x04034b50) fail('github/invalid-zip', 'zip 本地文件头损坏：' + entry.name)
  const nameLength = u16(buffer, local + 26)
  const extraLength = u16(buffer, local + 28)
  const start = local + 30 + nameLength + extraLength
  need(buffer, start, entry.compressedSize, 'entry data')
  const compressed = buffer.slice(start, start + entry.compressedSize)
  if (entry.method === 0) return compressed
  if (entry.method === 8) {
    try {
      return inflateRawSync(compressed)
    } catch {
      fail('github/corrupt-zip', '解压失败（deflate 数据损坏）：' + entry.name)
    }
  }
  fail('github/unsupported-zip', '不支持的 zip 压缩算法 method=' + entry.method + '：' + entry.name)
}

function commonTopFolder(entries) {
  if (entries.length === 0) return null
  const first = entries[0].name.split('/')[0]
  if (!first) return null
  return entries.every((entry) => entry.name.startsWith(first + '/')) ? first : null
}

/**
 * 把 zip Buffer 解到目录。
 * - stripTopLevel：GitHub 的仓库 zip 都有 repo-ref/ 顶层目录，默认去掉；
 * - subpath：只解这个子目录，并把该前缀从落盘路径里去掉；
 * - 拒绝 ../、绝对路径、符号链接、超大解压（zip bomb）。
 */
export async function extractZipBuffer(buffer, destDir, {
  subpath = '',
  stripTopLevel = true,
  overwrite = false,
  maxFiles = 5000,
  maxTotalBytes = 2 * 1024 ** 3,
  maxFileBytes = 512 * 1024 ** 2,
  onFile = null,
  signal = null,
} = {}) {
  const all = listZipEntries(buffer)
  const extractable = all.filter((entry) => !entry.directory && !entry.symlink)
  const top = stripTopLevel ? commonTopFolder(extractable) : null
  const prefix = String(subpath || '').replace(/^\/+|\/+$/g, '')
  const files = []
  let totalBytes = 0
  let seen = 0

  for (const entry of extractable) {
    if (signal && signal.aborted) fail('github/cancelled', '已取消。')
    let rel = safeArchiveRel(entry.name)
    if (!rel) continue
    if (top && rel.startsWith(top + '/')) rel = rel.slice(top.length + 1)
    if (prefix) {
      if (rel === prefix) continue
      if (!rel.startsWith(prefix + '/')) continue
      rel = rel.slice(prefix.length + 1)
    }
    if (!rel) continue
    seen += 1
    if (seen > maxFiles) fail('github/too-many-files', '压缩包里的文件超过上限（' + maxFiles + '），请用 path 缩小范围。')
    if (entry.uncompressedSize > maxFileBytes) fail('github/too-large', '单个文件超过上限：' + entry.name)
    totalBytes += entry.uncompressedSize
    if (totalBytes > maxTotalBytes) fail('github/too-large', '解压后总大小超过上限（' + Math.round(maxTotalBytes / 1024 / 1024) + ' MB）。')
    const data = readEntryData(buffer, entry)
    if (data.length !== entry.uncompressedSize) fail('github/corrupt-zip', '解压后大小不符：' + entry.name)
    if (crc32(data) !== entry.crc) fail('github/corrupt-zip', 'CRC 校验失败：' + entry.name)
    const target = resolveInside(destDir, rel)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    if (!overwrite) {
      try {
        await fsp.access(target)
        fail('github/file-exists', '目标文件已存在：' + target + '（可设置 overwrite=true 覆盖）')
      } catch (error) {
        if (error && error.code && error.code !== 'ENOENT') throw error
        if (error && error.name === 'DownloadError') throw error
      }
    }
    await fsp.writeFile(target, data)
    files.push({ path: rel, bytes: data.length })
    if (typeof onFile === 'function') onFile({ path: rel, bytes: data.length, files: files.length })
  }

  if (files.length === 0) {
    fail('github/not-found', prefix ? '压缩包里没有 ' + prefix + ' 下的文件。' : '压缩包里没有可提取的文件。')
  }
  return files
}

/** 读取本地 zip 并解压；会检查压缩包大小上限。 */
export async function extractZipFile(zipPath, destDir, { maxArchiveBytes = 512 * 1024 ** 2, ...options } = {}) {
  const stat = await fsp.stat(zipPath)
  if (stat.size > maxArchiveBytes) fail('github/too-large', '压缩包超过上限（' + Math.round(maxArchiveBytes / 1024 / 1024) + ' MB）。')
  const buffer = await fsp.readFile(zipPath)
  return extractZipBuffer(buffer, destDir, options)
}
