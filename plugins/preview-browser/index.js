/**
 * 预览浏览器模式 —— Host 半边。
 *
 * 全部逻辑在 client.js（浏览器端）：全屏、缩放、底部多页面栏。
 * Host 侧不注册工具、不注入提示、不写会话日志。
 */
export const name = 'preview-browser'

export function apply() {
  // 浏览器端行为由 DSH 客户端模块加载器加载 client.js 完成。
}
