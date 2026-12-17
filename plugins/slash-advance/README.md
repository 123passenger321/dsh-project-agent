# dsh-slash-advance

v0.5.0 逻辑，换成全新包名/模块 URL，用于绕开浏览器对旧 `client.js` 的缓存。

**现为唯一实现**：`@local/dsh-slash-chip-demote` 自 v0.5.1 起已停用（空壳），避免两份相同 client 同时挂载。

- 待执行 chip 状态按 `/`：先真正提交当前指令（等价回车），结算后打开下一条指令菜单；
- 修复 slot `inject` 收到的是 sessionId（字符串）而不是 actx 的关键问题（之前 handler 从未生效）；
- 对旧版 v0.1.1 的「回车变白字」补丁做定向绕过（只在 claimed+空参数时改走 click 通道）。

刷新页面后生效。卸载：停用 @local/dsh-slash-advance。
