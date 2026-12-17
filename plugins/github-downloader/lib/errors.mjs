/** 插件统一错误类型：稳定 code + 中文 message，便于工具与页面区分。 */
export class DownloadError extends Error {
  constructor(message, code = 'github/error', details = undefined) {
    super(message)
    this.name = 'DownloadError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export function fail(code, message, details) {
  throw new DownloadError(message, code, details)
}

/** 把 token 等敏感串从任意文本里抹掉。 */
export function redact(text, secrets = []) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) out = out.split(secret).join('***')
  }
  return out
}

export function errorText(error) {
  if (error instanceof DownloadError) return error.message
  const message = error && typeof error.message === 'string' ? error.message : String(error)
  return message || '未知错误'
}
