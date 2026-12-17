/**
 * Kimi Work 本机控制通道（control.v1）的零依赖 WebSocket / JSON-RPC 客户端。
 * 只连接 127.0.0.1 / ::1，令牌仅用于 Authorization 请求头，不写日志。
 */

import http from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'

const MAX_FRAME_BYTES = 16 * 1024 * 1024
const DEFAULT_CONNECT_TIMEOUT_MS = 10000

function errorText(error) {
  return error && error.message ? String(error.message) : String(error || '未知错误')
}

function assertLoopbackUrl(raw) {
  const url = new URL(String(raw || ''))
  if (url.protocol !== 'ws:') throw new Error('Kimi 控制端点只支持 ws:// 本机连接')
  if (url.hostname !== '127.0.0.1' && url.hostname !== '::1' && url.hostname !== 'localhost') {
    throw new Error('Kimi 控制端点必须是本机 loopback 地址')
  }
  if (url.pathname !== '/control') throw new Error('Kimi 控制端点路径必须是 /control')
  return url
}

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '')
  const mask = randomBytes(4)
  let header
  if (body.length < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | body.length
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(body.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(body.length), 2)
  }
  header[0] = 0x80 | opcode
  const masked = Buffer.allocUnsafe(body.length)
  for (let i = 0; i < body.length; i += 1) masked[i] = body[i] ^ mask[i % 4]
  return Buffer.concat([header, mask, masked])
}

class ControlConnection {
  constructor(socket, onNotification) {
    this.socket = socket
    this.onNotification = typeof onNotification === 'function' ? onNotification : function () {}
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.fragmentOpcode = 0
    this.closed = false
    socket.on('data', (chunk) => this.feed(chunk))
    socket.on('error', (error) => this.failAll(new Error('Kimi 控制连接异常：' + errorText(error))))
    socket.on('close', () => this.failAll(new Error('Kimi 控制连接已关闭')))
  }

  feed(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return
    this.buffer = Buffer.concat([this.buffer, chunk])
    try {
      while (this.readOneFrame()) { /* 继续处理粘包 */ }
    } catch (error) {
      this.failAll(error)
      this.socket.destroy()
    }
  }

  readOneFrame() {
    const buf = this.buffer
    if (buf.length < 2) return false
    const fin = (buf[0] & 0x80) !== 0
    const opcode = buf[0] & 0x0f
    const masked = (buf[1] & 0x80) !== 0
    let length = buf[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (buf.length < 4) return false
      length = buf.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (buf.length < 10) return false
      const wide = buf.readBigUInt64BE(2)
      if (wide > BigInt(MAX_FRAME_BYTES)) throw new Error('Kimi 控制消息超过大小上限')
      length = Number(wide)
      offset = 10
    }
    if (length > MAX_FRAME_BYTES) throw new Error('Kimi 控制消息超过大小上限')
    const maskOffset = offset
    if (masked) offset += 4
    if (buf.length < offset + length) return false
    const payload = Buffer.from(buf.subarray(offset, offset + length))
    if (masked) {
      const mask = buf.subarray(maskOffset, maskOffset + 4)
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
    }
    this.buffer = buf.subarray(offset + length)
    this.handleFrame(fin, opcode, payload)
    return true
  }

  handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this.close()
      return
    }
    if (opcode === 0x9) {
      this.socket.write(encodeFrame(0xA, payload))
      return
    }
    if (opcode === 0xA) return
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        if (opcode === 0x1) this.handleText(payload.toString('utf8'))
        return
      }
      this.fragmentOpcode = opcode
      this.fragments = [payload]
      return
    }
    if (opcode === 0x0) {
      if (!this.fragmentOpcode) throw new Error('Kimi 控制通道收到无效续帧')
      this.fragments.push(payload)
      if (!fin) return
      const opcode0 = this.fragmentOpcode
      const body = Buffer.concat(this.fragments)
      this.fragmentOpcode = 0
      this.fragments = []
      if (opcode0 === 0x1) this.handleText(body.toString('utf8'))
    }
  }

  handleText(text) {
    let message
    try { message = JSON.parse(text) } catch { return }
    if (!message || typeof message !== 'object') return
    if (message.id !== undefined && this.pending.has(String(message.id))) {
      const id = String(message.id)
      const item = this.pending.get(id)
      this.pending.delete(id)
      clearTimeout(item.timer)
      if (message.error) {
        const detail = message.error.message || message.error.code || '未知 RPC 错误'
        const error = new Error('Kimi 控制调用失败：' + detail)
        error.code = message.error.code
        error.data = message.error.data
        item.reject(error)
      } else {
        item.resolve(message.result)
      }
      return
    }
    if (typeof message.method === 'string') this.onNotification(message)
  }

  request(method, params, options) {
    const opts = options || {}
    if (this.closed) return Promise.reject(new Error('Kimi 控制连接已关闭'))
    const id = randomUUID()
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30000
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Kimi 控制调用超时：' + method + '（' + timeoutMs + 'ms）'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.socket.write(encodeFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} })))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  failAll(error) {
    if (this.closed) return
    this.closed = true
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(error)
    }
    this.pending.clear()
  }

  close() {
    if (this.closed) return
    try { this.socket.write(encodeFrame(0x8, Buffer.alloc(0))) } catch { /* 已断开 */ }
    this.failAll(new Error('Kimi 控制连接已关闭'))
    this.socket.end()
  }
}

/** 连接正在运行的 Kimi Work；endpoint={url, token}。 */
export function connectKimiControl(endpoint, options) {
  const opts = options || {}
  let url
  try { url = assertLoopbackUrl(endpoint && endpoint.url) } catch (error) {
    return Promise.reject(error)
  }
  const token = String(endpoint && endpoint.token || '')
  if (!token) return Promise.reject(new Error('Kimi 控制端点缺少本机访问令牌'))
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_CONNECT_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    let settled = false
    const key = randomBytes(16).toString('base64')
    const request = http.request({
      hostname: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname,
      port: Number(url.port || 80),
      path: url.pathname + url.search,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        Authorization: 'Bearer ' + token,
      },
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      request.destroy()
      reject(new Error('连接 Kimi 本地控制端口超时'))
    }, timeoutMs)
    request.on('upgrade', (response, socket, head) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.setNoDelay(true)
      const connection = new ControlConnection(socket, opts.onNotification)
      if (head && head.length) connection.feed(head)
      resolve(connection)
    })
    request.on('response', (response) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      response.resume()
      reject(new Error('Kimi 控制连接被拒绝（HTTP ' + response.statusCode + '），请重新读取本机端点令牌'))
    })
    request.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error('无法连接 Kimi 本地控制端口：' + errorText(error)))
    })
    request.end()
  })
}
