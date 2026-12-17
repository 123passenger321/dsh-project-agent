"""PromptBridge 启动入口。

用法：
    python run.py                  # 默认读取 settings.port（8765），自动顺延
    python run.py --port 9000
    python run.py --demo           # 用内置演示目标跑一次端到端自检（需要配置 API Key）
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
import webbrowser

# Windows 控制台默认 GBK，遇到 emoji/特殊符号会 UnicodeEncodeError，这里统一转 UTF-8
try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from pb import paths  # noqa: E402


def _print_banner(port: int) -> None:
    url = f"http://127.0.0.1:{port}/"
    line = "=" * 62
    print(line)
    print("  PromptBridge  ·  Windows 桌面 AI 自动多轮对话桥")
    print(line)
    print(f"  控制台地址 : {url}")
    print(f"  配置文件   : {paths.rel(paths.CONFIG_FILE)}")
    print(f"  会话记录   : {paths.rel(paths.SESSIONS_DIR)}")
    print("  停止服务   : Ctrl + C")
    print(line)
    sys.stdout.flush()


def _install_mock_override(config_module, override: dict) -> None:
    """把 LLM 配置在内存里替换成内置 mock（不写盘，退出即失效）。"""
    original = config_module.load_config

    def patched():
        cfg = original()
        try:
            llm = cfg.get("llm")
            if hasattr(llm, "to_dict"):
                llm = llm.to_dict()
            llm = dict(llm or {})
            llm.update(override)
            from pb.models import LLMConfig as _LLMConfig
            cfg["llm"] = _LLMConfig.from_dict(llm)
        except Exception:
            pass
        return cfg

    config_module.load_config = patched


def main() -> int:
    ap = argparse.ArgumentParser(description="PromptBridge 本地控制台")
    ap.add_argument("--port", type=int, default=0, help="监听端口，默认读取配置或 8765")
    ap.add_argument("--host", default="", help="监听地址，默认 127.0.0.1")
    ap.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    ap.add_argument("--demo", action="store_true", help="仅做环境自检后退出")
    ap.add_argument("--mock", action="store_true",
                    help="启动内置 Mock LLM，可在没有 API Key 的情况下完整试用")
    args = ap.parse_args()

    paths.ensure_dirs()

    mock_srv = None
    if args.mock:
        from pb.mock_llm import MockLLMServer
        try:
            mock_srv = MockLLMServer().start()
            print(f"  [mock] 内置 Mock LLM 已启动：{mock_srv.base_url}")
        except OSError as exc:
            print(f"  [mock] 启动失败（端口被占用？）：{exc}")
            mock_srv = None

    from pb import config
    cfg = config.load_config()
    settings = cfg.get("settings") or {}
    port = args.port or int(settings.get("port") or 8765)
    host = args.host or settings.get("host") or "127.0.0.1"

    if mock_srv is not None:
        # 仅内存覆盖，不写盘：退出后你的真实配置不变
        _install_mock_override(config, {
            "base_url": mock_srv.base_url,
            "api_key": "sk-mock-builtin",
            "model": "mock-model",
        })

    if args.demo:
        return _selfcheck(cfg)

    from pb.server import serve, build_server

    try:
        httpd, actual_port = build_server(port=port, host=host)
    except TypeError:
        # 兼容 C 可能只实现了 build_server(port=...)
        from pb.server import build_server as b2
        httpd, actual_port = b2(port)
        host = "127.0.0.1"

    _print_banner(actual_port)
    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(f"http://127.0.0.1:{actual_port}/")).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n正在退出…")
    finally:
        try:
            httpd.shutdown()
        except Exception:
            pass
        try:
            httpd.server_close()
        except Exception:
            pass
    return 0


def _selfcheck(cfg: dict) -> int:
    """--demo：不启动服务，逐项检查环境并打印结论。"""
    print("== PromptBridge 环境自检 ==")
    ok = True

    def row(name: str, passed: bool, detail: str = "") -> None:
        nonlocal ok
        ok = ok and passed
        print(f"  [{'OK' if passed else '!!'}] {name:<22} {detail}")

    import sys as _sys
    row("Python", _sys.version_info >= (3, 10), _sys.version.split()[0])
    try:
        import PIL  # noqa: F401
        row("Pillow", True, PIL.__version__)
    except Exception as exc:
        row("Pillow", False, str(exc))
    try:
        import numpy  # noqa: F401
        row("numpy", True, numpy.__version__)
    except Exception as exc:
        row("numpy", False, str(exc))
    try:
        from pb.win32auto import list_windows, screen_scale
        wins = list_windows()
        row("Win32 窗口枚举", len(wins) > 0, f"{len(wins)} 个可见窗口，缩放 {screen_scale()}")
    except Exception as exc:
        row("Win32 窗口枚举", False, f"{type(exc).__name__}: {exc}")
    try:
        from pb.ocr import available
        a = available()
        row("Windows OCR", bool(a.get("ok")), a.get("message") or a.get("error") or "")
    except Exception as exc:
        row("Windows OCR", False, f"{type(exc).__name__}: {exc}")

    llm = cfg.get("llm") or {}
    # config.load_config() 可能返回 LLMConfig 对象，也可能是 dict
    if hasattr(llm, "to_dict"):
        llm = llm.to_dict()
    has_key = bool((llm or {}).get("api_key"))
    row("LLM API Key", has_key, "已配置" if has_key else "未配置（在网页「设置」里填写）")

    print("\n结论：" + ("环境就绪，可以启动。运行 python run.py" if ok else "存在未就绪项，请按上面提示处理。"))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
