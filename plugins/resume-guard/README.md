# 断点守护（dsh-resume-guard）

DSH 本机插件。长任务跑到一半时，如果这一轮因为**模型请求失败、输出被截断、进程中断**而停下，
会话会停在「已停止」：目标还挂着，却既没有结果，也没有「做到哪了」的记录。

断点守护补上这一段：

1. **识别异常中断**：读每一轮的结束原因（`turn/end`）和 `agent/error`；
2. **落盘断点**：把目标、用户要求、改动文件、待办、最后一段模型输出写进
   `~/.dsh/resume-guard/sessions/<会话>.json`；
3. **有限次自动续跑**：
   - 会话有 goal 且被 DSH 在 error 时解除了自动续跑（`activation=disarmed`）→ 重新 `resume` goal，
     交回官方 goal 驱动器继续；
   - 没有 goal → 发一条 `followup`，内容是「【断点续跑】第 N 次 + 断点摘要 + 继续要求」；
   - 两次之间指数退避（默认 5s、20s、80s），一条用户消息触发的链条最多 3 次，每小时最多 8 次；
4. **保证留下结果**：次数用尽或遇到不可重试的错误（401/403/402/404、余额不足、模型不存在等）时，
   在工作区 `.dsh-guard/` 写一份中文《中断断点报告》，里面有目标、进度、文件、待办、最后输出和恢复方式；
5. **重开/重启也能接上**：会话重新打开时，如果磁盘上还有未完成的断点，会按同样的上限自动续跑一次。

## 触发与不触发

| 这一轮怎么结束的 | 自动续跑？ |
| --- | --- |
| `error`（模型请求失败，重试用尽） | ✅ 会，最多 3 次 |
| `max-tokens`（输出被截断） | ✅ 会 |
| `interrupted`（进程/运行中断） | ✅ 会（进程已死时由重开后的恢复路径接上） |
| goal 还 active，但自动续跑被解除 | ✅ 会（重新 arm goal） |
| `aborted` + `user`（用户点了停止） | ❌ 不会，但会留下断点 |
| `aborted` + `hook`（运行器中止、插件重载等） | ✅ 会，按普通中断续跑 |
| `aborted` + `hook`，且原因是卡死守卫收尾 | ❌ 不会（守卫判定真的在打转） |
| `aborted` + `parent` / `disposed` | ❌ 不会 |
| `blocked`（被策略阻断） | ❌ 不会 |
| 正常完成 | ❌ 不会 |

## 使用

- 自动：什么都不用做。
- 手动：在会话里输入 **`/resume-guard`**，会立刻从断点发起一次续跑（可附一句补充说明）。
  即使这个会话是在插件安装**之前**就停掉的、或者断点文件丢了，命令也会从会话日志里现场重建
  「最近一条用户要求 + 改动文件 + 待办」再续跑。
- 查看：模型工具 **`resume_guard_status`** 可以读当前会话的断点、续跑次数、待办和文件。

## 默认配置

| 配置键 | 默认值 | 说明 |
| --- | ---: | --- |
| `enabled` | true | 总开关 |
| `autoResume` | true | 是否自动续跑 |
| `maxAutoResume` | 3 | 一条用户消息触发的链条里最多自动续跑几次 |
| `maxResumesPerHour` | 8 | 每小时自动续跑上限 |
| `firstDelayMs` | 5000 | 第一次续跑前等待 |
| `backoffFactor` | 4 | 之后每次等待的放大系数 |
| `maxDelayMs` | 120000 | 单次等待上限 |
| `resumeOnRestore` | true | 重开会话时从磁盘断点续跑 |
| `restoreMaxAgeHours` | 24 | 超过这个时间的断点不在重开时自动续跑 |
| `resumeSubagents` | false | 子代理是否也受管 |
| `resumeSilentStops` | false | 正常结束但没有结果时也续跑（默认关闭，避免打扰） |
| `writeReport` | true | 放弃时写《中断断点报告》 |
| `reportDir` | 空 | 默认 `<会话工作目录>/.dsh-guard` |
| `stateDir` | 空 | 默认 `~/.dsh/resume-guard` |
| `includeInPrompt` | true | 在系统提示中加入「断点续跑守则」 |

改阈值：改 `cordis.patch.yml` 的 `config` 后重装即可。

## 文件

- 断点：`~/.dsh/resume-guard/sessions/<会话 id>.json`
- 报告：`<工作目录>/.dsh-guard/中断断点_<会话前 8 位>_<时间>.md`

## 验证

```bash
node --check index.js
node test/guard.test.mjs     # 14 个纯函数测试
```

安装后在插件页看到「断点守护」。它会从安装后的下一轮开始跟踪。

## 限制

- 续跑不是「修好模型」：如果根因是网络、额度或账号，重试到上限后仍会放弃，但一定会留下断点与报告。
- 断点里的「改动文件」来自 `write` / `edit` 等写文件工具的参数，`ops_bash` 里间接改的文件不会被识别。
- 用户手动点「停止」后不会自动续跑；这是有意的，避免和用户抢控制权。
- goal 重新 arm 依赖官方 `ctx.goals.resume`；如果 goal 轮次预算已用尽，会改为普通续跑消息。

## 回滚

在插件管理里禁用或移除 `@local/dsh-resume-guard`；或注释掉本 bundle `cordis.patch.yml` 中的插件行后重装。
回滚后不再自动续跑，已写下的断点文件保留。
