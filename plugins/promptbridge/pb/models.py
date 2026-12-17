"""PromptBridge 数据模型。所有模块共享，改动必须同步 CONTRIBUTING-CONTRACT.md。"""
from __future__ import annotations

import json
import time
import uuid
from dataclasses import asdict, dataclass, field
from typing import Any, Optional


# ---------------------------------------------------------------- 目标配置
@dataclass
class TargetProfile:
    """一个可以对话的目标（桌面软件 / 演示目标）。"""

    id: str = "deepseek-desktop"
    name: str = "DeepSeek 桌面版"
    kind: str = "desktop"  # desktop | demo

    # --- 桌面目标 ---
    window_title: str = ""
    process_name: str = ""
    input_box: Optional[dict] = None
    # 备用输入框：桌面 AI 的「新建任务 / 欢迎页」和「会话页」输入框位置不同，
    # 主 input_box 粘贴失败时切到这里再试一次。
    alt_input_box: Optional[dict] = None
    chat_region: Optional[dict] = None
    exclude_regions: list = field(default_factory=list)
    send_key: str = "enter"
    send_button: Optional[dict] = None
    read_mode: str = "ocr"
    reply_timeout_ms: int = 180000
    settle_ms: int = 1500
    poll_ms: int = 700
    ocr_lang: str = "zh-Hans-CN"
    focus_wait_ms: int = 400
    stabilize_before_send: bool = True
    # 发送前等待目标空闲：桌面 AI 处理上条消息时新消息会排队，此时发送只能读到排队提示
    wait_idle_ms: int = 0
    # 每次提问前开一个新对话/新任务：省上下文，也避开上一条卡在「思考中」导致的排队
    new_conversation_each_ask: bool = False
    new_chat_button: Optional[dict] = None
    new_chat_wait_ms: int = 1500
    # 动态定位：每次发送前按当前截图找「发送/停止」按钮，不依赖固定坐标（Electron 布局会变）
    dynamic_layout: bool = True
    # 发送前要先按的组合键：例如 VS Code 的 Kimi Code 用 ctrl+shift+k 聚焦输入框
    pre_keys: list = field(default_factory=list)

    # 输入框占位文案：发送前按截图里的占位文字锚定输入框位置（空 = 用内置默认列表）
    input_placeholders: list = field(default_factory=list)

    # --- 演示目标 ---
    demo_config: dict = field(default_factory=dict)

    @staticmethod
    def from_dict(d: dict) -> "TargetProfile":
        d = dict(d or {})
        known = {f for f in TargetProfile.__dataclass_fields__}  # type: ignore[attr-defined]
        return TargetProfile(**{k: v for k, v in d.items() if k in known})

    def to_dict(self) -> dict:
        return asdict(self)

    def display(self) -> str:
        return f"{self.name}（{self.id}）"


@dataclass
class LLMConfig:
    base_url: str = "https://api.deepseek.com"
    api_key: str = ""
    model: str = "deepseek-chat"
    temperature: float = 0.3
    max_tokens: int = 2000
    timeout_s: int = 120

    @staticmethod
    def from_dict(d: dict) -> "LLMConfig":
        d = dict(d or {})
        known = {f for f in LLMConfig.__dataclass_fields__}  # type: ignore[attr-defined]
        clean = {k: v for k, v in d.items() if k in known and v is not None}
        if "temperature" in clean:
            clean["temperature"] = float(clean["temperature"])
        if "max_tokens" in clean:
            clean["max_tokens"] = int(clean["max_tokens"])
        if "timeout_s" in clean:
            clean["timeout_s"] = int(clean["timeout_s"])
        return LLMConfig(**clean)

    def to_dict(self) -> dict:
        return asdict(self)

    def masked(self) -> dict:
        d = self.to_dict()
        key = d.get("api_key") or ""
        if key:
            d["api_key"] = (key[:4] + "****" + key[-4:]) if len(key) > 12 else "****"
        d["has_key"] = bool(key)
        return d


@dataclass
class RunConfig:
    goal: str = ""
    context: str = ""
    target_id: str = ""
    max_rounds: int = 6
    dry_run: bool = False
    read_mode_override: str = ""
    stop_on_goal: bool = True
    auto_summarize_every: int = 2
    forbid_phrases: list = field(default_factory=list)
    extra_instructions: str = ""

    @staticmethod
    def from_dict(d: dict) -> "RunConfig":
        d = dict(d or {})
        known = {f for f in RunConfig.__dataclass_fields__}  # type: ignore[attr-defined]
        clean = {k: v for k, v in d.items() if k in known and v is not None}
        clean["max_rounds"] = max(1, min(30, int(clean.get("max_rounds", 6) or 6)))
        clean["dry_run"] = bool(clean.get("dry_run", False))
        clean["stop_on_goal"] = bool(clean.get("stop_on_goal", True))
        fp = clean.get("forbid_phrases") or []
        if isinstance(fp, str):
            fp = [x.strip() for x in fp.replace("，", ",").split(",") if x.strip()]
        clean["forbid_phrases"] = [str(x) for x in fp]
        return RunConfig(**clean)

    def to_dict(self) -> dict:
        return asdict(self)


# ---------------------------------------------------------------- 会话 / 轮次
def now() -> float:
    return round(time.time(), 3)


def new_id(prefix: str = "s") -> str:
    return f"{prefix}{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:4]}"


def new_round(round_no: int, prompt: str = "", prompt_reason: str = "") -> dict:
    return {
        "round": round_no,
        "prompt": prompt,
        "prompt_reason": prompt_reason,
        "raw_reply": "",
        "cleaned_reply": "",
        "judgement": None,
        "sent_at": None,
        "replied_at": None,
        "error": None,
        "meta": {},
    }


def dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def event(kind: str, session_id: str = "", **payload: Any) -> dict:
    ev = {"type": kind, "ts": now(), "session_id": session_id}
    ev.update(payload)
    return ev
