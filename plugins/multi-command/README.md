# dsh-multi-command

一条输入里连续运行多个 DSH 斜杠指令。

## 用法

```
/multi /atp core ;; /find-plugin 通知类型的插件
```

- 片段之间用 `;;`、`；；` 或换行分隔，按顺序执行，最多 10 个。
- 每个片段都必须以 `/英文指令名` 开头，参数照常写在指令名后面。
- 结果汇总在一条命令结果里；某个片段失败不影响后面继续跑。

## 能串哪些

只支持**宿主指令**（`ctx.commands.register` 注册的）：`/atp`、`/find-plugin`、`/agent-teams`、
`/agent-teams-<profile>`、`/clarify`、`/selfcheck`、`/compact`、`/export`、`/plan`、`/goal`、`/feedback` 等，
以及其它插件注册的指令。

`/model`、`/permission` 这类由浏览器端弹出选择面板的指令不在宿主注册表里，`/multi` 串不了，需要单独执行。

## 注意

- 会“发起一轮任务”的指令（如 `/agent-teams`、`/clarify`、`/selfcheck`）被串起来时会各自排队，
  不会合并成同一个任务提示；按你写的顺序触发。
- 参数本身含 `;;` 时，改用换行分隔。

## 卸载

`plugin_manager remove_bundle @local/dsh-multi-command`（或插件页停用）。
