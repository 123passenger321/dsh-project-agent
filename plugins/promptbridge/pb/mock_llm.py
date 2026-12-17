"""内置 Mock LLM（OpenAI 兼容）——用于「没有 API Key 也能先体验完整流程」。

用法：
    python run.py --mock          # 主服务启动时同时拉起 mock LLM 并自动配置

行为：
    * 实现 POST /v1/chat/completions（也兼容 /chat/completions）；
    * 依据 system 提示判断当前角色（提示词工程师 / 评判官 / 摘要），返回结构化 JSON；
    * 评判官前 2 轮判「未达成」，第 3 轮判「达成」，用来演示多轮递进。
"""
from __future__ import annotations

import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_PORT = 8766

_state = {"judge_calls": 0}
_lock = threading.Lock()


def _classify(system_text: str) -> str:
    s = system_text or ""
    low = s.lower()
    if "评判" in s or "judge" in low:
        return "judge"
    if "策略" in s or "strategist" in low:
        return "strategist"
    if "摘要" in s or "summar" in low:
        return "summarize"
    return "engineer"


def _judge_reply() -> str:
    with _lock:
        _state["judge_calls"] += 1
        n = _state["judge_calls"]
    if n >= 3:
        return json.dumps({"achieved": True, "confidence": 0.92, "missing": "",
                           "sufficient_info": True, "next_hint": ""}, ensure_ascii=False)
    miss = ["还缺预算范围", "还缺时间线", "还缺风险清单"][min(n - 1, 2)]
    return json.dumps({
        "achieved": False, "confidence": 0.7, "missing": miss,
        "sufficient_info": True,
        "next_hint": "下一轮要求对方补齐预算、时间线与风险清单，格式为 Markdown 表格。",
    }, ensure_ascii=False)


def _engineer_reply(user_text: str) -> str:
    m = re.search(r"目标[：:]\s*(.{0,80})", user_text or "")
    goal = (m.group(1).strip() if m else "完成任务").replace("\n", " ")
    with _lock:
        n = _state["judge_calls"] + 1
    return json.dumps({
        "prompt": (
            "【角色】你是一位资深落地顾问。\n"
            f"【任务】围绕「{goal}」，本回合只做一件事：给出可执行的方案骨架（第 {n} 版）。\n"
            "【已知信息】上一轮已给出步骤清单；本轮需要补齐预算、时间线与风险。\n"
            "【要求】用 Markdown 表格输出；预算给出具体金额区间；时间线精确到周；"
            "风险列 3 条并给缓解措施；总字数不超过 800。\n"
            "【避免误解】不要给泛泛的原则，不要要求我补充信息，直接按合理假设填写。\n"
            "【完成标准】表格三列齐全，预算/时间/风险均有具体值。"
        ),
        "reason": f"第 {n} 轮：把上一轮缺的预算、时间线、风险合并成一个可验收的表格任务。",
        "checklist": ["有预算区间", "有时间线", "有 3 条风险"],
        "strategy": "refine",
    }, ensure_ascii=False)
    return "{}"


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 静音
        pass

    def _send(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.rstrip("/") in ("/health", "", "/v1/models"):
            return self._send(200, {"ok": True, "mock": True})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            payload = json.loads((self.rfile.read(n) if n else b"{}").decode("utf-8") or "{}")
        except Exception:
            payload = {}
        system_text, user_text = "", ""
        for m in payload.get("messages") or []:
            if m.get("role") == "system" and not system_text:
                system_text = m.get("content") or ""
            if m.get("role") == "user":
                user_text = m.get("content") or ""
        kind = _classify(system_text)
        if kind == "judge":
            content = _judge_reply()
        elif kind == "summarize":
            content = "前几轮已确认要点：步骤清单、预算 2 万、时间线 4 周。"
        else:
            content = _engineer_reply(user_text)
        time.sleep(0.05)
        return self._send(200, {
            "id": "chatcmpl-mock",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": payload.get("model") or "mock-model",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": content},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 200, "total_tokens": 300},
        })


class MockLLMServer:
    """线程内运行的 mock LLM 服务。"""

    def __init__(self, port: int = DEFAULT_PORT):
        self.port = port
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> "MockLLMServer":
        self._httpd = ThreadingHTTPServer(("127.0.0.1", self.port), _Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever,
                                        name="pb-mock-llm", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._httpd is not None:
            try:
                self._httpd.shutdown()
                self._httpd.server_close()
            except Exception:
                pass


def main() -> int:  # pragma: no cover - 独立运行入口
    import argparse
    ap = argparse.ArgumentParser(description="PromptBridge 内置 Mock LLM")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    a = ap.parse_args()
    srv = MockLLMServer(a.port).start()
    print(f"Mock LLM 已启动：{srv.base_url}", flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        srv.stop()
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
