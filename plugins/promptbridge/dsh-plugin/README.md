# PromptBridge DSH 插件

在**任意 DSH 会话**里直接调取「桌面 AI 自动多轮对话桥」：

- 把一句话丢给桌面 AI 软件（DeepSeek 桌面版、微信 AI、任何客户端），读回它的回答；
- 给一个目标，后台自动多轮对话——每轮根据上一轮回复**重写提示词**，直到目标达成。

能力本体在上一级目录的 `pb/`（Python，零第三方依赖 + Windows 自带 OCR）；本目录只是 DSH Host 插件适配层：
通过 `python -m pb.cli` 以 stdin/stdout JSON 通信，API Key 存 DSH 凭据、运行时用环境变量注入。

## 工具

| 工具 | 作用 |
|---|---|
| `promptbridge_status` | 环境体检：Python / OCR / LLM Key / 目标可用性（先调它） |
| `promptbridge_windows` | 列出窗口，用于挑选要校准的桌面 AI 窗口 |
| `promptbridge_capture` | 截取窗口或区域并存成 PNG（可带 OCR 文本），用于校准 |
| `promptbridge_save_target` | 保存目标 profile（窗口匹配 + 输入框 / 聊天区 / 排除区） |
| `promptbridge_ask` | 单轮：发一条消息，返回对方回复 |
| `promptbridge_run` | 目标驱动的多轮自动对话（后台跑，立即返回 session_id） |
| `promptbridge_wait` | 等待/轮询运行进度（状态、轮次、评判结论、回复摘要） |
| `promptbridge_transcript` | 读回每一轮的提示词 / 回复 / 评判 |
| `promptbridge_stop` | 请求停止 |
| `promptbridge_configure` | 配置大脑（base_url / model / api_key）、默认目标、默认轮数 |

## 配置

插件行 config（`cordis.patch.yml`）：

```yaml
- insert:
    - id: promptbridge
      name: '@local/promptbridge'
      config:
        # pythonPath 可选：默认读环境变量 PROMPTBRIDGE_PYTHON，未设置时用 PATH 中的 python
        # pythonPath: '<你的 python.exe 路径>'
        # bridgeDir: '...\promptbridge'     # 默认插件目录的上一级
        # dataDir: '...\promptbridge\data'  # 默认 bridgeDir/data
        # callTimeoutMs: 180000
```

环境变量（可选）：`PROMPTBRIDGE_PYTHON`、`PROMPTBRIDGE_API_KEY`（Key 也可由 `promptbridge_configure` 存入 DSH 凭据）。

## 典型用法

```
promptbridge_status                       # 看一眼：OCR 好了吗？目标可用吗？Key 配了吗？
promptbridge_configure {base_url, model, api_key}
promptbridge_windows                       # 找到 DeepSeek 桌面窗口
promptbridge_capture {hwnd, ocr: true}     # 截图，用图片确认输入框/聊天区位置
promptbridge_save_target {id, window_title, input_box, chat_region, exclude_regions}
promptbridge_run {goal: "..."}             # → session_id
promptbridge_wait {session_id}             # → done / 进度
promptbridge_transcript {session_id}       # → 每轮记录
```

目标写得好，命中率才高：带上**可验收产出物 + 受众 + 硬约束**（例：`产出一份含 5 个要点的 SOP，面向 5 人团队，Markdown，800 字内`）。

## 限制

- 只能在**用户桌面的普通进程**里操作窗口；若插件宿主进程完整性级别低于目标程序（如受限沙箱），Windows UIPI 会拒绝激活与输入，`promptbridge_status` 会给出中文提示。
- 目标窗口移动/缩放后，已校准的区域会失配，需要重新 `promptbridge_capture` + `promptbridge_save_target`。
- OCR 读回复要求目标窗口可见（不能最小化、不能被完全遮挡）。
