"""Performance engineering routes, mounted under the existing web access middleware."""

import asyncio
import re
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import Field

from autobench import services
from autobench.build_deploy import SoftwareList
from autobench.config import Model, inspect_archive, resolve_ssh_paths
from autobench.errors import AutoBenchError
from autobench.performance import diagnostics, goals, harness
from autobench.performance.actions import Actions
from autobench.performance.controller import Controller, configuration_error
from autobench.performance.store import (
    ACTIVE,
    CLOSED,
    DELETABLE,
    Journal,
    Settings,
    scrub,
    sensitive_env,
)
from autobench.storage import FileLock
from autobench.web.files import ConflictError


class Message(Model):
    text: str = Field(min_length=1, max_length=16000)


class Answer(Model):
    id: str
    selected: list[str]
    custom: str = Field(default="", max_length=16000)


class Reply(Model):
    request_id: str
    answers: list[Answer] = Field(min_length=1)


class Decision(Model):
    authorized: bool = False


class Project(Model):
    path: str
    revision: str


class DeleteTask(Model):
    path: str
    updated: float


def mount(app, files, default_state, saved, load_software, runs, clean):
    router = APIRouter(prefix="/api/performance")
    controllers = {}

    async def shutdown():
        jobs = [c for c in controllers.values() if not c.job.done()]
        for c in jobs:
            if c.t["status"] == "running":
                c.request("pause")
            c.job.cancel()
        await asyncio.gather(*(c.job for c in jobs), return_exceptions=True)

    def preferences():
        return Journal(Path(default_state))

    @router.get("/settings")
    def settings():
        return dict(**preferences().settings().public(), available=harness.available())

    @router.put("/settings")
    def update(body: Settings):
        return preferences().settings(body, save=True).public()

    @router.post("/settings/test")
    async def test(body: Settings):
        await harness.ask(preferences().settings(body), "只回答 OK。")
        return {"ok": True}

    def environment(spec):
        parsed = saved(spec, check_sources=False)
        config = goals.subset(parsed, spec.systems, spec.benchmark)
        inspect_archive(config.benchmarks[0])
        services.validate_config(config)
        project = files.path(spec.path)
        spec.path = str(project)
        state = config.policy.state_dir
        db = Journal(state)
        model = preferences().settings()
        secrets = [model.api_key]
        software = SoftwareList(software=[])
        protected = {
            project,
            project.with_name(project.name + ".build-deploy.yaml"),
            state,
            Path(default_state) / "performance",
        }
        if spec.software:
            software, _ = load_software(project, spec.software_revision)
            software.software = [s for s in software.software if s.name in spec.software]
            if len(software.software) != len(spec.software):
                raise ValueError("找不到已保存的软件")
            for s in software.software:
                s.source_dir = str(files.path(s.source_dir))
                if Path(s.source_dir).is_relative_to(db.root.resolve()):
                    raise ValueError("关联软件的原始源码不能位于性能任务数据目录内")
                if f"{s.machine}/{s.system}" != spec.target:
                    raise ValueError("软件部署目标必须与优化目标一致")
                s.commands("build_and_deploy")
            for b in software.builders:
                resolve_ssh_paths(b.ssh, project.parent)

        def protect(ssh):
            protected.update(ssh.client_keys)
            for auth in (ssh, ssh.proxy):
                if auth and auth.password:
                    secrets.append(auth.password)

        for builder in software.builders:
            protect(builder.ssh)
        for machine in parsed.machines:
            protect(machine.ssh)
            for system in machine.systems:
                protect(machine.connection(system))
                secrets.extend(v for k, v in system.env.items() if sensitive_env(k, v))
        for b in parsed.benchmarks:
            secrets.extend(v for k, v in b.env.items() if sensitive_env(k, v))
        if not model.api_key:
            raise ValueError("请先在模型设置中保存 API Key")
        if not harness.available():
            raise ValueError(harness.DEPENDENCY_ERROR)
        for key in ("goal", "context", "name"):
            setattr(spec, key, scrub(getattr(spec, key), secrets))
        return db, config, software, protected, model, secrets

    @router.post("/project")
    def project(body: Project):
        config = saved(body, check_sources=False)
        software, revision = load_software(files.path(body.path))
        state = str(config.policy.state_dir)
        return dict(
            state_dir=state,
            software_revision=revision,
            software=[
                dict(name=s.name, target=f"{s.machine}/{s.system}")
                for s in software.software
                if s.build_command.strip() and (s.deploy_command.strip() or s.deploy_files)
            ],
            systems=[f"{m.id}/{s.id}" for m in config.machines for s in m.systems if s.enabled],
            benchmarks=[b.id for b in config.benchmarks],
            runs=[
                r
                for r in runs(state)
                if r["status"] in {"succeeded", "failed", "cancelled", "merged"}
            ],
        )

    def journal(state_dir):
        return Journal(files.path(state_dir), create=False)

    def reconcile(db, t):
        # Older controllers kept the step results but only reported a generic error.
        op = t["operation"]
        if (
            t["error"] == "配置应用或核验失败，请检查实际状态"
            and op
            and op["tool"] == "apply_configuration"
            and op["status"] == "failed"
            and t["changes"]
            and t["changes"][-1].get("command") == op["params"]["command"]
        ):
            if error := configuration_error(t["changes"][-1]):
                t["error"] = op["error"] = error
        if t["status"] in ACTIVE and t["id"] not in controllers:
            try:
                with FileLock(db.root / t["id"] / "controller.lock"):
                    if t["started"]:
                        t["elapsed"] += max(0, t["updated"] - t["started"])
                    t.update(status="paused", started=None, error="服务已中断，请核对操作后继续。")
                    db.save(t, "state", t["error"])
            except AutoBenchError:
                pass
        return t

    def public(t, detail=True):
        spec = t["spec"]
        item = {
            k: t[k]
            for k in (
                "id",
                "status",
                "phase",
                "iteration",
                "created",
                "updated",
                "elapsed",
                "started",
                "error",
                "handled",
            )
        }
        item.update(
            {
                k: spec[k]
                for k in (
                    "name",
                    "target",
                    "benchmark",
                    "goal",
                    "systems",
                    "software",
                )
            }
        )
        item["can_delete"] = t["status"] in DELETABLE
        if detail:
            op = t["operation"]
            controller = controllers.get(t["id"])
            item.update(
                question=controller.question if controller and t["status"] == "running" else None,
                operation={
                    k: v
                    for k, v in (op or {}).items()
                    if k in ("id", "tool", "status", "phase", "run_id", "error", "started")
                },
                baseline={k: v["run_id"] for k, v in t["baseline"].items()},
                pending_assessment=t.get("pending_assessment"),
                pending_diagnostics=diagnostics.pending(t),
                assessment=t.get("assessment"),
                proposal=t["proposal"],
                changes=t["changes"],
                context=spec["context"],
            )
            if op and op.get("params", {}).get("description"):
                item["operation"]["description"] = op["params"]["description"]
        return item

    @router.get("/tasks")
    async def listing(path: str, state_dir: str):
        if not (files.path(state_dir) / "performance/tasks.sqlite3").is_file():
            return []
        db = journal(state_dir)
        return [public(reconcile(db, t), False) for t in db.tasks(str(files.path(path)))]

    @router.post("/tasks", status_code=201)
    def create(body: goals.TaskSpec):
        db, config, *_ = environment(body)
        body.name = body.name.strip() or f"{body.target} · {body.benchmark}"
        if len(body.name.splitlines()) != 1:
            raise ValueError("任务名称必须为单行")
        return public(db.new(body, config.benchmarks[0].source_sha256))

    @router.get("/tasks/{key}")
    async def detail(key: str, state_dir: str):
        db = journal(state_dir)
        item = public(reconcile(db, db.load(key)))
        # A long tool sequence can push the last message outside the timeline page.
        latest = db.records(key, "agent", latest=True, limit=1)
        item["latest_agent"] = latest[0] if latest else None
        return item

    @router.post("/tasks/{key}/template")
    def template(key: str, body: Project):
        config = saved(body, check_sources=False)
        spec = journal(config.policy.state_dir).load(key)["spec"]
        if spec["path"] != str(files.path(body.path)):
            raise FileNotFoundError("当前项目中未找到该优化任务")
        # Copy only user inputs. In particular, an automatically collected
        # baseline must not become a pinned run in the new task.
        return {
            field: spec[field]
            for field in (
                "initial",
                "systems",
                "target",
                "benchmark",
                "software",
                "goal",
                "context",
            )
        }

    @router.post("/tasks/{key}/delete")
    async def delete_task(key: str, state_dir: str, body: DeleteTask):
        if key in controllers:
            raise ConflictError("任务仍在执行，请暂停或停止后再删除")
        db = journal(state_dir)
        return await asyncio.to_thread(db.delete, key, str(files.path(body.path)), body.updated)

    @router.get("/tasks/{key}/{section}")
    def records(
        key: str,
        section: Literal["events", "prompts", "memory", "iterations", "artifacts"],
        state_dir: str,
        after: int = Query(default=0, ge=0),
        before: int | None = Query(default=None, ge=1, le=2**63 - 1),
        latest: bool = False,
        summary: bool = False,
        view: Literal["grouped", "focus", "history"] | None = None,
        keyword: str | None = None,
        category: str | None = None,
        limit: int = Query(default=100, ge=1, le=200),
    ):
        db = journal(state_dir)
        db.load(key)
        if section == "memory" and (view or keyword or category):
            matches = db.memory(key).search(
                view=view,
                include_history=view == "history",
                keyword=keyword,
                category=category,
                after=after,
            )
            rows = [r for r in matches if before is None or r["seq"] < before]
            return rows[-limit:] if latest else rows[:limit]
        kind = {
            "events": None,
            "prompts": "prompt",
            "memory": "memory",
            "iterations": "iteration",
            "artifacts": "artifact",
        }[section]
        return db.records(
            key,
            kind,
            after,
            limit,
            latest=latest,
            before=before,
            prompt_summary=section == "events" or summary,
        )

    @router.get("/tasks/{key}/artifacts/{name}")
    def artifact(key: str, name: str, state_dir: str):
        db = journal(state_dir)
        db.load(key)
        if not re.fullmatch(r"iteration-\d+-[a-f0-9]{32}\.(?:patch|txt|svg|folded)", name):
            raise HTTPException(404, "未知补丁")
        root = db.root / key / "artifacts"
        path = root / name
        if not path.is_file() or path.resolve() != path:
            raise HTTPException(404, "未找到补丁")
        return FileResponse(path, filename=name, media_type="application/octet-stream")

    @router.post("/tasks/{key}/messages")
    async def message(key: str, state_dir: str, body: Message):
        db = journal(state_dir)
        t = db.load(key)
        if t["status"] in CLOSED or not body.text.strip():
            raise ConflictError("任务已结束或消息为空")
        controller = controllers.get(key)
        secrets = controller.secrets if controller else [preferences().settings().api_key]
        text = scrub(clean(body.text.strip()), secrets)
        seq = db.record(t, "message", text)
        db.record(t, "memory", dict(category="人工指导", text=text))
        return dict(seq=seq)

    @router.post("/tasks/{key}/answers")
    async def answer(key: str, state_dir: str, body: Reply):
        controller = controllers.get(key)
        if not controller or controller.db.state != files.path(state_dir):
            raise ConflictError("任务未在运行，请刷新任务详情")
        controller.respond(
            body.request_id, [a.model_dump(exclude_defaults=True) for a in body.answers]
        )
        return {"answered": True}

    @router.post("/tasks/{key}/{action}")
    async def control(
        key: str,
        action: Literal["start", "resume", "pause", "stop"],
        state_dir: str,
        body: Decision,
    ):
        db = journal(state_dir)
        t = reconcile(db, db.load(key))
        c = controllers.get(key)
        if action in {"pause", "stop"}:
            if c and c.db.state == db.state and t["status"] == "running":
                c.request(action)
                return public(c.t)
            if action == "stop" and t["status"] in {"pending", "paused", "blocked"}:
                t.update(status="stopped")
                db.save(t, "state", "已停止")
                return public(t)
            raise ConflictError("当前任务无法执行该操作")
        if c or t["status"] not in ({"pending"} if action == "start" else {"paused", "blocked"}):
            raise ConflictError("任务状态已更改")
        if not body.authorized:
            raise ValueError("请核对优化目标并授权执行")
        spec = goals.TaskSpec.model_validate(t["spec"])
        new, config, software, protected, model, secrets = await asyncio.to_thread(
            environment, spec
        )
        if key in controllers:
            raise ConflictError("任务已启动")
        if db.load(key)["updated"] != t["updated"]:
            raise ConflictError("任务已更新，请刷新后重试")
        if db.state != new.state or config.benchmarks[0].source_sha256 != t["digest"]:
            raise ConflictError("任务状态目录或测试源码已变化")
        actions = Actions(db.root / key, config, software, protected)
        controller = Controller(db, t, actions, model, secrets)
        controller.begin()
        controllers[key] = controller
        controller.job.add_done_callback(lambda _: controllers.pop(key, None))
        return public(t)

    app.include_router(router)
    return shutdown
