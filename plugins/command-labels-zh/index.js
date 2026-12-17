/**
 * dsh-command-labels-zh —— 斜杠菜单中文显示名（纯浏览器端）。
 *
 * Host 侧没有行为；client.js 给命令与技能候选行加中文 label，
 * 命令名/技能名保持英文，输入方式不变。
 */
export const name = 'dsh-command-labels-zh'

export function apply() {
  // 无 Host 行为；client.js 由 DSH 的客户端模块加载器加载。
}
