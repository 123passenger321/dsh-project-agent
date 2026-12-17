# PromptBridge 接口契约（v1）

> 本文件是各模块的唯一契约来源。任何人改动接口，必须先改本文件并在消息里广播。
> 项目根目录：`<你的 promptbridge 目录>`

## 0. 产品一句话

PromptBridge 是一个**本地运行的 Windows 桌面 AI 自动对话桥**：目标驱动 → 生成精准提示词 → 自动投递到目标桌面 AI 软件（DeepSeek 桌面版 / 微信 AI / 其他客户端）→ 读取回复 → 判断目标是否达成 → 依据多轮上下文**优化提示词再来一轮**，直到达成或触发停止条件。全流程有网页控制台实时可见、可暂停、可回放。

## 1. 硬约束

1. **零第三方依赖**。只能用 Python 3.12 标准库 + 已安装的 `PIL`、`numpy`（已确认可用）。**禁止** `pip install`（沙箱不允许、且已验证失败）。
2. 后端是 Python 进程；Windows 自动化用 `ctypes` 直接调 Win32；OCR 用 `powershell.exe` + WinRT（已验证可用）。
3. 前端是**原生 HTML/CSS/JS**，无构建步骤，由后端静态托管。
4. 中文 UI。代码注释中文，标识符英文。
5. 所有运行产物（配置、会话日志、截图）只写项目目录内。
6. 不要修改不属于你 scope 的文件。文件归属见 §8。

## 2. 目录结构

```
promptbridge/
├── README.md                  # lead
├── run.py                     # lead：入口（启动服务、--demo）
├── CONTRIBUTING-CONTRACT.md   # 本文件
├── config.example.json        # lead
├── pb/                        # Python 后端包
│   ├── __init__.py            # lead
│   ├── paths.py               # lead：项目路径常量
│   ├── config.py              # C（config/init）
│   ├── storage.py             # C（sessions/*.jsonl）
│   ├── server.py              # C（HTTP + SSE + 静态）
│   ├── api.py                 # lead（路由处理 + 引擎粘合）
│   ├── llmclient.py           # B
│   ├── prompts.py             # B（提示词模板/优化器系统提示）
│   ├── optimizer.py           # B（prompt_engineer: 生成/优化/判断/总结）
│   ├── models.py              # lead
│   ├── engine.py              # lead（多轮主循环）
│   ├── win32auto.py           # A（窗口枚举/前台/输入/截图）
│   ├── ocr.py                 # A（常驻 PowerShell OCR 客户端）
│   ├── ocr_host.ps1           # A（常驻 OCR 宿主，JSON-lines）
│   ├── bridge.py              # A（桌面目标：读取+发送+等待完成）
│   ├── target.py              # A（目标抽象基类 + 所有适配器 + 注册表）
│   └── demo_target.py         # A（无凭据演示目标，供联调）
├── static/
│   ├── index.html             # D
│   ├── app.css                # D
│   ├── app.js                 # D
│   ├── calibration.js         # D
│   └── fonts/yahei.ttc        # D（从 C:\Windows\Fonts\msyh.ttc 复制，用于画布预览）
└── tests/
    ├── test_llmclient.py      # B
    ├── test_optimizer.py      # B
    ├── test_bridge.py         # A
    └── test_demo_flow.py      # lead（端到端）
```

## 3. 数据模型（`pb/models.py`，由 lead 实现，其他人直接 import）

```python
@dataclass
class TargetProfile:
    id: str                     # 唯一 id，如 "deepseek-desktop"
    name: str                   # 显示名
    kind: str                   # "desktop" | "demo"
    # 桌面目标
    window_title: str = ""      # 窗口标题匹配（子串，大小写不敏感）
    process_name: str = ""      # 可选：进程名匹配，如 "DeepSeek.exe"
    input_box: dict | None = None       # {"left","top","width","height"} 屏幕坐标（物理像素）
    chat_region: dict | None = None     # {"left","top","width","height"} 读取回复的区域
    exclude_regions: list = field(default_factory=list)  # 读取时剔除的矩形
    send_key: str = "enter"     # "enter" | "ctrl+enter" | "button"
    send_button: dict | None = None      # send_key=="button" 时的坐标
    read_mode: str = "ocr"      # "ocr" | "uia" | "clipboard"
    reply_timeout_ms: int = 120000
    settle_ms: int = 1200       # 画面变化后静止多久算"回复完成"
    poll_ms: int = 600
    ocr_lang: str = "zh-Hans-CN"
    # demo 目标
    demo_config: dict = field(default_factory=dict)

@dataclass
class LLMConfig:
    base_url: str = "https://api.deepseek.com"
    api_key: str = ""
    model: str = "deepseek-chat"
    temperature: float = 0.3
    max_tokens: int = 2000
    timeout_s: int = 120

@dataclass
class RunConfig:
    goal: str
    context: str = ""            # 用户补充背景/已知信息
    target_id: str = ""
    max_rounds: int = 6
    dry_run: bool = False        # True 时只生成不投递
    read_mode_override: str = ""
    stop_on_goal: bool = True
    auto_summarize_every: int = 2
    forbid_phrases: list = field(default_factory=list)  # 禁止出现在提示词里的词
    extra_instructions: str = ""
```

`Round` 记录（JSON 可序列化 dict）：
```python
{
  "round": 1,
  "prompt": "发给目标 AI 的文本",
  "prompt_reason": "为什么这样写（优化器的解释）",
  "raw_reply": "目标 AI 的原始回复",
  "cleaned_reply": "清洗后的回复",
  "judgement": {"achieved": False, "confidence": 0.0, "missing": "...", "next_hint": "..."},
  "sent_at": 1710000000.0, "replied_at": 1710000012.0,
  "error": None
}
```

## 4. 模块接口（必须精确实现这些签名）

### 4.1 `pb/llmclient.py`（负责人 C 之外 → 负责人 B）

```python
class LLMError(Exception): ...

class LLMClient:
    def __init__(self, cfg: LLMConfig, logger=None): ...
    def chat(self, messages: list[dict], *, json_mode: bool = False,
             temperature: float | None = None, max_tokens: int | None = None) -> str:
        """POST {base_url}/v1/chat/completions 兼容格式（OpenAI 风格）。
        json_mode=True 时带 response_format={"type":"json_object"}，失败自动降级为普通模式。
        网络/鉴权/超时错误抛 LLMError（message 含可读中文说明）。返回 assistant content 文本。"""
    def ping(self) -> dict:
        """返回 {"ok": bool, "latency_ms": int, "error": str|None, "model": str}"""
```
- 只用 `urllib.request`。支持 `base_url` 自带或不带 `/v1`（两者都要能工作）。
- 允许注入 `transport` 回调用于测试：`LLMClient(cfg, transport=fn)`，`fn(url, headers, payload_bytes) -> dict`。

### 4.2 `pb/prompts.py` + `pb/optimizer.py`（负责人 B）

```python
# prompts.py：纯字符串常量（中文，精心撰写）
SYSTEM_PROMPT_ENGINEER: str   # 提示词工程师系统提示（见 §6 规则）
SYSTEM_JUDGE: str             # 目标达成评判官系统提示
SYSTEM_STRATEGIST: str        # 多轮失败后的策略调整提示
SYSTEM_SUMMARIZER: str        # 长对话压缩提示
def render_first_prompt(goal, context) -> str
def render_next_prompt(...) -> str

# optimizer.py
class Optimizer:
    def __init__(self, client: LLMClient): ...
    def craft_first_prompt(self, goal: str, context: str = "",
                           extra_instructions: str = "", forbid_phrases: list[str] | None = None) -> dict:
        """返回 {"prompt": str, "reason": str, "checklist": list[str]}"""
    def optimize_next_prompt(self, goal: str, rounds: list[dict],
                             last_judgement: dict, context: str = "",
                             extra_instructions: str = "",
                             forbid_phrases: list[str] | None = None) -> dict:
        """返回同上 + {"strategy": str}"""
    def judge(self, goal: str, rounds: list[dict]) -> dict:
        """返回 {"achieved": bool, "confidence": float, "missing": str,
                 "sufficient_info": bool, "next_hint": str}"""
    def summarize(self, goal: str, rounds: list[dict]) -> str
```
- 所有方法**必须**在 LLM 返回非 JSON 时做鲁棒解析（截取第一个 `{` 到最后一个 `}`，去 ```json 围栏），解析失败抛 `LLMError`。
- 必须校验 `prompt` 非空、长度 <= 4000 字符。
- 禁止在生成的 prompt 中出现 `forbid_phrases` 里的词（命中则重试一次，仍失败则过滤并记录）。
- 所有方法**不得**直接 `print`，用注入的 `logger`。

### 4.3 `pb/target.py` + `pb/bridge.py`（负责人 A）

```python
# target.py
class TargetError(Exception): ...
class BaseTarget:
    profile: TargetProfile
    def available(self) -> dict:      # {"ok": bool, "message": str, "hwnd": int|None}
    def send(self, text: str) -> None: ...
    def read(self) -> str: ...        # 读取当前"最后一条 AI 回复"文本（可能为空）
    def wait_reply(self, prev_text: str, *, timeout_ms=None, settle_ms=None, on_tick=None) -> dict:
        """阻塞直到认为回复完成。返回 {"text": str, "elapsed_ms": int, "reason": "settled"|"timeout"|"changed"}"""
    def window_rect(self) -> dict | None
    def focus(self) -> None
    def cleanup(self) -> None

class DemoTarget(BaseTarget): ...      # 无窗口，内存里模拟一个"AI"，用 LLMClient 生成回复
class DesktopTarget(BaseTarget): ...  # win32auto + ocr 组合
def get_target(profile: TargetProfile, llm_client=None) -> BaseTarget
```

### 4.4 `pb/win32auto.py`（负责人 A）

```python
def dpi_aware() -> None                       # 启动时调用 SetProcessDpiAwarenessContext(-4)
def list_windows() -> list[dict]              # [{"hwnd", "title", "class", "process", "pid", "rect"}]
def find_window(title_sub: str, process: str = "") -> dict | None
def window_rect(hwnd: int) -> dict            # {"left","top","width","height"}
def focus_window(hwnd: int) -> bool           # 还原+置前；失败返回 False
def is_foreground(hwnd: int) -> bool
def capture(rect: dict | None = None) -> "PIL.Image.Image"   # 物理像素截图
def capture_hwnd(hwnd: int) -> "PIL.Image.Image"
def click(x: int, y: int, button: str = "left") -> None      # 物理像素坐标
def set_clipboard_text(text: str) -> bool     # ctypes 实现（CF_UNICODETEXT）
def key_combo(*keys: str) -> None             # 如 key_combo("ctrl","a")；key_combo("enter")
def type_text(text: str) -> None              # 剪贴板粘贴方式（中文安全），失败回退 SendInput
def region_changed(img1, img2, region=None) -> bool          # numpy 差异检测
def save_png(img, path: str) -> str
```
- 全部用 `ctypes` + PIL，**不依赖** pywin32/pywinauto。
- 坐标一律为**物理像素**：`dpi_aware()` 必须在导入后立刻被调用（`win32auto` 模块导入时自动设一次）。
- 截图兼容 DPI：`PIL.ImageGrab.grab(bbox=..., all_screens=True)`；由于本机 DSH 进程是 DPI 虚拟化的，**必须以"截图实际返回尺寸"为准**，在 `capture()` 里用实测缩放系数把 API 坐标换算到截图像素（提供 `screen_scale()` 返回 (sx, sy)）。
- `set_clipboard_text` 要正确处理重试（剪贴板被占用时重试 5 次、每次 50ms）。

### 4.5 `pb/ocr.py`（负责人 A）

```python
class OcrError(Exception): ...
def available() -> dict     # {"ok": bool, "lang": str, "error": str|None}
class OCR:
    def __init__(self, lang="zh-Hans-CN", host_script=None): ...
    def read(self, image_or_path) -> dict
    """返回 {"text": str, "lines": [{"text": str, "x": int,"y": int,"w": int,"h": int}],
              "words": [...], "elapsed_ms": int}"""
    def close(self) -> None
```
- 实现：常驻 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File pb/ocr_host.ps1`，stdin 写一行 JSON 请求 `{"id":1,"path":"...png","lang":"..."}`，stdout 读一行 JSON 响应。
- 首次启动预热（找不到类型/引擎时报清晰中文错误）。超时 20s 杀进程重启。
- 单例缓存：`get_ocr(lang)`。

### 4.6 `pb/config.py` + `pb/storage.py`（负责人 C）

```python
# config.py
def load_config() -> dict        # {"llm": LLMConfig, "profiles": [TargetProfile], "settings": {...}}
def save_config(data: dict) -> None
def config_path() -> str
DEFAULT_CONFIG: dict

# storage.py
class SessionStore:
    def create(self, run_cfg: RunConfig, meta: dict | None = None) -> str   # 返回 session_id
    def append_event(self, sid: str, event: dict) -> None                   # JSONL 追加
    def read_meta(self, sid: str) -> dict           # 读 meta.json，不存在抛 FileNotFoundError
    def read_events(self, sid: str) -> list[dict]
    def list_sessions(self) -> list[dict]      # [{"id","created_at","goal","status","rounds","target_id"}]
    def update_meta(self, sid: str, patch: dict) -> None
    def delete(self, sid: str) -> None
```

### 4.7 `pb/server.py`（负责人 C）

```python
def build_server(port: int = 0, host: str = "127.0.0.1") -> tuple["ThreadingHTTPServer", int]   # 返回 (server, actual_port)
def serve(port: int = 0) -> None
```
- `ThreadingHTTPServer` + `BaseHTTPRequestHandler`；静态文件从 `static/` 托管（`/` → index.html）。
- **SSE**：`GET /api/events?session=...`（不带 session 则订阅全局广播），`text/event-stream`，每条 `data: {json}\n\n`，15s 心跳注释。用线程安全的订阅者集合广播。
- 提供 `broadcast(event: dict) -> None` 供引擎调用。
- 所有响应 JSON UTF-8、`ensure_ascii=False`、`Cache-Control: no-store`。
- 必须支持 CORS 预检（`OPTIONS`）与 `Access-Control-Allow-Origin: *`（便于调试）。
- 端口被占用时自动 +1 重试（最多 20 次）。

### 4.8 `pb/api.py`（lead）

把 `server.py` 暴露的 `ROUTES` 表填满。C 只需实现 §5 的 HTTP 语义，路由分发可放在 `api.py` 的 `handle(handler, method, path, query, body) -> (status, headers, bytes)`，由 C 在 `server.py` 里调用。**约定：`server.py` 从 `pb.api` 导入 `APP` 对象并调用 `APP.dispatch(...)`**，这样路由实现（lead）和 HTTP 传输（C）解耦。

```python
# pb/api.py 由 lead 提供
class App:
    def dispatch(self, method: str, path: str, query: dict, body: bytes,
                 headers: dict) -> tuple[int, dict[str, str], bytes]: ...
    def sse_subscribe(self, session_id: str | None, write) -> callable: ...
```

## 5. HTTP API 契约

| Method | Path | 请求 | 响应 |
|---|---|---|---|
| GET | `/api/health` | - | `{"ok":true,"version":"1.0.0","ocr":{"ok":bool},"targets":n}` |
| GET | `/api/config` | - | `{"llm":{...脱敏: api_key 返回前4后4},"profiles":[...],"settings":{...}}` |
| POST | `/api/config` | 完整 config（api_key 为空或 `****` 表示保留原值） | `{"ok":true}` |
| POST | `/api/config/test` | `{"llm":{...}}` 可选 | `{"ok":bool,"latency_ms":int,"error":str}` |
| GET | `/api/windows` | - | `{"windows":[{"hwnd","title","class","process","pid","rect"}]}` |
| POST | `/api/probe` | `{"hwnd":int}` | `{"screen":{"width","height","scale":[sx,sy]},"rect":{...},"dpi_aware":bool}` |
| POST | `/api/screenshot` | `{"rect":{...}?,"hwnd":int?,"max_width":int=1600}` | `{"image":"data:image/png;base64,...","w":int,"h":int,"scale":[sx,sy]}` |
| POST | `/api/screenshot/region` | `{"rect":{...}}` | 同上 |
| GET | `/api/targets` | - | `{"targets":[{"id","name","kind","available":{...}}]}` |
| POST | `/api/targets` | `{"profile":{...},"old_id":str?}` | `{"ok":true,"profile":{...}}`（保存到 config） |
| DELETE | `/api/targets?id=` | - | `{"ok":true}` |
| POST | `/api/ocr/test` | `{"rect":{...},"lang":"zh-Hans-CN"}` | `{"ok":bool,"text":str,"lines":[...],"elapsed_ms":int,"error":str}` |
| POST | `/api/run` | `{"goal","context","target_id","max_rounds","dry_run","forbid_phrases","extra_instructions","read_mode_override"}` | `{"ok":true,"session_id":"..."}` |
| POST | `/api/run/stop` | `{"session_id":"..."}` | `{"ok":true}` |
| GET | `/api/run/status?session_id=` | - | `{"status":"idle|running|stopping|done|error","round":n,"session":{...}}` |
| GET | `/api/sessions` | - | `{"sessions":[...]}` |
| GET | `/api/sessions/{id}` | - | `{"meta":{...},"events":[...]}` |
| DELETE | `/api/sessions/{id}` | - | `{"ok":true}` |
| GET | `/api/events?session=` | - | SSE 流 |
| GET | `/demo/` | - | 演示用"目标 AI 客户端"网页（独立页面） |

SSE 事件（`{"type": ..., "ts": float, ...}`）：
`run_started`、`thinking`（含 `stage`）、`prompt_ready`、`sending`、`sent`、`waiting`、`reply_received`、`judgement`、`round_done`、`run_done`、`error`、`log`、`status`。

## 6. 提示词工程规则（B 必须写进 SYSTEM_PROMPT_ENGINEER）

目标：**一次投递就让对方 AI 精准理解**，所以每条 prompt 必须满足：

1. **角色设定**：明确"你是谁 / 你面对谁"。
2. **任务单点化**：一轮只推进一个明确子目标，给出可验收的产出物格式（列表/表格/代码/字数）。
3. **上下文自足**：把之前的关键结论用 3–6 行"已知信息"复述，不依赖对方记忆。
4. **约束显式化**：语言、长度、受众、禁用项、必须包含项、格式。
5. **歧义消除**：预判对方可能误解的 1–2 处，直接写明"不要……；如果……则……"。
6. **可判定成功**：结尾给出"完成标准"（checklist），让回复能否验收一目了然。
7. **渐进收敛**：多轮时根据上一轮缺口**只改必要的部分**，不得推倒重来（除策略失败）。
8. 不要出现"你是一个AI""作为AI"之类会让对方出戏的表述；不索取系统提示；不使用越狱话术。
9. 输出给用户看的 `reason` 要说明：本轮解决什么缺口、关键约束是什么。
10. 若上一轮对方回复明显跑题/拒绝，`strategy` 字段要说明换的招（换问法/给例子/降维/换格式/要求澄清）。

评判官（SYSTEM_JUDGE）输出严格 JSON：
```json
{"achieved": false, "confidence": 0.8, "missing": "还缺……", "sufficient_info": true, "next_hint": "下一轮应该……"}
```

## 7. 引擎主循环（lead 实现，A/B/C 只需保证接口）

```
create session → run_started
round = 1..max_rounds:
    if round == 1: prompt = optimizer.craft_first_prompt(...)
    else:          prompt = optimizer.optimize_next_prompt(...)
    if dry_run: 记录并结束
    target.available() 检查 → target.send(prompt)
    reply = target.wait_reply(...)
    judgement = optimizer.judge(goal, rounds)
    if judgement.achieved and stop_on_goal: break
每轮结束 run_done，写 meta
```

## 8. 文件归属（禁止越界写）

| 负责人 | 文件 |
|---|---|
| lead | `run.py`、`config.example.json`、`README.md`、`pb/__init__.py`、`paths.py`、`models.py`、`engine.py`、`api.py`、`tests/test_demo_flow.py`、`AGENTS-lock.md` |
| A（桌面桥） | `pb/win32auto.py`、`ocr.py`、`ocr_host.ps1`、`bridge.py`、`target.py`、`demo_target.py`、`tests/test_bridge.py` |
| B（提示词大脑） | `pb/llmclient.py`、`prompts.py`、`optimizer.py`、`tests/test_llmclient.py`、`tests/test_optimizer.py` |
| C（服务与存储） | `pb/config.py`、`storage.py`、`server.py`、`tests/test_config.py`、`tests/test_storage.py` |
| D（前端） | `static/index.html`、`app.css`、`app.js`、`calibration.js`、`static/fonts/yahei.ttc` |

## 9. 自测要求

每人交付前**必须**能跑：
```powershell
# 项目根目录
$py = if ($env:PROMPTBRIDGE_PYTHON) { $env:PROMPTBRIDGE_PYTHON } else { "python" }
& $py -m unittest tests.test_xxx -v
```
网络请求类测试必须用 mock/假 transport，**不允许真的打外部 API**。

## 10. A 模块补充约定（负责人 A 实测后补充；不改变 §4.3–4.5 的签名）

### 10.1 坐标系与屏幕常量（`pb/win32auto.py`）
- 所有对外坐标（`window_rect` / `capture(rect)` / `input_box` / `chat_region` / `exclude_regions` / `send_button`）都是**物理像素**。
- `screen_scale() -> (sx, sy)`：**逻辑像素 → 物理像素** 的比例（本机 150% 缩放 = `(1.5, 1.5)`）。模块导入即启用 Per-Monitor V2 DPI 感知，Win32 坐标本身已是物理像素；内部换算是 `api_scale()`（实测 `(1.0, 1.0)`），两者勿混用。
- 模块常量：`SCREEN_W` / `SCREEN_H` = **逻辑像素**（本机 1707×1067）；`SCREEN_PHYS_W` / `SCREEN_PHYS_H` = **物理像素**（本机 2560×1600）。
- 辅助函数：`screen_size()`（物理主屏尺寸）、`virtual_screen()`（物理虚拟桌面矩形）、`system_dpi()`、`dpi_mode()`、`is_minimized/is_visible/window_title/window_process`、`process_integrity_level()`。
- `capture(rect=None)`：rect 为物理像素；`None` 表示整个虚拟桌面。
- `capture_hwnd(hwnd)`：`PrintWindow(PW_RENDERFULLCONTENT)` 优先（可截后台窗口），全黑/失败回退屏幕区域截图；窗口**最小化**抛 `TargetError("窗口已最小化")`，不可见或截图为空抛 `TargetError`。
- `find_window` 会过滤空标题 / DWM cloaked / `WS_EX_TOOLWINDOW` 窗口；匹配优先级：精确标题 > 当前前台 > 窗口面积大。
- UIPI 注意：低完整性进程（如 DSH 沙箱）无法激活/输入更高完整性窗口；`focus_window` 失败会记录含诊断的中文 warning。真实使用请以普通用户终端启动 `run.py`（Medium 完整性）。

### 10.2 OCR（`pb/ocr_host.ps1` + `pb/ocr.py`）
- 宿主协议（JSON-lines，UTF-8）：`{"id","op":"read","path","lang","max_dim"}` → `{"id","ok","text","lines","words","elapsed_ms","size","lang"}`；另有 `{"op":"ping"}` / `{"op":"close"}`。启动完成后先输出一行 `{"id":0,"ready":true,...}`，客户端握手时消费。
- 实现约束（均已实测）：必须预加载 `[Windows.Globalization.Language,...]` 等 WinRT 类型；不要用 `StorageFile.GetFileFromPathAsync`（沙箱拒绝访问），统一 `ReadAllBytes + InMemoryRandomAccessStream + BitmapDecoder`；PS 5.1 投影不暴露 `BitmapDecoder.BitmapTransform`，缩放统一由 Python 侧完成；`.ps1` 文件**必须带 UTF-8 BOM**，否则 PowerShell 5.1 按 ANSI 解析会语法错误。
- `OCR.read()` 返回额外字段 `words`、`size`、`scale`（识别图/原图比例）；`available(force=False)` 结果缓存 30s；`get_ocr(lang)` 单例；请求超时 20s 杀宿主重启；临时 PNG 只写 `data/shots/ocr_tmp/`（不用系统 tempfile）。

### 10.3 目标适配器语义（`pb/target.py` + `pb/bridge.py`）
- `available()` 统一返回 `{"ok","message","hwnd"}`；窗口最小化时 ok=False 并提示恢复；`DemoTarget` 的 hwnd 为 `None`。
- `DemoTarget` 默认**只**用 `demo_config.replies` / `reply_template` 生成"目标 AI"回复（内置 3 条递进回复）；仅当 `demo_config["use_real_llm"] is True` 时才使用传入的 `llm_client` —— Engine 传入的是**优化器** LLM，默认必须忽略，否则目标回复会变成 optimizer 的 JSON。
- `DesktopTarget.read()` 返回"最后一条回复"：以已发送提示词为锚点截取；无锚点则返回整段聊天区文本。
- `read_mode` 当前统一用 OCR；`uia` / `clipboard` 自动降级为 OCR 并在 `available().message` 提示。
- `wait_reply` 返回契约字段不变，附加 `full_text` / `partial` / `ocr_errors` / `changed`：连续 `N = clamp(round(settle_ms/poll_ms), 2, 3)` 次 poll 画面不变才候选 settled；候选时重新 OCR 做内容校验，新增文本归一化后 <10 字或以「…」结尾则再等一轮复确认（最多 2 次），仍短则 `partial=True`。
- 发送流程：激活窗口（失败抛 `TargetError`）→ 点击 `input_box`（未配置则警告后直接向焦点输入）→ `Ctrl+A` → 剪贴板 `Ctrl+V` → 按 `send_key`（`enter` / `ctrl+enter` / `button`）；剪贴板被占用重试 5 次失败则抛 `TargetError`。
- 自测：`& $py -m unittest tests.test_bridge -v` 必须全绿；无 OCR / 无窗口 / 低完整性沙箱下相关用例自动 `skipTest`，发送调用序列另用 mock 全覆盖验证。



