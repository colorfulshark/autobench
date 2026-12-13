import asyncio
import io
import stat
import threading
import time
import zipfile
from contextlib import closing
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient
from test_scheduler import FakeRemote, World

from autobench.storage import Store
from autobench.web import create_app
from autobench.web.files import ConfigFiles, ConflictError


@pytest.fixture
def client(tmp_path, config):
    with TestClient(
        create_app(base_dir=tmp_path, state_dir=config.policy.state_dir),
        base_url="http://127.0.0.1:8765",
    ) as value:
        yield value


@pytest.fixture
def saved(client, config, tmp_path):
    path = tmp_path / "config.yaml"
    path.write_text(config.model_dump_json())
    return client.post("/api/config/load", json={"path": str(path)}).json()


def reference(saved):
    return {key: saved[key] for key in ("path", "revision")}


def wait_operation(client, operation):
    operation = finished_operation(client, operation)
    assert operation["status"] == "completed", operation
    return operation["result"]


def finished_operation(client, operation):
    deadline = time.monotonic() + 5
    while operation["status"] == "running" and time.monotonic() < deadline:
        time.sleep(0.01)
        operation = client.get(f"/api/operations/{operation['id']}").json()
    return operation


@pytest.mark.parametrize(
    "outcome",
    [
        "build_only",
        "current",
        "switch",
        "same_efi",
        "other_efi",
        "wrong_boot",
        "disabled",
        "failed",
    ],
)
def test_build_deploy_uses_saved_target_and_stops_on_failure(
    client, config, saved, monkeypatch, outcome, tmp_path, target_home
):
    if outcome in {"same_efi", "other_efi"}:
        first, second = config.machines[0].systems
        first.grub_entry, second.grub_entry = "kernel-one", "kernel-two"
        second.boot_entry = first.boot_entry
        Path(saved["path"]).write_text(config.model_dump_json())
        saved = client.post("/api/config/load", json={"path": saved["path"]}).json()
    world = World(config)
    if outcome == "other_efi":
        world.current["host1"] = first.model_copy(update={"boot_entry": "0004"})
    original_probe = FakeRemote.probe
    original_switch = FakeRemote.switch
    source = tmp_path / "Linux sources; literal "
    source.mkdir()
    artifact = source / "artifact"
    deployed = target_home / "deployed"

    async def probe(self, requirements=None, *, grub=False, grub_boot_entry=None):
        assert not grub and grub_boot_entry is None
        return await original_probe(self, requirements)

    async def switch(self, *args, **kwargs):
        assert kwargs.get("grub") is None
        assert artifact.read_text() == "local artifact\n"
        try:
            await original_switch(self, *args, **kwargs)
        finally:
            if outcome == "wrong_boot":
                world.current[self.machine.id] = self.machine.systems[0]

    async def deploy_with_lock(self, root, boot_id, deploy):
        current = world.current[self.machine.id]
        assert current.boot_entry == self.system.boot_entry
        if outcome in {"same_efi", "other_efi"}:
            assert current.grub_entry == "kernel-one"
            assert self.system.id == "os2"
        assert world.boot[self.machine.id] == boot_id
        assert artifact.is_file()
        await deploy(self)

    def remote_client(*args):
        if outcome in {"build_only", "failed"}:
            pytest.fail("A build-only action or failed build must not contact the target")
        return world.factory(*args)

    monkeypatch.setattr("autobench.scheduler.RemoteClient", remote_client)
    monkeypatch.setattr(FakeRemote, "probe", probe)
    monkeypatch.setattr(FakeRemote, "switch", switch)
    monkeypatch.setattr(FakeRemote, "deploy_with_lock", deploy_with_lock, raising=False)
    ref = reference(saved)
    initial = client.post("/api/build-deploy/load", json=ref).json()
    assert initial["software"] == []
    assert initial["deploy_command_host"] == "target"
    assert initial["targets"] == [
        {"machine": "host1", "system": "os1"},
        {"machine": "host1", "system": "os2"},
    ]
    build = "printf 'local artifact\\n' > artifact\nprintf 'build complete\\n'"
    if outcome == "failed":
        build = "exit 17\n touch artifact"
    deploy = 'test ! -e artifact\necho "$AUTOBENCH_TARGET_MACHINE"\necho "$AUTOBENCH_TARGET_SYSTEM" > deployed'
    item = {
        "name": "Linux",
        "source_dir": source.name,
        "machine": "host1",
        "system": "os1" if outcome == "current" else "os2",
        "build_command": build,
        "deploy_command": deploy,
        "auto_switch": outcome not in {"disabled", "same_efi"},
    }
    payload = {**ref, "software_revision": None, "software": [item]}
    response = client.post("/api/build-deploy/save", json=payload)
    assert response.status_code == 200, response.text
    assert client.post("/api/build-deploy/save", json=payload).status_code == 409
    assert client.post("/api/build-deploy/load", json=ref).json()["software"] == [item]
    assert Path(saved["path"]).read_text() == saved["text"]
    run = {**ref, "software_revision": response.json()["revision"], "name": "Linux"}
    action = "build" if outcome == "build_only" else "build_and_deploy"
    response = client.post("/api/build-deploy/run", json={**run, "action": action})
    assert response.status_code == 202, response.text
    operation = finished_operation(client, response.json())
    switched = outcome in {"switch", "other_efi", "wrong_boot"}
    assert world.events == ([("host1", "switch")] if switched else [])
    assert artifact.exists() == (outcome != "failed")
    assert not (source / "deployed").exists()
    if outcome in {"current", "switch", "same_efi", "other_efi"}:
        assert operation["status"] == "completed"
        assert deployed.read_text() == f"{item['system']}\n"
        assert operation["details"]["outputs"] == {
            "building": "build complete\n",
            "deploying": "host1\n",
        }
    elif outcome == "build_only":
        assert operation["status"] == "completed"
        assert not deployed.exists()
    else:
        assert operation["status"] == "failed"
        assert not deployed.exists()
    assert client.post("/api/build-deploy/load", json=ref).json()["operation"] == operation


@pytest.mark.parametrize("phase", ["building", "switching", "transferring", "deploying"])
def test_cancel_build_deploy(client, config, saved, tmp_path, target_home, monkeypatch, phase):
    import os

    world = World(config)
    entered = threading.Event()

    async def pause(*args, **kwargs):
        entered.set()
        await asyncio.Event().wait()

    async def transfer(files, source, remote, connection, progress):
        progress(phase="transferring")
        await pause()

    async def deploy_with_lock(self, root, boot_id, deploy):
        await deploy(self)

    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    monkeypatch.setattr("autobench.scheduler.SystemSwitcher.wait_boot", pause)
    monkeypatch.setattr("autobench.build_deploy.transfer_files", transfer)
    monkeypatch.setattr(FakeRemote, "deploy_with_lock", deploy_with_lock, raising=False)
    ref = reference(saved)
    command = "echo $$ > shell.pid; echo running; sleep 30; touch finished"
    item = {
        "name": "kernel",
        "source_dir": str(tmp_path),
        "machine": "host1",
        "system": "os2" if phase == "switching" else "os1",
        "auto_switch": True,
        "build_command": command,
        "deploy_command": command if phase == "deploying" else "touch finished",
        "deploy_files": [{"source": "file", "target_dir": "/tmp"}]
        if phase == "transferring"
        else [],
    }
    response = client.post(
        "/api/build-deploy/save", json={**ref, "software_revision": None, "software": [item]}
    )
    run = {
        **ref,
        "software_revision": response.json()["revision"],
        "name": "kernel",
        "action": "build_and_deploy" if phase == "building" else "deploy",
    }
    operation = client.post("/api/build-deploy/run", json=run).json()
    url = "/api/build-deploy/cancel"
    cancel = {"operation_id": operation["id"]}
    assert client.post(url, json={"operation_id": "0" * 32}).status_code == 404
    if phase in {"building", "deploying"}:
        deadline = time.monotonic() + 5
        while "running" not in operation["details"]["outputs"].get(phase, ""):
            assert time.monotonic() < deadline and operation["status"] == "running", operation
            time.sleep(0.02)
            operation = client.get("/api/operations/" + operation["id"]).json()
    else:
        assert entered.wait(5)
    response = client.post(url, json=cancel)
    assert response.status_code == 202 and response.json()["details"]["cancel_requested"]
    assert client.post(url, json=cancel).status_code == 202
    result = finished_operation(client, operation)
    assert result["status"] == "cancelled", result
    assert result["details"]["phase"] == phase
    assert not result["details"]["recoverable"]
    assert client.post("/api/build-deploy/load", json=ref).json()["operation"] == result
    assert not (tmp_path / "finished").exists() and not (target_home / "finished").exists()
    if phase in {"building", "deploying"}:
        home = tmp_path if phase == "building" else target_home
        with pytest.raises(ProcessLookupError):
            os.kill(int((home / "shell.pid").read_text()), 0)
        assert result["details"]["outputs"][phase] == "running\n"
    assert not client.app.state.operations.active


@pytest.mark.parametrize("outcome", ["unreachable", "completed", "failed"])
def test_cancel_reconnecting_build_checks_remote_result(client, saved, monkeypatch, outcome):
    from autobench import remote_build
    from autobench.errors import ConnectionLost

    ready = threading.Event()

    async def reconnect(self, *args):
        self.progress(phase="reconnecting", submitted=True)
        ready.set()
        await asyncio.Event().wait()

    async def cancel(self):
        if outcome == "unreachable":
            return await original_cancel(self)
        self.progress(phase="building")
        return 0 if outcome == "completed" else 1

    def offline(self):
        raise ConnectionLost("offline")

    original_cancel = remote_build.RemoteBuild.cancel
    monkeypatch.setattr(remote_build.RemoteBuild, "run", reconnect)
    monkeypatch.setattr(remote_build.RemoteBuild, "cancel", cancel)
    monkeypatch.setattr(remote_build.SSHClient, "connection", offline)
    ref = reference(saved)
    item = {"name": "demo", "source_dir": ".", "build_command": "true", "builder": "remote"}
    builder = {"name": "remote", "ssh": {"host": "example", "username": "build"}}
    response = client.post(
        "/api/build-deploy/save",
        json={**ref, "software_revision": None, "software": [item], "builders": [builder]},
    )
    run = {
        **ref,
        "software_revision": response.json()["revision"],
        "name": "demo",
        "action": "build",
    }
    operation = client.post("/api/build-deploy/run", json=run).json()
    assert ready.wait(5)
    cancel_body = {"operation_id": operation["id"]}
    assert client.post("/api/build-deploy/cancel", json=cancel_body).status_code == 202
    result = finished_operation(client, operation)
    assert not result["details"]["recoverable"]
    assert result["status"] == ("completed" if outcome == "completed" else "failed")
    if outcome == "unreachable":
        assert "无法确认远程任务已停止" in result["error"]
    else:
        assert result["details"]["exit_codes"]["building"] == int(outcome == "failed")
    assert client.post("/api/build-deploy/cancel", json=cancel_body).status_code == 409


def test_build_deploy_rejects_missing_target(client, config, saved):
    ref = reference(saved)
    item = {
        "name": "Linux",
        "source_dir": "src",
        "machine": "host1",
        "system": "missing",
        "deploy_command": "make install",
    }
    response = client.post(
        "/api/build-deploy/save", json={**ref, "software_revision": None, "software": [item]}
    )
    assert response.status_code == 422
    item["system"] = "os2"
    response = client.post(
        "/api/build-deploy/save", json={**ref, "software_revision": None, "software": [item]}
    )
    assert response.status_code == 200
    config.machines[0].systems.pop()
    Path(saved["path"]).write_text(config.model_dump_json())
    ref = reference(client.post("/api/config/load", json={"path": saved["path"]}).json())
    response = client.post(
        "/api/build-deploy/run",
        json={
            **ref,
            "software_revision": response.json()["revision"],
            "name": "Linux",
            "action": "deploy",
        },
    )
    assert response.status_code == 422 and "目标系统" in response.json()["detail"]


@pytest.mark.parametrize(
    "listener, authority",
    [
        ("0.0.0.0", "192.0.2.10:8765"),
        ("192.0.2.10", "192.0.2.10:8765"),
        ("::", "[2001:db8::1]:8765"),
    ],
)
def test_build_deploy_network_listener(tmp_path, saved, listener, authority):
    from autobench import remote_build

    ref = reference(saved)
    origin = f"http://{authority}"
    with TestClient(
        create_app(base_dir=tmp_path, host=listener), base_url=origin, headers={"Origin": origin}
    ) as network:
        load = "/api/build-deploy/load"
        assert network.post(load, json=ref).status_code == 200
        assert (
            network.post(load, json=ref, headers={"Origin": "http://other.example"}).status_code
            == 403
        )
        assert network.post(load, json=ref, headers={"Host": "bad.example"}).status_code == 403
        assert network.post(load, data=ref).status_code == 415
        name = "测试 kernel"
        response = network.post("/api/build-deploy/workspace-key", json={"name": name})
        assert response.json() == {"key": remote_build.key(name)}
        response = network.post(
            "/api/build-deploy/save",
            json={
                **ref,
                "software_revision": None,
                "software": [{"name": name, "source_dir": ".", "build_command": "echo ok"}],
            },
        )
        assert response.status_code == 200, response.text
        run = network.post(
            "/api/build-deploy/run",
            json={
                **ref,
                "software_revision": response.json()["revision"],
                "name": name,
                "action": "build",
            },
        )
        assert run.status_code == 202, run.text
        op = finished_operation(network, run.json())
        assert op["status"] == "completed", op
        assert network.get(f"/api/build-deploy/log/{op['id']}/building").json()["text"] == "ok\n"


def test_config_roundtrip_preserves_raw_paths_types_and_overrides(client, tmp_path):
    text = """# keep this comment\nversion: 1
machines:
  - id: host
    ssh:
      host: localhost
      username: bench
      password: '123456'
      known_hosts: ./known_hosts
      proxy: {host: localhost, port: 1080}
    systems:
      - id: os
        boot_entry: "0001"
        init_command: |-
          work="$HOME/my files"
          mkdir -p "$work"
        ssh: {password: null, client_keys: [], proxy: null}
        env: {EMPTY: '', NUMBER: '3', LITERAL: '$PATH $(id) `id` 雪'}
benchmarks: [{id: ub, source_archive: ./source.tar.gz}]
"""
    parsed = client.post("/api/config/parse", json={"text": text}).json()["document"]
    rendered = client.post("/api/config/render", json={"document": parsed}).json()
    assert "init_command: |-" in rendered["text"]
    assert yaml.safe_load(rendered["text"]) == parsed
    assert rendered["document"]["machines"][0]["systems"][0]["ssh"] == {
        "password": None,
        "client_keys": [],
        "proxy": None,
    }
    response = client.post("/api/config/save", json={"path": "new.yaml", "text": text})
    assert response.status_code == 200, response.text
    value = response.json()
    assert value["text"] == text
    assert value["path"] == str(tmp_path / "new.yaml")
    assert "policy" not in value["document"]
    assert stat.S_IMODE((tmp_path / "new.yaml").stat().st_mode) == 0o600
    assert client.post("/api/config/load", json={"path": "new.yaml"}).json()["text"] == text


def test_save_incomplete_config_and_detect_external_changes(client, tmp_path):
    response = client.post(
        "/api/config/save", json={"path": "draft.yaml", "text": "machines: []\n"}
    )
    assert response.status_code == 200
    value = response.json()
    assert client.post("/api/config/validate", json=reference(value)).status_code == 422
    assert (
        client.post("/api/config/save", json={"path": "draft.yaml", "text": "{}"}).status_code
        == 409
    )
    path = tmp_path / "draft.yaml"
    path.write_text("# external\nmachines: []\n")
    assert (
        client.post("/api/config/save", json={**reference(value), "text": "{}"}).status_code == 409
    )
    assert client.post("/api/runs", json=reference(value)).status_code == 409
    assert client.post("/api/inspections", json=reference(value)).status_code == 409
    assert path.read_text().startswith("# external")


def test_atomic_save_failure_keeps_original_and_cleans_temp(tmp_path, monkeypatch):
    files = ConfigFiles(tmp_path)
    value = files.save("draft.yaml", "version: 1\n", None)

    def fail(*args):
        raise OSError("disk failure")

    monkeypatch.setattr("autobench.web.files.os.replace", fail)
    with pytest.raises(OSError, match="disk failure"):
        files.save("draft.yaml", "version: 2\n", value["revision"])
    assert (tmp_path / "draft.yaml").read_text() == "version: 1\n"
    assert list(tmp_path.iterdir()) == [tmp_path / "draft.yaml"]
    (tmp_path / "draft.yaml").unlink()
    with pytest.raises(ConflictError):
        files.save("draft.yaml", "version: 1\n", value["revision"])


@pytest.mark.parametrize("text", ["[]", "null", "a: &a [*a]", "date: 2026-01-01", "a: .nan"])
def test_reject_unrepresentable_editor_documents(client, text):
    assert client.post("/api/config/parse", json={"text": text}).status_code == 422


def test_yaml_errors_keep_source_and_hide_secret_snippets(client, tmp_path):
    text = 'password: "private-secret\n'
    (tmp_path / "broken.yaml").write_text(text)
    value = client.post("/api/config/load", json={"path": "broken.yaml"}).json()
    assert value["text"] == text and value["document"] is None
    assert "行" in value["parse_error"]
    response = client.post("/api/config/parse", json={"text": text})
    assert response.status_code == 422
    assert "行" in response.json()["detail"] and "private-secret" not in response.text
    assert (
        client.post("/api/config/save", json={"path": "invalid.yaml", "text": text}).status_code
        == 422
    )
    assert not (tmp_path / "invalid.yaml").exists()


def test_full_validation_uses_yaml_directory_and_never_rewrites(client, config, tmp_path):
    value = config.model_dump(mode="json")
    value["benchmarks"][0].pop("source_sha256")
    value["benchmarks"][0].pop("source_subdir")
    value["benchmarks"][0]["source_archive"] = "source.tar.gz"
    value["policy"]["state_dir"] = "state"
    value["policy"]["output_dir"] = "output"
    text = yaml.safe_dump(value)
    saved = client.post("/api/config/save", json={"path": "relative.yaml", "text": text}).json()
    response = client.post("/api/config/validate", json=reference(saved))
    assert response.status_code == 200, response.text
    assert response.json()["benchmarks"][0]["source_subdir"] == "UnixBench"
    assert len(response.json()["benchmarks"][0]["source_sha256"]) == 64
    assert response.json()["state_dir"] == str(tmp_path / "state")
    assert (tmp_path / "relative.yaml").read_text() == text


def test_local_access_guards_and_static_resources(client):
    for path in ("/", "/static/app.js", "/static/style.css"):
        response = client.get(path)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
    assert client.get("/api/info").json()["schema"]["$defs"]["SOCKS5Proxy"]
    assert client.get("/api/info", headers={"Host": "attacker.example"}).status_code == 403
    assert client.get("/api/info", headers={"Origin": "http://attacker.example"}).status_code == 403
    assert client.post("/api/config/parse", data={"text": "{}"}).status_code == 415
    response = client.post(
        "/api/config/parse", json={"text": "{}"}, headers={"Origin": "http://attacker.example"}
    )
    assert response.status_code == 403
    assert client.get("/api/runs/not-an-id").status_code == 422
    assert client.get("/api/operations/missing").status_code == 404


def test_cli_history_status_events_and_downloads_are_safe(client, config, tmp_path):
    config.machines[0].ssh.password = "private-login-secret"
    store = Store(config.policy.state_dir)
    run_id = store.create(config)
    assert len(run_id) == 19
    root = config.policy.output_dir / run_id
    store.snapshot(run_id, root)
    store.event(run_id, None, "first event private-login-secret")
    store.event(run_id, None, "second event")
    store.close()
    (root / "run.stdout").write_text("benchmark finished\n")
    (root / "report.html").write_text("<script>alert(1)</script>")
    (root / "outside").symlink_to(tmp_path / "known_hosts")
    (root / "linked-dir").symlink_to(tmp_path, target_is_directory=True)
    assert client.get("/api/runs").json()[0]["id"] == run_id
    response = client.get(f"/api/runs/{run_id}")
    assert response.status_code == 200
    assert "config" not in response.json() and "private-login-secret" not in response.text
    events = client.get(f"/api/runs/{run_id}/events").json()
    assert events[0]["message"] == "first event ********"
    assert (
        len(
            client.get(f"/api/runs/{run_id}/events", params={"after": events[0]["sequence"]}).json()
        )
        == 1
    )
    items = client.get(f"/api/runs/{run_id}/artifacts").json()
    assert all("linked-dir" not in item["path"] and item["path"] != "outside" for item in items)
    url = f"/api/runs/{run_id}/artifact"
    assert (
        client.get(url, params={"path": "run.stdout", "preview": True}).json()["text"]
        == "benchmark finished\n"
    )
    html = client.get(url, params={"path": "report.html"})
    assert html.headers["content-type"] == "application/octet-stream"
    assert "attachment" in html.headers["content-disposition"]
    assert client.get(url, params={"path": "report.html", "preview": True}).status_code == 415
    for path in ("../known_hosts", "/etc/passwd", "outside", "linked-dir/known_hosts"):
        assert client.get(url, params={"path": path}).status_code == 403
    archive = client.get(f"/api/runs/{run_id}/archive")
    assert archive.status_code == 200
    assert f"autobench-{run_id}.zip" in archive.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(archive.content)) as zipped:
        assert zipped.read(f"{run_id}/run.stdout") == b"benchmark finished\n"
        assert "private-login-secret" not in zipped.read(f"{run_id}/config.json").decode()
        assert not any(
            "linked-dir" in name or name.endswith("/outside") for name in zipped.namelist()
        )


def test_suffixed_run_names_support_nested_artifacts(client, config, monkeypatch):
    name = "2026-11-03_14-30-25"
    with monkeypatch.context() as patch:
        patch.setattr("autobench.storage.time.strftime", lambda *args: name)
        store = Store(config.policy.state_dir)
        store.create(config)
        run_id = store.create(config)
        store.close()
    assert run_id == f"{name}-02"
    relative = "host1/os1/ub/round-001/run.stdout"
    path = config.policy.output_dir / run_id / relative
    path.parent.mkdir(parents=True)
    path.write_text("nested benchmark result\n")
    url = f"/api/runs/{run_id}"
    assert client.get(url).json()["run_id"] == run_id
    assert client.get(f"{url}/events").json() == []
    assert client.get(f"{url}/artifacts").json() == [
        {"path": relative, "size": path.stat().st_size}
    ]
    assert client.get(f"{url}/artifact", params={"path": relative}).text == path.read_text()
    assert (
        client.get(f"{url}/artifact", params={"path": relative, "preview": True}).json()["text"]
        == path.read_text()
    )
    archive = client.get(f"{url}/archive")
    assert f"autobench-{run_id}.zip" in archive.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(archive.content)) as zipped:
        assert zipped.read(f"{run_id}/{relative}") == path.read_bytes()


@pytest.mark.parametrize(
    "run_id",
    [
        "a" * 32,
        "2026-11-03_14-30-25-01",
        "2026-11-03_14-30-25-002",
        "2026-11-03_14-30-25..",
        "2026-11-03_14-30-25%5C..%5Csecret",
        "2026-11-03_14-30-25%0A",
    ],
)
def test_run_name_validation_rejects_unsafe_or_unsupported_names(client, config, run_id):
    for suffix in ("", "/events", "/artifacts", "/artifact", "/archive"):
        assert client.get(f"/api/runs/{run_id}{suffix}").status_code == 422
    for action in ("resume", "fetch", "cancel"):
        assert (
            client.post(
                f"/api/runs/{run_id}/{action}", json={"state_dir": str(config.policy.state_dir)}
            ).status_code
            == 422
        )


def test_inspections_use_shared_read_only_logic(client, saved, config, monkeypatch):
    world = World(config)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    for kind in ("discover", "doctor"):
        response = client.post(
            "/api/inspections", json={**reference(saved), "kind": kind, "machine": "host1"}
        )
        assert response.status_code == 202, response.text
        result = wait_operation(client, response.json())
        assert result[0]["systems"][0]["current"]
        assert not result[0]["systems"][1]["dependencies_checked"]
    assert not world.jobs and not world.events
    assert (
        client.post("/api/inspections", json={**reference(saved), "machine": "unknown"}).status_code
        == 422
    )


def test_run_only_includes_enabled_systems(client, saved, config, monkeypatch):
    world = World(config)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    document = saved["document"]
    host = document["machines"][0]
    first, second = host["systems"]
    first.pop("enabled")  # Legacy configurations participate by default.
    second.update(enabled=False, ssh={"client_keys": ["missing-key"]})
    host["systems"].append({"id": "os3", "boot_entry": "0003"})
    document["machines"].insert(0, {**host, "id": "skipped", "systems": [second]})
    document["benchmarks"][0]["repetitions"] = 2
    saved = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
    ).json()
    ref = reference(saved)
    assert client.post("/api/config/validate", json=ref).json()["machines"] == 1
    inspection = client.post("/api/inspections", json={**ref, "kind": "doctor"})
    result = wait_operation(client, inspection.json())
    assert [item["machine"] for item in result] == ["host1"]
    assert [item["id"] for item in result[0]["systems"]] == ["os1", "os3"]
    run = client.post("/api/runs", json=ref).json()
    assert wait_operation(client, run["operation"]) == "succeeded"
    with closing(Store(config.policy.state_dir)) as store:
        jobs = store.jobs(run["run_id"])
        assert [job["system"] for job in jobs] == ["os1", "os1", "os3", "os3"]
        assert world.starts == [job["id"] for job in jobs]
        frozen = store.config(run["run_id"])
        assert [m.id for m in frozen.machines] == ["host1"]
        assert [s.id for s in frozen.machines[0].systems] == ["os1", "os3"]
    assert yaml.safe_load(Path(saved["path"]).read_text()) == document


def test_disabled_systems_keep_original_validation_paths(client, saved):
    document = saved["document"]
    first, second = document["machines"][0]["systems"]
    first["enabled"] = False
    second["ssh"] = {"known_hosts": "missing-hosts"}
    saved = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
    ).json()
    error = client.post("/api/config/validate", json=reference(saved)).json()["errors"][0]
    assert error["path"] == ["machines", 0, "systems", 1, "ssh", "known_hosts"]
    second["enabled"] = False
    saved = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
    ).json()
    for endpoint in ("/api/config/validate", "/api/runs"):
        response = client.post(endpoint, json=reference(saved))
        assert response.status_code == 422
        assert "至少启用一个系统" in response.json()["detail"]


def test_web_run_resume_uses_frozen_config_without_replay(client, saved, config, monkeypatch):
    world = World(config)
    world.crash_controller = True
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    response = client.post("/api/runs", json=reference(saved))
    assert response.status_code == 202, response.text
    run = response.json()
    assert wait_operation(client, run["operation"]) == "paused"
    original = world.starts[0]
    Path(saved["path"]).unlink()
    response = client.post(
        f"/api/runs/{run['run_id']}/resume", json={"state_dir": run["state_dir"]}
    )
    assert wait_operation(client, response.json()) == "succeeded"
    assert world.starts.count(original) == 1
    assert world.jobs[original]["manifest"]["benchmark_env"]["SHARED"] == "benchmark"
    assert client.get(f"/api/runs/{run['run_id']}").json()["status"] == "succeeded"


def test_run_list_uses_the_name_frozen_at_each_start(client, saved, config, monkeypatch):
    async def no_remote_run(*args, **kwargs):
        return "paused"

    monkeypatch.setattr("autobench.services.execute_run", no_remote_run)
    document = saved["document"]
    names = {}
    for draft, expected in [
        ("  内核基准 A  ", "内核基准 A"),
        ("内核基准 B", "内核基准 B"),
        (None, None),
    ]:
        document["policy"]["plan_name"] = draft
        response = client.post(
            "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
        )
        assert response.status_code == 200, response.text
        saved = response.json()
        assert saved["document"]["policy"]["plan_name"] == draft
        response = client.post("/api/runs", json=reference(saved))
        assert response.status_code == 202, response.text
        run = response.json()
        run_id = run["run_id"]
        names[run_id] = expected
        wait_operation(client, run["operation"])

    with closing(Store(config.policy.state_dir)) as store, store.db:
        assert store.config(run_id).policy.plan_name is None
        store.db.execute(
            "UPDATE runs SET config=json_remove(config, '$.policy.plan_name') WHERE id=?", (run_id,)
        )
        assert store.config(run_id).policy.plan_name is None

    records = client.get("/api/runs").json()
    assert {row["id"]: row["plan_name"] for row in records} == names
    assert all("config" not in row for row in records)


def test_fetch_never_submits_or_switches(client, config, monkeypatch):
    world = World(config)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    store = Store(config.policy.state_dir)
    run_id = store.create(config)
    store.close()
    response = client.post(
        f"/api/runs/{run_id}/fetch", json={"state_dir": str(config.policy.state_dir)}
    )
    assert wait_operation(client, response.json()) == "paused"
    assert not world.jobs and not world.events


def test_active_external_controller_rejects_resume_but_persists_cancel(client, config):
    store = Store(config.policy.state_dir)
    run_id = store.create(config)
    body = {"state_dir": str(config.policy.state_dir)}
    with store.run_lock(run_id):
        for action in ("resume", "fetch"):
            assert client.post(f"/api/runs/{run_id}/{action}", json=body).status_code == 409
        response = client.post(f"/api/runs/{run_id}/cancel", json=body)
        assert response.status_code == 202
        assert response.json()["status"] == "cancel_requested"
        assert store.run(run_id)["cancel_requested"]
    store.close()


def test_cancel_active_web_run_stops_remote_and_recovers_logs(client, saved, config, monkeypatch):
    world = World(config)
    original_status = FakeRemote.status
    started = threading.Event()

    async def slow_status(self, job_id, directory):
        if world.jobs.get(job_id, {}).get("phase") == "active":
            started.set()
            await asyncio.sleep(0.01)
            return {"phase": "active", "state": {"status": "running"}}
        return await original_status(self, job_id, directory)

    monkeypatch.setattr(FakeRemote, "status", slow_status)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    value = client.post("/api/runs", json=reference(saved)).json()
    assert started.wait(2)
    url = f"/api/runs/{value['run_id']}"
    body = {"state_dir": value["state_dir"]}
    assert client.post(url + "/resume", json=body).status_code == 409
    result = client.post(url + "/cancel", json=body)
    assert result.status_code == 202 and result.json()["status"] == "cancel_requested"
    assert wait_operation(client, value["operation"]) == "cancelled"
    assert all(job["acked"] for job in world.jobs.values())
    detail = client.get(url).json()
    assert detail["cancel_requested"] and all(
        job["status"] == "cancelled" for job in detail["jobs"]
    )


def test_shutdown_releases_controller_without_cancel_and_restart_resumes(
    tmp_path, config, monkeypatch
):
    world = World(config)
    original_status = FakeRemote.status
    started = threading.Event()
    hold = True

    async def held_status(self, job_id, directory):
        if hold and world.jobs.get(job_id, {}).get("phase") == "active":
            started.set()
            await asyncio.Event().wait()
        return await original_status(self, job_id, directory)

    monkeypatch.setattr(FakeRemote, "status", held_status)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    path = tmp_path / "config.yaml"
    path.write_text(config.model_dump_json())
    app = create_app(base_dir=tmp_path, state_dir=config.policy.state_dir)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        saved = client.post("/api/config/load", json={"path": str(path)}).json()
        value = client.post("/api/runs", json=reference(saved)).json()
        assert started.wait(2)
        original = world.starts[0]
    store = Store(config.policy.state_dir)
    assert store.run(value["run_id"])["status"] == "paused"
    assert not store.run(value["run_id"])["cancel_requested"]
    with store.run_lock(value["run_id"]):
        pass
    store.close()
    assert world.jobs[original]["phase"] == "active"
    hold = False
    with TestClient(create_app(base_dir=tmp_path), base_url="http://127.0.0.1") as client:
        response = client.post(
            f"/api/runs/{value['run_id']}/resume", json={"state_dir": value["state_dir"]}
        )
        assert wait_operation(client, response.json()) == "succeeded"
    assert world.starts.count(original) == 1


@pytest.mark.parametrize("password", ["a", "1"])
def test_password_redaction_does_not_corrupt_identifiers_or_states(client, config, password):
    config.machines[0].ssh.password = password
    store = Store(config.policy.state_dir)
    run_id = store.create(config)
    store.close()
    detail = client.get(f"/api/runs/{run_id}").json()
    assert detail["run_id"] == run_id and detail["status"] == "pending"
    assert detail["jobs"][0]["machine"] == "host1"
    operation = client.post(
        f"/api/runs/{run_id}/fetch", json={"state_dir": str(config.policy.state_dir)}
    ).json()
    assert wait_operation(client, operation) == "paused"


def test_malformed_host_is_rejected(client):
    for host in ("[broken", "user@127.0.0.1", "127.0.0.1:not-a-port"):
        assert client.get("/api/info", headers={"Host": host}).status_code == 403


@pytest.mark.parametrize(
    "listen_host, authority, allowed",
    [
        ("127.0.0.1", "192.168.1.100:8765", False),
        ("192.168.1.100", "192.168.1.100:8765", True),
        ("192.168.1.100", "192.168.1.101:8765", False),
        ("192.168.1.100", "localhost:8765", True),
        ("192.168.1.100", "127.0.0.1:8765", True),
        ("2001:db8::1", "[2001:0DB8:0:0::1]:8765", True),
        ("2001:db8::1", "[2001:db8::2]:8765", False),
        ("0.0.0.0", "192.168.1.100:8765", True),
        ("0.0.0.0", "192.168.1.101:8765", True),
        ("0.0.0.0", "localhost:8765", True),
        ("::", "[2001:db8::2]:8765", True),
        ("::", "[::1]:8765", True),
    ],
)
def test_listener_host_access_rules(tmp_path, listen_host, authority, allowed):
    with TestClient(
        create_app(base_dir=tmp_path, host=listen_host), base_url="http://localhost"
    ) as client:
        headers = {"Host": authority, "Origin": f"http://{authority}"}
        response = client.get("/api/info", headers=headers)
        assert response.status_code == (200 if allowed else 403)
        if allowed:
            assert response.json()["listen_host"] == listen_host
            assert (
                client.post("/api/config/parse", json={"text": "{}"}, headers=headers).status_code
                == 200
            )
            assert (
                client.post(
                    "/api/config/parse",
                    json={"text": "{}"},
                    headers={"Host": authority, "Origin": "http://attacker.example"},
                ).status_code
                == 403
            )
            assert (
                client.post("/api/config/parse", data={"text": "{}"}, headers=headers).status_code
                == 415
            )


@pytest.mark.parametrize("listen_host", ["0.0.0.0", "::"])
@pytest.mark.parametrize(
    "authority",
    [
        "attacker.example",
        "256.1.1.1",
        "[broken",
        "user@127.0.0.1",
        "127.0.0.1:no-port",
        "127.0.0.1:0",
        "127.0.0.1:65536",
        "127.0.0.1:",
        "127.0.0.1/",
        "127.0.0.1?",
        "localhost#",
    ],
)
def test_wildcard_listeners_still_reject_domains_and_invalid_host(tmp_path, listen_host, authority):
    with TestClient(
        create_app(base_dir=tmp_path, host=listen_host), base_url="http://localhost"
    ) as client:
        assert client.get("/api/info", headers={"Host": authority}).status_code == 403


def test_replaced_output_directory_cannot_redirect_artifact_access(client, config, tmp_path):
    store = Store(config.policy.state_dir)
    run_id = store.create(config)
    store.close()
    outside = tmp_path / "outside-results"
    root = outside / run_id
    root.mkdir(parents=True)
    (root / "private.txt").write_text("outside the frozen output directory")
    config.policy.output_dir.rename(tmp_path / "original-results")
    config.policy.output_dir.symlink_to(outside, target_is_directory=True)
    assert client.get(f"/api/runs/{run_id}/artifacts").status_code == 403
    assert client.get(f"/api/runs/{run_id}/archive").status_code == 403
    assert (
        client.get(f"/api/runs/{run_id}/artifact", params={"path": "private.txt"}).status_code
        == 403
    )


def test_file_browser_lists_directories_without_reading_contents(client, tmp_path):
    (tmp_path / "folder").mkdir()
    (tmp_path / "alpha.yaml").write_text("password: private-secret")
    (tmp_path / ".hidden").touch()
    response = client.get("/api/files", params={"path": str(tmp_path)})
    assert response.status_code == 200
    result = response.json()
    assert result["path"] == str(tmp_path) and result["parent"] == str(tmp_path.parent)
    assert result["entries"][0]["name"] == "folder"
    assert any(entry["name"] == ".hidden" for entry in result["entries"])
    assert "private-secret" not in response.text
    assert client.get("/api/files", params={"path": "alpha.yaml"}).json()["path"] == str(tmp_path)
    assert client.get("/api/files", params={"path": "absent"}).status_code == 404


def test_validation_errors_expose_paths_but_not_inputs(client, saved):
    document = saved["document"]
    document["machines"][0]["ssh"]["password"] = "private-probe-secret"
    document["machines"][0]["ssh"]["port"] = "private-probe-secret"
    saved = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
    ).json()
    result = client.post("/api/config/validate", json=reference(saved))
    assert result.status_code == 422
    assert result.json()["errors"][0]["path"] == ["machines", 0, "ssh", "port"]
    assert "private-probe-secret" not in result.text
    assert "input" not in result.json()["errors"][0]
    syntax = client.post("/api/config/parse", json={"text": "machines: [\n"}).json()
    assert syntax["errors"][0]["line"] == 2 and syntax["errors"][0]["column"] == 1


@pytest.mark.parametrize("failed_ids", [[], ["uefi"], ["runtime", "dependencies", "disk"]])
def test_connection_test_returns_checks_and_resolves_paths(
    client, tmp_path, monkeypatch, failed_ids
):
    received = []

    class Client:
        def __init__(self, ssh, policy):
            received.append((ssh, policy))

        async def probe(self, requirements):
            return {
                "hostname": "test-host",
                "boot_id": "boot-1",
                "efi": {
                    "current": "" if "uefi" in failed_ids else "0001",
                    "entries": {"0001": {"active": True, "label": "Linux"}},
                },
                "python": [3, 11],
                "systemd_available": True,
                "systemd_version": 200 if "runtime" in failed_ids else 250,
                "commands": {}
                if "dependencies" in failed_ids
                else {name: "/bin/" + name for name in requirements},
                "disk_free": 0 if "disk" in failed_ids else 10**10,
            }

    monkeypatch.setattr("autobench.services.SSHClient", Client)
    folder = tmp_path / "configs"
    folder.mkdir()
    (folder / "known_hosts").touch()
    (folder / "id_key").touch()
    body = {
        "config_path": "configs/new.yaml",
        "ssh": {
            "host": "localhost",
            "username": "bench",
            "password": "secret-not-returned",
            "known_hosts": "known_hosts",
            "client_keys": ["id_key"],
        },
        "connect_timeout": 2,
    }
    response = client.post("/api/connections/probe", json=body)
    assert response.status_code == 202, response.text
    result = wait_operation(client, response.json())
    assert set(result) == {"checks"}
    assert all(set(item) == {"id", "status", "message"} for item in result["checks"])
    assert {item["id"] for item in result["checks"] if item["status"] == "failed"} == set(
        failed_ids
    )
    assert received[0][0].known_hosts == folder / "known_hosts"
    assert received[0][0].client_keys == [folder / "id_key"]
    assert received[0][1].connect_timeout == 2
    assert not (folder / "new.yaml").exists() and client.get("/api/runs").json() == []
    assert "secret-not-returned" not in client.get("/api/operations").text


def test_connection_test_reports_missing_trust_file(client):
    result = client.post(
        "/api/connections/probe",
        json={
            "ssh": {
                "host": "localhost",
                "username": "bench",
                "known_hosts": "absent",
                "password": "no-echo",
            }
        },
    )
    result = wait_operation(client, result.json())
    assert set(result) == {"checks"}
    assert result["checks"] == [
        {
            "id": "connection",
            "status": "failed",
            "message": "主机密钥文件不存在，请在高级设置中选择已核验的 known_hosts 文件。",
        }
    ]
    assert "no-echo" not in client.get("/api/operations").text


def test_run_status_explains_system_stabilization_wait(client, config):
    store = Store(config.policy.state_dir)
    run_id = store.create(config)
    job = store.jobs(run_id)[0]
    store.update(job["id"], "stabilizing", remote_dir="/remote/job", ready_at=time.time() + 30)
    result = client.get(f"/api/runs/{run_id}").json()
    assert result["jobs"][0]["phase"] == "stabilizing"
    assert 1 <= result["jobs"][0]["wait_seconds"] <= 30
    assert store.job(job["id"])["status"] == "stabilizing"
    store.close()


def test_run_status_exposes_warmup_without_a_formal_result(client, config):
    store = Store(config.policy.state_dir)
    try:
        run_id = store.create(config)
        job = store.jobs(run_id)[0]
        store.update(job["id"], "warming_up", remote_dir="/remote/job")
        result = client.get(f"/api/runs/{run_id}").json()
        assert result["jobs"][0]["phase"] == "warming_up"
        assert result["jobs"][0]["output"] is None
        assert "wait_seconds" not in result["jobs"][0]
    finally:
        store.close()


def test_missing_connection_file_error_locates_advanced_field(client, saved):
    data = saved["document"]
    data["machines"][0]["ssh"].update(known_hosts="missing-hosts", password="a")
    saved = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(data)}
    ).json()
    response = client.post("/api/config/validate", json=reference(saved))
    assert response.status_code == 422
    assert response.json()["errors"][0]["path"] == ["machines", 0, "ssh", "known_hosts"]
    assert response.json()["errors"][0]["code"] == "file_missing"


def test_validation_ignores_hosts_only_for_unverified_connections(client, saved):
    document = saved["document"]
    document["machines"][0]["ssh"].update(verify_host_key=False, known_hosts="missing-hosts")
    saved = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
    ).json()
    assert client.post("/api/config/validate", json=reference(saved)).status_code == 200
    document["machines"][0]["systems"][1]["ssh"] = {"verify_host_key": True}
    saved = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
    ).json()
    result = client.post("/api/config/validate", json=reference(saved))
    assert result.status_code == 422
    assert result.json()["errors"][0]["path"] == ["machines", 0, "systems", 1, "ssh", "known_hosts"]
    document["machines"][0]["systems"][1]["ssh"] = {}
    document["machines"][0]["ssh"]["client_keys"] = ["missing-private-key"]
    saved = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
    ).json()
    result = client.post("/api/config/validate", json=reference(saved))
    assert result.status_code == 422
    assert result.json()["errors"][0]["path"] == ["machines", 0, "ssh", "client_keys", 0]


def test_connection_test_ignores_absent_hosts_and_reports_actual_mode(
    client, tmp_path, monkeypatch
):
    from autobench.errors import AuthenticationFailed

    class Client:
        def __init__(self, ssh, policy):
            assert ssh.verify_host_key is False

        async def probe(self, requirements):
            return {
                "efi": {"current": "0001"},
                "python": [3, 11],
                "systemd_available": True,
                "systemd_version": 250,
                "disk_free": 10**10,
                "commands": {name: "/bin/" + name for name in requirements},
            }

    monkeypatch.setattr("autobench.services.SSHClient", Client)
    body = {
        "ssh": {
            "host": "localhost",
            "username": "bench",
            "password": "no-echo",
            "verify_host_key": False,
            "known_hosts": "absent-hosts",
        }
    }
    response = client.post("/api/connections/probe", json=body)
    result = wait_operation(client, response.json())
    assert result["checks"][0]["message"] == "连接成功，已忽略主机密钥校验"
    assert result["checks"][0]["status"] == "passed"
    assert "no-echo" not in client.get("/api/operations").text
    body["ssh"]["client_keys"] = ["absent-key"]
    result = wait_operation(client, client.post("/api/connections/probe", json=body).json())
    assert result["checks"][0]["status"] == "failed"
    assert result["checks"][0]["message"] == "私钥文件不存在，请选择服务器上的私钥文件。"

    class BadPassword(Client):
        async def probe(self, requirements):
            raise AuthenticationFailed("wrong password")

    monkeypatch.setattr("autobench.services.SSHClient", BadPassword)
    body["ssh"]["client_keys"] = []
    result = wait_operation(client, client.post("/api/connections/probe", json=body).json())
    assert result["checks"][0]["status"] == "failed"
    assert result["checks"][0]["message"] == "SSH 认证失败，请检查用户名和所选认证方式。"


@pytest.mark.parametrize("verify_host_key", [True, False])
@pytest.mark.parametrize("password", ["entry-secret", "0001"])
def test_boot_entries_returns_only_choices_and_uses_connection_settings(
    client, tmp_path, monkeypatch, verify_host_key, password
):
    received = []

    class Client:
        def __init__(self, ssh, policy):
            received.append((ssh, policy))

        async def probe(self, requirements, *, grub=False):
            assert requirements == ["efibootmgr"]
            assert grub
            return {
                "efi": {
                    "current": "0001",
                    "raw": "raw output",
                    "entries": {
                        "0001": {"label": "Ubuntu", "active": True},
                        "00A4": {"label": "Linux on the mounted disk", "active": True},
                        "abcd": {"label": f"Firmware {password}", "active": False},
                        "invalid": {"label": "Invalid", "active": True},
                    },
                },
                "grub": {
                    "boot_entry": "00A4",
                    "default_entry": "some-entry",
                    "entries": [
                        {
                            "id": "some-entry",
                            "label": f"Linux {password}",
                            "selectable": True,
                            "signature": "only-for-scheduler",
                        },
                        {"id": f"maybe-{password}", "label": "Filtered", "selectable": True},
                    ],
                    "one_shot": True,
                    "identity": ["some-uuid", "grub/grubenv"],
                },
                "hostname": "private-host",
                "systemd_available": False,
                "disk_free": 0,
            }

    monkeypatch.setattr("autobench.services.SSHClient", Client)
    folder = tmp_path / "configs"
    folder.mkdir()
    (folder / "known_hosts").touch()
    (folder / "id_key").touch()
    response = client.post(
        "/api/systems/boot-entries",
        json={
            "ssh": {
                "host": "system-host",
                "username": "system-user",
                "password": password,
                "known_hosts": "known_hosts",
                "client_keys": ["id_key"],
                "verify_host_key": verify_host_key,
                "proxy": {"host": "proxy-host", "port": 1080},
            },
            "config_path": "configs/new.yaml",
            "connect_timeout": 3,
            "boot_entry": "abcd",
        },
    )
    assert response.status_code == 202
    result = wait_operation(client, response.json())
    assert result == {
        "entries": [
            {"id": "0001", "label": "Ubuntu", "active": True},
            {"id": "00A4", "label": "Linux on the mounted disk", "active": True},
            {"id": "ABCD", "label": "Firmware ********", "active": False},
        ],
        "grub": {
            "boot_entry": "00A4",
            "default_entry": "some-entry",
            "entries": [{"id": "some-entry", "label": "Linux ********", "selectable": True}],
            "error": None,
        },
    }
    ssh, policy = received[0]
    assert (ssh.host, ssh.username, ssh.password) == ("system-host", "system-user", password)
    assert ssh.known_hosts == folder / "known_hosts"
    assert ssh.client_keys == [folder / "id_key"]
    assert ssh.verify_host_key is verify_host_key
    assert ssh.proxy.host == "proxy-host" and policy.connect_timeout == 3
    assert not (folder / "new.yaml").exists()
    assert client.get("/api/runs").json() == []
    assert f"Firmware {password}" not in client.get("/api/operations").text


@pytest.mark.parametrize(
    "failure, expected",
    [
        ("known_hosts", "主机密钥文件不存在"),
        ("key", "私钥文件不存在"),
        ("authentication", "SSH 认证失败"),
        ("connection", "连接失败"),
        ("remote", "无法读取远端信息"),
        ("empty", "未识别到 UEFI 启动项"),
        ("efi", "sudo: a password is required ********"),
    ],
)
def test_boot_entries_reports_failures_without_leaking_credentials(
    client, tmp_path, monkeypatch, failure, expected
):
    from autobench.errors import AuthenticationFailed, ConnectionLost, RemoteError

    class Client:
        def __init__(self, ssh, policy):
            pass

        async def probe(self, requirements, *, grub=False):
            errors = {
                "authentication": AuthenticationFailed,
                "connection": ConnectionLost,
                "remote": RemoteError,
            }
            if failure in errors:
                raise errors[failure]("entry-secret")
            return (
                {"efi_error": "sudo: a password is required entry-secret"}
                if failure == "efi"
                else {}
            )

    monkeypatch.setattr("autobench.services.SSHClient", Client)
    body = {
        "ssh": {
            "host": "localhost",
            "username": "bench",
            "password": "entry-secret",
            "verify_host_key": failure == "known_hosts",
            "known_hosts": "absent-hosts",
            "client_keys": ["absent-key"] if failure == "key" else [],
        }
    }
    response = client.post("/api/systems/boot-entries", json=body)
    assert response.status_code == 202
    operation = response.json()
    deadline = time.monotonic() + 5
    while operation["status"] == "running" and time.monotonic() < deadline:
        time.sleep(0.01)
        operation = client.get(f"/api/operations/{operation['id']}").json()
    assert operation["status"] == "failed"
    assert expected in operation["error"]
    assert operation["result"] is None
    assert "entry-secret" not in client.get("/api/operations").text


def test_common_and_round_artifacts_preview_and_zip(client, config):
    store = Store(config.policy.state_dir)
    run_id = store.create(config)
    root = config.policy.output_dir / run_id
    store.close()
    contents = {
        "host1/os1/ub/build.stdout": "one build\n",
        "host1/os1/ub/build-environment.json": '{"COMMON":"yes"}',
        "host1/os1/ub/round-001/run.stdout": "first round\n",
        "host1/os1/ub/round-002/run.stdout": "second round\n",
        "host1/os1/ub/round-001/run-environment.json": '{"COMMON":"yes","ROUND":"1"}',
        "host1/os1/ub/round-002/run-environment.json": '{"COMMON":"yes","ROUND":"2"}',
    }
    for relative, value in contents.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value)
    url = f"/api/runs/{run_id}"
    assert {item["path"] for item in client.get(url + "/artifacts").json()} == set(contents)
    for relative, value in contents.items():
        assert (
            client.get(url + "/artifact", params={"path": relative, "preview": True}).json()["text"]
            == value
        )
        assert client.get(url + "/artifact", params={"path": relative}).text == value
    with zipfile.ZipFile(io.BytesIO(client.get(url + "/archive").content)) as archive:
        assert set(archive.namelist()) == {f"{run_id}/{path}" for path in contents}
        assert len([path for path in archive.namelist() if path.endswith("build.stdout")]) == 1
        for relative, value in contents.items():
            assert archive.read(f"{run_id}/{relative}").decode() == value


@pytest.mark.parametrize("name", ["MAKE", "UB_BINDIR", "UB_RESULTDIR"])
def test_reserved_build_environment_reports_field_error(client, saved, name):
    document = saved["document"]
    document["benchmarks"][0]["env"][name] = "override"
    value = client.post(
        "/api/config/save", json={**reference(saved), "text": yaml.safe_dump(document)}
    ).json()
    response = client.post("/api/config/validate", json=reference(value))
    assert response.status_code == 422
    assert response.json()["errors"][0]["path"] == ["benchmarks", 0, "env"]


def test_standalone_build_and_private_paged_logs(client, tmp_path):
    project = tmp_path / "standalone.yaml"
    project.write_text("policy: {state_dir: state}\nmachines: []\nbenchmarks: []\n")
    ref = reference(client.post("/api/config/load", json={"path": str(project)}).json())
    assert client.post("/api/build-deploy/load", json=ref).json()["targets"] == []
    builder = {
        "name": "test",
        "ssh": {
            "host": "example",
            "username": "example",
            "password": "secret-password",
            "agent": False,
        },
    }
    item = {
        "name": "test",
        "source_dir": ".",
        "build_command": "printf '%08188d' 1; printf 'secr'; sleep 0.05; printf 'et-password'; "
        "printf '长%.0s' {1..12000}; echo 'build error' >&2; exit 7",
    }
    payload = {**ref, "software_revision": None, "software": [item], "builders": [builder]}
    response = client.post("/api/build-deploy/save", json=payload)
    assert response.status_code == 200, response.text
    assert "secret-password" not in response.text
    response = client.post(
        "/api/build-deploy/save",
        json={
            **payload,
            "software_revision": response.json()["revision"],
            "builders": response.json()["builders"],
        },
    )
    assert response.status_code == 200
    assert "secret-password" in (tmp_path / "standalone.yaml.build-deploy.yaml").read_text()
    run = {**ref, "software_revision": response.json()["revision"], "name": "test"}
    result = client.post("/api/build-deploy/run", json={**run, "action": "build"})
    assert result.status_code == 202, result.text
    op = finished_operation(client, result.json())
    assert op["status"] == "failed"
    assert op["details"]["exit_codes"] == {"building": 7}
    assert op["details"]["outputs"]["building"].endswith("build error\n")
    url = f"/api/build-deploy/log/{op['id']}/building"
    first = client.get(url).json()
    second = client.get(url, params={"offset": first["offset"]}).json()
    output = client.get(url + "?download=true").text
    assert output == first["text"] + second["text"]
    assert "secret-password" not in output
    assert "********" in output
    assert output.count("长") == 12000
    with TestClient(create_app(base_dir=tmp_path), base_url="http://127.0.0.1") as restarted:
        assert restarted.post("/api/build-deploy/load", json=ref).json()["operation"] == op
        assert restarted.get(url + "?download=true").text == output


def test_build_server_reference_validation(client, saved):
    ref = reference(saved)
    item = {"name": "foo", "source_dir": "src", "build_command": "true", "builder": "build"}
    payload = {**ref, "software_revision": None, "software": [item]}
    assert client.post("/api/build-deploy/save", json=payload).status_code == 422
    builder = {"name": "build", "ssh": {"host": "example", "username": "build"}}
    for builders in ([builder, builder], [dict(builder, root="relative")]):
        response = client.post("/api/build-deploy/save", json={**payload, "builders": builders})
        assert response.status_code == 422


def test_software_sync_methods_and_old_config_default(client, saved):
    ref = reference(saved)
    item = {"name": "kernel", "source_dir": "src", "build_command": "make", "builder": "remote"}
    builder = {"name": "remote", "ssh": {"host": "example", "username": "build"}}
    settings = {"software": [item], "builders": [builder]}
    Path(saved["path"] + ".build-deploy.yaml").write_text(yaml.safe_dump(settings))
    loaded = client.post("/api/build-deploy/load", json=ref).json()
    assert loaded["software"][0]["sync_method"] == "rsync"
    assert loaded["sync_methods"] == ["rsync", "git", "scp"]
    for method in ("other", "git", "scp", "rsync"):
        item["sync_method"] = method
        result = client.post(
            "/api/build-deploy/save",
            json={**ref, **settings, "software_revision": loaded["revision"]},
        )
        if method == "other":
            assert result.status_code == 422
        else:
            assert result.status_code == 200, result.text
            loaded = client.post("/api/build-deploy/load", json=ref).json()
            assert loaded["software"][0]["sync_method"] == method


def test_deploy_files_only_and_validation(client, saved, tmp_path, monkeypatch, config):
    from autobench import build_deploy

    ref = reference(saved)
    software = {"name": "kernel", "source_dir": ".", "machine": "host1", "system": "os1"}
    files = [
        {"source": "modules/lib/modules", "target_dir": "/lib"},
        {"source": "$HOME/build/vmlinuz", "target_dir": "/boot"},
    ]
    payload = {**ref, "software_revision": None, "software": [software]}
    for src, dest in [
        ("", "/lib"),
        ("/", "/boot"),
        ("../x", "/lib"),
        ("a", "relative"),
        ("a", "/boot\nother"),
        ("file", ""),
        ("a", "/lib/../"),
    ]:
        software["deploy_files"] = [{"source": src, "target_dir": dest}]
        assert client.post("/api/build-deploy/save", json=payload).status_code == 422
    software["deploy_files"] = files
    response = client.post("/api/build-deploy/save", json=payload)
    assert response.status_code == 200, response.text
    loaded = client.post("/api/build-deploy/load", json=ref).json()
    assert loaded["software"][0]["deploy_files"] == files

    world = World(config)
    lock = object()

    async def deploy_with_lock(self, root, boot_id, deploy):
        await deploy(lock)

    async def transfer(items, source, remote, target, progress):
        assert target is lock and remote is None
        assert source == tmp_path
        assert [item.model_dump() for item in items] == files
        progress(phase="transferring", transfer_count=2)
        progress(chunk=b"files copied\n")

    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    monkeypatch.setattr(FakeRemote, "deploy_with_lock", deploy_with_lock, raising=False)
    monkeypatch.setattr(build_deploy, "transfer_files", transfer)
    response = client.post(
        "/api/build-deploy/run",
        json={**ref, "software_revision": loaded["revision"], "name": "kernel", "action": "deploy"},
    )
    assert response.status_code == 202
    result = finished_operation(client, response.json())
    assert result["status"] == "completed", result
    assert result["details"]["outputs"] == {"transferring": "files copied\n"}
    log = client.get(f"/api/build-deploy/log/{result['id']}/transferring?download=true")
    assert log.text == "files copied\n"
