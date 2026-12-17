# 卡死自愈（dsh-stuck-guard）

DSH 本机插件。模型在同一个地方反复打转时，它会打断空转、给出中文纠错，必要时结束这一轮，避免出现「深度求索中，用时一个小时」这种把会话卡死的情况。0.2.2 起还会折叠模型输出里的「复读」：同一句/同一段反复刷屏时，只保留已产生的部分，后面的重复不再进入会话历史。

## 触发条件

- **重复调用**：同一轮对话内，工具名和参数都相同的第 4 次调用（参数按 key 排序后比较）。
  只读观察类工具（`promptbridge_windows` / `promptbridge_capture` / `ops_stat` / `ops_glob` / `ops_grep` / `ops_read_files` 等）默认豁免——轮询同一参数是正常操作。
- **乒乓空转**：两个**签名**（工具名 + 规范化参数）A,B,A,B,A,B 连续 3 个循环。
  签名相同才算同一动作；`ops_stat(A) → ops_remove(A) → ops_stat(B) → ops_remove(B)` 这种逐文件清理不会被拦截。
- **长时间无进展**：连续 10 分钟没有任何新的工具调用、工具结果或模型输出。
- **不改正**：同一轮里被拦截 2 次后仍然重复，直接结束本轮。
- **输出复读**（0.2.2）：一条模型消息里的 8-gram 重复率连续两次 ≥ `outputRepeatRatio`（窗口 1,800 字，每 200 字检查一次）。命中后保留已产生的文字、追加「已折叠后续内容」，后续重复段不再进入界面与会话历史。

只有「同一轮」内的调用才累计；新的一轮（用户再发消息）从零开始。

## 默认阈值

| 配置键 | 默认值 | 单位 | 说明 |
| --- | ---: | --- | --- |
| `enabled` | true | — | 总开关 |
| `repeatLimit` | 3 | 次 | 允许的相同调用次数，超过即拦截（最小 1） |
| `repeatWindowMinutes` | 10 | 分钟 | 重复计数的时间窗（最小 1） |
| `pingPongCycles` | 3 | 循环 | A,B 交替达到该循环数即拦截（最小 2） |
| `stallMinutes` | 10 | 分钟 | 无进展时注入提醒，每轮一次（最小 1） |
| `stallCancelMinutes` | 30 | 分钟 | 无进展且没有在飞工具时结束本轮；`0` 表示关闭自动结束 |
| `cancelAfterCorrections` | 2 | 次 | 拦截达到该次数仍重复则结束本轮（最小 1） |
| `pollSeconds` | 30 | 秒 | 停滞检查间隔（最小 5） |
| `includeInPrompt` | true | — | 是否在系统提示中加入「防卡死守则」段落 |
| `foldRepeatedOutput` | true | — | 是否折叠模型输出里的重复段（`llm/stream`） |
| `outputRepeatRatio` | 0.6 | — | 8-gram 重复率阈值，范围 0.3~0.95 |
| `exemptTools` | 见下 | 工具名 | 不参与重复/乒乓计数的只读观察工具；传数组会覆盖默认列表 |

默认豁免：`promptbridge_windows`、`promptbridge_capture`、`promptbridge_status`、`ops_stat`、`ops_glob`、`ops_grep`、`ops_inspect_local_file`、`ops_read_files`、`github_activity`、`insight_status`、`resume_guard_status`、`get_goal`、`list_agents`、`job_list`、`job_output`、`session_status`、`context_sources`。

## 三层动作

1. **拦截（deny）**：拒绝这次工具调用，把中文纠错说明作为工具错误返回给模型：先总结已确认的结果、换一条实质不同的做法、无路可走就向用户说明并结束本轮。
2. **提醒（inject）**：通过 `agent.inject` 注入一条提醒消息。它只在**下一个 step** 被模型看到，不会打断正在进行的请求。
3. **结束本轮（cancel）**：用 `{ kind: 'hook', reason }` 中止当前轮，原因会写进轮次结束记录；用于停滞超时或多次不改正。

## 修改配置

本 bundle 的 `cordis.patch.yml` 里已经有完整默认值，改完重装即可：

```yaml
- insert:
    - id: dsh-stuck-guard
      name: '@local/dsh-stuck-guard'
      config:
        repeatLimit: 3
        repeatWindowMinutes: 10
        pingPongCycles: 3
        stallMinutes: 10
        stallCancelMinutes: 30
        cancelAfterCorrections: 2
        pollSeconds: 30
```

想更宽松可以调大 `repeatLimit`、`stallCancelMinutes`；只想要提醒不想被结束，就把 `stallCancelMinutes` 设为 `0`，并把 `cancelAfterCorrections` 调到较大的值。

## 验证

```bash
node --check index.js
node --test test/guard.test.mjs test/integration.test.mjs test/stream-guard.test.mjs   # 9 纯函数 + 4 接线 + 5 输出守卫
```

安装后会在插件页看到「卡死自愈」。它从**下一轮对话**开始跟踪，不追溯已经开始的轮次；最稳妥的验证方式是装好后新开一个会话。

### 0.2.2 修复

模型在超长上下文里会偶发「复读」。实测会话 `session-24ec71b4` 第 134 轮：一条 reasoning 消息 48,253 字，「执行。」出现 2,627 次、「我不能再循环」656 次，52 秒后才发出工具调用（该轮本身在 22:27:54 正常结束，不是工具死循环）。0.2.2 在 `llm/stream` 上做 8-gram 重复率检测：窗口 1,800 字、每 200 字检查一次、连续两次 ≥ 0.6 就折叠；已产生的部分保留，追加提示，后续重复内容不再进入会话历史与界面。同一段文字回放：48,253 → 1,357 字（折叠 97.2%）；12,119 字正常 reasoning 与 1,872 字正常回复原样通过。每次折叠会在 `~/.dsh/stuck-guard/repeats.jsonl` 留一条记录。

### 0.2.1 修复

0.2.0 的重复检测对「无参数观察工具」仍然会误杀：`promptbridge_windows {}` 在桌面自动化里需要反复轮询（前台窗口每次都在变），第 4 次就被判原地打转，第 2 次拦截直接结束本轮，会话停在「已停止」。0.2.1 增加只读观察工具豁免列表（可用 `exemptTools` 覆盖），这些工具不参与重复与乒乓计数；写文件、执行命令、删除等有副作用的工具仍然照常拦截。

### 0.2.0 修复

0.1.0 的乒乓检测只比较工具名，`ops_stat(A) → ops_remove(A) → ops_stat(B) → ops_remove(B)` 这种逐文件清理会被误判成 A,B 空转并拦截。0.2.0 改为比较「工具名 + 规范化参数」的签名：参数不同的交替不算空转，同参数来回才算。回归测试覆盖了这两个方向。

## 限制

- 只做「工具名 + 参数」级别的重复识别，不判断语义；每次换参数反复试错的循环只能靠停滞超时兜底。
- 工具调用计数不落盘，重启后清空；只有「输出折叠」会往 `~/.dsh/stuck-guard/repeats.jsonl` 追加一条记录。
- 不跨轮累计，也不会自动修代码或替你决策，作用只是打断空转。
- 子代理同样受管，每个 agent 一份独立计数。
- 如果模型完全挂起（连 step 都不再产生），注入提醒看不到，只有 `stallCancelMinutes` 到点后的自动结束能救。

## 回滚

- 在插件管理里禁用或移除 `@local/dsh-stuck-guard`。
- 或者注释掉本 bundle `cordis.patch.yml` 中的插件行后重装，再删除工作区里的 `stuck-guard` 目录。
- 回滚后不再拦截、提醒、折叠输出或结束任何轮次。
