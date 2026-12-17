# dsh-session-query · 会话内查询工具

一句话：**在会话里查这次对话说过什么**，只拿回命中片段，几乎不占上下文。

## 为什么不直接用别的方式

| 需求 | 现有能力 | 本工具 |
|---|---|---|
| 查以前别的会话怎么做的 | `skill dsh-ladder` | 不覆盖 |
| 查**当前会话**里说过/改过什么 | 只能靠翻上下文，**被压缩掉的历史段看不见** | ✅ 直接读会话事件日志，压缩前的也算 |
| 查完不想吃一大段上下文 | — | ✅ 只回每条命中的一小段（默认 1600 字总预算） |

## 工具：`session_query`

| 参数 | 说明 |
|---|---|
| `query` | 关键词（空格分隔 = 全部命中，不区分大小写），或正则（配 `regex:true`） |
| `regex` | `true` 时 `query` 按正则解释 |
| `role` | `user` / `assistant` / `tool` / `system` / `any`（默认 any） |
| `turn` | 只看某一轮 |
| `limit` | 最多返回几条，1–20（默认 6） |
| `order` | `recent`（默认，新的在前）/ `oldest` |
| `context` | 命中前后各留多少字（默认 80，最大 400） |
| `budget` | 所有片段合计字数上限（默认 1600） |
| `includeReasoning` | 是否也搜助手的思考文本（默认 false） |
| `stats` | `true` 时只返会话概况，不检索 |

返回每条命中：`#seq · 轮次 · 角色 · 在上下文/已压缩 · 片段`。

## 常用调用

```js
session_query({ query: '训练平台 端口' })                       // 关键词 AND
session_query({ regex: true, query: 'v1\\.4\\.\\d+' })       // 找版本号
session_query({ query: '超时', role: 'user', limit: 10 })     // 只看用户说的
session_query({ stats: true })                                // 先看这轮会话有多少轮、用了哪些工具
```

## 说明

- 只读：不写会话、不改任何文件。
- 数据来源：当前 Session 的内存事件快照（`snapshotEvents`）；快照为空时回退到 `~/.dsh/sessions/<workspace>/<sessionId>/session.v4.jsonl.zstd`。
- 被压缩掉的事件仍保留在日志里，所以「已压缩」的历史段照样能查到，只是标为 `已压缩`。

## 自测

```bash
node test/local.test.mjs   # 15 项断言，全部 PASS
```
