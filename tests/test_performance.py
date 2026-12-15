import asyncio
import json
import time
from contextlib import asynccontextmanager, closing
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from fastapi.testclient import TestClient
from test_reports import TEST_ORDER, unixbench_text, write_round

from autobench import history, services
from autobench.build_deploy import Software
from autobench.config import Policy
from autobench.errors import ConnectionLost, RemoteError
from autobench.performance import goals, harness, tool_policy
from autobench.performance.actions import Actions
from autobench.performance.store import Journal, scrub
from autobench.storage import FileLock, Store
from autobench.web import create_app

API = "/api/performance"
TARGET = "host1/os2"
SYSTEMS = ["host1/os1", TARGET]


def complete(store, run_id, total=100):
    for job in store.jobs(run_id):
        write_round(
            store.result_directory(run_id),
            job["system"],
            job["repetition"],
            unixbench_text(total=total),
            machine=job["machine"],
        )
        store.update(job["id"], "succeeded")
    return store.summarize(run_id)


def test_default_settle_time_matches_frozen_partial_runs(config):
    config.policy = Policy(state_dir=config.policy.state_dir, output_dir=config.policy.output_dir)
    with closing(Store(config.policy.state_dir)) as store:
        ids = [store.create(config) for _ in range(2)]
        for key in ids:
            for job in store.jobs(key):
                write_round(
                    store.result_directory(key), job["system"], 1, unixbench_text(partial=True)
                )
                store.update(job["id"], "succeeded")
            store.summarize(key)
        merged = history.merge(store, ids, lambda x: x)
        for key in [ids[0], merged]:
            baseline = goals.collect(config, key)
            assert set(baseline) == set(SYSTEMS)
            assert all(s["partial"] for s in baseline[TARGET]["scores"])
        config.policy.settle_seconds += 0.5
        assert not goals.collect(config, ids[0])
        assert not goals.collect(config, merged)


def test_official_runs_expose_all_available_scores(config):
    config.benchmarks[0].repetitions = 2
    with closing(Store(config.policy.state_dir)) as store:
        ids = [store.create(config) for _ in range(2)]
        for key in ids:
            complete(store, key)
        merged = history.merge(store, ids, lambda x: x)
        baseline = goals.collect(config, merged)
        assert set(baseline) == set(SYSTEMS)
        scores = baseline[TARGET]["scores"]
        assert any(s["metric"] == "result" and s["test"] == TEST_ORDER[0] for s in scores)
        total = next(s for s in scores if s["test"] is None and s["copies"] == 1)
        assert total["mean"] == total["median"] == 100
        assert len(total["samples"]) >= 2
        store.update(store.jobs(ids[1])[0]["id"], "failed")
        assert set(goals.collect(config, ids[1])) == {TARGET}
        config.benchmarks[0].args = ["-c", "1"]
        assert not goals.collect(config, ids[1])


@pytest.fixture
def api(tmp_path, config, monkeypatch):
    path = tmp_path / "project.yaml"
    path.write_text(config.model_dump_json())
    monkeypatch.setattr(harness, "available", lambda: True)
    with TestClient(
        create_app(state_dir=config.policy.state_dir), base_url="http://127.0.0.1"
    ) as client:
        meta = client.post("/api/config/load", json={"path": str(path)}).json()
        info = {"path": str(path), "revision": meta["revision"]}
        assert client.post(API + "/project", json=info).json()["systems"] == SYSTEMS
        response = client.put(API + "/settings", json={"api_key": "fixture-model-secret"})
        assert response.status_code == 200
        assert "fixture-model-secret" not in response.text
        data = dict(
            **info,
            systems=SYSTEMS,
            target=TARGET,
            benchmark="ub",
            goal="比对照提升 5%",
        )
        yield client, data, {"state_dir": str(config.policy.state_dir)}


def wait(client, url, query, status):
    end = time.monotonic() + 5
    while time.monotonic() < end:
        task = client.get(url, params=query).json()
        if task["status"] == status:
            return task
        time.sleep(0.01)
    pytest.fail(str(task))


def test_model_reasoning_effort(api, monkeypatch):
    client, _, _ = api
    url = API + "/settings"
    assert client.get(url).json()["reasoning_effort"] is None

    async def ask(settings, prompt):
        assert settings.reasoning_effort == "max"
        assert settings.api_key == "fixture-model-secret"
        return "OK"

    monkeypatch.setattr(harness, "ask", ask)
    assert client.post(url + "/test", json={"reasoning_effort": "max"}).json() == {"ok": True}
    assert client.get(url).json()["reasoning_effort"] is None
    for effort in ("off", "low", "high", "max", None):
        saved = client.put(url, json={"reasoning_effort": effort}).json()
        assert saved["reasoning_effort"] == effort
        assert saved["configured"] and "api_key" not in saved
        assert client.get(url).json()["reasoning_effort"] == effort
    assert client.put(url, json={"reasoning_effort": "medium"}).status_code == 422
    assert client.post(url + "/test", json={"reasoning_effort": "invalid"}).status_code == 422


def test_goal_privacy_and_authorization(api, monkeypatch):
    assert scrub("password=secret\nBearer abc\nprivate", ["private"]).count("已隐藏") == 3
    client, body, q = api
    assert "fixture-model-secret" not in client.get(API + "/settings").text
    assert (
        client.put(API + "/settings", json={"base_url": "https://example.invalid"}).status_code
        == 422
    )

    async def ask(settings, prompt):
        pytest.fail("creating tasks must not send prompts to the model")

    monkeypatch.setattr(harness, "ask", ask)
    assert client.post(API + "/goals/parse", json=body).status_code == 404
    assert client.post(API + "/tasks", json={**body, "target": "another"}).status_code == 422
    task = client.post(API + "/tasks", json=body).json()
    assert task["goal"] == body["goal"] and "conditions" not in task
    url = API + "/tasks/" + task["id"]
    assert client.post(url + "/start", params=q, json={}).status_code == 422
    assert client.post(url + "/stop", params=q, json={}).json()["status"] == "stopped"
    assert client.post(url + "/resume", params=q, json={"authorized": True}).status_code == 409


def test_task_template_only_returns_project_inputs(api, config, tmp_path, monkeypatch):
    from autobench.web.files import revision

    client, body, q = api
    project = dict(path=body["path"], revision=body["revision"])
    task = client.post(API + "/tasks", json=dict(**body, context="保留的资料")).json()
    journal = Journal(config.policy.state_dir)
    saved = journal.load(task["id"])
    saved.update(
        status="stopped",
        baseline={TARGET: {"run_id": "automatic"}},
        iteration=3,
        changes=[{"command": "private"}],
    )
    journal.save(saved)
    monkeypatch.setattr(harness, "available", lambda: False)
    url = API + "/tasks/" + task["id"] + "/template"
    response = client.post(url, json=project)
    assert response.json() == dict(
        initial=None,
        systems=SYSTEMS,
        target=TARGET,
        benchmark=body["benchmark"],
        software=[],
        goal=body["goal"],
        context="保留的资料",
    )
    assert journal.load(task["id"]) == saved
    other = tmp_path / "other.yaml"
    text = Path(body["path"]).read_text()
    other.write_text(text)
    assert client.post(url, json=dict(path=str(other), revision=revision(text))).status_code == 404
    assert client.post(url, json={**project, "revision": "0" * 64}).status_code == 409
    assert client.post(
        API + "/tasks/" + task["id"] + "/delete",
        params=q,
        json=dict(path=body["path"], updated=saved["updated"]),
    ).is_success
    assert client.post(url, json=project).status_code == 404


@pytest.mark.parametrize(
    "status", ["pending", "paused", "blocked", "stopped", "succeeded", "failed"]
)
def test_delete_task_only_removes_its_local_data(api, config, status):
    client, body, q = api
    journal = Journal(config.policy.state_dir)
    with closing(Store(config.policy.state_dir)) as store:
        run = store.create(config)
        complete(store, run)
        results = store.result_directory(run)
    key, other = [
        client.post(API + "/tasks", json={**body, "initial": run}).json()["id"] for _ in range(2)
    ]
    task = journal.load(key)
    task["status"] = status
    journal.save(task)
    root = journal.root / key
    if status != "pending":
        (root / "artifacts").mkdir(parents=True)
        (root / "artifacts/change.patch").write_text("fixture")
        (root / "source").symlink_to(results, target_is_directory=True)
    url = API + "/tasks/" + key
    assert client.get(url, params=q).json()["can_delete"]
    request = dict(path=body["path"], updated=task["updated"])
    response = client.post(url + "/delete", params=q, json=request)
    assert response.json() == {"id": key, "cleanup_pending": False}
    assert client.get(url, params=q).status_code == 404
    assert client.post(url + "/delete", params=q, json=request).status_code == 404
    assert not root.exists() and not journal.records(key)
    with pytest.raises(FileNotFoundError):
        journal.record(task, "message", "late message")
    assert journal.records(other) and journal.load(other)["status"] == "pending"
    assert journal.settings().api_key == "fixture-model-secret"
    assert Path(body["path"]).is_file() and results.is_dir()
    with closing(Store(config.policy.state_dir)) as store:
        assert store.run(run)["status"] == "succeeded"


def test_delete_rejects_busy_stale_foreign_and_unsafe_tasks(api, config, tmp_path):
    client, body, q = api
    journal = Journal(config.policy.state_dir)
    key = client.post(API + "/tasks", json=body).json()["id"]
    task = journal.load(key)
    url = API + "/tasks/" + key
    request = dict(path=body["path"], updated=task["updated"])

    def remove(**changes):
        return client.post(url + "/delete", params=q, json={**request, **changes}).status_code

    assert remove(path=str(tmp_path / "other.yaml")) == 404
    root = journal.root / key
    root.symlink_to(tmp_path, target_is_directory=True)
    assert remove() == 403
    root.unlink()
    with FileLock(root / "controller.lock"):
        assert remove() == 409
        for status in ("running", "stopping", "pausing"):
            task["status"] = status
            journal.save(task)
            assert not client.get(url, params=q).json()["can_delete"]
            assert remove(updated=task["updated"]) == 409
    task["status"] = "paused"
    journal.save(task)
    assert remove() == 409
    assert root.is_dir() and journal.load(key)["status"] == "paused" and journal.records(key)


def test_closed_loop(api, config, monkeypatch):
    from threading import Event

    client, body, q = api
    runs = []
    assessing = Event()

    async def execute(key, state_dir, **kw):
        with closing(Store(state_dir)) as store:
            runs.append([j["system"] for j in store.jobs(key)])
            return complete(store, key, total=[100, 101, 105][len(runs) - 1])

    monkeypatch.setattr(services, "execute_run", execute)

    async def remote(self, name, system, args, progress):
        assert system == TARGET and name == "apply_configuration"
        return dict(
            before={"exit_code": 0, "output": "old"},
            apply={"exit_code": 0},
            after={"exit_code": 0, "output": "new"},
        )

    monkeypatch.setattr(Actions, "remote", remote)

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def agent(prompt):
            t = await dispatch("get_task_context", {})
            if resume:
                assert prompt == "继续执行。"
            elif t["phase"] == "collection":
                assert t["phase_guidance"] in prompt
            if t["phase"] != "collection":
                assert prompt == "继续执行。"
                assert body["goal"] not in prompt
                assert '"method"' not in prompt
            assert t["goal"] == body["goal"] and "conditions" not in t
            pending = t["pending_assessment"]
            assert set(t["phase_tools"]) == set(tool_policy.TOOLS)
            if pending:
                if t["iteration"] == 2 and not resume:
                    assessing.set()
                    await asyncio.Event().wait()
                assert "error" in await dispatch("start_benchmark", dict(request_id="premature"))
                achieved = t["iteration"] == 2
                verdict = dict(run_id=pending, achieved=achieved, reason="待核对")
                assert "error" in await dispatch("submit_assessment", verdict)
                data = await dispatch(
                    "get_performance_data", dict(system=TARGET, current=True, offset=0)
                )
                assert data["run_id"] == pending
                score = next(s["mean"] for s in data["scores"] if s["test"] is None)
                assert score == (105 if achieved else 101)
                for bad in (dict(run_id="old"), dict(reason="  "), dict(achieved="false")):
                    assert "error" in await dispatch("submit_assessment", {**verdict, **bad})
                verdict["reason"] = f"对照 100，复测 {score}，目标提升 5%"
                result = await dispatch("submit_assessment", verdict)
                if achieved:
                    assert result["status"] == "succeeded"
                else:
                    assert result["phase"] == "analysis"
                return "已判断"
            assert "error" in await dispatch("submit_assessment", dict(run_id="early"))
            if t["phase"] == "collection":
                assert "method" in t["phase_guidance"]
                assert "get_benchmark_method" in t["phase_tools"]
            if t["phase"] == "analysis":
                assert "get_benchmark_method" in t["phase_tools"]
                assert "start_benchmark" in t["phase_tools"]
                assert "error" in await dispatch(
                    "ssh_exec", dict(system="unselected", command="noop")
                )
                if t["iteration"] == 1:
                    # No proposal, managed configuration or build is required.
                    result = await dispatch("start_benchmark", dict(request_id="second"))
                    assert result["pending_assessment"] == result["run_id"]
                    return "直接复测"
                await dispatch(
                    "write_memory", dict(category="分析发现", text="fixture-model-secret")
                )
                proposal = await dispatch(
                    "submit_proposal",
                    dict(
                        evidence="perf",
                        hypothesis="h",
                        changes="c",
                        benefit="b",
                        risks="r",
                        verification="v",
                    ),
                )
                assert proposal["phase"] == "validation"
                assert "get_benchmark_method" in proposal["phase_tools"]
                assert "apply_configuration" in proposal["phase_tools"]
                assert "start_benchmark" in proposal["phase_tools"]
                await dispatch(
                    "apply_configuration",
                    dict(command="test", inspect_command="check", restore="old"),
                )
            else:
                params = dict(request_id=t["phase"])
                result, retry = await asyncio.gather(
                    dispatch("start_benchmark", params), dispatch("start_benchmark", params)
                )
                assert result["status"] == "completed" and result["phase_guidance"]
                assert retry["reused"] and retry["run_id"] == result["run_id"]
                assert retry["operation_id"] == result["operation_id"]
            return "执行中"

        yield agent

    monkeypatch.setattr(harness, "session", session)
    task = client.post(API + "/tasks", json=body).json()
    url = API + "/tasks/" + task["id"]
    assert client.post(url + "/start", params=q, json={"authorized": True}).is_success
    assert assessing.wait(5)
    assert client.post(url + "/pause", params=q, json={}).is_success
    paused = wait(client, url, q, "paused")
    assert paused["pending_assessment"] and paused["assessment"]["achieved"] is False
    # An existing full SDK session should resume, not restart on profile upgrade.
    journal = Journal(config.policy.state_dir)
    saved = journal.load(task["id"])
    assert saved["harness_profile"] == "sdk-preset"
    saved["harness_profile"] = "sdk"
    journal.save(saved)
    assert client.post(url + "/resume", params=q, json={"authorized": True}).is_success
    task = wait(client, url, q, "succeeded")
    assert journal.load(task["id"])["harness_profile"] == "sdk-preset"
    assert task["assessment"]["run_id"] == paused["pending_assessment"]
    assert task["iteration"] == 2
    assert task["assessment"]["achieved"] and "105" in task["assessment"]["reason"]
    assert not task["pending_assessment"]
    records = client.get(url + "/iterations", params=q).json()
    assert [r["body"]["achieved"] for r in records] == [False, True]
    assert runs == [["os1", "os2"], ["os2"], ["os2"]]
    events = client.get(url + "/events", params=q)
    assert "fixture-model-secret" not in events.text
    prompts = client.get(url + "/prompts", params=q).json()
    assert all("state" not in row["body"]["reasons"] for row in prompts)
    assert {row["iteration"] for row in prompts} == {0, 1, 2}
    assert {row["body"]["phase"] for row in prompts} == {"collection", "analysis", "validation"}
    params = dict(**q, latest=True, limit=3)
    tail = client.get(url + "/events", params=params).json()
    previous = client.get(url + "/events", params={**params, "before": tail[0]["seq"]}).json()
    assert previous + tail == events.json()[-6:]
    assert client.get(url + "/events", params={**q, "after": events.json()[-1]["seq"]}).json() == []
    assert len(client.get(url + "/iterations", params=q).json()) == 2


def test_pause_during_warmup_and_again_while_reconnecting(api, config, monkeypatch):
    from threading import Event

    from test_scheduler import FakeRemote, World

    client, body, q = api
    world = World(config)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    waiting = Event()

    async def status(self, job_id, directory):
        if job_id not in world.jobs:
            return {"phase": "absent"}
        if not world.jobs[job_id]["polls"]:
            world.jobs[job_id]["polls"] += 1
            return {"phase": "active", "state": {"status": "warming_up"}}
        waiting.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(FakeRemote, "status", status)

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            await dispatch("start_benchmark", dict(request_id="baseline"))
            return "等待采集"

        yield run

    monkeypatch.setattr(harness, "session", session)
    task = client.post(API + "/tasks", json=body).json()
    url = API + "/tasks/" + task["id"]

    def control(action):
        assert client.post(url + "/" + action, params=q, json={"authorized": True}).is_success

    for attempt in range(3):
        waiting.clear()
        control("resume" if attempt else "start")
        assert waiting.wait(timeout=3)
        control("stop" if attempt == 2 else "pause")
        result = wait(client, url, q, "stopped" if attempt == 2 else "paused")
        assert result["operation"]["status"] == "tracking_paused"
        assert not result["error"]
        with closing(Store(config.policy.state_dir)) as store:
            [run] = store.runs()
            assert run["id"] == result["operation"]["run_id"]
            assert run["status"] == "paused" and not store.run(run["id"])["cancel_requested"]
            first, *remaining = store.jobs(run["id"])
            assert first["status"] == "warming_up"
            assert all(j["status"] == "pending" for j in remaining)
            assert world.starts == [first["id"]]


async def test_pause_remote_build_but_wait_for_deployment(config, tmp_path, monkeypatch):
    from autobench.build_deploy import SoftwareList
    from autobench.performance.controller import Controller

    db = Journal(config.policy.state_dir)
    spec = goals.TaskSpec(
        path="config",
        revision="a" * 64,
        systems=SYSTEMS,
        target=TARGET,
        benchmark="ub",
        goal="test",
        software=["lib"],
        software_revision="b" * 64,
    )
    task = db.new(spec, config.benchmarks[0].source_sha256)
    task.update(phase="validation")
    actions = Actions(tmp_path / "private", config, SoftwareList(software=[]), set())
    building, deploying, installed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    attempts = []

    async def build(name, op, progress, resume):
        attempts.append((op["id"], resume))
        if not resume:
            progress(phase="building", submitted=True, work_dir="/build/src")
            building.set()
            await asyncio.Event().wait()
        progress(phase="deploying")
        deploying.set()
        await installed.wait()

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            await dispatch("build_deploy", dict(software="lib", kernel=False, request_id="build"))
            return "已提交"

        yield run

    monkeypatch.setattr(actions, "build", build)
    monkeypatch.setattr(harness, "session", session)
    async with asyncio.timeout(3):
        first = Controller(db, task, actions, None, [])
        first.begin()
        await building.wait()
        first.request("pause")
        await first.job
        snapshot = db.load(task["id"])
        assert snapshot["status"] == "paused"
        second = Controller(db, snapshot, actions, None, [])
        second.begin()
        await deploying.wait()
        second.request("pause")
        await asyncio.sleep(0)
        assert not second.job.done()
        installed.set()
        await second.job
        op_id = task["operation"]["id"]
        assert attempts == [(op_id, False), (op_id, True)]
        assert snapshot["status"] == "paused" and snapshot["deployed"] == ["lib"]


@pytest.fixture
def mcp_controller(api, config):
    from autobench.build_deploy import SoftwareList
    from autobench.performance.controller import Controller

    _, body, _ = api
    db = Journal(config.policy.state_dir)
    spec = goals.TaskSpec(**body, software=["lib"], software_revision="b" * 64)
    task = db.new(spec, config.benchmarks[0].source_sha256)
    task.update(status="running")
    actions = Actions(db.root / task["id"], config, SoftwareList(software=[]), set())
    return Controller(db, task, actions, None, ["fixture-secret"])


@pytest.mark.parametrize(
    "failure", ["transient", "offline", "disconnect", "release", "exit", "pause"]
)
async def test_ssh_retries_only_before_remote_execution(mcp_controller, monkeypatch, failure):
    from autobench import build_deploy

    c = mcp_controller
    attempts, scripts = [], []
    connecting = asyncio.Event()

    async def lock(root, boot, execute):
        attempts.append(boot)
        if failure in {"offline", "pause"} or (failure == "transient" and len(attempts) == 1):
            connecting.set()
            raise ConnectionLost("连接被重置 fixture-secret")
        await execute(None)
        if failure == "release":
            raise ConnectionLost("释放锁时中断")

    async def run(connection, script, env, output, timeout, *, strict):
        assert not strict
        scripts.append(script)
        if failure == "disconnect":
            raise ConnectionLost("执行中断 fixture-secret")
        output(b"fixture-secret")
        return 127 if failure == "exit" else 0

    async def prepare(*args):
        return SimpleNamespace(
            root=lambda probe: "/root", deploy_with_lock=lock, run_deploy_command=run
        ), dict(boot_id="verified")

    monkeypatch.setattr(build_deploy, "prepare_target", prepare)
    request = asyncio.create_task(c.dispatch("ssh_exec", dict(system=TARGET, command="once")))
    if failure == "pause":
        await asyncio.wait_for(connecting.wait(), 1)
        c.request("pause")
    reply = await asyncio.wait_for(request, 2)
    assert not c.failure
    assert "fixture-secret" not in json.dumps(c.db.records(c.t["id"]))
    if failure == "pause":
        assert reply["status"] == "skipped" and not scripts
        return
    if failure == "transient":
        assert attempts == ["verified", "verified"] and scripts == ["once"]
        assert reply["status"] == "completed"
    elif failure == "offline":
        assert len(attempts) >= 2 and not scripts
        assert reply["status"] == "failed" and "重连超时" in reply["error"]
        assert not c.context()["pending_diagnostics"]
    elif failure == "exit":
        assert reply["status"] == "failed" and reply["exit_code"] == 127
        assert reply["result"]["output"] == "[已隐藏]"
    else:
        assert reply["status"] == "unknown" and "核实" in reply["instruction"]
        assert reply["diagnostic"]["status"] == "unknown"
        assert attempts == ["verified"] and scripts == ["once"]
    assert not c.wake.is_set()
    assert (await c.dispatch("get_task_context", {}))["operation"]["status"] == reply["status"]


@pytest.mark.parametrize("tool", ["build_deploy", "start_benchmark"])
@pytest.mark.parametrize("unfinished", [False, True])
async def test_job_failure_retains_identity_and_returns_to_agent(
    mcp_controller, monkeypatch, tool, unfinished
):
    c = mcp_controller
    calls = []

    async def execute(key, state_dir, **kwargs):
        calls.append(key)
        with closing(Store(state_dir)) as store:
            if len(calls) > 1:
                return complete(store, key)
            status = "paused" if unfinished else "failed"
            store.update(store.jobs(key)[0]["id"], status, reason="测试异常 fixture-secret")
            store.set_run_status(key, status)
            return status

    async def build(name, op, progress, resume):
        calls.append(op["id"])
        if resume:
            return
        if unfinished:
            progress(phase="reconnecting", submitted=True, work_dir="/tmp/build/src")
        else:
            progress(phase="deploying", exit_code=2, chunk=b"fixture-secret")
        raise RemoteError("部署异常 fixture-secret")

    monkeypatch.setattr(services, "execute_run", execute)
    c.actions.build = build
    params = dict(request_id="job")
    if tool == "build_deploy":
        params.update(software="lib", kernel=False)
    reply = await c.dispatch(tool, params)
    assert not c.failure and not c.wake.is_set()
    assert "异常" in reply["error"] and "fixture-secret" not in json.dumps(reply)
    if tool == "start_benchmark":
        assert reply["run_id"] == calls[0]
    if unfinished:
        assert reply["status"] == "unknown" and reply["resume_required"]
        assert "原 request_id" in (await c.dispatch(tool, dict(request_id="other")))["error"]
        assert "error" in await c.dispatch("ssh_exec", dict(system=TARGET, command="true"))
        assert len(calls) == 1
        from autobench.performance.controller import Controller

        c = Controller(c.db, c.db.load(c.t["id"]), c.actions, None, ["fixture-secret"])
        await c.initialize()
        resumed, queued = await asyncio.gather(c.dispatch(tool, params), c.dispatch(tool, params))
        assert resumed["status"] == "completed" and resumed["operation_id"] == reply["operation_id"]
        assert queued == dict(resumed, reused=True)
        assert calls == [calls[0], calls[0]]
    else:
        assert reply["status"] == "failed"
        if tool == "build_deploy":
            assert reply["output"] == "[已隐藏]"
    duplicate = await c.dispatch(tool, params)
    assert duplicate["reused"] and duplicate["operation_id"] == reply["operation_id"]
    assert len(calls) == (2 if unfinished else 1)


async def test_ssh_failure_keeps_harness_turn_alive(mcp_controller, monkeypatch):
    c = mcp_controller
    calls = []

    async def remote(name, system, params, progress):
        calls.append(params["command"])
        if len(calls) == 1:
            progress(phase="connecting")
            raise ConnectionLost("SSH connection unavailable for 7480")
        return dict(exit_code=0, output="ready")

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            failed = await dispatch("ssh_exec", dict(system=TARGET, command="ls"))
            assert failed["status"] == "failed" and "7480" in failed["error"]
            await asyncio.sleep(0)
            result = await dispatch("ssh_exec", dict(system=TARGET, command="pwd"))
            assert result["result"]["output"] == "ready"
            return "BLOCKED: 等待人工判断"

        yield run

    c.actions.remote = remote
    monkeypatch.setattr(harness, "session", session)
    c.begin()
    await asyncio.wait_for(c.job, 3)
    assert calls == ["ls", "pwd"] and not c.failure
    assert c.t["status"] == "blocked" and c.t["error"] == "等待人工判断"
    assert len(c.db.records(c.t["id"], "prompt")) == 1


@pytest.mark.parametrize("pause", [False, True])
async def test_builder_retries_connection_only(mcp_controller, tmp_path, monkeypatch, pause):
    from autobench import remote_build

    c = mcp_controller
    builder = remote_build.Builder(name="builder", ssh=c.actions.config.machines[0].ssh)
    c.actions.builders[builder.name] = builder
    c.actions.packages["lib"] = Software(
        name="lib",
        builder=builder.name,
        source_dir=str(tmp_path),
        machine="host1",
        system="os2",
        build_command="make",
        deploy_command="install",
    )
    connecting = asyncio.Event()
    calls = []

    @asynccontextmanager
    async def connection(client):
        calls.append("connect")
        if len(calls) == 1:
            connecting.set()
            raise ConnectionLost("连接失败")
        yield None

    async def rpc(conn, action, *args):
        calls.append(action)
        raise ConnectionLost("准备目录时断线")

    monkeypatch.setattr(remote_build.SSHClient, "connection", connection)
    monkeypatch.setattr(remote_build, "rpc", rpc)
    params = dict(software="lib", kernel=False, request_id="build")
    request = asyncio.create_task(c.dispatch("build_deploy", params))
    await asyncio.wait_for(connecting.wait(), 1)
    if pause:
        c.request("pause")
    reply = await asyncio.wait_for(request, 2)
    if pause:
        assert calls == ["connect"] and reply["status"] == "skipped"
    else:
        assert calls == ["connect", "connect", "prepare"]
        assert reply["status"] == "failed" and "准备目录" in reply["error"]
    assert not c.failure


async def test_failed_run_returns_scheduler_diagnostics(mcp_controller, monkeypatch):
    from test_scheduler import FakeRemote, World

    c = mcp_controller
    world = World(c.actions.config)
    world.fail = True
    original = FakeRemote.status

    async def status(self, *args):
        response = await original(self, *args)
        if response["phase"] == "terminal":
            response["state"].update(
                reason="运行失败 fixture-secret", commands={"run": {"exit_code": 23}}
            )
        return response

    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    monkeypatch.setattr(FakeRemote, "status", status)
    reply = await c.dispatch("start_benchmark", dict(request_id="baseline"))
    assert reply["status"] == "failed" and not c.failure
    (job,) = reply["result"]["failed_jobs"]
    assert job["exit_code"] == 23 and job["reason"] == "运行失败 [已隐藏]"
    assert reply["run_id"] in job["output"] and "archived: failed" in reply["output"]
    assert "fixture-secret" not in json.dumps(reply)


async def test_kernel_probe_recovery_does_not_repeat_deployment(mcp_controller):
    c = mcp_controller
    builds, probes = [], []

    async def build(name, op, progress, resume):
        builds.append(name)
        progress(phase="deploying", exit_code=0)

    async def kernels(system):
        probes.append(system)
        if len(probes) == 1:
            raise ConnectionLost("连接失败")
        return [{"id": "candidate"}]

    async def remote(tool, system, args, progress):
        assert tool == "switch_system" and system == TARGET
        return dict(system=system)

    c.actions.build, c.actions.kernels, c.actions.remote = build, kernels, remote
    params = dict(software="lib", kernel=True, request_id="build")
    reply = await c.dispatch("build_deploy", params)
    assert reply["status"] == "failed" and reply["result"]["deployed"] == "lib"
    assert "无需重复部署" in reply["instruction"] and not c.failure
    await c.initialize()
    assert (await c.dispatch("build_deploy", params))["reused"]
    assert (
        "switch_system" in (await c.dispatch("start_benchmark", dict(request_id="test")))["error"]
    )
    query = await c.dispatch("switch_system", dict(system=TARGET))
    assert query["result"]["kernel_candidates"] == [{"id": "candidate"}]
    boot = await c.dispatch("switch_system", dict(system=TARGET, candidate_grub="candidate"))
    assert boot["status"] == "completed" and c.t["grub"] == "candidate"
    assert builds == ["lib"] and probes == [TARGET, TARGET]


async def test_transfer_disconnect_after_build_is_not_resumable(mcp_controller, tmp_path):
    from autobench.deploy_files import transfer_files

    c = mcp_controller
    attempts = []

    @asynccontextmanager
    async def connection():
        raise ConnectionLost("连接中断")
        yield

    async def build(name, op, progress, resume):
        attempts.append(resume)
        progress(phase="building", submitted=True, work_dir="/build/src", exit_code=0)
        builder = SimpleNamespace(root=tmp_path, client=SimpleNamespace(connection=connection))
        await transfer_files([], tmp_path, builder, None, progress)

    c.actions.build = build
    params = dict(software="lib", kernel=False, request_id="build")
    reply = await c.dispatch("build_deploy", params)
    assert reply["status"] == "unknown" and "核实" in reply["instruction"]
    assert "resume_required" not in reply and not c.failure
    assert (await c.dispatch("build_deploy", params))["reused"]
    assert attempts == [False]


async def test_ssh_description_is_optional_and_scrubbed(mcp_controller, monkeypatch):
    c = mcp_controller

    async def remote(tool, system, args, progress):
        assert tool == "ssh_exec" and args["command"] == "true"
        return dict(exit_code=0, output="", truncated=False)

    monkeypatch.setattr(c.actions, "remote", remote)
    for description in ("", "检查环境 fixture-secret"):
        reply = await c.dispatch(
            "ssh_exec", dict(system=TARGET, command="true", description=description)
        )
        assert reply["status"] == "completed"
    calls = c.db.records(c.t["id"], "tool")
    assert calls[-1]["body"]["params"]["description"] == "检查环境 [已隐藏]"


async def test_imported_baseline_queries_and_retest_are_distinct(mcp_controller, config):
    c = mcp_controller
    with closing(Store(config.policy.state_dir)) as store:
        initial = store.create(config)
        complete(store, initial)
    c.spec.initial = initial
    await c.initialize()
    assert c.t["phase"] == "analysis" and not c.missing()
    assert "current=false" in c.context()["phase_guidance"]
    assert "current=true" in c.context()["phase_guidance"]

    async def read(system, **params):
        return await c.dispatch("get_performance_data", dict(system=system, **params))

    for system in SYSTEMS:
        denied = await read(system, current=True)
        assert "current=false" in denied["error"]
        assert ("仅目标系统" if system != TARGET else "尚无已完成的正式复测") in denied["error"]
        reply = await read(system)
        assert reply["run_id"] == initial and reply["scores"]
    assert c.read_run_id is None
    rejected = c.db.records(c.t["id"], "rejected")
    assert [r["body"]["params"] for r in rejected] == [
        dict(system=system, current=True, offset=0) for system in SYSTEMS
    ]
    queries = c.db.records(c.t["id"], "query")
    assert len(queries) == 2
    for event, system in zip(queries, SYSTEMS):
        count = len(c.t["baseline"][system]["scores"])
        assert event["body"] == dict(
            tool="get_performance_data",
            status="completed",
            params=dict(system=system, current=False, offset=0),
            result=dict(source="history", run_id=initial, count=min(30, count), total=count),
        )

    c.t.update(
        current=dict(run_id="retest", scores=[{"mean": 42}] * 32), pending_assessment="retest"
    )
    assert (await read(TARGET, current=False))["run_id"] == initial
    assert c.read_run_id is None
    assert (await read(TARGET, current=True, offset=32))["scores"] == []
    assert c.read_run_id is None
    assert len((await read(TARGET, current=True, offset=30))["scores"]) == 2
    assert c.read_run_id == "retest"
    last = c.db.records(c.t["id"], "query")[-1]["body"]
    assert last["params"]["offset"] == 30
    assert last["result"] == dict(source="retest", run_id="retest", count=2, total=32)
    assert c.t["operation"] is None

    # A selected run can supply only some systems. The others are collected later.
    c.t["baseline"][SYSTEMS[0]]["run_id"] = "collected"
    await read(SYSTEMS[0], current=False)
    last = c.db.records(c.t["id"], "query")[-1]["body"]
    assert last["result"]["source"] == "baseline"
    assert last["result"]["run_id"] == "collected"


async def test_query_journal_omits_payloads_and_preserves_machine_operation(mcp_controller):
    c = mcp_controller
    op = dict(id="active", tool="ssh_exec", status="running", output="private output")
    c.t["operation"] = op
    c.memory("分析发现", "private memory")
    await c.dispatch("read_memory", dict(after=0))
    await c.dispatch("get_task_context", {})
    await c.dispatch("get_operation_status", dict(operation_id="active"))
    missing = await c.dispatch("get_performance_data", dict(system=TARGET))
    assert "start_benchmark" in missing["error"]
    denied = await c.dispatch("get_performance_data", dict(system="fixture-secret", text="private"))
    assert "未获授权" in denied["error"]
    rejected = c.db.records(c.t["id"], "rejected")[-1]["body"]
    assert rejected["params"] == dict(system="[已隐藏]", offset=0, current=False)
    queries = c.db.records(c.t["id"], "query")
    assert [r["body"]["result"] for r in queries] == [
        dict(count=2),
        dict(phase="collection"),
        dict(tool="ssh_exec", status="running"),
    ]
    assert "private" not in json.dumps(queries)
    assert c.t["operation"] is op and c.db.operation(c.t["id"], operation_id="active") is None


async def test_benchmark_method_is_offline_and_read_only(mcp_controller, config, monkeypatch):
    c = mcp_controller
    method = c.actions.method
    method.make_args = ["CC=gcc", "CFLAGS=-O2 -g"]
    method.args, method.tests = ["-c", "2"], ["fstime"]
    method.env.update(API_TOKEN="example-token", PUBLIC="fixture-secret")
    config.machines[0].systems[0].env.update(
        DB_PASSWORD="example-password", HTTP_PROXY="http://user:example-proxy@proxy"
    )
    method.source_archive.unlink()  # A live method lookup must not reopen the archive.

    def offline(*args, **kwargs):
        pytest.fail("method lookup must not lock, probe or prepare the machine")

    monkeypatch.setattr(c.actions, "remote", offline)
    monkeypatch.setattr("autobench.performance.actions.machine_lock", offline)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", offline)
    before = c.db.records(c.t["id"])
    target, other = await asyncio.gather(
        c.dispatch("get_benchmark_method", {}),
        c.dispatch("get_benchmark_method", dict(system=SYSTEMS[0])),
    )
    assert target == await c.dispatch("get_benchmark_method", dict(system=TARGET))
    assert target["system"] == TARGET and target["type"] == "unixbench"
    assert target["source_archive"] == str(method.source_archive)
    assert target["source_sha256"] == method.source_sha256
    assert target["build"] == "make CC=gcc 'CFLAGS=-O2 -g'"
    assert target["run"] == "./Run -c 2 fstime"
    assert target["warmup"] == method.warmup and target["repetitions"] == method.repetitions
    assert target["settle_seconds"] == config.policy.settle_seconds
    assert target["timeout"] == method.timeout and target["build_timeout"] == method.build_timeout
    assert target["system_env"]["SHARED"] == "other-system"
    assert other["system_env"]["SHARED"] == "system"
    assert other["benchmark_env"]["SHARED"] == "benchmark"
    assert "run.stdout" in other["results"]["reports"]
    assert other["results"]["round_dir"].endswith("host1/os1/ub/round-{repetition:03d}")
    for secret in ("fixture-secret", "example-token", "example-password", "example-proxy"):
        assert secret not in json.dumps([other, target])
    assert "cwd" not in other and "binary_dir" not in target
    assert c.t["operation"] is None and c.work is None and "system_recovery" not in c.t
    queries = c.db.records(c.t["id"])[len(before) :]
    assert [r["kind"] for r in queries] == ["query"] * 3
    assert [r["body"]["result"] for r in queries] == [
        dict(system=system, benchmark="ub") for system in (TARGET, SYSTEMS[0], TARGET)
    ]
    assert "source_archive" not in json.dumps(queries)
    assert not config.policy.output_dir.exists()
    denied = await c.dispatch("get_benchmark_method", dict(system="unselected"))
    assert "未获授权" in denied["error"]


async def test_method_lookup_clears_only_obsolete_switch_on_resume(mcp_controller):
    c = mcp_controller
    params = dict(system=TARGET)
    old = dict(id="old", tool="get_benchmark_method", params=params)
    c.t["operation"] = old
    c.require_switch(old)
    c.db.save(c.t, "result", old)
    await c.initialize()
    assert "system_recovery" not in c.db.load(c.t["id"])
    assert c.context()["operation"] is None
    assert (await c.dispatch("get_benchmark_method", params))["system"] == TARGET
    assert not c.db.records(c.t["id"], "tool")
    assert c.db.records(c.t["id"], "result")[0]["body"]["needs_switch"]
    # An outstanding diagnostic switch must survive an unrelated read.
    c.require_switch(dict(tool="prepare_benchmark", params=params))
    await c.initialize()
    assert (await c.dispatch("get_benchmark_method", dict(system=SYSTEMS[0])))["run"] == "./Run"
    assert c.t["system_recovery"]["tool"] == "prepare_benchmark"


@pytest.mark.parametrize("baseline", [True, False])
async def test_official_scheduler_switches_after_diagnostic_mismatch(
    mcp_controller, config, monkeypatch, baseline
):
    from test_scheduler import FakeRemote, World

    c = mcp_controller
    world = World(config)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    download = FakeRemote.download

    async def with_report(self, directory, inventory, destination):
        await download(self, directory, inventory, destination)
        if destination.name.startswith("round-"):
            (destination / "results").mkdir()
            (destination / "results" / "report").write_text(unixbench_text())

    monkeypatch.setattr(FakeRemote, "download", with_report)
    if not baseline:
        c.t.update(
            phase="analysis", baseline={system: dict(run_id="initial") for system in SYSTEMS}
        )

    # The diagnostic asks for os2 while os1 is booted. A queued official
    # test should run in configured order, with no separate MCP switch.
    failed, result = await asyncio.gather(
        c.dispatch("prepare_benchmark", dict(system=TARGET)),
        c.dispatch("start_benchmark", dict(request_id="official")),
    )
    assert failed["system_recovery"]["system"] == TARGET
    assert result.get("status") == "completed", result
    expected = ["os1", "os2"] if baseline else ["os2"]
    assert [world.jobs[j]["manifest"]["system"] for j in world.starts] == expected
    assert [event for _, event in world.events if event in {"start", "switch"}] == (
        ["start", "switch", "start"] if baseline else ["switch", "start"]
    )
    assert "system_recovery" not in c.db.load(c.t["id"])
    assert (await c.dispatch("get_task_context", {}))["system_recovery"] is None
    assert [r["body"]["tool"] for r in c.db.records(c.t["id"], "tool")] == [
        "prepare_benchmark",
        "start_benchmark",
    ]
    if not baseline:
        assert c.t["pending_assessment"] == result["run_id"]


@pytest.mark.parametrize("interrupt", ["none", "pause", "guidance"])
async def test_mcp_queue_rechecks_state(mcp_controller, interrupt):
    c = mcp_controller
    started, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def remote(name, system, params, progress):
        calls.append((name, system))
        started.set()
        await release.wait()
        return dict(exit_code=0, cwd=f"/{system}", output="fixture-secret")

    c.actions.remote = remote
    async with asyncio.timeout(3):
        first = asyncio.create_task(c.dispatch("prepare_benchmark", dict(system=TARGET)))
        await started.wait()
        op_id = c.t["operation"]["id"]
        second = asyncio.create_task(c.dispatch("prepare_benchmark", dict(system=SYSTEMS[0])))
        third = asyncio.create_task(c.dispatch("switch_system", dict(system=TARGET)))
        await asyncio.sleep(0)
        assert not any(t.done() for t in (first, second, third))
        status = await c.dispatch("get_operation_status", dict(operation_id=op_id))
        assert status["status"] == "running"
        query = await c.dispatch("get_benchmark_method", dict(system=SYSTEMS[0]))
        assert query["system"] == SYSTEMS[0] and c.t["operation"]["id"] == op_id
        assert calls == [("prepare_benchmark", TARGET)]
        if interrupt == "pause":
            c.request("pause")
        if interrupt == "guidance":
            c.db.record(c.t, "message", "暂停切换")
        release.set()
        a, b, d = await asyncio.gather(first, second, third)
        assert a["status"] == "completed" and a["result"]["output"] == "[已隐藏]"
        assert c.work is None
        if interrupt == "none":
            assert calls[1:] == [("prepare_benchmark", SYSTEMS[0]), ("switch_system", TARGET)]
            assert b["result"]["cwd"] == f"/{SYSTEMS[0]}" and d["status"] == "completed"
            old = await c.dispatch("get_operation_status", dict(operation_id=op_id))
            assert old["status"] == "completed"
            assert not c.db.records(c.t["id"], "rejected")
        else:
            assert "error" in b and "error" in d and len(calls) == 1
            if interrupt == "guidance":
                assert "get_task_context" in b["error"]
                assert (await c.dispatch("get_task_context", {}))["new_guidance"] == ["暂停切换"]


@pytest.mark.parametrize("tool", ["build_deploy", "start_benchmark"])
async def test_lost_mcp_waiter_rejoins_job_and_replays_result(mcp_controller, monkeypatch, tool):
    from autobench.performance.controller import Controller

    c = mcp_controller
    started, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def execute(key, state_dir, **kwargs):
        calls.append(key)
        started.set()
        await release.wait()
        with closing(Store(state_dir)) as store:
            return complete(store, key)

    async def build(name, op, progress, resume):
        calls.append(op["id"])
        progress(phase="building", submitted=True, work_dir="/build/src")
        started.set()
        await release.wait()

    monkeypatch.setattr(services, "execute_run", execute)
    c.actions.build = build
    params = dict(request_id="job-1")
    if tool == "build_deploy":
        params.update(software="lib", kernel=False)
    async with asyncio.timeout(3):
        first = asyncio.create_task(c.dispatch(tool, params))
        await started.wait()
        op_id = c.t["operation"]["id"]
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert not c.work.done()
        retry = asyncio.create_task(c.dispatch(tool, params))
        another = asyncio.create_task(c.dispatch(tool, dict(params, request_id="cancelled")))
        await asyncio.sleep(0)
        assert not retry.done()
        another.cancel()
        with pytest.raises(asyncio.CancelledError):
            await another
        release.set()
        result = await retry
        assert result["status"] == "completed" and result["reused"]
        assert result["operation_id"] == op_id and result["request_id"] == "job-1"
        if tool == "start_benchmark":
            assert result["run_id"] == calls[0] and c.t["phase"] == "analysis"
        else:
            assert result["result"]["deployed"] == "lib"
            assert "error" in await c.dispatch(tool, dict(params, kernel=True))

        # A later operation replaces the current snapshot. Retries after
        # restart must still find the original receipt, even for a baseline
        # which would now otherwise be interpreted as a new official retest.
        async def remote(*args):
            return dict(system=TARGET)

        c.actions.remote = remote
        await c.dispatch("switch_system", dict(system=TARGET))
        restored = Controller(c.db, c.db.load(c.t["id"]), c.actions, None, [])
        assert (await restored.dispatch(tool, params)) == result
        assert len(calls) == 1
        assert not c.db.operation(c.t["id"], request_id="cancelled")


def test_state_updates_sent_once_and_memory_survives_message_bursts(api, config):
    from autobench.performance.controller import Controller

    _, body, _ = api
    db = Journal(config.policy.state_dir)
    task = db.new(goals.TaskSpec(**body), "test")
    task.update(status="running")
    actions = SimpleNamespace(
        root=db.root / task["id"], method=config.benchmarks[0], sources=dict, connections=dict
    )

    def controller(snapshot):
        return Controller(db, snapshot, actions, None, ["fixture-secret"])

    c = controller(task)
    c.prompt([])
    c.received()
    task["prompt_state"]["mcp_rules_version"] = 8
    task["prompt_state"].pop("progress_rules_version")
    upgrade = c.prompt([])
    assert "updated_mcp_rules" in upgrade and "updated_progress_rules" in upgrade
    assert "current=false" in upgrade and "current=true" in upgrade
    assert "sched_switch" in upgrade and "run_configuration_experiment" in upgrade
    assert "supersedes" in upgrade and "hypothesis_id" in upgrade
    assert "phase_tools" in upgrade
    c.received()
    assert c.prompt([]) == "继续执行。"
    c.memory("分析发现", "瓶颈在文件复制")
    for i in range(12):
        c.memory("人工指导", str(i))
    task["operation"] = dict(
        id="step1",
        status="completed",
        tool="ssh_exec",
        params={"command": "previous command"},
        result={"output": "new evidence fixture-secret"},
    )
    prompt = c.prompt([])
    assert "new evidence" in prompt
    assert "previous command" not in prompt and "fixture-secret" not in prompt
    assert "瓶颈在文件复制" not in prompt and body["goal"] not in prompt
    c.received()
    assert c.prompt([]) == "继续执行。"
    c.compacted()
    resumed = controller(db.load(task["id"]))
    restored = resumed.prompt([])
    assert "瓶颈在文件复制" in restored and body["goal"] in restored
    assert "fixture-secret" not in restored
    resumed.received()
    assert resumed.prompt([]) == "继续执行。"


def test_prompt_deltas_and_compaction_recovery(api, config, monkeypatch):
    client, body, q = api
    db = Journal(config.policy.state_dir)
    body["context"] = "测试工具安装在 /opt/fixture"
    task = client.post(API + "/tasks", json=body).json()
    url = API + "/tasks/" + task["id"]
    client.post(url + "/messages", params=q, json={"text": "先检查调度"})
    prompts = []

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, *, on_compact, **kwargs):
        async def run(prompt):
            prompts.append(prompt)
            if len(prompts) == 1:
                await dispatch("write_memory", dict(category="分析发现", text="路径 A 较慢"))
                db.record(task, "message", "优先排查路径 A，fixture-model-secret")
            elif len(prompts) == 2:
                # Compaction during a turn that ends without requesting recovery.
                on_compact()
            elif len(prompts) == 3:
                await dispatch("write_memory", dict(category="当前进度", text="正在对比"))
            elif len(prompts) == 4:
                on_compact()
                denied = await dispatch("start_benchmark", dict(request_id="baseline"))
                assert "get_task_context" in denied["error"]
                restored = await dispatch("get_task_context", {})
                assert restored["goal"] == body["goal"]
                assert restored["guidance"] == ["先检查调度", "优先排查路径 A，[已隐藏]"]
                assert restored["memory"][-1]["text"] == "正在对比"
                assert restored["rules"] == harness.RULES
            else:
                return "BLOCKED: 已核验"
            return "继续"

        yield run

    monkeypatch.setattr(harness, "session", session)
    assert client.post(url + "/start", params=q, json={"authorized": True}).is_success
    assert wait(client, url, q, "blocked")["error"] == "已核验"
    initial, guidance, recovery, unchanged, after_tool = prompts
    for value in (body["goal"], body["context"], "先检查调度"):
        assert initial.count(value) == recovery.count(value) == 1
    assert json.loads(initial.split("\n", 1)[1].split("\n新要求")[0])["rules"] == harness.RULES
    assert guidance == '继续执行。\n新要求：["优先排查路径 A，[已隐藏]"]'
    assert "路径 A 较慢" in recovery and "优先排查路径 A" in recovery
    assert unchanged == after_tool == "继续执行。"
    history = client.get(url + "/prompts", params=q)
    assert "fixture-model-secret" not in history.text
    rows = history.json()
    assert [r["body"]["text"] for r in rows] == prompts
    assert [r["body"]["reasons"] for r in rows] == [
        ["initial", "guidance"],
        ["guidance"],
        ["restore"],
        ["continue"],
        ["continue"],
    ]
    assert client.get(url + "/prompts", params=dict(**q, latest=True, limit=2)).json() == rows[-2:]
    assert (
        client.get(url + "/prompts", params=dict(**q, before=rows[-2]["seq"])).json() == rows[:-2]
    )
    events = client.get(url + "/events", params=q).json()
    summaries = [e for e in events if e["kind"] == "prompt"]
    assert [e["seq"] for e in summaries] == [r["seq"] for r in rows]
    assert all("text" not in e["body"] for e in summaries)
    other = client.post(API + "/tasks", json=body).json()
    assert client.get(API + "/tasks/" + other["id"] + "/prompts", params=q).json() == []


def test_prompt_delivery_survives_failed_turn_and_restart(api, monkeypatch):
    client, body, q = api
    task = client.post(API + "/tasks", json=body).json()
    url = API + "/tasks/" + task["id"]
    prompts = []

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            prompts.append(prompt)
            if len(prompts) == 2:
                raise ValueError("未确认接收")
            return "BLOCKED: 等待"

        yield run

    monkeypatch.setattr(harness, "session", session)
    assert client.post(url + "/start", params=q, json={"authorized": True}).is_success
    wait(client, url, q, "blocked")
    seq = client.post(url + "/messages", params=q, json={"text": "改用中位数"}).json()["seq"]
    for expected in (0, seq, seq):
        assert client.post(url + "/resume", params=q, json={"authorized": True}).is_success
        assert wait(client, url, q, "blocked")["handled"] == expected
    assert prompts[1] == prompts[2] == '继续执行。\n新要求：["改用中位数"]'
    assert prompts[3] == "继续执行。"
    rows = client.get(url + "/prompts", params=q).json()
    assert [r["body"]["text"] for r in rows] == prompts
    assert rows[1]["body"]["reasons"] == rows[2]["body"]["reasons"] == ["resume", "guidance"]


def test_pause_guidance_resume_and_stop(api, monkeypatch):
    client, body, q = api

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            if "测试补充" in prompt:
                return "BLOCKED: 请核验"
            await asyncio.Event().wait()

        yield run

    monkeypatch.setattr(harness, "session", session)
    task = client.post(API + "/tasks", json=body).json()
    url = API + "/tasks/" + task["id"]

    def control(action):
        return client.post(url + "/" + action, params=q, json={"authorized": True})

    assert control("start").is_success
    assert control("start").status_code == 409
    assert control("delete").status_code == 422
    running = client.get(url, params=q).json()
    assert not running["can_delete"]
    assert (
        client.post(
            url + "/delete", params=q, json=dict(path=body["path"], updated=running["updated"])
        ).status_code
        == 409
    )
    assert control("pause").is_success
    wait(client, url, q, "paused")
    seq = client.post(url + "/messages", params=q, json={"text": "测试补充"}).json()["seq"]
    assert control("resume").is_success
    assert wait(client, url, q, "blocked")["handled"] == seq
    assert control("stop").json()["status"] == "stopped"
    assert Journal(Path(q["state_dir"])).load(task["id"])["status"] == "stopped"


async def test_diagnostic_preparation_matches_config(config, tmp_path, monkeypatch, mcp_controller):
    import shutil
    import subprocess

    from autobench import build_deploy, remote_runner
    from autobench.build_deploy import SoftwareList

    class Local:
        def root(self, probe):
            return str(tmp_path / "remote")

        async def deploy_with_lock(self, root, boot_id, execute):
            assert boot_id == remote_runner.boot_id()
            await execute(self)

        async def upload(self, source, path):
            dest = Path(path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, dest)

        async def run_deploy_command(self, conn, script, env, output, timeout, *, strict):
            assert strict
            proc = subprocess.run(
                ["bash", "-eo", "pipefail"], input=script.encode(), env=None, capture_output=True
            )
            output(proc.stdout + proc.stderr)
            return proc.returncode

    async def prepare(*args):
        return Local(), dict(boot_id=remote_runner.boot_id())

    monkeypatch.setattr(build_deploy, "prepare_target", prepare)
    actions = Actions(tmp_path / "private", config, SoftwareList(software=[]), set())
    c = mcp_controller
    c.actions = actions
    query = await c.dispatch("get_benchmark_method", {})
    prepared = await c.dispatch("prepare_benchmark", dict(system=TARGET))
    assert prepared["status"] == "completed", prepared
    info = prepared["result"]
    assert info["run"] == query["run"] and info["build"] == query["build"]
    assert Path(info["result_dir"]).is_dir() and not list(Path(info["result_dir"]).iterdir())
    assert "benchmark finished" not in info["output"]
    assert c.db.recent_memory(c.t["id"])[-1]["text"]["cwd"] == info["cwd"]
    assert info["exit_code"] == 0, info
    assert Path(info["executable"]) == Path(info["cwd"]) / "Run"
    assert Path(info["executable"]).is_file()
    assert Path(info["binary_dir"]).is_dir()
    sample = await actions.remote("run_quick_check", TARGET, {}, lambda **kw: None)
    assert sample["exit_code"] == 0, sample
    assert sample["official"] is False
    assert sample["run"] == "./Run"
    assert "benchmark finished" in sample["output"]
    env = json.loads((Path(sample["result_dir"]) / "observed.json").read_text())
    assert env["UB_BINDIR"] == sample["binary_dir"]
    assert env["SHARED"] == "benchmark"
    assert not config.policy.output_dir.exists()


def test_harness_stream_retry_policy(tmp_path):
    patch = tmp_path / "profile.yml"
    harness.profile(patch)
    probe = yaml.safe_load(patch.read_text())
    assert not any("insert" in row for row in probe)
    provider = next(row for row in probe if row["id"] == "llm-deepseek")
    harness.profile(patch, tmp_path / "agent.sock")
    task = yaml.safe_load(patch.read_text())
    assert provider in task
    assert {"id": "agent-preset-registry", "config": {"default": "standard"}} in task
    assert not any(row.get("id", "").startswith("preset-") for row in task)
    mcp = next(row["insert"][0] for row in task if "insert" in row)
    assert 24 * 3600 * 1000 <= mcp["config"]["toolCallTimeoutMs"] <= 2**31 - 1
    policy = provider["config"]["retryPolicy"]
    assert policy["mode"] == "normal"
    assert set(policy["retryableCodes"]) == {
        "EMPTY_RESPONSE",
        "INVALID_TOOL_ARGUMENTS",
        "RATE_LIMIT",
        "SERVER",
        "TIMEOUT",
        "TRANSPORT",
        "STREAM_CLOSED",
    }


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        ("STREAM_CLOSED", "模型响应流中断"),
        ("AUTH", "认证失败"),
        ("QUOTA", "额度不足"),
        ("fixture-secret", "模型未正常完成"),
    ],
)
def test_harness_reports_only_last_turn_safe_error(code, expected):
    def end(error):
        reason = dict(kind="error", error=dict(code=error, message="fixture-secret"))
        return dict(type="turn/end", data=dict(reason=reason))

    result = SimpleNamespace(
        finish_reason="error",
        final_response="fixture-secret",
        events=[end("TIMEOUT"), end(code)],
    )
    with pytest.raises(ValueError, match=expected) as exc:
        harness.response_text(result)
    assert "fixture-secret" not in str(exc.value)


async def test_harness_observes_only_root_compaction_and_public_text(tmp_path, monkeypatch):
    sdk = pytest.importorskip("deepseek_harness")
    from autobench.performance.store import Settings

    observed = []
    messages = []

    def run(prompt, *, on_notification):
        for key, content in (
            ("child", [dict(type="text", text="child")]),
            ("root", [dict(type="reasoning", text="private")]),
            ("root", [dict(type="tool-call", name="bash")]),
            ("root", [dict(type="text", text="  ")]),
            (
                "root",
                [
                    dict(type="reasoning", text="private"),
                    dict(type="text", text="正在"),
                    dict(type="text", text="采集"),
                    dict(type="tool-call", name="bash"),
                ],
            ),
        ):
            event = dict(type="assistant/message", data=dict(message=dict(content=content)))
            on_notification(
                SimpleNamespace(method="session.event", payload=dict(sessionId=key, event=event))
            )
        for key, kind in (
            ("root", "compaction/start"),
            ("child", "compaction/end"),
            ("root", "compaction/end"),
            ("root", "turn/end"),
        ):
            on_notification(
                SimpleNamespace(
                    method="session.event", payload=dict(sessionId=key, event=dict(type=kind))
                )
            )
        return SimpleNamespace(finish_reason="completed", final_response="OK")

    runtime = SimpleNamespace(
        start_session=lambda key: SimpleNamespace(run=run), close=lambda: None
    )

    def create_runtime(**kwargs):
        assert kwargs["profile"] == "sdk-preset"
        assert kwargs["dsh_bin"] == str(harness.runtime_path())
        return runtime

    monkeypatch.setattr(sdk, "DeepSeekHarness", create_runtime)
    monkeypatch.setattr(harness, "available", lambda: True)
    async with harness.session(
        Settings(api_key="fixture"),
        tmp_path,
        "root",
        on_compact=lambda: observed.append(True),
        on_message=messages.append,
    ) as agent:
        assert await agent("test") == "OK"
    assert observed == [True]
    assert messages == ["正在采集"]


async def test_installed_harness_stdio_and_resume(tmp_path):
    """Exercise real native Harness and MCP with a loopback-only Messages stream."""
    pytest.importorskip("deepseek_harness")
    pytest.importorskip("mcp")
    if not harness.available():
        pytest.skip("Install the official dsh runtime with sdk-preset support")
    from autobench.performance.store import Settings

    requests = []
    calls = []
    events_seen = []
    messages = []

    async def ask(request, cancelled):
        assert request.questions[0]["id"] == "q1"
        return dict(answers=[dict(id="q1", selected=[], custom="native-answer")])

    async def respond(reader, writer):
        headers = (await reader.readuntil(b"\r\n\r\n")).decode()
        length = next(
            line.split(":")[1]
            for line in headers.splitlines()
            if line.lower().startswith("content-length:")
        )
        body = json.loads(await reader.readexactly(int(length)))
        requests.append(body)
        tools = {
            1: ("mcp__autobench__get_task_context", {}),
            2: (
                "bash",
                dict(description="Write a local test fixture", command="printf native > ../probe"),
            ),
            3: ("ask_user_question", dict(questions=[dict(id="q1", question="test?")])),
            5: ("mcp__autobench__get_task_context", {}),
        }
        tool, arguments = tools.get(len(requests), (None, {}))
        block = (
            dict(
                type="tool_use",
                id=f"tool_{len(requests)}",
                name=tool,
                input={},
            )
            if tool
            else dict(type="text", text="")
        )
        delta = (
            dict(type="input_json_delta", partial_json=json.dumps(arguments))
            if tool
            else dict(type="text_delta", text="OK")
        )
        events = [
            dict(
                type="message_start",
                message=dict(
                    id="msg_123",
                    role="assistant",
                    type="message",
                    model="deepseek-v4-flash",
                    content=[],
                    usage=dict(input_tokens=8, output_tokens=1),
                ),
            ),
            dict(type="content_block_start", index=0, content_block=block),
            dict(type="content_block_delta", index=0, delta=delta),
            dict(type="content_block_stop", index=0),
            dict(
                type="message_delta",
                delta=dict(stop_reason="tool_use" if tool else "end_turn"),
                usage=dict(output_tokens=8),
            ),
            dict(type="message_stop"),
        ]
        if len(requests) == 1:
            # The same model step can contain a progress message and a tool call.
            for event in events[1:4]:
                event["index"] = 1
            events[1:1] = [
                dict(type="content_block_start", index=0, content_block=dict(type="text", text="")),
                dict(
                    type="content_block_delta",
                    index=0,
                    delta=dict(type="text_delta", text="准备采集"),
                ),
                dict(type="content_block_stop", index=0),
            ]
        if len(requests) == 6:
            # Drop the resumed session's stream after the tool ran, before message_stop.
            events = events[:3]
        stream = "".join(
            "event: " + e["type"] + "\ndata: " + json.dumps(e) + "\n\n" for e in events
        )
        writer.write(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
            + stream.encode()
        )
        await writer.drain()
        writer.close()

    async def dispatch(name, args):
        assert messages and messages[0] == "准备采集"
        calls.append((name, args))
        return {"goal": "fixture-goal"}

    async with await asyncio.start_server(respond, "127.0.0.1", 0) as server:
        settings = Settings(
            api_key="example", base_url=f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        )
        async with asyncio.timeout(35):
            for resume, effort in ((False, "max"), (True, "low")):
                async with harness.session(
                    settings.model_copy(update={"reasoning_effort": effort}),
                    tmp_path,
                    "test",
                    dispatch,
                    resume,
                    on_question=ask,
                    on_tool=lambda key, event: events_seen.append(event),
                    on_message=messages.append,
                ) as agent:
                    assert await agent("hello") == "OK"
            # Model settings test is independent and cannot execute local tools.
            settings.reasoning_effort = "off"
            assert await harness.ask(settings, "test connection") == "OK"
    assert calls == [("get_task_context", {})] * 2
    assert messages == ["准备采集", "OK", "OK"]
    assert (tmp_path / "probe").read_text() == "native"
    assert any(e["type"] == "tool/call" and e["data"]["name"] == "bash" for e in events_seen)
    assert "native-answer" in json.dumps(requests[3]["messages"])
    assert len(requests) == 8
    assert requests[0]["output_config"]["effort"] == "max"
    assert requests[4]["output_config"]["effort"] == "low"
    assert requests[-1]["thinking"]["type"] == "disabled"
    assert not requests[-1].get("tools")
    assert requests[6]["messages"] == requests[5]["messages"]
    assert "fixture-goal" in json.dumps(requests[2]["messages"])
    for request in (requests[0], requests[4]):
        names = {tool["name"] for tool in request["tools"]}
        assert {
            "bash",
            "read",
            "write",
            "edit",
            "web_search",
            "skill",
            "subagent",
            "subagent_fork",
            "plugin_manager",
        } <= names, sorted(names)
        assert {
            n.removeprefix("mcp__autobench__") for n in names if n.startswith("mcp__autobench__")
        } == set(tool_policy.TOOLS)
        for tool in request["tools"]:
            if tool["name"] in {"mcp__autobench__start_benchmark", "mcp__autobench__build_deploy"}:
                assert "request_id" in tool["input_schema"]["required"]
        assert "mcp__autobench__apply_patch" not in names
        assert "mcp__autobench__inspect_source" not in names


async def test_reboot_kernel_even_if_grub_id_unchanged(tmp_path, config, monkeypatch):
    from test_scheduler import World

    from autobench.build_deploy import SoftwareList

    world = World(config)
    machine = config.machines[0]
    machine.systems[0].grub_entry = "kernel"
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    actions = Actions(tmp_path / "private", config, SoftwareList(software=[]), set())
    result = await actions.remote(
        "switch_system", SYSTEMS[0], dict(candidate_grub="kernel"), lambda **kw: None
    )
    assert result["boot_id"] == "boot-1-new"
    assert world.events == [("host1", "switch")]


@pytest.mark.parametrize("collection_failed", [False, True])
def test_interrupted_task_reuses_run_and_requires_unchanged_config(
    api, config, monkeypatch, collection_failed
):
    client, body, q = api
    db = Journal(config.policy.state_dir)
    task = client.post(API + "/tasks", json=body).json()
    t = db.load(task["id"])
    url = API + "/tasks/" + t["id"]
    with closing(Store(config.policy.state_dir)) as store:
        key = store.create(config)
        complete(store, key)
    t["spec"]["conditions"] = [dict(copies=1, threshold=99)]
    t["latest"] = []
    op = dict(id="op", tool="start_benchmark", status="running", params={}, run_id=key)
    t.update(status="running", operation=op)
    if collection_failed:
        op.update(status="failed", error="正式样本不完整或指标与测试方法不匹配，请检查运行报告")
        t.update(status="blocked", error=op["error"])
    db.save(t)
    assert client.get(url, params=q).json()["status"] == (
        "blocked" if collection_failed else "paused"
    )

    async def no_execute(*args, **kwargs):
        pytest.fail("a completed run must never be submitted again")

    monkeypatch.setattr(services, "execute_run", no_execute)

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            return "BLOCKED: 核对"

        yield run

    monkeypatch.setattr(harness, "session", session)
    assert client.post(url + "/resume", params=q, json={"authorized": True}).is_success
    resumed = wait(client, url, q, "blocked")
    assert resumed["baseline"] == {s: key for s in SYSTEMS}
    assert resumed["phase"] == "analysis"
    assert resumed["operation"]["status"] == "completed"
    assert "error" not in resumed["operation"]
    with closing(Store(config.policy.state_dir)) as store:
        assert len(store.runs()) == 1
    path = Path(body["path"])
    path.write_text(path.read_text() + "\n")
    assert client.post(url + "/resume", params=q, json={"authorized": True}).status_code == 409


@pytest.mark.parametrize("status", ["succeeded", "failed", "cancelled", "paused", "missing_report"])
async def test_retry_validation_only_reads_successful_complete_run(
    config, tmp_path, monkeypatch, status
):
    from autobench.build_deploy import SoftwareList
    from autobench.performance.controller import Controller

    db = Journal(config.policy.state_dir)
    spec = goals.TaskSpec(
        path="config",
        revision="a" * 64,
        systems=SYSTEMS,
        target=TARGET,
        benchmark="ub",
        goal="test",
    )
    task = db.new(spec, config.benchmarks[0].source_sha256)
    with closing(Store(config.policy.state_dir)) as store:
        key = store.create(goals.subset(config, [TARGET], spec.benchmark))
        complete(store, key)
        if status == "missing_report":
            (store.result_directory(key) / TARGET / "ub/round-001/results/report").unlink()
        else:
            store.set_run_status(key, status)

    def unexpected(*args, **kwargs):
        pytest.fail("retrying local collection must not submit or execute a run")

    monkeypatch.setattr(services, "create_run", unexpected)
    monkeypatch.setattr(services, "execute_run", unexpected)
    task.update(
        phase="validation",
        status="running",
        operation=dict(id="op", tool="start_benchmark", status="failed", run_id=key, params={}),
    )
    actions = Actions(tmp_path / "private", config, SoftwareList(software=[]), set())
    controller = Controller(db, task, actions, None, [])
    await controller.initialize()
    if status == "missing_report":
        assert "正式样本不完整" in task["operation"]["error"]
    if status == "succeeded":
        assert task["pending_assessment"] == task["current"]["run_id"] == key
        assert task["operation"]["status"] == "completed"
    elif status == "paused":
        op = task["operation"]
        assert op["status"] == "unknown" and op["resume_required"]
        assert op["params"]["request_id"] and op["run_id"] == key
        assert (
            "原 request_id"
            in (await controller.dispatch("start_benchmark", dict(request_id="new")))["error"]
        )

        async def resume(run_id, state_dir, **kwargs):
            assert run_id == key
            with closing(Store(state_dir)) as store:
                store.set_run_status(run_id, "succeeded")
            return "succeeded"

        monkeypatch.setattr(services, "execute_run", resume)
        reply = await controller.dispatch("start_benchmark", op["params"])
        assert reply["status"] == "completed" and reply["run_id"] == key
    else:
        assert task["pending_assessment"] is None and "current" not in task
        assert task["operation"]["status"] == "failed"


@pytest.fixture
def performance_target(config, monkeypatch, target_home):
    from test_scheduler import FakeRemote, World

    world = World(config)
    world.current["host1"] = config.machines[0].systems[1]
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)

    async def deploy(self, root, boot_id, command):
        await command(self)

    monkeypatch.setattr(FakeRemote, "deploy_with_lock", deploy, raising=False)
    return target_home


async def test_ssh_exec_uses_plain_bash(mcp_controller, performance_target):
    async def run(command):
        return await mcp_controller.dispatch("ssh_exec", dict(system=TARGET, command=command))

    reply = await run("echo before; false; echo after; false | cat")
    assert reply["status"] == "completed"
    assert reply["result"] == dict(exit_code=0, output="before\nafter\n", truncated=False)

    reply = await run("echo diagnostic; exit 23")
    assert reply["status"] == "failed" and reply["exit_code"] == 23
    assert reply["result"]["output"] == "diagnostic\n"

    reply = await run("set -eo pipefail; false | cat; echo unreachable")
    assert reply["status"] == "failed" and reply["exit_code"] == 1
    assert reply["result"]["output"] == ""


async def test_diagnostic_retry_requires_verification(mcp_controller, performance_target):
    from autobench.performance.controller import Controller

    c = mcp_controller
    (performance_target / "schedstat").write_text("domain0 00000000,00000001 9 17\n")
    command = """python3 - <<'EOF'
f = open("schedstat").read().split()
print([int(x) for x in f[1:]])
EOF"""
    failed = await c.dispatch(
        "ssh_exec", dict(system=TARGET, description="采集调度域计数器", command=command)
    )
    first = failed["operation_id"]
    assert failed["status"] == "failed" and "retry_of" in failed["instruction"]
    assert "ValueError" in failed["diagnostic"]["detail"]
    assert failed["diagnostic"]["system"] == TARGET
    probe = await c.dispatch("ssh_exec", dict(system=TARGET, command="head schedstat"))
    assert probe["status"] == "completed" and "diagnostic" not in probe
    for n in range(12):
        c.memory("环境事实", str(n))
    c.compacted()
    c = Controller(c.db, c.db.load(c.t["id"]), c.actions, None, ["fixture-secret"])
    context = await c.dispatch("get_task_context", {})
    assert context["pending_diagnostics"] == [failed["diagnostic"]]
    assert first in c.prompt([])
    assert (await c.dispatch("get_operation_status", dict(operation_id=first)))["params"][
        "command"
    ] == command
    verify = dict(operation_id=first, outcome="verified", reason="核对了原始字段")
    assert "error" in await c.dispatch("resolve_diagnostic", verify)
    args = dict(system=TARGET, command=command, retry_of=first)
    assert "error" in await c.dispatch("ssh_exec", dict(args, system=SYSTEMS[0]))
    retried = await c.dispatch("ssh_exec", args)
    assert retried["diagnostic"]["attempts"] == 2
    assert "error" in await c.dispatch("ssh_exec", args)
    args.update(command=command.replace("f[1:]", "f[2:]"), retry_of=retried["operation_id"])
    success = await c.dispatch("ssh_exec", args)
    assert success["result"]["output"] == "[9, 17]\n"
    assert success["diagnostic"]["description"] == "采集调度域计数器"
    assert success["diagnostic"]["status"] == "needs_review"
    assert c.context()["pending_diagnostics"] == [success["diagnostic"]]
    verify.update(operation_id=success["operation_id"])
    assert "error" in await c.dispatch("resolve_diagnostic", dict(verify, reason=" "))
    assert (await c.dispatch("resolve_diagnostic", verify))["saved"]
    assert not c.db.load(c.t["id"])["pending_diagnostics"]
    assert c.context()["memory"][-1]["text"]["outcome"] == "verified"
    assert "error" in await c.dispatch("resolve_diagnostic", verify)
    assert len(c.db.records(c.t["id"], "tool")) == 4


async def test_review_diagnostics_before_switch_or_job(mcp_controller):
    c = mcp_controller
    calls = []

    async def remote(name, system, params, progress):
        calls.append(name)
        if name == "switch_system":
            return dict(system=system)
        return dict(exit_code=1, output="ValueError: fixture-secret\n")

    c.actions.remote = remote
    c.t.update(phase="analysis")
    failed = await c.dispatch(
        "ssh_exec", dict(system=SYSTEMS[0], command="bad", description="核对 fixture-secret")
    )
    operation_id = failed["operation_id"]
    for name, p in [
        ("switch_system", dict(system=TARGET)),
        ("start_benchmark", dict(request_id="first")),
        ("build_deploy", dict(software="lib", kernel=False, request_id="build")),
    ]:
        reply = await c.dispatch(name, p)
        assert operation_id in reply["error"] and "resolve_diagnostic" in reply["error"]
    assert calls == ["ssh_exec"]
    assert c.t["operation"]["id"] == operation_id
    assert (await c.dispatch("switch_system", dict(system=SYSTEMS[0])))["status"] == "completed"
    decision = dict(
        operation_id=operation_id, outcome="deferred", reason="返回后补采 fixture-secret"
    )
    assert (await c.dispatch("resolve_diagnostic", decision))["saved"]
    assert (await c.dispatch("switch_system", dict(system=TARGET)))["status"] == "completed"
    assert c.context()["pending_diagnostics"][0]["deferred_reason"] == "返回后补采 [已隐藏]"
    back = await c.dispatch("switch_system", dict(system=SYSTEMS[0]))
    assert back["result"]["pending_diagnostics"][0]["operation_id"] == operation_id
    assert "deferred_reason" not in c.context()["pending_diagnostics"][0]
    assert "error" in await c.dispatch("switch_system", dict(system=TARGET))
    assert (
        await c.dispatch(
            "resolve_diagnostic", dict(decision, outcome="abandoned", reason="已有等价 trace")
        )
    )["saved"]
    assert not c.context()["pending_diagnostics"]
    assert "fixture-secret" not in json.dumps(c.db.records(c.t["id"]))
    assert "fixture-secret" not in json.dumps(c.db.load(c.t["id"]))
    assert calls == ["ssh_exec", "switch_system", "switch_system", "switch_system"]


async def test_ssh_exec_reports_masked_write_errors(mcp_controller, performance_target):
    reply = await mcp_controller.dispatch(
        "ssh_exec",
        dict(system=TARGET, command="echo test > /dev/full; echo continued"),
    )
    assert reply["status"] == "completed"
    assert reply["result"]["exit_code"] == 0
    assert reply["result"]["output"].endswith("continued\n")
    assert "回读" in reply["instruction"]
    assert reply["diagnostic"]["status"] == "suspect"
    assert mcp_controller.context()["memory"][-1]["text"]["operation_id"] == reply["operation_id"]


@pytest.fixture
def experiment(performance_target):
    (performance_target / "setting").write_text("original\n")
    return dict(
        comparison="两侧均为 original，临时改值验证假设",
        evidence="sched_switch 显示空闲 CPU，参见采样 123",
        hypothesis="任务放置不均",
        expected_effect="等待时长降低，否则重新分析",
        inspect_command="cat setting",
        original_value="original",
        trial_value="candidate",
        write_command='echo "$AUTOBENCH_VALUE" > setting',
        measure_command="cat setting >> samples; cat setting; echo fixture-secret",
    )


async def test_memory_revision_links_and_task_isolation(mcp_controller, experiment):
    c = mcp_controller

    async def write(category, text, **fields):
        return await c.dispatch("write_memory", dict(category=category, text=text, **fields))

    first = await write("待验证假设", "迁移成本过高", system=TARGET)
    key = first["memory_id"]
    assert key == first["seq"]
    assert (await c.dispatch("read_memory", dict(status="pending")))[0]["seq"] == key
    assert "error" in await write("分析发现", "不能更换分类", supersedes=key)
    assert "error" in await write("待验证假设", "不能更换系统", supersedes=key, system=SYSTEMS[0])
    assert "error" in await write("分析发现", "无权访问", system="other/os")
    assert "error" in await write("分析发现", "状态只用于假设", status="refuted")
    evidence = await write("剖析证据", "PERF 数据 fixture-secret", system=TARGET, hypothesis_id=key)
    trial = await c.dispatch("run_configuration_experiment", dict(experiment, hypothesis_id=key))
    assert trial["status"] == "completed"
    updated = await write(
        "待验证假设", "迁移成本过高未获数据支持，见两组采样", supersedes=key, status="refuted"
    )
    assert updated["memory_id"] == key and updated["seq"] > evidence["seq"]
    assert "error" in await write("待验证假设", "旧版本不能覆盖更新", supersedes=key)
    assert not await c.dispatch("read_memory", dict(status="pending"))
    linked = await c.dispatch("read_memory", dict(hypothesis_id=key, system=TARGET))
    assert [r["body"]["category"] for r in linked] == ["剖析证据", "配置实验", "待验证假设"]
    assert linked[1]["body"]["text"]["operation_id"] == trial["operation_id"]
    assert (
        linked[0]["body"]["hypothesis_status"]
        == linked[1]["body"]["hypothesis_status"]
        == "refuted"
    )
    assert linked[-1]["body"]["status"] == "refuted"
    summary = c.context()["memory_summary"]["剖析证据"]
    assert summary["hypothesis_status"] == "refuted" and summary["system"] == TARGET
    assert (
        await c.dispatch("read_memory", dict(keyword="perf 数据", category="剖析证据"))
    ) == linked[:1]
    history = await c.dispatch("read_memory", dict(include_history=True, category="待验证假设"))
    assert history[0]["body"]["superseded_by"] == updated["seq"]
    assert len(history) == 2
    assert "fixture-secret" not in json.dumps(c.db.records(c.t["id"]))
    assert "perf 数据" not in json.dumps(c.db.records(c.t["id"], "query"), ensure_ascii=False)
    other = c.db.new(c.spec, "test")
    foreign = c.db.record(other, "memory", dict(category="待验证假设", text="另一任务"))
    assert "error" in await write("待验证假设", "越界更新", supersedes=foreign)
    assert "error" in await write("实验结论", "越界关联", hypothesis_id=foreign)
    assert "error" in await c.dispatch(
        "run_configuration_experiment", dict(experiment, hypothesis_id=foreign)
    )
    assert "另一任务" not in json.dumps(c.context(), ensure_ascii=False)


async def test_memory_recovery_preserves_categories_and_groups_failures(mcp_controller):
    c = mcp_controller
    c.t["session"] = True
    c.t["prompt_state"] = c.prompt_state()
    c.memory("分析发现", "分析发现不会被挤掉")
    c.memory("剖析证据", "两侧的调度采样")
    c.memory("当前进度", "过去的进度")
    c.memory("当前进度", "下一步检查字段")
    c.memory("待验证假设", "需要采样验证")
    for system in SYSTEMS:
        for n in range(4):
            await c.dispatch(
                "write_memory", dict(category="环境事实", system=system, text=f"CPU {n}")
            )
    for i in range(16):
        c.memory(
            "失败经验",
            dict(operation_id=str(i), system=TARGET, detail="ValueError", status="failed"),
        )
    c.memory(
        "失败经验",
        dict(operation_id="other", system=SYSTEMS[0], detail="ValueError", status="failed"),
    )
    c.compacted()
    ctx = await c.dispatch("get_task_context", {})
    notes = ctx["memory"]
    assert [n["text"] for n in notes if n["category"] == "当前进度"] == ["下一步检查字段"]
    assert [n["text"] for n in notes if n["category"] == "环境事实"] == ["CPU 2", "CPU 3"] * 2
    assert notes[0]["category"] == "分析发现" and notes[1]["category"] == "剖析证据"
    assert ctx["memory_summary"]["假设状态"] == {"pending": 1}
    assert ctx["memory_summary"]["失败记录数"] == 17
    assert [n["occurrences"] for n in notes if n["category"] == "失败经验"] == [16, 1]
    assert notes[-2]["text"]["operation_id"] == "15"
    first = await c.dispatch("read_memory", dict(category="失败经验", keyword="valueerror"))
    rest = await c.dispatch("read_memory", dict(category="失败经验", after=first[-1]["seq"]))
    assert len(first) == 12 and len(rest) == 5
    assert "error" in await c.dispatch("read_memory", dict(after=-1))


async def test_verified_experiment_and_memory(mcp_controller, performance_target, experiment):
    c = mcp_controller
    for i in range(2):
        reply = await c.dispatch("run_configuration_experiment", experiment)
        assert reply["status"] == "completed", reply
        assert ("停止扫参" in reply["instruction"]) == bool(i)
        result = reply["result"]
        assert result["verified"] and result["restored"]
        assert result["control"]["output"] == "original\n[已隐藏]\n"
        assert result["trial"]["output"] == "candidate\n[已隐藏]\n"
        assert result["restore_check"]["output"] == "original\n"
        assert (performance_target / "setting").read_text() == "original\n"
    assert not c.t["changes"] and not c.t["deployed"]
    assert not c.t.get("pending_assessment")
    await c.dispatch("write_memory", dict(category="剖析证据", text="复查调度延迟"))
    assert c.t["experiments_since_profile"] == 0
    await c.dispatch("write_memory", dict(category="实验结论", text="未复现"))
    for i in range(12):
        c.memory("失败经验", str(i))
    c.compacted()
    context = await c.dispatch("get_task_context", {})
    assert "sched_wakeup" in context["rules"]
    notes = context["memory"]
    assert [m["category"] for m in notes[:3]] == ["配置实验", "剖析证据", "实验结论"]
    assert notes[0]["text"]["operation_id"] == reply["operation_id"]
    assert notes[0]["text"]["comparison"] == experiment["comparison"]
    assert "fixture-secret" not in json.dumps(c.db.records(c.t["id"]))


@pytest.mark.parametrize(
    "stage,patch,samples,restored",
    [
        ("原值预检", dict(original_value="stale"), [], None),
        ("对照组测量", dict(measure_command="true"), [], None),
        (
            "实验值写入",
            dict(
                write_command='echo "$AUTOBENCH_VALUE" > setting; '
                'if [ "$AUTOBENCH_VALUE" = candidate ]; then false; echo masked; fi'
            ),
            ["original"],
            True,
        ),
        (
            "实验值回读",
            dict(write_command='echo "$AUTOBENCH_VALUE" > /dev/null'),
            ["original"],
            True,
        ),
        (
            "实验组测量",
            dict(measure_command="cat setting | tee -a samples; grep original setting"),
            ["original", "candidate"],
            True,
        ),
        (
            "实验组回读",
            dict(
                measure_command="cat setting | tee -a samples; "
                "if grep -q candidate setting; then echo drift > setting; fi"
            ),
            ["original", "candidate"],
            True,
        ),
        (
            "恢复后回读",
            dict(
                write_command='if [ "$AUTOBENCH_VALUE" = candidate ]; then echo candidate > setting; fi'
            ),
            ["original", "candidate"],
            False,
        ),
    ],
)
async def test_invalid_experiment(
    mcp_controller, performance_target, experiment, stage, patch, samples, restored
):
    c = mcp_controller
    reply = await c.dispatch("run_configuration_experiment", {**experiment, **patch})
    assert reply["status"] == "failed" and stage in reply["error"], reply
    assert not reply["result"]["verified"]
    assert reply["result"]["restored"] is restored
    path = performance_target / "samples"
    assert (path.read_text().splitlines() if path.exists() else []) == samples
    setting = (performance_target / "setting").read_text().strip()
    assert setting == ("candidate" if restored is False else "original")
    note = next(m["text"] for m in c.context()["memory"] if m["category"] == "配置实验")
    assert not note["verified"] and "trial" not in note and stage in note["error"]
    assert not c.t["changes"] and not c.t["deployed"]


async def test_experiment_disconnect_after_write(
    mcp_controller, performance_target, experiment, monkeypatch
):
    from test_scheduler import FakeRemote

    run = FakeRemote.run_deploy_command
    attempts = []

    async def disconnect(self, connection, script, env, *args, **kwargs):
        value = env.get("AUTOBENCH_VALUE")
        if value:
            attempts.append(value)
        if value != "original":
            code = await run(self, connection, script, env, *args, **kwargs)
            if not value:
                return code
        raise ConnectionLost("写入后断线")

    monkeypatch.setattr(FakeRemote, "run_deploy_command", disconnect)
    reply = await mcp_controller.dispatch("run_configuration_experiment", experiment)
    assert reply["status"] == "unknown" and "恢复状态未确认" in reply["instruction"]
    assert attempts == ["candidate", "original"]
    assert (performance_target / "setting").read_text() == "candidate\n"
    notes = mcp_controller.context()["memory"]
    note = next(m["text"] for m in notes if m["category"] == "配置实验")
    assert not note["verified"] and "勿重放" in note["error"]


async def test_experiment_requires_distinct_values_and_evidence(mcp_controller, experiment):
    for patch in (
        dict(comparison=""),
        dict(evidence=" "),
        dict(trial_value="original"),
        dict(write_command="true"),
    ):
        result = await mcp_controller.dispatch(
            "run_configuration_experiment", {**experiment, **patch}
        )
        assert "error" in result
    assert mcp_controller.t["operation"] is None


async def test_apply_configuration_keeps_strict_bash(mcp_controller, performance_target):
    reply = await mcp_controller.dispatch(
        "apply_configuration",
        dict(inspect_command="true", command="false | cat; echo unreachable", restore="true"),
    )
    assert reply["status"] == "failed"
    assert reply["result"]["apply"]["exit_code"] == 1
    assert reply["result"]["apply"]["output"] == ""
    assert "after" not in reply["result"]


@pytest.mark.parametrize("case", ["comparison", "configuration", "timeout", "legacy"])
async def test_system_mismatch_recovery(api, config, monkeypatch, performance_target, case):
    from test_scheduler import FakeRemote, World

    from autobench.build_deploy import SoftwareList
    from autobench.performance.controller import Controller

    _, body, _ = api
    db = Journal(config.policy.state_dir)
    task = db.new(goals.TaskSpec(**body), config.benchmarks[0].source_sha256)
    task.update(phase="analysis", status="paused", session=True)
    actions = Actions(db.root / task["id"], config, SoftwareList(software=[]), set())
    world = World(config)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    system = TARGET
    tool = "ssh_exec"
    params = dict(command="echo once >> calls")
    if case == "configuration":
        task.update(phase="validation")
        tool = "apply_configuration"
        params.update(inspect_command="true", restore="restore")
    else:
        if case == "comparison":
            world.current["host1"] = config.machines[0].systems[1]
            system = SYSTEMS[0]
        params["system"] = system
    if case == "legacy":
        task.update(
            status="blocked",
            operation=dict(
                id="old",
                tool=tool,
                params=params,
                status="failed",
                phase="checking",
                error="当前系统与目标系统不匹配，请切换系统或启用自动重启",
            ),
        )
    if case == "timeout":

        async def no_reboot(self, *args, **kwargs):
            self.world.events.append(("host1", "switch"))

        monkeypatch.setattr(FakeRemote, "switch", no_reboot)

    controller = Controller(db, task, actions, None, [])
    task["prompt_state"] = controller.prompt_state()
    calls = performance_target / "calls"

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, *, on_compact, **kwargs):
        async def run(prompt):
            if not task["operation"]:
                assert "switch_system" in prompt
                failed = await dispatch(tool, params)
                assert failed["status"] == "failed"
                assert failed["system_recovery"]["system"] == system
                assert "启用自动重启" not in failed["error"]
            else:
                assert case == "legacy" and "system_recovery" in prompt
            assert not calls.exists() and not task["changes"]
            on_compact()
            request = (await dispatch("get_task_context", {}))["system_recovery"]
            assert request["system"] == system and request["tool"] == tool
            assert "switch_system" in (await dispatch(tool, params))["error"]
            other = next(s for s in SYSTEMS if s != system)
            assert "error" in await dispatch("switch_system", dict(system=other))
            switched = await dispatch("switch_system", dict(system=system))
            if case == "timeout":
                return "切换失败"
            assert switched["status"] == "completed" and not calls.exists()
            retry = switched["result"]["retry"]
            assert retry == dict(tool=tool, params=params, system=system)
            assert (await dispatch(retry["tool"], retry["params"]))["status"] == "completed"
            assert controller.work is None
            controller.request("pause")
            return "完成"

        yield run

    monkeypatch.setattr(harness, "session", session)
    controller.begin()
    await asyncio.wait_for(controller.job, 5)
    saved = db.load(task["id"])
    assert world.events == [("host1", "switch")], saved["error"]
    if case == "timeout":
        assert saved["status"] == "blocked" and "超时" in saved["error"]
        assert saved["system_recovery"]["tool"] == tool and not calls.exists()
    else:
        assert saved["status"] == "paused" and "system_recovery" not in saved
        assert calls.read_text() == "once\n"
        assert len(saved["changes"]) == (case == "configuration")


@pytest.mark.parametrize(
    "stage, expected",
    [
        ("before", "配置应用前检查失败（退出码 1）。文件或目录不存在。未执行应用命令"),
        ("apply", "配置应用失败（退出码 2）"),
        ("after", "配置应用后核验失败（退出码 3）"),
        ("created", "完成核验"),
        ("existing", "完成核验"),
    ],
)
def test_configuration_steps(api, config, monkeypatch, performance_target, stage, expected):
    client, body, q = api
    db = Journal(config.policy.state_dir)
    key = client.post(API + "/tasks", json=body).json()["id"]
    url = API + "/tasks/" + key
    task = db.load(key)
    task.update(phase="validation", status="paused")
    db.save(task)
    file = performance_target / "new.conf"
    if stage == "existing":
        file.write_text("old")
    params = dict(command="echo new > new.conf", inspect_command="cat new.conf", restore="restore")
    if stage not in {"before", "existing"}:
        params.update(
            inspect_command="if test -e new.conf; then cat new.conf; else echo absent; fi",
            verify_command="grep -x new new.conf",
        )
    if stage == "apply":
        params["command"] = "echo fixture-model-secret; exit 2"
    if stage == "after":
        params["verify_command"] = "grep -x wrong new.conf || exit 3"

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            context = await dispatch("get_task_context", {})
            if context["operation"]:
                return "BLOCKED: 完成核验"
            assert "verify_command" in context["phase_guidance"]
            reply = await dispatch("apply_configuration", params)
            if stage in {"before", "apply", "after"}:
                assert reply["status"] == "failed" and expected in reply["error"]
                assert reply["result"][stage]["exit_code"]
            return "检查配置"

        yield run

    monkeypatch.setattr(harness, "session", session)
    assert client.post(url + "/resume", params=q, json={"authorized": True}).is_success
    result = wait(client, url, q, "blocked")
    assert result["error"] == "完成核验"
    assert "fixture-model-secret" not in client.get(url + "/events", params=q).text
    task = db.load(key)
    change = task["changes"][-1]
    assert file.exists() == (stage not in {"before", "apply"})
    assert ("apply" in change) == (stage != "before")
    assert ("after" in change) == (stage not in {"before", "apply"})
    if stage in {"created", "existing"}:
        assert task["deployed"] == ["configuration"]
        assert change["after"]["output"].strip() == "new"
        assert change["before"]["output"].strip() == ("old" if stage == "existing" else "absent")
    else:
        assert not task["deployed"]
        assert expected in result["operation"]["error"]
        assert db.records(key, "configuration")[-1]["body"][stage] == change[stage]
        # A task blocked before the upgrade should also show the diagnosis, without replay.
        task["error"] = task["operation"]["error"] = "配置应用或核验失败，请检查实际状态"
        db.save(task)
        assert client.get(url, params=q).json()["error"] == result["operation"]["error"]
        assert db.load(key)["updated"] == task["updated"]


@pytest.mark.parametrize("mismatch", [False, True])
def test_build_original_source_and_legacy_artifacts(
    api, config, monkeypatch, tmp_path, performance_target, mismatch
):
    from test_scheduler import World

    from autobench.web.files import revision

    client, body, q = api
    if mismatch:
        world = World(config)
        monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    project = Path(body["path"])
    source = tmp_path / "source"
    source.mkdir()
    (source / "file").write_text("hello\n")
    software = dict(
        source_dir=str(source),
        name="lib",
        machine="host1",
        system="os2",
        build_command="grep updated file && mkdir built",
        deploy_command="echo installed >installed",
    )
    text = json.dumps(dict(software=[software]))
    project.with_name(project.name + ".build-deploy.yaml").write_text(text)
    with closing(Store(config.policy.state_dir)) as store:
        key = store.create(config)
        complete(store, key)
    body.update(software=["lib"], software_revision=revision(text), initial=key)

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            context = await dispatch("get_task_context", {})
            assert context["sources"]["lib"]["source_dir"] == str(source)
            assert "error" in await dispatch("apply_patch", {})
            assert "error" in await dispatch(
                "build_deploy", dict(software="other", kernel=False, request_id="other")
            )
            if mismatch:
                failed = await dispatch("prepare_benchmark", dict(system=TARGET))
                assert failed["system_recovery"]["system"] == TARGET
            (source / "file").write_text("updated\n")
            params = dict(software="lib", kernel=False, request_id="build")
            result = await dispatch("build_deploy", params)
            assert result["status"] == "completed"
            assert not (await dispatch("get_task_context", {}))["system_recovery"]
            assert (await dispatch("build_deploy", params))["reused"]
            return "BLOCKED: 完成部署"

        yield run

    monkeypatch.setattr(harness, "session", session)
    task = client.post(API + "/tasks", json=body).json()
    url = API + "/tasks/" + task["id"]
    assert client.post(url + "/start", params=q, json={"authorized": True}).is_success
    assert wait(client, url, q, "blocked")["error"] == "完成部署"
    if mismatch:
        assert world.events == [("host1", "switch")]
    assert project.with_name(project.name + ".build-deploy.yaml").read_text() == text
    assert (performance_target / "installed").read_text() == "installed\n"
    assert (source / "file").read_text() == "updated\n"
    assert (source / "built").is_dir()
    assert not (source / ".git").exists()
    assert not client.get(url + "/artifacts", params=q).json()
    artifacts = Journal(config.policy.state_dir).root / task["id"] / "artifacts"
    artifacts.mkdir()
    name = "iteration-1-" + "a" * 32 + ".patch"
    (artifacts / name).write_text("old patch")
    assert client.get(url + "/artifacts/" + name, params=q).text == "old patch"
    assert client.get(url + "/artifacts/config.yaml", params=q).status_code == 404


@pytest.mark.parametrize("case", ["build_failure", "wrong_boot", "legacy"])
async def test_performance_deployment_switches_only_after_build(
    mcp_controller, config, tmp_path, monkeypatch, performance_target, case
):
    from test_scheduler import FakeRemote, World

    from autobench.build_deploy import SoftwareList

    c = mcp_controller
    source = tmp_path / "source"
    source.mkdir()
    software = Software(
        name="lib",
        source_dir=str(source),
        machine="host1",
        system="os2",
        build_command="exit 1" if case == "build_failure" else "mkdir built",
        deploy_command="echo installed >> installed",
        auto_switch=False,
    )
    c.actions = Actions(c.actions.root, config, SoftwareList(software=[software]), set())
    world = World(config)
    switch = FakeRemote.switch

    async def reboot(self, *args, **kwargs):
        assert (source / "built").is_dir()
        assert kwargs.get("grub") is None
        try:
            await switch(self, *args, **kwargs)
        finally:
            if case == "wrong_boot":
                world.current["host1"] = self.machine.systems[0]

    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    monkeypatch.setattr(FakeRemote, "switch", reboot)
    params = dict(software="lib", kernel=False, request_id="build")
    if case == "legacy":
        op = dict(
            id="old",
            tool="build_deploy",
            status="failed",
            params=params,
            phase="checking",
            needs_switch=True,
            error="旧版本要求先切换系统",
        )
        c.t.update(
            operation=op, system_recovery=dict(system=TARGET, tool="build_deploy", params=params)
        )
        c.db.save(c.t, "result", op)
        await c.initialize()
        assert "system_recovery" not in c.t
        assert not world.events and not (source / "built").exists()

    result = await c.dispatch("build_deploy", params)
    assert not c.actions.packages["lib"].auto_switch
    assert not c.t.get("system_recovery")
    assert world.events == ([] if case == "build_failure" else [("host1", "switch")])
    installed = performance_target / "installed"
    if case == "legacy":
        assert result["status"] == "completed" and result["operation_id"] != "old"
        assert installed.read_text() == "installed\n"
    else:
        assert result["status"] == "failed"
        assert not installed.exists()
        assert bool(c.failure) == (case == "wrong_boot")


def test_git_sync_requires_commit_only_for_included_sources(tmp_path):
    import subprocess

    from autobench import source_sync

    source = tmp_path / "repo" / "subdirectory"
    source.mkdir(parents=True)
    staging = tmp_path / "sync"
    staging.mkdir()

    def git(*args):
        return (
            subprocess.check_output(
                ["git", "-c", "user.name=example", "-c", "user.email=test@example.org", *args],
                cwd=source.parent,
            )
            .decode()
            .strip()
        )

    def inventory(method="git"):
        return source_sync.inventory(
            source,
            staging,
            "id",
            ["out", "*.log"],
            {source / "private"},
            False,
            method,
            require_clean_git=True,
        )

    git("init", "-q")
    (source / "main").write_text("base")
    git("add", ".")
    git("commit", "-qm", "base")
    (source / "out").mkdir()
    for path in [
        source / "out/file",
        source / "build.log",
        source / "private",
        source.parent / "other",
    ]:
        path.write_text("ignored")
    assert inventory()[2] == git("rev-parse", "HEAD")
    (source / "main").write_text("candidate")
    with pytest.raises(source_sync.UncommittedChanges, match="main"):
        inventory()
    assert set(inventory("rsync")[0]) == {"main"}
    git("add", "subdirectory/main")
    with pytest.raises(source_sync.UncommittedChanges):
        inventory()
    git("commit", "-qm", "modified")
    (source / "new").touch()
    with pytest.raises(source_sync.UncommittedChanges, match="new"):
        inventory()
    git("add", "subdirectory/new")
    git("commit", "-qm", "added")
    changed, _, sha = inventory()
    assert set(changed) == {"main", "new"} and sha == git("rev-parse", "HEAD")
    (source / "main").unlink()
    with pytest.raises(source_sync.UncommittedChanges):
        inventory()


def test_native_activity_and_question_bridge(api, config, monkeypatch):
    from threading import Event

    client, body, q = api
    key = client.post(API + "/tasks", json=body).json()["id"]
    url = API + "/tasks/" + key
    prompts = []
    answered = Event()

    @asynccontextmanager
    async def session(
        settings, root, key, dispatch, resume, *, on_tool, on_message, on_question, **kwargs
    ):
        async def run(prompt):
            prompts.append(prompt)
            if len(prompts) <= 4:
                call = str(len(prompts))
                on_tool(
                    key,
                    dict(
                        type="tool/call",
                        data=dict(
                            callId=call,
                            name="bash",
                            arguments=json.dumps(
                                dict(
                                    command="echo fixture-model-secret",
                                    description="查看配置 fixture-model-secret",
                                )
                            ),
                        ),
                    ),
                )
                on_tool(key, dict(type="tool/result", data=dict(message=dict(toolCallId=call))))
                on_tool(
                    key,
                    dict(
                        type="tool/call", data=dict(callId=call, name="mcp__autobench__read_memory")
                    ),
                )
                on_message("分析")
                return "分析"
            on_message("查看基线 fixture-model-secret")
            request = SimpleNamespace(
                request_id="r",
                questions=[
                    dict(
                        id="q",
                        question="指标？",
                        options=[dict(label="cycles"), dict(label="time")],
                    )
                ],
            )
            reply = await on_question(request, Event())
            assert reply == {"answers": [dict(id="q", selected=["cycles"])]}
            answered.set()
            await on_question(
                SimpleNamespace(request_id="second", questions=request.questions), Event()
            )
            return "不会执行"

        yield run

    monkeypatch.setattr(harness, "session", session)
    assert client.post(url + "/start", params=q, json={"authorized": True}).is_success

    def question(request_id):
        for _ in range(200):
            current = client.get(url, params=q).json()
            if (current.get("question") or {}).get("id") == request_id:
                return current["question"]
            time.sleep(0.01)
        pytest.fail(str(current))

    assert question("r")["questions"][0]["question"] == "指标？"
    assert prompts[1:] == ["继续执行。"] * 4
    events = client.get(url + "/events", params=q)
    assert "fixture-model-secret" not in events.text
    tools = [r["body"] for r in events.json() if r["kind"] == "tool"]
    assert len(tools) == 4 and all(t["tool"] == "bash" for t in tools)
    assert tools[0]["params"]["description"] == "查看配置 [已隐藏]"
    replies = [r["body"] for r in events.json() if r["kind"] == "agent"]
    assert replies == ["分析"] * 4 + ["查看基线 [已隐藏]"]
    db = Journal(config.policy.state_dir)
    with db.connect() as conn:
        task = db.load(key)
        for i in range(101):
            db.record(task, "log", str(i), conn)
    page = client.get(url + "/events", params=dict(**q, latest=True)).json()
    assert all(r["kind"] == "log" for r in page)
    assert client.get(url, params=q).json()["latest_agent"]["body"] == replies[-1]

    def send(request, selected):
        return client.post(
            url + "/answers",
            params=q,
            json=dict(request_id=request, answers=[dict(id="q", selected=selected)]),
        )

    assert not send("stale", ["cycles"]).is_success
    assert not send("r", []).is_success
    assert not send("r", ["cycles", "time"]).is_success
    assert send("r", ["cycles"]).is_success
    assert answered.wait(2)
    question("second")
    assert not send("r", ["time"]).is_success
    assert client.post(url + "/pause", params=q, json={}).is_success
    paused = wait(client, url, q, "paused")
    assert paused["question"] is None
    assert paused["latest_agent"]["body"] == replies[-1]
    assert not send("second", ["cycles"]).is_success


async def test_migrate_legacy_source_and_restart_after_git_rejection(
    api, config, monkeypatch, tmp_path
):
    from autobench import remote_build, source_sync
    from autobench.build_deploy import SoftwareList
    from autobench.performance.controller import Controller

    _, body, _ = api
    db = Journal(config.policy.state_dir)
    spec = goals.TaskSpec(**body, software=["lib"], software_revision="a" * 64)
    task = db.new(spec, "digest")
    task.pop("harness_profile")
    task.update(
        phase="analysis",
        status="blocked",
        session=True,
        prompt_state={"phase": "analysis"},
        pending_builds=["lib"],
        operation=dict(tool="apply_patch", status="failed", id="old"),
    )
    source = tmp_path / "original"
    source.mkdir()
    (source / "file").write_text("existing edits")
    package = Software(source_dir=str(source), name="lib", build_command="true")
    actions = Actions(db.root / task["id"], config, SoftwareList(software=[package]), set())
    legacy = actions.root / remote_build.key("lib")
    legacy.mkdir()
    (legacy / "file").write_text("previous candidate")
    db.record(task, "memory", dict(category="环境事实", text="legacy evidence"))
    controller = Controller(db, task, actions, None, [])
    attempts = []

    async def build(name, op, progress, resume):
        attempts.append(name)
        if len(attempts) <= 4:
            raise source_sync.UncommittedChanges("请先提交修改")
        progress(git_commit="d" * 40)

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        assert not resume

        async def run(prompt):
            if not attempts:
                assert "legacy evidence" in prompt
                ctx = await dispatch("get_task_context", {})
                assert ctx["sources"]["lib"]["source_dir"] == str(source)
                assert ctx["sources"]["lib"]["legacy_copy"] == str(legacy)
            result = await dispatch(
                "build_deploy",
                dict(software="lib", kernel=False, request_id=f"build-{len(attempts)}"),
            )
            assert result["operation_id"]
            if len(attempts) > 4:
                assert result["result"]["git_commit"] == "d" * 40
                controller.request("pause")
                return "完成"
            assert "请先提交修改" in result["error"]
            return "处理工作区"

        yield run

    monkeypatch.setattr(actions, "build", build)
    monkeypatch.setattr(harness, "session", session)
    controller.begin()
    await asyncio.wait_for(controller.job, 5)
    assert task["status"] == "paused", task["error"]
    assert task["session"] and task["harness_profile"] == "sdk-preset"
    assert (source / "file").read_text() == "existing edits"
    assert (legacy / "file").read_text() == "previous candidate"
