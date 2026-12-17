# PromptBridge · 桌面 AI 自动多轮对话桥

> 给一个目标，它自动和你的桌面 AI 软件（DeepSeek 桌面版、微信里的 AI、任何客户端）多轮对话，
> **每一轮都依据上一轮的回复优化提示词**，直到目标达成、或触发停止条件。
> 既是一个 **DSH 内部插件**（任意会话可直接调取 10 个 `promptbridge_*` 工具），
> 也带一个本地网页控制台（实时可见、可暂停、可回放）。

---

## 0. 用哪种方式

| 方式 | 适合 | 怎么用 |
|---|---|---|
| **DSH 插件（推荐）** | 想在**任意任务/会话**里直接调取能力 | 已安装为 profile `desktop` 的 bundle `@local/promptbridge`；任何会话里调 `promptbridge_status` 即可开始 |
| 网页控制台 | 想可视化校准、看时间线、回放 | `start.bat` → `http://127.0.0.1:8765/` |

### DSH 插件提供的工具

| 工具 | 作用 |
|---|---|
| `promptbridge_status` | 环境体检：Python / OCR / LLM Key / 目标可用性（**先调它**） |
| `promptbridge_windows` | 列出窗口，挑要校准的桌面 AI 窗口 |
| `promptbridge_capture` | 截取窗口/区域成 PNG（可带 OCR 文本），看位置、验读字 |
| `promptbridge_save_target` | 保存/删除目标 profile（窗口匹配 + 输入框/聊天区/排除区） |
| `promptbridge_ask` | 单轮：发一条消息，返回对方回复（不需要 API Key） |
| `promptbridge_run` | 目标驱动多轮自动对话（后台跑，立刻返回 session_id） |
| `promptbridge_wait` | 等/轮询进度：状态、轮次、评判结论、回复摘要 |
| `promptbridge_transcript` | 读回每轮提示词 / 回复 / 评判 |
| `promptbridge_stop` | 请求停止 |
| `promptbridge_configure` | 配 base_url / model / api_key（存 DSH 凭据）、默认目标、默认轮数 |

插件源码在 [dsh-plugin/](dsh-plugin/)，说明见 [dsh-plugin/README.md](dsh-plugin/README.md)。
底层实现仍在 `pb/`（Python）；插件通过 `python -m pb.cli` 以 JSON 通信，API Key 走 DSH 凭据、运行时注入环境变量。

**一次典型调用**（任何会话里都能用）：

```
promptbridge_status                                   # OCR 好了吗？目标可用吗？
promptbridge_configure {base_url, model, api_key}     # 配大脑（只需一次）
promptbridge_windows                                  # 找到 DeepSeek 桌面窗口
promptbridge_capture {hwnd, ocr: true}                # 截图 + 读字，确认输入框/聊天区
promptbridge_save_target {id, window_title, input_box, chat_region}
promptbridge_run {goal: "..."}  → session_id
promptbridge_wait {session_id}                         # done / 进度
promptbridge_transcript {session_id}                   # 每轮记录
```

---

## 1. 它解决什么问题


直接对 AI 说一句"帮我写个方案"，命中率往往很低：它会猜、会漏、会跑题。
PromptBridge 把"和 AI 对话"变成一个**闭环**：

```
你给目标
  → 提示词工程师（LLM）写出第一版「精准提示词」
  → 自动投递到目标桌面 AI
  → 截图 + OCR 读回它的回答
  → 评判官判断：目标达成了吗？还缺什么？
  → 没达成 → 依据全部历史对话重写提示词（增量优化，不是重来）
  → 再来一轮 …… 直到达成 / 轮数用尽 / 你点停止
```

## 2. 特性

| 能力 | 说明 |
|---|---|
| 精准表达 | 每条提示词强制包含角色、单点任务、已知信息复述、显式约束、歧义消除、完成标准 |
| 依据历史优化 | 每轮先诊断上轮缺口（缺信息/跑题/格式错/被拒/太浅），再决定换哪种策略 |
| 多轮直到达成 | 默认 6 轮可调；评判官有明确验收标准，"对方说好的我明白了"不算达成 |
| 适配任意桌面软件 | Windows OCR + 剪贴板输入 + 窗口激活，不依赖对方提供 API |
| 可视化校准 | 网页里框选"输入框""聊天区域""排除区域"，不用改代码 |
| 实时可控 | SSE 实时推送每轮进展，随时停止，会话完整落盘可回放 |
| 零安装 | 只用 Python 标准库 + 已装好的 Pillow/numpy + Windows 自带 OCR，**不需要 pip install 任何东西** |

## 3. 环境要求

- Windows 10 / 11
- Python 3.10+（PATH 中可用，或用环境变量 `PROMPTBRIDGE_PYTHON` 指定；启动脚本也会读取它）
- 已安装的 Pillow、numpy
- 一个 OpenAI 兼容的大模型 API（默认 DeepSeek，用于"提示词工程师 / 评判官"这两个大脑角色）
- 目标 AI 软件需已登录、能正常收发消息

> ⚠️ **必须在普通 PowerShell / 资源管理器里启动**，不要在受限的自动化沙箱里运行：
> 沙箱进程的完整性级别低于目标软件时，Windows UIPI 会拒绝激活窗口和注入输入，
> 表现是「目标窗口未处于前台，已中止发送」。普通用户态的 PowerShell 没有这个限制。

## 4. 三步开始

### 第 1 步：启动

双击 `start.bat`，或在 PowerShell 里：

```powershell
cd <你的 promptbridge 目录>
.\start.ps1
# 或者显式指定解释器（也可设置 PROMPTBRIDGE_PYTHON 后直接运行 run.py）：
$env:PROMPTBRIDGE_PYTHON = "<你的 python.exe 路径>"
& $env:PROMPTBRIDGE_PYTHON run.py
```

浏览器会自动打开 `http://127.0.0.1:8765/`。只想检查环境：

```powershell
.\start.ps1 -Demo
```

### 第 2 步：配置大脑（API Key）

网页右上角 **设置** → 填：

- `base_url`：`https://api.deepseek.com`（或任何 OpenAI 兼容地址，带不带 `/v1` 都行）
- `api_key`：你的 Key（只存在本机 `data/config.json`，不会外传）
- `model`：`deepseek-chat`

点 **测试连接**，绿了再保存。

### 第 3 步：校准目标软件

1. 左侧「目标与校准」→ 刷新窗口 → 选中你的 AI 软件窗口
2. 点 **截屏**，在画布上拖拽框选：
   - 🟩 **输入框**：聊天输入框所在矩形
   - 🟦 **聊天区域**：只框"消息列表"，不要框到用户自己气泡那一侧（框到了就用 🟥 **排除区** 剔掉）
   - 🟥 **排除区**（可选）：侧边栏、按钮、自己的消息气泡等
3. 点 **OCR 测试**，确认能读到聊天区域里的文字
4. 保存为该目标

### 第 4 步：跑

中间栏填写：

- **目标**：你要拿到什么，越具体越好（见 §6 示例）
- **背景信息**：对方不知道但需要知道的上下文（可空）
- **最大轮数** / **禁止词** / **dry-run**（只生成提示词不投递，适合先看提示词质量）

点 **开始**。右侧时间线会实时出现每轮的：提示词 → 优化理由 → 目标 AI 回复 → 评判结论。

### 先不配 Key？用 `--mock` 体验完整流程

```powershell
.\start.ps1 -Mock          # 或 python run.py --mock
```

会在内存里挂一个 Mock 大模型（不改你的配置、不落盘），选「内置演示目标」点开始，
就能看到完整的 3 轮「优化 → 投递 → 回复 → 评判 → 达成」闭环。
确认没问题后，再去「设置」里填你自己的 API Key 跑真实目标。

## 5. 目标怎么写得"命中率高"

评判官按你的目标判定是否达成，所以目标本身要满足：

1. **有可验收产出物**：`得到一份含 5 个要点的落地方案` 优于 `帮我做规划`
2. **有受众与用途**：`给不懂技术的老板汇报用`
3. **有硬约束**：`预算 2 万以内`、`必须写 SQL 示例`
4. **有停止条件**：`出现 3 个方案就停`

好的例子：

```
目标：帮我把"团队周报"这件事自动化，产出 1 份可落地的 SOP：
包含（1）周五收数据的具体步骤（2）周报模板字段（3）用 Python 自动汇总的思路，
语言中文，面向 5 人小团队，最终格式为 Markdown，不超过 800 字。
背景：我们用的是飞书，数据在三个 Excel 里，团队没人会写代码。
```

## 6. 常见问题

**Q：OCR 读到的文字顺序乱、有错字怎么办？**
缩小「聊天区域」只框消息列表；把侧边栏/自己气泡加进「排除区域」；识别仍差时把目标软件窗口放大（Ctrl + 滚轮）再校准。

**Q：投递失败 / 没反应？**
确认目标软件在前台且未最小化；部分软件需要 `Ctrl+Enter` 发送，把目标配置里的 `send_key` 改成 `ctrl+enter`；如果是按钮发送，设 `send_key=button` 并把 `send_button` 校准成按钮矩形。

**Q：怎么确认"回复结束"了？**
默认用画面静止检测（`settle_ms` 内聊天区域像素不再变化视为完成），加 `reply_timeout_ms` 兜底。如果软件有"停止生成"按钮，把超时调大一些更稳。

**Q：我的 AI 是网页版，能用吗？**
可以：把浏览器窗口当目标即可（网页版通常还在流式输出，建议 `settle_ms` 调到 2000~3000）。

**Q：会不会误操作我的电脑？**
只对「目标窗口」做激活、点击输入框、粘贴、按发送键、截取指定区域这几件事，坐标全部来自你亲手框选的区域；不在目标窗口内不会乱点。`dry-run` 模式完全不动鼠标键盘。

**Q：会话/数据存在哪？**
`promptbridge/data/config.json`（配置）、`promptbridge/data/sessions/*.jsonl`（每轮完整记录）、`promptbridge/data/shots/`（校准与调试截图）。删除整个 `data` 目录即可还原。

## 7. 目录结构

```
promptbridge/
├── run.py                    启动入口（网页控制台）
├── config.example.json       默认配置样例
├── CONTRIBUTING-CONTRACT.md  模块接口契约（开发用）
├── dsh-plugin/               DSH Host 插件（package.json / cordis.patch.yml / index.js / locale / icon）
├── pb/
│   ├── cli.py                无头 JSON CLI（插件通过它调用 Python 能力）
│   ├── engine.py             多轮主循环
│   ├── api.py                HTTP 路由 / SSE 中枢
│   ├── server.py             HTTP 服务器（静态 + API + SSE）
│   ├── optimizer.py          提示词工程师 / 评判官 / 策略调整
│   ├── prompts.py            系统提示词
│   ├── llmclient.py          OpenAI 兼容客户端
│   ├── mock_llm.py           内置 Mock LLM（--mock 体验用）
│   ├── target.py             目标适配器（桌面 / 演示）
│   ├── bridge.py             DesktopTarget：投递 + 读取 + 等待完成
│   ├── win32auto.py          Win32 窗口/输入/截图（ctypes）
│   ├── ocr.py + ocr_host.ps1 Windows OCR 常驻宿主
│   ├── config.py, storage.py 配置与会话存储
│   └── models.py, paths.py   数据模型与路径
├── static/                   网页控制台（原生 HTML/CSS/JS）
├── tests/                    单元测试与端到端联调
└── data/                     运行时生成（配置/会话/截图）
```

## 8. 开发/自测

```powershell
$py = if ($env:PROMPTBRIDGE_PYTHON) { $env:PROMPTBRIDGE_PYTHON } else { "python" }
cd promptbridge
& $py -m unittest discover -s tests -v
```

模块划分与接口见 [CONTRIBUTING-CONTRACT.md](CONTRIBUTING-CONTRACT.md)。
