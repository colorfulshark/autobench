from __future__ import annotations

import asyncio
import json
import tarfile
import tempfile
import threading
import time
import uuid
import zipfile
from collections.abc import Callable, Coroutine
from contextlib import asynccontextmanager, contextmanager
from ipaddress import ip_address
from pathlib import Path, PurePosixPath
from typing import Annotated, Any, Literal, get_args
from urllib.parse import urlsplit

import yaml
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.background import BackgroundTask

from autobench import __version__, build_deploy, history, remote_build, services
from autobench.artifacts import UnsafeArtifactPath, result_path
from autobench.config import (
    Benchmark,
    Config,
    Machine,
    PlanName,
    PositiveSeconds,
    SSHConfig,
    inspect_archive,
    load_config_text,
    resolve_ssh_paths,
)
from autobench.errors import AutoBenchError, ConfigurationFieldError, RemoteError
from autobench.reports import ReportMetric, ScoreAggregation, build_report, report_workbook
from autobench.source_sync import SyncMethod
from autobench.storage import RUN_ID_PATTERN, Store
from autobench.web import build_log
from autobench.web.files import ConfigDumper, ConfigFiles, ConflictError, parse_document

STATIC = Path(__file__).with_name("static")
RunID = Annotated[str, Field(pattern=RUN_ID_PATTERN)]
Revision = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]

TEMPLATE = """version: 1
policy:
  state_dir: ~/.local/state/autobench
  output_dir: ./results
machines:
  - id: server01
    ssh:
      host: 192.0.2.10
      username: bench
      known_hosts: ~/.ssh/known_hosts
      client_keys: []
      agent: true
    systems:
      - id: linux
        boot_entry: "0001"
benchmarks:
  - id: unixbench
    type: unixbench
    source_archive: ./sources/unixbench.tar.gz
    warmup: true
"""


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class DocumentBody(Body):
    text: str


class RenderBody(Body):
    document: dict[str, Any]


class PathBody(Body):
    path: str = Field(min_length=1)


class SavedBody(PathBody):
    revision: Revision


class SaveBody(PathBody):
    text: str
    revision: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class InspectionBody(SavedBody):
    kind: Literal["discover", "doctor"] = "discover"
    machine: str | None = None


class BuildProject(Config):
    machines: list[Machine]
    benchmarks: list[Benchmark] = Field(default_factory=list)


class WorkspaceName(Body):
    name: str = Field(min_length=1, max_length=128)


class BuilderProbe(SavedBody):
    software_revision: Revision | None
    builder: remote_build.Builder


class SaveSoftwareBody(SavedBody, build_deploy.SoftwareList):
    software_revision: Revision | None


class RunSoftwareBody(SavedBody):
    software_revision: Revision
    name: str = Field(min_length=1, max_length=128)
    action: build_deploy.Action
    operation_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")


class CancelSoftwareBody(Body):
    operation_id: str = Field(pattern=r"^[a-f0-9]{32}$")


class ControlBody(Body):
    state_dir: str


class MergeRunsBody(ControlBody):
    run_ids: list[RunID] = Field(min_length=2)


class RenameRunBody(ControlBody):
    plan_name: PlanName


class ProbeBody(Body):
    ssh: SSHConfig
    config_path: str | None = None
    connect_timeout: PositiveSeconds = 15


class BootEntriesBody(ProbeBody):
    # Older pages include the selected UEFI entry. Discovery uses the running system.
    boot_entry: str | None = Field(default=None, pattern=r"^[0-9a-fA-F]{4}$")


def field_errors(exc: Exception) -> list[dict]:
    if isinstance(exc, ConfigurationFieldError):
        return [{"path": exc.path, "code": exc.code, "message": str(exc)}]
    if isinstance(exc, (ValidationError, RequestValidationError)):
        return [
            {
                "path": [part for part in item["loc"] if part != "body"],
                "code": item["type"],
                "message": item["msg"],
            }
            for item in exc.errors()
        ]
    mark = getattr(exc, "problem_mark", None)
    if mark:
        return [
            {
                "path": [],
                "code": "yaml_syntax",
                "message": "YAML 格式错误",
                "line": mark.line + 1,
                "column": mark.column + 1,
            }
        ]
    return [{"path": [], "code": "configuration", "message": error_message(exc)}]


def error_message(exc: Exception) -> str:
    if isinstance(exc, (ValidationError, RequestValidationError)):
        return "\n".join(
            f"{'.'.join(map(str, item['loc'])) or 'config'}: {item['msg']}" for item in exc.errors()
        )
    if isinstance(exc, yaml.YAMLError):
        mark = getattr(exc, "problem_mark", None)
        return (
            f"YAML 格式错误：第 {mark.line + 1} 行，第 {mark.column + 1} 列"
            if mark
            else "YAML 格式错误"
        )
    if isinstance(exc, (OSError, ValueError, AutoBenchError, tarfile.TarError)):
        return str(exc)
    return "操作失败，请检查配置、本地文件和目标机器状态"


class Operations:
    def __init__(self, clean: Callable):
        self.records: dict[str, dict] = {}
        self.tasks: set[asyncio.Task] = set()
        self.builds: dict[str, tuple[build_log.Journal, asyncio.Task | None]] = {}
        self.active: set[tuple[str, str]] = set()
        self.clean = clean
        self.stopping = False

    def start(
        self,
        kind: str,
        factory: Callable[[], Coroutine],
        *,
        run_id: str | None = None,
        key: tuple[str, str] | None = None,
        details: dict | None = None,
        operation_id: str | None = None,
        journal: build_log.Journal | None = None,
        created: float | None = None,
    ) -> dict:
        if self.stopping:
            raise HTTPException(503, "服务正在退出")
        if key in self.active:
            raise HTTPException(409, "此运行已有正在执行的控制操作")
        operation_id = operation_id or uuid.uuid4().hex
        record = {
            "id": operation_id,
            "kind": kind,
            "run_id": run_id,
            "status": "running",
            "created": created or time.time(),
            "result": None,
            "error": None,
        }
        if details is not None:
            record["details"] = details
        if journal:
            journal.start(record)
            self.builds[operation_id] = (journal, None)
        # Keep transient operations bounded; durable run history lives in SQLite.
        completed = [k for k, v in self.records.items() if v["status"] != "running"]
        for old in completed[: max(0, len(self.records) - 199)]:
            del self.records[old]
        self.records[operation_id] = record
        if key:
            self.active.add(key)

        async def work():
            try:
                if journal:
                    # Register after the first step so cancellation cannot skip cleanup.
                    self.builds[operation_id] = (journal, asyncio.current_task())
                result = await factory()
                if kind in {"discover", "doctor"}:
                    for item in result:
                        item["errors"] = self.clean(item.get("errors", []))
                        probe = item.get("probe", {})
                        if "grub_error" in probe:
                            probe["grub_error"] = self.clean(probe["grub_error"])
                        if "grub" in probe:
                            probe["grub"] = self.clean(probe["grub"])
                if kind == "connection_probe":
                    for item in result["checks"]:
                        item["message"] = self.clean(item["message"])
                if kind == "boot_entries":
                    for entry in result["entries"]:
                        entry["label"] = self.clean(entry["label"])
                    if "grub" in result:
                        menu = result["grub"]
                        menu["error"] = self.clean(menu["error"])
                        menu["entries"] = [
                            {**entry, "label": self.clean(entry["label"])}
                            for entry in menu["entries"]
                            if entry["id"] == self.clean(entry["id"])
                        ]
                        if not any(
                            entry["id"] == menu["default_entry"] for entry in menu["entries"]
                        ):
                            menu["default_entry"] = None
                record["result"] = result
                record["status"] = "completed"
            except asyncio.CancelledError:
                requested = journal and journal.details.get("cancel_requested")
                record["status"] = "cancelled" if requested else "stopped"
                raise
            except Exception as exc:
                record["status"] = "failed"
                record["error"] = self.clean(error_message(exc))
            finally:
                if key:
                    self.active.discard(key)
                if journal:
                    del self.builds[operation_id]
                    journal.finish()

        task = asyncio.create_task(work())
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return dict(record)

    def cancel_build(self, operation_id: str):
        record = self.records.get(operation_id)
        if not record or record["kind"] != "build_deploy":
            raise HTTPException(404, "找不到构建部署任务")
        if record["status"] == "cancelled":
            return record
        if operation_id not in self.builds or self.stopping:
            raise HTTPException(409, "任务已结束或服务正在退出，请刷新核实状态")
        journal, task = self.builds[operation_id]
        if not journal.details.get("cancel_requested"):
            journal.progress(
                cancel_requested=True, cancel_stage=journal.details["phase"], recoverable=False
            )
            if task:
                task.cancel()
        return record

    async def stop(self):
        self.stopping = True
        tasks = list(self.tasks)
        for task in tasks:
            if not task.cancelling():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def create_app(
    *,
    config: Path | None = None,
    state_dir: Path = Path("~/.local/state/autobench"),
    base_dir: Path | None = None,
    host: str = "127.0.0.1",
) -> FastAPI:
    listen_address = ip_address(host)
    local_addresses = {ip_address("127.0.0.1"), ip_address("::1")}
    files = ConfigFiles(base_dir or Path.cwd())
    default_state = str(files.path(state_dir))
    secrets: set[str] = set()
    secrets_lock = threading.Lock()

    def remember(value):
        found = set()

        def visit(value):
            if isinstance(value, dict):
                for key, item in value.items():
                    if key == "password" and isinstance(item, str) and item:
                        found.add(item)
                    else:
                        visit(item)
            elif isinstance(value, list):
                for item in value:
                    visit(item)

        visit(value)
        with secrets_lock:
            secrets.update(found)

    def clean(value):
        with secrets_lock:
            captured = sorted(secrets, key=len, reverse=True)

        def redact(value):
            if isinstance(value, str):
                for secret in captured:
                    value = value.replace(secret, "********")
                return value
            if isinstance(value, dict):
                return {k: redact(v) for k, v in value.items()}
            if isinstance(value, list):
                return [redact(item) for item in value]
            return value

        return redact(value)

    operations = Operations(clean)
    history_active: set[tuple[str, str]] = set()

    @asynccontextmanager
    async def lifespan(app):
        yield
        # Cancelling the controller does not request cancellation of remote jobs.
        await stop_performance()
        await operations.stop()

    app = FastAPI(title="AutoBench Web", lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.operations = operations

    @app.middleware("http")
    async def check_access(request: Request, call_next):
        host = request.headers.get("host", "")
        try:
            authority = urlsplit("//" + host)
            request_address = (
                ip_address(authority.hostname) if authority.hostname != "localhost" else None
            )
            allowed = (
                (
                    authority.hostname == "localhost"
                    or request_address in local_addresses
                    or request_address == listen_address
                    or listen_address.is_unspecified
                )
                and authority.username is None
                and authority.password is None
                and authority.netloc == host
                and not (authority.path or authority.query or authority.fragment)
                and not host.endswith(":")
                and (authority.port is None or 1 <= authority.port <= 65535)
            )
        except ValueError:
            allowed = False
        if not allowed:
            return JSONResponse({"detail": "不允许使用此 Host 访问"}, status_code=403)
        origin = request.headers.get("origin")
        if origin and origin != f"{request.url.scheme}://{host}":
            return JSONResponse({"detail": "不允许跨域访问"}, status_code=403)
        if request.method not in {"GET", "HEAD"}:
            content_type = request.headers.get("content-type", "").split(";")[0]
            if content_type != "application/json":
                return JSONResponse({"detail": "请求必须使用 JSON"}, status_code=415)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; "
            "object-src 'none'; base-uri 'none'"
        )
        return response

    async def failure(request, exc):
        if isinstance(exc, (ConflictError, history.HistoryConflict)):
            status = 409
        elif isinstance(exc, FileNotFoundError):
            status = 404
        elif isinstance(exc, (PermissionError, UnsafeArtifactPath)):
            status = 403
        else:
            status = 422
        issues = field_errors(exc)
        for issue in issues:
            issue["message"] = clean(issue["message"])
        return JSONResponse(
            {"detail": clean(error_message(exc)), "errors": issues}, status_code=status
        )

    for error in (
        ValueError,
        OSError,
        yaml.YAMLError,
        tarfile.TarError,
        AutoBenchError,
        history.HistoryConflict,
        UnsafeArtifactPath,
        RequestValidationError,
    ):
        app.add_exception_handler(error, failure)

    @contextmanager
    def store_at(directory: str | None):
        path = files.path(directory or default_state)
        if not (path / "state.sqlite3").is_file():
            raise HTTPException(404, "此状态目录中没有运行数据库")
        store = Store(path)
        try:
            yield store
        finally:
            store.close()

    def saved(body: SavedBody, *, check_sources: bool = True) -> Config:
        document = files.load(body.path, body.revision)
        remember(document["document"])
        parsed = load_config_text(document["text"], Path(document["path"]), check_sources=False)
        if check_sources:
            for index, benchmark in enumerate(parsed.benchmarks):
                try:
                    inspect_archive(benchmark)
                except (OSError, ValueError, tarfile.TarError) as exc:
                    field = (
                        "source_subdir"
                        if "source_subdir" in str(exc)
                        else "source_sha256"
                        if "checksum" in str(exc)
                        else "source_archive"
                    )
                    raise ConfigurationFieldError(
                        str(exc), ["benchmarks", index, field], "source"
                    ) from exc
        return parsed

    @app.get("/api/info")
    def info():
        return {
            "version": __version__,
            "listen_host": str(listen_address),
            "config": str(files.path(config)) if config is not None else None,
            "state_dir": default_state,
            "base_dir": str(files.base_dir),
            "schema": Config.model_json_schema(),
            "template": TEMPLATE,
        }

    @app.post("/api/config/load")
    def load(body: PathBody):
        value = files.load(body.path)
        remember(value["document"])
        return value

    @app.get("/api/files")
    def browse_files(path: str | None = None):
        directory = files.path(path or files.base_dir)
        if directory.is_file():
            directory = directory.parent
        if not directory.is_dir():
            raise FileNotFoundError("目录不存在，请输入已有服务器目录")
        entries = []
        for entry in directory.iterdir():
            try:
                if entry.is_dir() or entry.is_file():
                    entries.append(
                        {
                            "name": entry.name,
                            "path": str(entry),
                            "type": "directory" if entry.is_dir() else "file",
                        }
                    )
            except OSError:
                continue
        entries.sort(key=lambda entry: (entry["type"] != "directory", entry["name"].casefold()))
        return {"path": str(directory), "parent": str(directory.parent), "entries": entries}

    @app.post("/api/connections/probe", status_code=202)
    async def connection_probe(body: ProbeBody):
        remember(body.ssh.model_dump(mode="json"))
        base = files.path(body.config_path).parent if body.config_path else files.base_dir
        resolve_ssh_paths(body.ssh, base)
        return operations.start(
            "connection_probe", lambda: services.probe_connection(body.ssh, body.connect_timeout)
        )

    @app.post("/api/systems/boot-entries", status_code=202)
    async def boot_entries(body: BootEntriesBody):
        remember(body.ssh.model_dump(mode="json"))
        base = files.path(body.config_path).parent if body.config_path else files.base_dir
        resolve_ssh_paths(body.ssh, base)
        return operations.start(
            "boot_entries",
            lambda: services.identify_boot_entries(body.ssh, body.connect_timeout),
        )

    @app.post("/api/config/parse")
    def parse(body: DocumentBody):
        return {"document": parse_document(body.text)}

    @app.post("/api/config/render")
    def render(body: RenderBody):
        text = yaml.dump(body.document, Dumper=ConfigDumper, allow_unicode=True, sort_keys=False)
        return {"text": text, "document": parse_document(text)}

    @app.post("/api/config/save")
    def save(body: SaveBody):
        value = files.save(body.path, body.text, body.revision)
        remember(value["document"])
        return value

    @app.post("/api/config/validate")
    def validate(body: SavedBody):
        parsed = services.validate_config(saved(body))
        return {
            "valid": True,
            "machines": len(parsed.machines),
            "state_dir": str(parsed.policy.state_dir),
            "benchmarks": [
                {"id": b.id, "source_sha256": b.source_sha256, "source_subdir": b.source_subdir}
                for b in parsed.benchmarks
            ],
            "warnings": ["UnixBench 可能覆盖 LANG；UB_RESULTDIR 由 AutoBench 管理。"],
        }

    @app.post("/api/inspections", status_code=202)
    async def inspect(body: InspectionBody):
        parsed = await asyncio.to_thread(saved, body, check_sources=False)
        if body.machine is not None and not any(m.id == body.machine for m in parsed.machines):
            raise HTTPException(422, "未知机器 ID")
        return operations.start(body.kind, lambda: services.inspections(parsed, body.machine))

    def build_project(body, *, deploy=False):
        doc = files.load(body.path, body.revision)
        if doc["parse_error"]:
            raise ValueError(doc["parse_error"])
        data = doc["document"]
        remember(data)
        project = Path(doc["path"])
        # Source builds do not require a completed benchmark plan or test machine.
        machines = data.get("machines") or []
        if not deploy:
            valid = {}
            for raw in machines if isinstance(machines, list) else []:
                try:
                    machine = BuildProject(machines=[raw]).machines[0]
                except ValidationError:
                    continue
                # Ambiguous targets cannot be offered for deployment.
                valid[machine.id] = None if machine.id in valid else machine
            machines = [m for m in valid.values() if m is not None]
        parsed = BuildProject(machines=machines, policy=data.get("policy") or {})
        parsed.policy.state_dir = (project.parent / parsed.policy.state_dir.expanduser()).resolve()
        for machine in parsed.machines:
            resolve_ssh_paths(machine.ssh, project.parent)
            for system in machine.systems:
                resolve_ssh_paths(system.ssh, project.parent)
        return parsed

    def software_file(project: Path) -> Path:
        return project.with_name(project.name + ".build-deploy.yaml")

    def load_software(project: Path, revision: Revision | None = None):
        try:
            document = files.load(software_file(project), revision)
        except FileNotFoundError as exc:
            if revision is not None:
                raise ConflictError("软件配置已被删除，请重新加载") from exc
            return build_deploy.SoftwareList(software=[]), None
        if document["parse_error"]:
            raise ValueError("软件配置文件格式错误，请修正后重新加载")
        remember(document["document"])
        return build_deploy.SoftwareList.model_validate(document["document"]), document["revision"]

    def public_settings(settings):
        result = settings.model_dump(mode="json")
        result["workspace_keys"] = {
            item.name: remote_build.key(item.name) for item in settings.software if item.builder
        }
        for builder in result["builders"]:
            for auth in (builder["ssh"], builder["ssh"].get("proxy")):
                if auth and auth.get("password"):
                    auth["password"] = "********"
        for item in result["software"]:
            if item["builder"] is None:
                del item["builder"]
                if item["sync_method"] == "rsync":
                    del item["sync_method"]
            if not item["deploy_files"]:
                del item["deploy_files"]
            if not item["excludes"]:
                del item["excludes"]
        return result

    def restore_passwords(builder, previous):
        old = next((b.ssh for b in previous.builders if b.name == builder.name), None)
        for auth, saved_auth in ((builder.ssh, old), (builder.ssh.proxy, old and old.proxy)):
            if auth and auth.password == "********":
                if not saved_auth or (auth.host, auth.port, auth.username) != (
                    saved_auth.host,
                    saved_auth.port,
                    saved_auth.username,
                ):
                    raise ValueError("连接地址或用户已更改，请重新输入密码")
                auth.password = saved_auth.password
        remember(builder.model_dump())

    @app.post("/api/build-deploy/workspace-key")
    async def workspace_key(body: WorkspaceName):
        return {"key": remote_build.key(body.name)}

    @app.post("/api/build-deploy/probe")
    async def probe_builder(body: BuilderProbe):
        parsed = await asyncio.to_thread(build_project, body)
        project = files.path(body.path)
        previous, _ = await asyncio.to_thread(load_software, project, body.software_revision)
        restore_passwords(body.builder, previous)
        resolve_ssh_paths(body.builder.ssh, project.parent)
        return await remote_build.probe(body.builder, parsed.policy)

    def build_directory(parsed, project):
        return parsed.policy.state_dir / "build-deploy" / remote_build.key(project)

    log_dirs = {}

    def latest_build(parsed, project):
        directory = build_directory(parsed, project)
        record = build_log.latest(directory)
        if record:
            log_dirs[record["id"]] = directory / record["id"]
            return operations.records.get(record["id"], record)
        return None

    @app.post("/api/build-deploy/load")
    async def software_settings(body: SavedBody):
        parsed = await asyncio.to_thread(build_project, body)
        project = files.path(body.path)
        settings, revision = await asyncio.to_thread(load_software, project)
        return {
            **public_settings(settings),
            "revision": revision,
            "project_key": remote_build.key(project),
            "default_root": remote_build.DEFAULT_ROOT,
            "sync_methods": get_args(SyncMethod),
            "deploy_files_supported": True,
            "deploy_command_host": "target",
            "targets": [
                {"machine": machine.id, "system": system.id}
                for machine in parsed.machines
                for system in machine.systems
            ],
            "operation": latest_build(parsed, project),
        }

    @app.post("/api/build-deploy/save")
    def save_software(body: SaveSoftwareBody):
        parsed = build_project(body)
        project = files.path(body.path)
        previous, _ = load_software(project, body.software_revision)
        if previous.builders and "builders" not in body.model_fields_set:
            raise ConflictError("请刷新页面后再修改远程构建配置")
        existing_targets = {(item.name, item.machine, item.system) for item in previous.software}
        for item in body.software:
            if item.machine and (item.name, item.machine, item.system) not in existing_targets:
                item.target(parsed)
        for builder in body.builders:
            restore_passwords(builder, previous)
        settings = build_deploy.SoftwareList(software=body.software, builders=body.builders)
        text = yaml.safe_dump(settings.model_dump(mode="json"), allow_unicode=True, sort_keys=False)
        result = files.save(software_file(project), text, body.software_revision)
        return {"revision": result["revision"], **public_settings(settings)}

    @app.post("/api/build-deploy/run", status_code=202)
    @app.post("/api/build-deploy/recover", status_code=202)
    async def run_software(body: RunSoftwareBody, request: Request):
        parsed = await asyncio.to_thread(build_project, body, deploy=body.action != "build")
        project = files.path(body.path)
        settings, _ = await asyncio.to_thread(load_software, project, body.software_revision)
        software = next((item for item in settings.software if item.name == body.name), None)
        if software is None:
            raise HTTPException(404, "找不到已保存的软件")
        if body.action != "build":
            software.target(parsed)
        software.commands(body.action)
        source = files.path(software.source_dir)
        if not source.is_dir():
            raise HTTPException(422, "AutoBench 主机上不存在此源码目录")
        directory = build_directory(parsed, project)
        key = (str(parsed.policy.state_dir), f"software-source:{source}")
        previous = latest_build(parsed, project)
        if key in operations.active or (previous and previous["status"] == "running"):
            raise HTTPException(409, "此项目或源码目录已有正在执行的构建部署任务")
        resume = request.url.path.endswith("/recover")
        run_id = uuid.uuid4().hex
        builder = next((b for b in settings.builders if b.name == software.builder), None)
        details = {
            "project": str(project),
            "source": str(source),
            "name": software.name,
            "machine": software.machine,
            "system": software.system,
            "action": body.action,
            "phase": "checking" if body.action == "deploy" else "building",
            "outputs": {},
            "revision": body.revision,
            "software_revision": body.software_revision,
        }
        if resume:
            if (
                not previous
                or not builder
                or not previous["details"].get("recoverable")
                or (
                    previous["id"] != body.operation_id
                    or any(
                        details[k] != previous["details"][k]
                        for k in ("revision", "software_revision", "name", "action", "source")
                    )
                )
            ):
                raise ConflictError("任务状态或配置已更改，无法安全恢复")
            details = {**previous["details"], "phase": "reconnecting"}
            details.pop("finished", None)
            details.pop("error_stage", None)
            run_id = previous["id"]
        elif body.operation_id:
            raise ValueError("新任务不能指定任务编号")
        with secrets_lock:
            journal = build_log.Journal(directory, secrets.copy())
        remote = None
        protected = {project, software_file(project), parsed.policy.state_dir}
        for entry in settings.builders:
            resolve_ssh_paths(entry.ssh, project.parent)
            protected.update(entry.ssh.client_keys)
        for machine in parsed.machines:
            protected.update(machine.ssh.client_keys)
            for system in machine.systems:
                protected.update(machine.connection(system).client_keys)
        if builder:
            remote = remote_build.RemoteBuild(
                builder, parsed.policy, project, software, run_id, journal.progress
            )
            details.update(builder=builder.name, host=builder.ssh.host)
            if body.action != "deploy":
                details["build_id"] = run_id
                details["sync_method"] = software.sync_method
            if not resume:
                details["phase"] = "connecting"
            if resume:
                remote.root = PurePosixPath(details["work_dir"]).parent
                journal.replay = True
        log_dirs[run_id] = directory / run_id

        async def execute():
            try:
                if details.get("cancel_requested"):
                    raise asyncio.CancelledError
                await build_deploy.execute(
                    parsed,
                    software,
                    source,
                    body.action,
                    journal.progress,
                    remote,
                    protected,
                    resume,
                )
            except asyncio.CancelledError:
                # A service shutdown only detaches the watcher. An explicit cancellation
                # must also stop the detached worker, including a recovered submission.
                if (
                    remote
                    and details.get("cancel_requested")
                    and details.get("submitted")
                    and not details.get("remote_ended")
                ):
                    code = await remote.cancel()
                    if code is not None:
                        # Completion can win the race with the stop request. Keep the
                        # actual build result, but never proceed to deployment.
                        journal.progress(exit_code=code)
                        if code:
                            raise RemoteError(f"构建命令失败，退出码 {code}")
                        if body.action == "build":
                            return
                raise

        return operations.start(
            "build_deploy",
            execute,
            key=key,
            details=details,
            operation_id=run_id,
            journal=journal,
            created=previous["created"] if resume else None,
        )

    @app.post("/api/build-deploy/cancel", status_code=202)
    async def cancel_software(body: CancelSoftwareBody):
        return operations.cancel_build(body.operation_id)

    @app.get("/api/build-deploy/log/{operation_id}/{phase}")
    def build_output(
        operation_id: str,
        phase: Literal["building", "transferring", "deploying"],
        offset: int = Query(0, ge=0),
        download: bool = False,
    ):
        if operation_id not in log_dirs:
            raise HTTPException(404, "未找到任务日志")
        path = log_dirs[operation_id] / (phase + ".log")
        if not path.is_file() or path.is_symlink():
            raise HTTPException(404, "此阶段没有可用日志")
        if download:
            return FileResponse(
                path, filename=f"{operation_id}-{phase}.log", media_type="text/plain"
            )
        with path.open("rb") as stream:
            stream.seek(offset)
            chunk = stream.read(build_log.LIMIT)
            try:
                text = chunk.decode()
            except UnicodeDecodeError as exc:
                if exc.reason != "unexpected end of data":
                    raise ValueError("请从完整字符的起始位置读取日志") from exc
                text = chunk[: exc.start].decode()
            return {
                "text": text,
                "offset": offset + len(text.encode()),
                "size": path.stat().st_size,
            }

    @app.get("/api/operations")
    async def list_operations():
        return list(operations.records.values())

    @app.get("/api/operations/{operation_id}")
    async def operation(operation_id: str):
        if operation_id not in operations.records:
            raise HTTPException(404, "操作不存在；服务重启后请从运行记录恢复")
        return operations.records[operation_id]

    @app.get("/api/runs")
    def runs(state_dir: str | None = None):
        directory = files.path(state_dir or default_state)
        if not (directory / "state.sqlite3").exists():
            return []
        with store_at(str(directory)) as store:
            history.recover(store)
            result = store.runs()
            for item in result:
                key = (str(store.directory), item["id"])
                eligible = (
                    key not in operations.active
                    and key not in history_active
                    and history.allowed(store, item["id"], item["status"])
                )
                item.update(can_delete=eligible, can_merge=eligible)
            return result

    @contextmanager
    def reserve_history(directory: Path, run_ids: list[str]):
        keys = {(str(directory), run_id) for run_id in run_ids}
        if keys & (operations.active | history_active):
            raise history.HistoryConflict("部分运行正在使用，请稍后重试")
        history_active.update(keys)
        try:
            yield
        finally:
            history_active.difference_update(keys)

    @app.post("/api/runs/merge", status_code=201)
    async def merge_runs(body: MergeRunsBody):
        if len(set(body.run_ids)) != len(body.run_ids):
            raise HTTPException(422, "请选择不同的运行记录")
        directory = files.path(body.state_dir)

        def work():
            with store_at(str(directory)) as store:
                for run_id in body.run_ids:
                    try:
                        remember(json.loads(store.run(run_id)["config"]))
                    except AutoBenchError:
                        raise FileNotFoundError(f"运行记录不存在：{run_id}") from None
                run_id = history.merge(store, body.run_ids, clean)
                return {"run_id": run_id, "state_dir": str(store.directory)}

        with reserve_history(directory, body.run_ids):
            return await asyncio.to_thread(work)

    @app.post("/api/runs", status_code=202)
    async def run(body: SavedBody):
        parsed = await asyncio.to_thread(saved, body)
        run_id = services.create_run(parsed)
        directory = str(parsed.policy.state_dir)
        task = operations.start(
            "run",
            lambda: services.execute_run(run_id, parsed.policy.state_dir, report=lambda _: None),
            run_id=run_id,
            key=(directory, run_id),
        )
        return {"run_id": run_id, "state_dir": directory, "operation": task}

    @app.get("/api/runs/{run_id}")
    def status(run_id: RunID, state_dir: str | None = None):
        with store_at(state_dir) as store:
            remember(json.loads(store.run(run_id)["config"]))
            result = services.run_status(store, run_id)
            result["plan_name"] = store.run_plan_name(run_id)
            result["state_dir"] = str(store.directory)
            result["controller_active"] = False
            try:
                with store.run_lock(run_id):
                    pass
            except AutoBenchError:
                result["controller_active"] = True
            for job in result["jobs"]:
                job["reason"] = clean(job["reason"])
            key = (str(store.directory), run_id)
            eligible = (
                not result["controller_active"]
                and key not in operations.active
                and key not in history_active
                and history.allowed(store, run_id, result["status"])
            )
            result.update(can_delete=eligible, can_merge=eligible)
            return result

    @app.post("/api/runs/{run_id}/delete")
    async def delete_run(run_id: RunID, body: ControlBody):
        directory = files.path(body.state_dir)

        def work():
            with store_at(str(directory)) as store:
                return history.delete(store, run_id)

        with reserve_history(directory, [run_id]):
            return await asyncio.to_thread(work)

    @app.post("/api/runs/{run_id}/rename")
    def rename_run(run_id: RunID, body: RenameRunBody):
        with store_at(body.state_dir) as store:
            store.rename_run(run_id, body.plan_name)
        return {"run_id": run_id, "plan_name": body.plan_name}

    @app.post("/api/runs/{run_id}/{action}", status_code=202)
    async def control(
        run_id: RunID, action: Literal["resume", "fetch", "cancel"], body: ControlBody
    ):
        with store_at(body.state_dir) as store:
            row = store.run(run_id)
            directory = store.directory
            if row["status"] == "merged":
                raise HTTPException(409, "合并记录是只读快照")
            if (str(directory), run_id) in history_active:
                raise HTTPException(409, "此运行的本地文件正在处理")
            store.require_executable(run_id)
            remember(json.loads(row["config"]))
            if action == "cancel":
                store.request_cancel(run_id)
                try:
                    with store.run_lock(run_id):
                        pass
                except AutoBenchError:
                    return {"status": "cancel_requested", "run_id": run_id}
                if (str(directory), run_id) in operations.active:
                    return {"status": "cancel_requested", "run_id": run_id}
            else:
                try:
                    with store.run_lock(run_id):
                        pass
                except AutoBenchError as exc:
                    raise HTTPException(409, "已有控制端正在执行此运行") from exc
        return operations.start(
            action,
            lambda: services.execute_run(
                run_id,
                directory,
                fetch_only=action == "fetch",
                cancel=action == "cancel",
                report=lambda _: None,
            ),
            run_id=run_id,
            key=(str(directory), run_id),
        )

    @app.get("/api/runs/{run_id}/events")
    def events(
        run_id: RunID,
        state_dir: str | None = None,
        after: Annotated[int, Query(ge=0)] = 0,
    ):
        with store_at(state_dir) as store:
            row = store.run(run_id)
            remember(json.loads(row["config"]))
            merged = row["status"] == "merged"
            sources = (
                {source["key"]: source["run_id"] for source in store.merge_sources(run_id)}
                if merged
                else {}
            )
            result = store.events(run_id, after, limit=500, with_source=merged)
            for event in result:
                event["message"] = clean(event["message"])
                if merged:
                    event["source_run_id"] = sources[event.pop("source_key")]
            return result

    def result_root(run_id: str, state_dir: str | None) -> Path:
        with store_at(state_dir) as store:
            root = store.result_directory(run_id)
        base = root.parent
        if any(path.is_symlink() for path in (base, *base.parents)):
            raise HTTPException(403, "结果目录不允许经过符号链接")
        if root.is_symlink():
            raise HTTPException(403, "结果目录不允许使用符号链接")
        if not root.is_dir():
            raise HTTPException(404, "结果尚未回收")
        return root

    def artifact(root: Path, name: str) -> Path:
        try:
            path = result_path(root, name)
        except UnsafeArtifactPath as exc:
            raise HTTPException(403, str(exc)) from exc
        if not path.is_file():
            raise HTTPException(404, "产物不存在")
        return path

    def run_report(
        run_id: str,
        state_dir: str | None,
        baseline: str | None,
        aggregation: ScoreAggregation,
        metric: ReportMetric,
    ) -> dict:
        root = result_root(run_id, state_dir)
        with store_at(state_dir) as store:
            config = None if store.run(run_id)["status"] == "merged" else store.config(run_id)
            jobs = store.jobs(run_id)
        try:
            return build_report(
                run_id, config, jobs, root, baseline, aggregation=aggregation, metric=metric
            )
        except UnsafeArtifactPath as exc:
            raise HTTPException(403, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @app.get("/api/runs/{run_id}/report")
    def report(
        run_id: RunID,
        state_dir: str | None = None,
        baseline: str | None = None,
        aggregation: ScoreAggregation = "mean",
        metric: ReportMetric = "index",
    ):
        return run_report(run_id, state_dir, baseline, aggregation, metric)

    @app.get("/api/runs/{run_id}/report.xlsx")
    def download_report(
        run_id: RunID,
        state_dir: str | None = None,
        baseline: str | None = None,
        aggregation: ScoreAggregation = "mean",
        metric: ReportMetric = "index",
    ):
        value = report_workbook(run_report(run_id, state_dir, baseline, aggregation, metric))
        return Response(
            value,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="unixbench-{run_id}.xlsx"'},
        )

    @app.get("/api/runs/{run_id}/artifacts")
    def artifacts(run_id: RunID, state_dir: str | None = None):
        root = result_root(run_id, state_dir)
        result = []
        for path in sorted(root.rglob("*")):
            name = path.relative_to(root).as_posix()
            if any(part.startswith(".") for part in path.relative_to(root).parts):
                continue
            try:
                checked = artifact(root, name)
            except HTTPException:
                continue
            result.append({"path": name, "size": checked.stat().st_size})
        return result

    @app.get("/api/runs/{run_id}/artifact")
    def download_artifact(
        run_id: RunID,
        path: str,
        state_dir: str | None = None,
        preview: bool = False,
    ):
        selected = artifact(result_root(run_id, state_dir), path)
        if preview:
            if selected.suffix.lower() in {".html", ".htm", ".svg"}:
                raise HTTPException(415, "此类报告请下载查看")
            with selected.open("rb") as stream:
                value = stream.read(256 * 1024 + 1)
            truncated = len(value) > 256 * 1024
            text = value[: 256 * 1024].decode("utf-8", errors="replace")
            return {"text": text, "truncated": truncated}
        return FileResponse(selected, media_type="application/octet-stream", filename=selected.name)

    @app.get("/api/runs/{run_id}/archive")
    def download_archive(run_id: RunID, state_dir: str | None = None):
        root = result_root(run_id, state_dir)
        temporary = tempfile.NamedTemporaryFile(prefix="autobench-", suffix=".zip", delete=False)
        target = Path(temporary.name)
        temporary.close()
        try:
            with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                for path in sorted(root.rglob("*")):
                    name = path.relative_to(root).as_posix()
                    if any(part.startswith(".") for part in path.relative_to(root).parts):
                        continue
                    try:
                        selected = artifact(root, name)
                    except HTTPException:
                        continue
                    archive.write(selected, f"{run_id}/{name}")
        except BaseException:
            target.unlink(missing_ok=True)
            raise
        return FileResponse(
            target,
            media_type="application/zip",
            filename=f"autobench-{run_id}.zip",
            background=BackgroundTask(target.unlink, missing_ok=True),
        )

    from autobench.performance.api import mount

    stop_performance = mount(app, files, default_state, saved, load_software, runs, clean)

    @app.get("/")
    def index():
        return FileResponse(STATIC / "index.html")

    @app.get("/favicon.ico", include_in_schema=False)
    def favicon():
        return Response(status_code=204)

    app.mount("/static", StaticFiles(directory=STATIC), name="static")
    return app
