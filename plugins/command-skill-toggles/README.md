# dsh-command-skill-toggles

在 composer 上方加两个按钮「指令」「技能」：点开后逐项 on/off，可全部启用 / 全部停用。

- **状态落盘到 `%DSH_HOME%/command-skill-toggles.json`**（DSH_HOME 缺省 `~/.dsh`），浏览器 localStorage 只是缓存；
  这样宿主侧（插件）也能读到"某个指令被停用"，从而**真的拒绝执行**，而不只是把它从菜单里藏起来。
- 关闭某个指令后，斜杠菜单里不再出现该指令；关闭某个技能后，技能区不再出现该技能。
- 面板支持搜索、Esc 关闭、点击空白处关闭；底部一行会显示"宿主同步成功 / 同步失败"。
- 页面刷新后仍有效；host 半边改动需要重启 DSH 才生效（客户端改动 F5 即可）。

## 两条路由（Host 半边，index.js）

必须注册在 **Connection 的 exact Fetch 路由**上（`ctx.inject(['connection'])` +
`connection.fetch.register({ path, methods: ['GET','POST'], requestBody: 'buffered' })`）；
用 `webServer` 会在插件行先于 web/runtime 行激活时静默丢路由，页面表现为 404。

```text
GET  /api/command-skill-toggles   → { ok, file, exists, state }
POST /api/command-skill-toggles   → 写入 { commands: [...], skills: [...] }，返回落盘后的 state
```

落盘结构（原子写：临时文件 + rename）：

```json
{
  "version": 1,
  "defaultsVersion": 2,
  "commands": ["agent-teams"],
  "skills": [],
  "updatedAt": "2026-12-05T08:00:00.000Z"
}
```

- `commands` / `skills` 里是**被停用**的名字；空数组 = 全部启用。
- 读不到文件、JSON 坏了、`defaultsVersion` 不认识 → 一律按"全部启用"（fail-open），
  没装这个插件、或还没动过开关的环境行为完全不变。
- `defaultsVersion` 与 `client.js` 的 `DEFAULTS_VERSION` 一致；旧结构升级时重置为全部启用一次。

## 真停用是怎么接上的

`/agent-teams` 的补丁在 `../agent-teams-merged/apply-toggle-gate.mjs`（改的是
`@nanmicoder/dsh-agent-teams/lib/command.js`）：

1. **handler 开头**：读同一份落盘文件，被停用 → 直接返回错误，不 `followup`、不建团队
   （菜单点选 / 手打指令 + Enter 都走这里）；
2. **文本手势边界**：`if (invocation === undefined) return decision;` 之后，被停用 → 不注入激活指令，
   改为一条"已停用、不要建队"的拒绝说明（拦住原文直接进会话的旁路）。

关掉开关后**下一次调用就生效**（读文件 + mtime 缓存，没有 TTL），不需要再重启；只有第一次装/改
这两份 JS 时才需要重启 DSH。

## 自验

```bash
node test-toggles.mjs        # 面板交互 + 宿主路由落盘（隔离 DSH_HOME，不碰真实状态）
node --check bundle/index.js
node --check bundle/client.js
```

停用：插件页停用 `@local/dsh-command-skill-toggles`，刷新窗口。
注意：停用本插件后 `/agent-teams` 的开关门会因为读不到状态文件而放行（fail-open）——这是有意的，
避免"开关插件坏了把指令也锁死"。
