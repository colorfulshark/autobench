"""Project-local task snapshots and append-only work records."""

import json
import re
import shutil
import sqlite3
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from pydantic import Field, field_validator

from autobench.config import Model
from autobench.errors import AutoBenchError
from autobench.storage import FileLock, private_dir
from autobench.web.files import ConflictError

ACTIVE = {"running", "pausing", "stopping"}
CLOSED = {"succeeded", "stopped", "failed"}
DELETABLE = CLOSED | {"pending", "paused", "blocked"}


class Settings(Model):
    base_url: str = "https://api.deepseek.com/anthropic"
    model: str = Field(default="deepseek-v4-flash", min_length=1, max_length=128)
    reasoning_effort: Literal["off", "low", "high", "max"] | None = None
    api_key: str = Field(default="", repr=False, max_length=4096)

    @field_validator("base_url")
    @classmethod
    def endpoint(cls, value):
        u = urlsplit(value)
        if (
            u.scheme not in {"http", "https"}
            or not u.hostname
            or u.username is not None
            or u.query
            or u.fragment
        ):
            raise ValueError("请填写不含凭据或查询参数的 HTTP(S) 服务地址")
        return value.rstrip("/")

    def public(self):
        return dict(
            base_url=self.base_url,
            model=self.model,
            reasoning_effort=self.reasoning_effort,
            configured=bool(self.api_key),
        )


def scrub(value, secrets=()):
    if isinstance(value, dict):
        return {k: scrub(v, secrets) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub(v, secrets) for v in value]
    if not isinstance(value, str):
        return value
    for secret in sorted(set(secrets), key=len, reverse=True):
        if secret:
            value = value.replace(secret, "[已隐藏]")
    value = re.sub(
        r"-----BEGIN [^\n]*PRIVATE KEY-----.*?(?:-----END [^\n]*PRIVATE KEY-----|$)",
        "[已隐藏]",
        value,
        flags=re.S,
    )
    return re.sub(
        r"(?im)(\b(?:[\w-]*(?:password|token|secret|api[_-]?key)|authorization)\b[\"']?\s*[:=]\s*|bearer\s+)[^\n]+",
        r"\1[已隐藏]",
        value,
    )


def sensitive_env(name, value):
    """Keep credential-bearing overrides out of method descriptions and agent logs."""
    return (
        re.search(r"key|pass|secret|token|auth|credential|cookie|private|pwd", name, re.I)
        or re.search(r"://[^/\s]+@|[?&](?:token|password|signature|key)=", value, re.I)
        or scrub(value) != value
    )


class Journal:
    def __init__(self, state: Path, *, create=True):
        self.state = state
        self.root = state / "performance"
        self.path = self.root / "tasks.sqlite3"
        if not create and not self.path.is_file():
            raise FileNotFoundError("未找到性能工程数据库")
        if self.root.is_symlink() or self.path.is_symlink():
            raise ValueError("性能工程目录不能使用符号链接")
        if create:
            private_dir(self.root)
            with self.connect() as db:
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, data TEXT);
                    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY,project TEXT,updated REAL,data TEXT);
                    CREATE INDEX IF NOT EXISTS by_project ON tasks(project,updated);
                    CREATE TABLE IF NOT EXISTS records (
                      seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT, at REAL, kind TEXT,
                      body TEXT, iteration INTEGER);
                    CREATE INDEX IF NOT EXISTS by_task ON records(task,seq);
                    CREATE INDEX IF NOT EXISTS by_kind ON records(task,kind,seq);
                """)
            self.path.chmod(0o600)

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def settings(self, update=None, *, save=False):
        with self.connect() as db:
            if save:
                db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT data FROM settings WHERE id=1").fetchone()
            current = Settings.model_validate_json(row[0]) if row else Settings()
            if update is None:
                return current
            if not update.api_key:
                if update.base_url != current.base_url or not current.api_key:
                    raise ValueError("首次配置或更换服务地址时，请填写 API Key")
                update = update.model_copy(update={"api_key": current.api_key})
            if save:
                db.execute(
                    "INSERT OR REPLACE INTO settings VALUES(1,?)", (update.model_dump_json(),)
                )
            return update

    def new(self, spec, digest):
        task = dict(
            id=uuid4().hex,
            spec=spec.model_dump(),
            digest=digest,
            created=time.time(),
            status="pending",
            phase="collection",
            iteration=0,
            baseline={},
            handled=0,
            operation=None,
            pending_assessment=None,
            assessment=None,
            proposal=None,
            changes=[],
            harness_profile="sdk",
            deployed=[],
            error="",
            elapsed=0,
            started=None,
        )
        self.save(task, "state", "等待确认目标及授权")
        self.record(
            task,
            "memory",
            dict(category="目标与约束", text=spec.goal),
        )
        if spec.context:
            self.record(task, "memory", dict(category="补充资料", text=spec.context))
        return task

    def load(self, key):
        if not re.fullmatch(r"[a-f0-9]{32}", key):
            raise FileNotFoundError("无效的优化任务 ID")
        with self.connect() as db:
            row = db.execute("SELECT data FROM tasks WHERE id=?", (key,)).fetchone()
        if not row:
            raise FileNotFoundError("未找到优化任务")
        task = json.loads(row[0])
        # Previous versions stored parsed conditions and automatically scored each run.
        if "conditions" in task["spec"]:
            task["spec"].pop("conditions")
            task.pop("latest", None)
            op = task["operation"]
            if (
                task["phase"] == "validation"
                and task["status"] not in CLOSED
                and op
                and op["tool"] == "start_benchmark"
                and op["status"] == "completed"
                and op.get("result", {}).get("passed")
                and task.get("current")
                and op["run_id"] == task["current"]["run_id"]
            ):
                task["pending_assessment"] = op["run_id"]
        return task

    def tasks(self, project):
        with self.connect() as db:
            return [
                json.loads(r[0])
                for r in db.execute(
                    "SELECT data FROM tasks WHERE project=? ORDER BY updated DESC", (project,)
                )
            ]

    def delete(self, key, project, updated):
        task = self.load(key)
        if task["spec"]["path"] != project:
            raise FileNotFoundError("当前项目中未找到该优化任务")
        if task["status"] not in DELETABLE:
            raise ConflictError("任务仍在执行，请暂停或停止后再删除")
        if task["updated"] != updated:
            raise ConflictError("任务已更新，请刷新后重新确认删除")

        # Only the validated task ID names a directory. Never follow paths from
        # the task's project, run references, software or artifact records.
        root = self.root / key
        lock = root / "controller.lock"
        if root.is_symlink() or lock.is_symlink() or (root.exists() and not root.is_dir()):
            raise PermissionError("任务目录或锁文件异常，已阻止删除")
        try:
            with FileLock(lock) if root.exists() else nullcontext():
                with self.connect() as db:
                    if not db.execute(
                        "DELETE FROM tasks WHERE id=? AND project=? AND updated=?",
                        (key, project, updated),
                    ).rowcount:
                        raise ConflictError("任务已更新，请刷新后重新确认删除")
                    db.execute("DELETE FROM records WHERE task=?", (key,))
                # Commit before touching files so a failed transaction leaves a
                # resumable task intact. A source snapshot can be many GiB.
                if root.exists():
                    try:
                        shutil.rmtree(root)
                    except OSError:
                        return {"id": key, "cleanup_pending": True}
        except AutoBenchError as exc:
            raise ConflictError("任务仍被控制器占用，请稍后刷新重试") from exc
        return {"id": key, "cleanup_pending": False}

    def save(self, t, kind=None, body=None):
        with self.connect() as db:
            old = t.get("updated")
            t["updated"] = time.time()
            data = json.dumps(t, allow_nan=False)
            if old is None:
                db.execute(
                    "INSERT INTO tasks VALUES(?,?,?,?)",
                    (t["id"], t["spec"]["path"], t["updated"], data),
                )
            elif not db.execute(
                "UPDATE tasks SET data=?,updated=? WHERE id=? AND updated=?",
                (data, t["updated"], t["id"], old),
            ).rowcount:
                t["updated"] = old
                raise ConflictError("任务已更新，请刷新")
            if kind:
                self.record(t, kind, body, db)

    def record(self, t, kind, body, db=None):
        if db is None:
            with self.connect() as db:
                return self.record(t, kind, body, db)
        cursor = db.execute(
            "INSERT INTO records(task,at,kind,body,iteration) "
            "SELECT id,?,?,?,? FROM tasks WHERE id=?",
            (time.time(), kind, json.dumps(body, allow_nan=False), t["iteration"], t["id"]),
        )
        if not cursor.rowcount:
            raise FileNotFoundError("未找到优化任务")
        return cursor.lastrowid

    def operation(self, key, *, request_id=None, operation_id=None):
        """Find the last snapshot, including the intent saved before submission."""
        if request_id is not None:
            match = "json_extract(body, '$.params.request_id')"
            value = request_id
        else:
            match = "json_extract(body, '$.id')"
            value = operation_id
        with self.connect() as db:
            row = db.execute(
                "SELECT body FROM records WHERE task=? AND kind IN ('tool','result') "
                f"AND {match}=? AND json_extract(body, '$.origin') IS NULL "
                "ORDER BY seq DESC LIMIT 1",
                (key, value),
            ).fetchone()
        return json.loads(row[0]) if row else None

    def recent_memory(self, key):
        # Goal, supplemental material and human guidance have dedicated fields.
        # Exclude them before limiting so a burst of messages cannot evict agent notes.
        with self.connect() as db:
            rows = db.execute(
                """SELECT seq,body FROM records WHERE task=? AND kind='memory'
                   AND json_extract(body, '$.category') NOT IN ('目标与约束','补充资料','人工指导')
                   ORDER BY seq DESC LIMIT 10""",
                (key,),
            ).fetchall()
            notes = {seq: json.loads(body) for seq, body in rows}
            if len(notes) == 10:
                # A burst of tool errors must not erase the last evidence or trial on compaction.
                for category in ("剖析证据", "配置实验", "实验结论"):
                    if any(note["category"] == category for note in notes.values()):
                        continue
                    older = db.execute(
                        """SELECT seq,body FROM records WHERE task=? AND kind='memory'
                           AND json_extract(body, '$.category')=? ORDER BY seq DESC LIMIT 1""",
                        (key, category),
                    ).fetchone()
                    if older:
                        notes[older[0]] = json.loads(older[1])
            return [notes[seq] for seq in sorted(notes)]

    def records(
        self, key, kind=None, after=0, limit=100, latest=False, before=None, *, prompt_summary=False
    ):
        # Avoid decoding entire source contexts when polling or paging the timeline.
        body = (
            "CASE WHEN kind='prompt' THEN json_remove(body, '$.text') ELSE body END AS body"
            if prompt_summary
            else "body"
        )
        kind_filter = " AND kind=:kind" if kind is not None else ""
        with self.connect() as db:
            rows = db.execute(
                f"SELECT seq,task,at,kind,{body},iteration FROM records "
                f"WHERE task=:task AND seq>:after AND seq<:before{kind_filter} ORDER BY seq "
                + ("DESC" if latest else "ASC")
                + " LIMIT :count",
                dict(task=key, after=after, before=before or 2**63 - 1, kind=kind, count=limit),
            )
            result = [{**dict(row), "body": json.loads(row["body"])} for row in rows]
        return result[::-1] if latest else result
