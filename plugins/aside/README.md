# dsh-aside · 插话

右侧栏里的「插话」：主线之外的一条小对话。

- 会读主线：每次发送时服务端读当前会话最近 16 条真实消息（单条 ≤4000 字、总 ≤20000 字，只读背景），并按提问关键词检索较早主线段落补 2 条（每条 ≤1600 字）；
- 只取 `user/message` 里 `source.kind === 'user'` 的真实用户消息，时间/环境/后台任务等运行时注入消息不当作主线内容；
- 不计入：从不调用 session/prompt、不注入主对话 systemPrompt、不写回会话；
- 所以这里说的话不会成为主线的后续上下文。
- 每个会话一条线程，存在 `%DSH_HOME%/aside/threads.json`；
- 页内可关掉「读主线」，关掉后请求里不带上文。

## 消息构造（重要）

宿主 `ctx.llm` 的请求体是 `{ ...header.config, messages, tools?, sessionId, signal }`：
**没有独立的 `system` 字段**，system prompt 必须作为一条 `role: 'system'` 的消息放进 `messages`。
每条消息还必须满足 `MessageBase`：`{ id, content, source }`：

- system：`source: { kind: 'system-prompt' }`
- user：`source: { kind: 'user' }`
- assistant：`source: { kind: 'model', provider, model }`

缺 `id`/`source` 会被适配器判成坏请求（表现为 finish reason `error`）。
连续同角色消息会先合并，裁剪历史时出现的开头 assistant 会丢掉。
provider 返回 error 时自动重试一次；最终失败会把 `failure.code/message` 带回界面，并写 `%DSH_HOME%/aside/diag.log`。

## 显示格式

- 助手回复按 Markdown 渲染：标题、粗体/斜体、行内代码、代码块、有序/无序列表、引用、分割线、表格、链接；
- 用户消息保持纯文本气泡，不解析 Markdown；
- 渲染全部生成 React 节点，不使用 innerHTML，模型输出里的 HTML 不会被执行。

## 入口

1. 右侧栏起始页的「插话」卡片；
2. 输入框右侧的「插话」小按钮；
3. 右侧栏页签「插话」。

> 新装或改过 `client.js` 后需要 F5；改过 `index.js`（Host 半边）需要重载插件或重启 DSH。

## 接口

- `GET /api/aside?sessionId=...` → `{ ok, sessionId, messages }`
- `POST /api/aside { action: 'send', sessionId, text, useContext }` → `{ ok, messages, context: { count, source } }`
- `POST /api/aside { action: 'clear', sessionId }` → `{ ok, messages: [] }`

主线片段来源：`ctx.get('agents').get(sessionId).session.surface.nodes` + `eventAt(seq)`，最多回扫最近 4000 个 surface 节点。
每个节点先过滤（`user/message` 只认 `source.kind === 'user'`；`assistant/message` 取 `message.content` 文本块），再取最近 16 条真实消息；
剩余预算按关键词（中文 2~4 字片段 + 拉丁词）打分，补最多 2 条较早命中消息，围绕命中词截 1600 字。
读不到（会话未常驻）时自动降级为空背景，不影响插话本身。

模型沿用宿主默认模型（`ctx.llm` + `agentDefaultModel`），可在 patch 行里配 `provider` / `model` 覆盖。

## 本地测试

```bash
node aside/test/harness.mjs
node aside/test/client-harness.mjs
```
