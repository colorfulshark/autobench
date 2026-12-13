from __future__ import annotations

import fcntl
import hashlib
import json
import os
import sqlite3
import time
import uuid
from contextlib import suppress
from pathlib import Path

from autobench.config import Config
from autobench.errors import AutoBenchError

TERMINAL = {"succeeded", "failed", "interrupted", "cancelled"}
HISTORY_TERMINAL = {"succeeded", "failed", "cancelled"}
RUN_ID_PATTERN = (
    r"^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}-[0-9]{2}"
    r"(?:-(?:0[2-9]|[1-9][0-9]+))?$"
)
_RUN_SUMMARIES = """
    SELECT runs.id, status, cancel_requested, created, updated,
           CASE WHEN names.run_id IS NULL
                THEN json_extract(config, '$.policy.plan_name')
                ELSE names.plan_name END AS plan_name
    FROM runs LEFT JOIN run_plan_names AS names ON names.run_id = runs.id
"""


def private_dir(path: Path) -> Path:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.chmod(0o700)
    return path


class FileLock:
    def __init__(self, path: Path):
        self.path = path
        self.stream = None

    def __enter__(self):
        private_dir(self.path.parent)
        self.stream = self.path.open("a+")
        self.path.chmod(0o600)
        try:
            fcntl.flock(self.stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            self.stream.close()
            raise AutoBenchError(f"another controller holds lock {self.path.name}") from exc
        return self

    def __exit__(self, *args):
        self.stream.close()


def machine_lock(directory: Path, machine_name: str) -> FileLock:
    key = hashlib.sha256(machine_name.encode()).hexdigest()
    return FileLock(directory / "locks" / f"machine-{key}.lock")


class Store:
    def __init__(self, state_dir: Path):
        self.directory = private_dir(state_dir.expanduser().resolve())
        path = self.directory / "state.sqlite3"
        self.db = sqlite3.connect(path)
        path.chmod(0o600)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS runs (
                id TEXT PRIMARY KEY, config TEXT NOT NULL, status TEXT NOT NULL,
                cancel_requested INTEGER NOT NULL DEFAULT 0, created REAL, updated REAL
            );
            CREATE TABLE IF NOT EXISTS run_plan_names (
                run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
                plan_name TEXT
            );
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
                machine TEXT NOT NULL, system TEXT NOT NULL, benchmark TEXT NOT NULL,
                repetition INTEGER NOT NULL, ordinal INTEGER NOT NULL,
                status TEXT NOT NULL, details TEXT NOT NULL, updated REAL
            );
            CREATE TABLE IF NOT EXISTS events (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
                job_id TEXT, time REAL NOT NULL, message TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS run_merges (
                run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
                sources TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS merged_event_sources (
                sequence INTEGER PRIMARY KEY REFERENCES events(sequence) ON DELETE CASCADE,
                source_key TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS run_file_changes (
                run_id TEXT PRIMARY KEY, action TEXT NOT NULL,
                root TEXT NOT NULL, stage TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS retired_run_ids (id TEXT PRIMARY KEY);
            CREATE INDEX IF NOT EXISTS jobs_run_id ON jobs(run_id);
            CREATE INDEX IF NOT EXISTS events_run_sequence ON events(run_id, sequence);
        """)

    def close(self):
        self.db.close()

    def create(self, config: Config) -> str:
        config = config.for_run()
        now = time.time()
        frozen = config.model_dump_json()
        output = config.policy.output_dir.absolute()
        root = None
        try:
            with self.db:
                # Serialize name allocation within this state database. mkdir also
                # reserves names across controllers sharing only the output directory.
                self.db.execute("BEGIN IMMEDIATE")
                for change in self.db.execute(
                    "SELECT root FROM run_file_changes WHERE action='delete'"
                ):
                    if output.is_relative_to(Path(change["root"])):
                        raise AutoBenchError("结果输出目录位于待清理的运行目录中")
                private_dir(output)
                for run_id in self.available_run_ids(now):
                    candidate = output / run_id
                    try:
                        candidate.mkdir(mode=0o700)
                    except FileExistsError:
                        continue
                    root = candidate
                    break
                self._insert_run(config, run_id, frozen, now)
        except BaseException:
            if root is not None:
                with suppress(OSError):
                    root.rmdir()
            raise
        return run_id

    def available_run_ids(self, now: float):
        name = time.strftime("%Y-%m-%d_%H-%M-%S", time.localtime(now))
        sequence = 1
        while True:
            run_id = name if sequence == 1 else f"{name}-{sequence:02d}"
            if not self.db.execute(
                "SELECT id FROM runs WHERE id=? "
                "UNION ALL SELECT run_id FROM run_file_changes WHERE run_id=? "
                "UNION ALL SELECT id FROM retired_run_ids WHERE id=?",
                (run_id, run_id, run_id),
            ).fetchone():
                yield run_id
            sequence += 1

    def _insert_run(self, config: Config, run_id: str, frozen: str, now: float):
        self.db.execute(
            "INSERT INTO runs VALUES (?, ?, 'pending', 0, ?, ?)",
            (run_id, frozen, now, now),
        )
        ordinal = 0
        for machine in config.machines:
            for system in machine.systems:
                for benchmark in config.benchmarks:
                    build_id = None
                    for repetition in range(1, benchmark.repetitions + 1):
                        job_id = uuid.uuid4().hex
                        if build_id is None:
                            build_id = job_id
                        self.db.execute(
                            "INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                job_id,
                                run_id,
                                machine.id,
                                system.id,
                                benchmark.id,
                                repetition,
                                ordinal,
                                "pending",
                                json.dumps({"build_id": build_id}),
                                now,
                            ),
                        )
                        ordinal += 1

    def run(self, run_id: str) -> dict:
        row = self.db.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        if row is None:
            raise AutoBenchError(f"unknown run: {run_id}")
        return dict(row)

    def config(self, run_id: str) -> Config:
        row = self.run(run_id)
        if row["status"] == "merged":
            raise AutoBenchError("合并记录是只读快照")
        frozen = json.loads(row["config"])
        # New documents default to warmup; existing runs keep their frozen behavior.
        for benchmark in frozen["benchmarks"]:
            benchmark.setdefault("warmup", False)
        return Config.model_validate(frozen)

    def runs(self) -> list[dict]:
        return [
            dict(row) for row in self.db.execute(_RUN_SUMMARIES + "ORDER BY created DESC, runs.id")
        ]

    def run_plan_name(self, run_id: str) -> str | None:
        row = self.db.execute(_RUN_SUMMARIES + "WHERE runs.id = ?", (run_id,)).fetchone()
        return row["plan_name"] if row is not None else None

    def rename_run(self, run_id: str, plan_name: str | None) -> None:
        with self.db:
            result = self.db.execute(
                """
                INSERT INTO run_plan_names (run_id, plan_name)
                SELECT id, ? FROM runs WHERE id = ?
                ON CONFLICT(run_id) DO UPDATE SET plan_name = excluded.plan_name
                """,
                (plan_name, run_id),
            )
            if result.rowcount == 0:
                raise FileNotFoundError(f"运行记录不存在：{run_id}")

    def merge_sources(self, run_id: str) -> list[dict]:
        row = self.db.execute("SELECT sources FROM run_merges WHERE run_id=?", (run_id,)).fetchone()
        return json.loads(row["sources"]) if row else []

    def result_directory(self, run_id: str) -> Path:
        run = self.run(run_id)
        if run["status"] == "merged":
            return self.directory / "merged-results" / run_id
        return self.config(run_id).policy.output_dir.absolute() / run_id

    def require_executable(self, run_id: str):
        if self.run(run_id)["status"] == "merged":
            raise AutoBenchError("合并记录是只读快照")
        if self.db.execute("SELECT 1 FROM run_file_changes WHERE run_id=?", (run_id,)).fetchone():
            raise AutoBenchError("此运行的本地文件正在处理，请稍后重试")

    def jobs(self, run_id: str, machine: str | None = None) -> list[dict]:
        sql = "SELECT * FROM jobs WHERE run_id = ?"
        args = [run_id]
        if machine is not None:
            sql += " AND machine = ?"
            args.append(machine)
        return [self._job(row) for row in self.db.execute(sql + " ORDER BY ordinal", args)]

    def job(self, job_id: str) -> dict:
        row = self.db.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        if row is None:
            raise AutoBenchError(f"unknown job: {job_id}")
        return self._job(row)

    def initialized(self, run_id: str, machine: str, system: str, boot_id: str) -> bool:
        row = self.db.execute(
            """SELECT 1 FROM jobs
               WHERE run_id=? AND machine=? AND system=? AND status='succeeded'
               AND json_extract(details, '$.initialize') = 1
               AND json_extract(details, '$.remote_boot_id') = ? LIMIT 1""",
            (run_id, machine, system, boot_id),
        ).fetchone()
        return row is not None

    @staticmethod
    def _job(row):
        job = dict(row)
        job["details"] = json.loads(job["details"])
        return job

    def update(self, job_id: str, status: str | None = None, **details):
        job = self.job(job_id)
        job["details"].update(details)
        with self.db:
            self.db.execute(
                "UPDATE jobs SET status=?, details=?, updated=? WHERE id=?",
                (status or job["status"], json.dumps(job["details"]), time.time(), job_id),
            )

    def event(self, run_id: str, job_id: str | None, message: str):
        with self.db:
            self.db.execute(
                "INSERT INTO events(run_id,job_id,time,message) VALUES(?,?,?,?)",
                (run_id, job_id, time.time(), message),
            )

    def events(
        self, run_id: str, after: int = 0, limit: int | None = None, *, with_source: bool = False
    ) -> list[dict]:
        sql = "SELECT events.*"
        if with_source:
            sql += ", merged_event_sources.source_key"
        sql += " FROM events"
        if with_source:
            sql += " LEFT JOIN merged_event_sources USING(sequence)"
        sql += " WHERE run_id=? AND sequence>? ORDER BY sequence"
        args = [run_id, after]
        if limit is not None:
            sql += " LIMIT ?"
            args.append(limit)
        return [dict(r) for r in self.db.execute(sql, args)]

    def request_cancel(self, run_id: str):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.require_executable(run_id)
            self.db.execute("UPDATE runs SET cancel_requested=1 WHERE id=?", (run_id,))

    def set_run_status(self, run_id: str, status: str):
        with self.db:
            self.db.execute(
                "UPDATE runs SET status=?, updated=? WHERE id=?", (status, time.time(), run_id)
            )

    def summarize(self, run_id: str) -> str:
        jobs = self.jobs(run_id)
        if all(j["status"] == "succeeded" for j in jobs):
            status = "succeeded"
        elif all(j["status"] in TERMINAL | {"blocked"} for j in jobs):
            status = "cancelled" if self.run(run_id)["cancel_requested"] else "failed"
        else:
            status = "paused"
        with self.db:
            self.db.execute(
                "UPDATE runs SET status=?, updated=? WHERE id=?", (status, time.time(), run_id)
            )
        return status

    def machine_lock(self, machine_name: str) -> FileLock:
        return machine_lock(self.directory, machine_name)

    def run_lock(self, run_id: str) -> FileLock:
        return FileLock(self.directory / "locks" / f"run-{run_id}.lock")

    def snapshot(self, run_id: str, root: Path):
        private_dir(root)
        config = json.loads(self.run(run_id)["config"])
        # Keep the frozen database configuration intact for resume. Only the
        # exported copy is redacted, including explicitly set system overrides.
        for machine in config["machines"]:
            for system in machine["systems"]:
                system.pop("init_command", None)
            for ssh in [machine["ssh"], *(system["ssh"] for system in machine["systems"])]:
                for settings in (ssh, ssh.get("proxy") or {}):
                    if settings.get("password") is not None:
                        settings["password"] = "********"
        for name, value in (
            ("config.json", config),
            ("events.json", self.events(run_id)),
        ):
            temp = root / (name + ".tmp")
            with temp.open("w") as out:
                os.chmod(temp, 0o600)
                json.dump(value, out, ensure_ascii=False, indent=2)
                out.flush()
                os.fsync(out.fileno())
            temp.replace(root / name)
