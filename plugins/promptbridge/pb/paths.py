"""PromptBridge —— 路径常量（唯一来源）。"""
from __future__ import annotations

import os

PKG_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(PKG_DIR)
STATIC_DIR = os.path.join(ROOT, "static")
DATA_DIR = os.path.join(ROOT, "data")
SESSIONS_DIR = os.path.join(DATA_DIR, "sessions")
SHOTS_DIR = os.path.join(DATA_DIR, "shots")
CONFIG_FILE = os.path.join(DATA_DIR, "config.json")
CONFIG_EXAMPLE = os.path.join(ROOT, "config.example.json")
VERSION = "1.0.0"


def ensure_dirs() -> None:
    for d in (DATA_DIR, SESSIONS_DIR, SHOTS_DIR):
        os.makedirs(d, exist_ok=True)


def rel(path: str) -> str:
    """转成相对项目根目录的短路径，便于日志展示。"""
    try:
        return os.path.relpath(path, ROOT)
    except ValueError:
        return path
