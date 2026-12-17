# dsh-token-lean

常驻「输出精简」指令。打开后，每一轮用户输入时，DSH 的 system prompt 末尾都会多一句约束：

> [token-lean] 在保证回答质量、事实准确、必要证据（命令、数字、风险提示）不缺失的前提下，把输出压到最短：token 用量至少比平时减少 35%，35% 只是最低目标，能省多少就省多少（50%、70% 都行），不设上限。

## 当前状态

- 安装后**默认开启**（`%DSH_HOME%/command-skill-toggles.json` 的停用名单里没有 `tokenlean`）。
- 不想用时：指令面板里关掉，或执行 `/tokenlean off`。

## 怎么开关

1. 刷新页面（F5）让新指令出现在「指令」面板。
2. 输入框上方点「指令」→ 找到 **tokenlean / 输出精简** → 打开或关闭开关。
   - 也可以执行 `/tokenlean on`、`/tokenlean off`、`/tokenlean status`。
3. 下一轮起生效。

## 验证

- `/tokenlean status` 看「已开启 ✅ / 已关闭 ⛔」。
- 开启后发一条消息，检查会话日志中最新的 `system/message` 是否包含 `[token-lean]`。
- 同一问题开关前后各问一次，比较回答字数（目标 ≥ 35% 缩减）。

## 回退

面板关闭，或执行 `/tokenlean off`。插件本身停用：在插件页停用 `@local/dsh-token-lean`。
