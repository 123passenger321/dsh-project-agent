/** 用户成品约束：篇幅解析与统一计数，避免把 Markdown 符号算进正文。 */

export function plainCharCount(text) {
  const plain = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d{1,3}[.、)）]\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, '')
  return Array.from(plain).length
}

/** “约 N 字 / 大约 N 字符”按 N±15% 验收，边界四舍五入。 */
export function approxCharRequirement(text) {
  const match = String(text ?? '').match(/(?:大约|大概|约)\s*(\d{1,6})\s*(?:字|字符)/)
  if (!match) return null
  const target = Number(match[1])
  if (!Number.isSafeInteger(target) || target < 1) return null
  return {
    target,
    min: Math.max(1, Math.round(target * 0.85)),
    max: Math.max(1, Math.round(target * 1.15)),
  }
}

export function fitsCharRequirement(text, requirement) {
  if (!requirement) return true
  const chars = plainCharCount(text)
  return chars >= requirement.min && chars <= requirement.max
}
