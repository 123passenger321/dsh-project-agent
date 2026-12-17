"""配置读写（服务与存储模块 C）。

* 配置文件：`paths.CONFIG_FILE`（默认 `data/config.json`）。
* 首次运行：优先从 `config.example.json` 拷贝；示例缺失时用内置 `DEFAULT_CONFIG` 生成。
* `load_config()` 返回**结构化**配置：`{"llm": LLMConfig, "profiles": [TargetProfile], "settings": {...}}`
  （契约 §4.6；未知的顶层键原样保留，避免丢数据）。
* `save_config()` 接受 llm 为 LLMConfig 或 dict、profiles 为 TargetProfile 或 dict；
  当 `api_key` 为空 / `"****"` / 含 `****` 的脱敏值时保留磁盘上的原值。
* 所有写操作都是原子的（临时文件 + os.replace）。
"""
from __future__ import annotations

import copy
import json
import os
import time
from typing import Any, Optional

from . import paths
from .models import LLMConfig, TargetProfile
from .storage import atomic_write_json

# 模块级路径常量：测试可 monkeypatch pb.config.CONFIG_FILE / CONFIG_EXAMPLE
CONFIG_FILE = paths.CONFIG_FILE
CONFIG_EXAMPLE = paths.CONFIG_EXAMPLE

# 缺省目标 profile（等于内置回退；示例文件存在时以示例文件为准）
_DEMO_PROFILE = TargetProfile(
    id="demo-ai",
    name="内置演示目标（无需任何软件）",
    kind="demo",
    demo_config={
        "persona": "一位严谨、话不多但会认真回答的技术顾问",
        "latency_ms": 1200,
    },
).to_dict()

_DESKTOP_PROFILE = TargetProfile(
    id="deepseek-desktop",
    name="DeepSeek 桌面版",
    kind="desktop",
    window_title="DeepSeek",
    process_name="DeepSeek.exe",
    input_box=None,
    chat_region=None,
    exclude_regions=[],
    send_key="enter",
    send_button=None,
    read_mode="ocr",
    reply_timeout_ms=180000,
    settle_ms=1500,
    poll_ms=700,
    ocr_lang="zh-Hans-CN",
    focus_wait_ms=400,
    stabilize_before_send=True,
).to_dict()

# 内置缺省配置（config.example.json 缺失时的兜底）
DEFAULT_CONFIG: dict = {
    "llm": LLMConfig().to_dict(),
    "profiles": [_DEMO_PROFILE, _DESKTOP_PROFILE],
    "settings": {
        "port": 8765,
        "default_max_rounds": 6,
        "host": "127.0.0.1",
    },
}

_MISSING = object()


# ---------------------------------------------------------------- 内部工具
def _ensure_parent(path: str) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    if directory:
        os.makedirs(directory, exist_ok=True)


def _read_raw(path: str) -> Optional[dict]:
    """读取 JSON 文件；不存在/非法 JSON/非对象均返回 None。"""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _coerce_int(value: Any, default: int, lo: int, hi: int) -> int:
    try:
        num = int(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, num))


def _normalize_settings(raw: Any) -> dict:
    defaults = copy.deepcopy(DEFAULT_CONFIG["settings"])
    settings = dict(defaults)
    if isinstance(raw, dict):
        settings.update(raw)
    settings["port"] = _coerce_int(settings.get("port"), 8765, 1, 65535)
    settings["default_max_rounds"] = _coerce_int(
        settings.get("default_max_rounds"), 6, 1, 30
    )
    host = settings.get("host")
    settings["host"] = str(host).strip() if isinstance(host, str) and host.strip() else "127.0.0.1"
    return settings


def _normalize_profiles(raw: Any) -> list[TargetProfile]:
    """profiles 缺失 → 默认两个；显式空列表 → 尊重用户（返回空）。"""
    if raw is _MISSING or not isinstance(raw, list):
        return [TargetProfile.from_dict(p) for p in copy.deepcopy(DEFAULT_CONFIG["profiles"])]
    profiles: list[TargetProfile] = []
    for item in raw:
        if isinstance(item, TargetProfile):
            profiles.append(item)
        elif isinstance(item, dict):
            profiles.append(TargetProfile.from_dict(item))
    return profiles


def _normalize(raw: Optional[dict]) -> dict:
    """把磁盘/接口传入的原始 dict 规范化为结构化配置。"""
    raw = dict(raw or {})
    llm_raw = raw.get("llm")
    if isinstance(llm_raw, LLMConfig):
        llm = llm_raw
    elif isinstance(llm_raw, dict):
        llm = LLMConfig.from_dict(llm_raw)
    else:
        llm = LLMConfig()
    profiles = _normalize_profiles(raw.get("profiles", _MISSING))
    settings = _normalize_settings(raw.get("settings"))

    out: dict = {
        key: value
        for key, value in raw.items()
        if key not in ("llm", "profiles", "settings")
    }
    out["llm"] = llm
    out["profiles"] = profiles
    out["settings"] = settings
    return out


def _to_plain(cfg: dict) -> dict:
    """结构化配置 → 可 JSON 序列化的普通 dict。"""
    normalized = _normalize(cfg)
    out: dict = {
        key: value
        for key, value in normalized.items()
        if key not in ("llm", "profiles", "settings")
    }
    out["llm"] = normalized["llm"].to_dict()
    out["profiles"] = [
        p.to_dict() if isinstance(p, TargetProfile) else dict(p)
        for p in normalized["profiles"]
    ]
    out["settings"] = dict(normalized["settings"])
    return out


def _quarantine(path: str) -> None:
    """把损坏的配置文件改名备份，避免反复报错。"""
    try:
        os.replace(path, f"{path}.corrupt-{int(time.time())}")
    except OSError:
        pass


def _bootstrap() -> dict:
    """首次运行：用 config.example.json 或 DEFAULT_CONFIG 生成配置文件。"""
    raw = _read_raw(CONFIG_EXAMPLE)
    if raw is None:
        raw = copy.deepcopy(DEFAULT_CONFIG)
    cfg = _normalize(raw)
    try:
        atomic_write_json(CONFIG_FILE, _to_plain(cfg))
    except OSError:
        # 配置目录不可写时仍允许内存内运行（只读环境）
        pass
    return cfg


# ---------------------------------------------------------------- 对外接口
def config_path() -> str:
    """当前配置文件路径。"""
    return CONFIG_FILE


def default_config() -> dict:
    """返回 DEFAULT_CONFIG 的深拷贝（防止调用方改到全局常量）。"""
    return copy.deepcopy(DEFAULT_CONFIG)


def load_config() -> dict:
    """加载配置：`{"llm": LLMConfig, "profiles": [TargetProfile], "settings": {...}}`。"""
    _ensure_parent(CONFIG_FILE)
    if not os.path.isfile(CONFIG_FILE):
        return _bootstrap()

    raw = _read_raw(CONFIG_FILE)
    if raw is None:
        # 文件损坏：备份后重建
        _quarantine(CONFIG_FILE)
        return _bootstrap()
    return _normalize(raw)


def load_config_plain() -> dict:
    """`load_config()` 的纯 JSON 版本（llm/profiles 都是普通 dict），便于 api.py 直接透传。"""
    return _to_plain(load_config())


def save_config(data: dict) -> None:
    """原子保存配置（api_key 为空/掩码时保留磁盘原值）。"""
    if not isinstance(data, dict):
        raise TypeError("save_config() 需要 dict")
    _ensure_parent(CONFIG_FILE)

    existing = _read_raw(CONFIG_FILE) or {}
    old_key = ""
    old_llm = existing.get("llm")
    if isinstance(old_llm, dict):
        old_key = str(old_llm.get("api_key") or "")

    # 只覆盖调用方显式给出的段落，其余保持磁盘现状
    merged = dict(existing)
    for key in ("llm", "profiles", "settings"):
        if key in data:
            merged[key] = data[key]
    for key, value in data.items():
        if key not in ("llm", "profiles", "settings"):
            merged[key] = value

    normalized = _normalize(merged)
    plain = _to_plain(normalized)

    new_key = str(plain["llm"].get("api_key") or "")
    if old_key and (not new_key or "****" in new_key):
        plain["llm"]["api_key"] = old_key

    atomic_write_json(CONFIG_FILE, plain)
