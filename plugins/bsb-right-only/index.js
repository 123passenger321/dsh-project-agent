/**
 * dsh-bsb-right-only —— 把 dsh-better-sidebar 的底部工作台并入 DSH 原生右侧栏。
 *
 * Host 侧没有行为；全部逻辑在 client.js：隐藏底部面板/开关，并把底部已打开的
 * 页签迁移到 DSH 原生右侧栏。
 */
export const name = 'dsh-bsb-right-only'

export function apply() {
  // 无 Host 行为；client.js 由 DSH 的客户端模块加载器加载。
}
