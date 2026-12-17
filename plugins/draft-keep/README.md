# dsh-draft-keep · 切换会话时保住输入框的草稿图片与附件

## 现象

在会话 A 的输入框贴了图片 / 加了文件，点左侧切到会话 B，再切回 A：

- 文字草稿还在；
- **图片和附件条消失**，缩略图全没了，也不会自动恢复。

## 原因（DSH 0.2.2 及更早）

草稿附件只活在内存里。切换会话时 A 的 Client 作用域被销毁：
`SessionInputShell.dispose()` 把全部草稿附件 id 交还给 `InputHub`，
后者逐个 `releaseDraftAttachment`（回收 objectURL、从 Map 删除）。
文字草稿存在 localStorage 里所以能回来，附件没有任何通道能重建。

## 修法

与上游 v0.2.3-alpha.1「修复切换会话时草稿附件丢失」同一思路：

> 只要草稿里还有附件，就用 `ctx.sessions.retain(sessionId, { source: 'draft' })`
> 持有该会话的 Client 作用域。

作用域不销毁 → 同一个 `SessionInputShell`（含 `attachmentIds` 与图片预览）保留 →
切回来时输入框复用同一 shell，附件与缩略图原样在，进行中的上传也不会断。

释放时机：附件清空（发送成功 / 手动删除）、切回时已为空、会话被删除、
或持有数超过上限（LRU 淘汰，默认最多 4 个会话）。

## 组成

- `client.js`：全部逻辑。在 `conversation.input.dock`（session scope，hero 与
  composer 都渲染）挂一个不可见哨兵，读 `useInput(s => s.attachmentIds)`。
- `index.js`：宿主半为空。
- `cordis.patch.yml`：只插入一行插件条目，卸载即恢复原状。

## 验证

```bash
node test/draft-keep.test.mjs   # 6 项：持有一次 / 重挂载不重复 / 清空释放 /
                                # 未知会话降级 / LRU 淘汰 / 会话删除释放
```

## 生效方式

客户端插件随页面加载：安装后 **刷新页面（F5）或重启 DSH** 生效。
