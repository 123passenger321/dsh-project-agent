"""会话存储（服务与存储模块 C）。

每个会话在 `paths.SESSIONS_DIR` 下对应两个文件：

    <sid>.jsonl       第一行是会话 meta 快照，之后每行一个 JSON 事件（append-only）
    <sid>.meta.json   可覆盖更新的 meta（原子写：临时文件 + os.replace）

设计要点：
* `meta.json` 是「最新」meta 的权威来源；jsonl 首行是创建时的快照，仅在 meta.json
  丢失/损坏时用于兜底。
* `append_event` 会自动把事件里的状态（run_started / run_done / status / round_done）
  同步进 meta，这样 `/api/sessions` 不读大文件也能拿到 status / rounds。
* 所有写操作走模块级可重入锁，保证多线程（引擎线程 + HTTP 线程）并发安全。
* 路径在**调用时**从模块级 `SESSIONS_DIR` 读取，测试可直接 monkeypatch。
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from typing import Any, Optional

from . import paths
from .models import RunConfig, dumps, new_id, now

# 模块级常量：测试可 monkeypatch 本模块的 SESSIONS_DIR
SESSIONS_DIR = paths.SESSIONS_DIR

# 单会话文件名后缀
JSONL_SUFFIX = ".jsonl"
META_SUFFIX = ".meta.json"

# 写锁：同一进程内所有 SessionStore 实例共享（它们可能指向同一个目录）
_LOCK = threading.RLock()

# session_id 只允许安全字符，避免路径穿越（/api/sessions/{id} 会直接传进来）
_SID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")


# ---------------------------------------------------------------- 通用原子写
def atomic_write_text(path: str, text: str) -> None:
    """原子写文本：同目录唯一临时文件 → write/flush/fsync → os.replace。"""
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    tmp = None
    for _ in range(8):
        candidate = os.path.join(
            directory,
            f".{os.path.basename(path)}.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}",
        )
        try:
            fd = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        except FileExistsError:
            continue
        tmp = candidate
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(text)
                fh.flush()
                os.fsync(fh.fileno())
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        break
    if tmp is None:
        raise OSError(f"无法为 {path} 创建临时文件")
    try:
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_json(path: str, obj: Any) -> None:
    """原子写 JSON（UTF-8、ensure_ascii=False、缩进 2、末尾换行）。"""
    atomic_write_text(path, json.dumps(obj, ensure_ascii=False, indent=2) + "\n")


# ---------------------------------------------------------------- 小工具
def _check_sid(sid: str) -> str:
    """校验 session_id，拒绝路径穿越与空值。"""
    if not isinstance(sid, str) or not _SID_RE.match(sid):
        raise ValueError(f"非法 session_id：{sid!r}")
    return sid


def _read_json_file(path: str) -> Optional[dict]:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _as_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------- 会话存储
class SessionStore:
    """会话事件的读写。

    参数：
        base_dir: 覆盖默认的 SESSIONS_DIR（测试用）；None 表示使用模块级常量。
    """

    def __init__(self, base_dir: Optional[str] = None):
        self.base_dir = os.path.abspath(base_dir) if base_dir else None

    # --- 路径
    def _dir(self) -> str:
        return self.base_dir or SESSIONS_DIR

    def _ensure_dir(self) -> str:
        directory = self._dir()
        os.makedirs(directory, exist_ok=True)
        return directory

    def _jsonl_path(self, sid: str) -> str:
        return os.path.join(self._dir(), sid + JSONL_SUFFIX)

    def _meta_path(self, sid: str) -> str:
        return os.path.join(self._dir(), sid + META_SUFFIX)

    def path_for(self, sid: str) -> str:
        """返回会话 JSONL 的绝对路径（便于调试/展示）。"""
        return self._jsonl_path(_check_sid(sid))

    # --- 内部读取
    def _read_meta_file(self, sid: str) -> Optional[dict]:
        meta = _read_json_file(self._meta_path(sid))
        if meta is not None:
            meta.setdefault("id", sid)
            meta.setdefault("session_id", sid)
        return meta

    def _read_meta_from_jsonl(self, sid: str) -> Optional[dict]:
        """从 jsonl 首行恢复 meta（meta.json 丢失时兜底）。"""
        path = self._jsonl_path(sid)
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except ValueError:
                        return None
                    return obj if isinstance(obj, dict) else None
        except OSError:
            return None
        return None

    def _load_meta(self, sid: str) -> Optional[dict]:
        meta = self._read_meta_file(sid)
        if meta is None:
            meta = self._read_meta_from_jsonl(sid)
        if meta is not None:
            meta.setdefault("id", sid)
            meta.setdefault("session_id", sid)
        return meta

    # --- 查询
    def exists(self, sid: str) -> bool:
        """会话是否存在（jsonl 或 meta.json 任一存在即视为存在）。"""
        try:
            sid = _check_sid(sid)
        except ValueError:
            return False
        return os.path.isfile(self._jsonl_path(sid)) or os.path.isfile(self._meta_path(sid))

    def get_meta(self, sid: str) -> Optional[dict]:
        """读取会话 meta；不存在返回 None。"""
        sid = _check_sid(sid)
        with _LOCK:
            return self._load_meta(sid)

    def read_meta(self, sid: str) -> dict:
        """读取会话 meta；不存在抛 FileNotFoundError（api.py 的 404 依赖它）。"""
        meta = self.get_meta(sid)
        if meta is None:
            raise FileNotFoundError(f"会话不存在：{sid}")
        return meta

    # --- 创建
    def create(self, run_cfg: Any = None, meta: Optional[dict] = None,
               *, session_id: Optional[str] = None) -> str:
        """创建会话，返回 session_id。

        ``session_id`` 可显式指定（插件在子进程启动前就要把 id 返回给调用方）。
        """
        if isinstance(run_cfg, dict):
            run_cfg = RunConfig.from_dict(run_cfg)
        elif run_cfg is None:
            run_cfg = RunConfig()
        if not isinstance(run_cfg, RunConfig):
            raise TypeError("create() 需要 RunConfig 或 dict")

        self._ensure_dir()
        with _LOCK:
            if session_id:
                _check_sid(session_id)
                if self.exists(session_id):
                    raise FileExistsError(f"会话已存在：{session_id}")
                sid = str(session_id)
            else:
                sid = new_id("s")
                while self.exists(sid):
                    sid = new_id("s") + uuid.uuid4().hex[:2]

            record: dict = {
                "id": sid,
                "session_id": sid,
                "created_at": now(),
                "created_at_iso": time.strftime("%Y-%m-%d %H:%M:%S"),
                "updated_at": now(),
                "goal": run_cfg.goal,
                "context": run_cfg.context,
                "target_id": run_cfg.target_id,
                "max_rounds": run_cfg.max_rounds,
                "dry_run": run_cfg.dry_run,
                "status": "created",
                "rounds": 0,
                "run_config": run_cfg.to_dict(),
            }
            if isinstance(meta, dict) and meta:
                record.update(meta)
            # 身份字段不可被覆盖
            record["id"] = sid
            record["session_id"] = sid
            record.setdefault("created_at", now())
            record.setdefault("status", "created")
            record.setdefault("rounds", 0)
            record["updated_at"] = now()

            atomic_write_json(self._meta_path(sid), record)
            with open(self._jsonl_path(sid), "w", encoding="utf-8", newline="\n") as fh:
                fh.write(dumps(record) + "\n")
                fh.flush()
                os.fsync(fh.fileno())
            return sid

    # --- 事件
    def append_event(self, sid: str, event: dict) -> None:
        """追加一条事件到 JSONL（并发安全），并按需同步 meta。"""
        sid = _check_sid(sid)
        if not isinstance(event, dict):
            event = {"type": "event", "data": event}
        path = self._jsonl_path(sid)
        with _LOCK:
            if not os.path.isfile(path):
                raise FileNotFoundError(f"会话不存在：{sid}")
            ev = dict(event)
            ev.setdefault("type", "event")
            ev.setdefault("ts", now())
            ev.setdefault("session_id", sid)
            line = (dumps(ev) + "\n").encode("utf-8")
            # O_APPEND 单次 write：即使多线程并发也不会交错写坏行
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
            try:
                os.write(fd, line)
            finally:
                os.close(fd)
            # 事件 → meta 的轻量同步（失败不影响主流程）
            try:
                patch = self._meta_patch_for_event(ev)
                if patch:
                    meta = self._load_meta(sid)
                    if meta is not None:
                        meta.update(patch)
                        meta["updated_at"] = now()
                        atomic_write_json(self._meta_path(sid), meta)
            except OSError:
                pass

    def _meta_patch_for_event(self, ev: dict) -> dict:
        """从事件推导 meta 更新（status / rounds）。"""
        patch: dict = {}
        etype = ev.get("type")
        if etype == "run_started":
            patch["status"] = "running"
        elif etype == "run_done":
            status = ev.get("status")
            patch["status"] = status if isinstance(status, str) and status else "done"
        elif etype == "status":
            status = ev.get("status")
            if isinstance(status, str) and status:
                patch["status"] = status
        if etype in ("round_done", "round_started"):
            rnd = ev.get("round")
            if isinstance(rnd, int) and rnd > 0:
                patch["rounds"] = rnd
        return patch

    def read_events(self, sid: str) -> list[dict]:
        """读取会话事件列表（不含 jsonl 首行的 meta；坏行跳过）。"""
        sid = _check_sid(sid)
        path = self._jsonl_path(sid)
        out: list[dict] = []
        with _LOCK:
            if not os.path.isfile(path):
                return out
            try:
                with open(path, "r", encoding="utf-8", errors="replace") as fh:
                    first = True
                    for line in fh:
                        line = line.strip()
                        if not line:
                            continue
                        if first:
                            first = False  # 首行是 meta 快照
                            continue
                        try:
                            obj = json.loads(line)
                        except ValueError:
                            continue
                        if isinstance(obj, dict):
                            out.append(obj)
            except OSError:
                return out
        return out

    # --- 列表
    def list_sessions(self) -> list[dict]:
        """列出全部会话 meta，按创建时间倒序。"""
        directory = self._dir()
        if not os.path.isdir(directory):
            return []
        sids: set[str] = set()
        try:
            names = os.listdir(directory)
        except OSError:
            return []
        for name in names:
            if name.endswith(META_SUFFIX):
                sids.add(name[: -len(META_SUFFIX)])
            elif name.endswith(JSONL_SUFFIX):
                sids.add(name[: -len(JSONL_SUFFIX)])

        sessions: list[dict] = []
        with _LOCK:
            for sid in sids:
                if not _SID_RE.match(sid):
                    continue
                meta = self._load_meta(sid)
                if meta is None:
                    continue
                meta.setdefault("id", sid)
                meta.setdefault("session_id", sid)
                meta.setdefault("goal", "")
                meta.setdefault("status", "unknown")
                meta.setdefault("rounds", 0)
                meta.setdefault("target_id", "")
                if "created_at" not in meta:
                    meta["created_at"] = _as_float(
                        os.path.getmtime(self._jsonl_path(sid))
                        if os.path.isfile(self._jsonl_path(sid)) else 0.0
                    )
                sessions.append(meta)

        sessions.sort(key=lambda m: (-_as_float(m.get("created_at")), str(m.get("id"))))
        return sessions

    # --- 更新 / 删除
    def update_meta(self, sid: str, patch: dict) -> dict:
        """合并更新 meta（原子写），返回更新后的 meta。"""
        sid = _check_sid(sid)
        if not isinstance(patch, dict):
            raise TypeError("update_meta() 需要 dict")
        with _LOCK:
            if not self.exists(sid):
                raise FileNotFoundError(f"会话不存在：{sid}")
            meta = self._load_meta(sid) or {}
            meta.update(patch)
            meta["id"] = sid
            meta["session_id"] = sid
            meta["updated_at"] = now()
            atomic_write_json(self._meta_path(sid), meta)
            return meta

    def delete(self, sid: str) -> None:
        """删除会话的两个文件（不存在则静默忽略）。"""
        sid = _check_sid(sid)
        with _LOCK:
            for path in (self._jsonl_path(sid), self._meta_path(sid)):
                try:
                    os.remove(path)
                except FileNotFoundError:
                    pass
                except OSError:
                    pass


# ---------------------------------------------------------------- 单例
_STORE: Optional[SessionStore] = None
_STORE_LOCK = threading.Lock()


def get_store() -> SessionStore:
    """进程内懒加载单例（api.py / engine 使用）。"""
    global _STORE
    with _STORE_LOCK:
        if _STORE is None:
            _STORE = SessionStore()
        return _STORE
