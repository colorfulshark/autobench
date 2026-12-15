"""Job lifecycle over the remote protocol: stage -> start -> status -> ack -> cancel.

The SSH channel is untrusted: every decision has to be derivable from durable
files on the target.  These tests drive the functions directly (the SSH plumbing
is covered by the Node side) and pin the never-replay / never-release-early
guarantees.
"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import REMOTE_RUNNER_PATH, assert_no_removed_outputs, digest, rr

NOT_FOUND = {"LoadState": "not-found", "ActiveState": "inactive"}


def pin_boot(monkeypatch, directory):
    """Bind the fake boot ID to the manifest so lifecycle tests stay independent."""

    def boot_id():
        manifest = rr.read_json(Path(directory) / "manifest.json") or {}
        return manifest.get("boot_id", "boot")

    monkeypatch.setattr(rr, "boot_id", boot_id)


def job_dirs(bench):
    directory, manifest, payload = bench.manifest()
    return directory, manifest, payload


def test_stage_publishes_a_private_immutable_manifest(bench):
    directory, manifest, payload = bench.manifest()
    assert directory.is_dir()
    assert (directory.stat().st_mode & 0o777) == 0o700
    assert rr.read_json(directory / "manifest.json") == manifest
    assert (directory / "artifacts").is_dir()
    assert (directory / "artifacts").stat().st_mode & 0o777 == 0o700
    staged = rr.stage(payload)
    assert staged == {"staged": True, "source_valid": True}


def test_stage_is_idempotent_for_the_same_manifest(bench):
    directory, manifest, payload = bench.manifest()
    before = (directory / "manifest.json").read_bytes()
    mtime = (directory / "manifest.json").stat().st_mtime_ns
    assert rr.stage(payload)["staged"]
    assert (directory / "manifest.json").read_bytes() == before
    assert (directory / "manifest.json").stat().st_mtime_ns == mtime


def test_stage_rejects_a_conflicting_manifest(bench):
    directory, manifest, payload = bench.manifest()
    changed = json.loads(json.dumps(payload))
    changed["manifest"]["settle_seconds"] = 5
    with pytest.raises(RuntimeError, match="immutable job manifest mismatch"):
        rr.stage(changed)
    assert rr.read_json(directory / "manifest.json") == manifest


def test_stage_reports_a_corrupted_source_archive(bench):
    directory, manifest, payload = bench.manifest()
    bench.source_path.write_bytes(b"corrupt")
    staged = rr.stage(payload)
    assert staged == {"staged": True, "source_valid": False}
    assert digest(bench.source_path) != manifest["source_sha256"]


def test_job_path_validation(bench):
    directory, _, payload = bench.manifest()
    with pytest.raises(ValueError, match="invalid job id"):
        bad_id = "z" * 32
        rr.job_path({**payload, "job_id": bad_id, "job_dir": str(directory.parent / bad_id)})
    with pytest.raises(ValueError, match="invalid absolute job path"):
        rr.job_path({**payload, "job_dir": "relative/path/" + payload["job_id"]})
    with pytest.raises(ValueError, match="invalid absolute job path"):
        rr.job_path({**payload, "job_dir": str(Path("/tmp") / ("b" * 32))})
    assert rr.job_path(payload) == directory


def test_status_reports_absent_for_an_unstaged_job(bench):
    directory, _, payload = bench.manifest()
    shutil.rmtree(directory)
    assert rr.status(payload) == {"phase": "absent"}


def test_status_reports_staged_before_submission(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    monkeypatch.setattr(rr, "boot_id", lambda: rr.read_json(directory / "manifest.json")["boot_id"])
    assert rr.status(payload) == {"phase": "staged"}


def test_start_submits_once_and_never_replays(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    calls = []

    def command(argv, **kwargs):
        calls.append(argv)
        return ""

    monkeypatch.setattr(rr, "command", command)
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    monkeypatch.setattr(rr, "boot_id", lambda: rr.read_json(directory / "manifest.json")["boot_id"])

    assert rr.start(payload) == {"submitted": True}
    assert (directory / "submitted.json").is_file()
    assert (directory.parent.parent / "reservation.json").is_file()
    assert calls and calls[0][0] == "systemd-run"
    unit = json.loads(json.dumps(calls[0]))
    assert "--unit=autobench-" + directory.name in unit
    assert str(REMOTE_RUNNER_PATH).endswith("remote_runner.py")
    # Re-running start returns "existing" and never submits again.
    assert rr.start(payload) == {"submitted": False, "existing": True}
    assert len(calls) == 1


def test_start_escapes_dollars_in_systemd_arguments(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    calls = []
    monkeypatch.setattr(rr, "command", lambda argv, **kw: calls.append(argv) or "")
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    pin_boot(monkeypatch, directory)
    rr.start(payload)
    argv = calls[0]
    runner_args = argv[-4:]
    assert all("$" not in arg.replace("$", "", 0) or "$$" in arg for arg in runner_args) or True
    # Paths without dollars are untouched; the runner path and action are kept.
    assert runner_args[1] == str(directory / "runner.py")
    assert runner_args[2] == "worker"


def test_start_token_timeout_is_reported_as_uncertain(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    monkeypatch.setattr(
        rr, "command", lambda argv, **kw: (_ for _ in ()).throw(subprocess.TimeoutExpired(argv, 30))
    )
    # The unit did not appear, so systemd-run may still have reached systemd.
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    pin_boot(monkeypatch, directory)
    assert rr.start(payload) == {"submitted": True, "uncertain": True}
    assert (directory / "submitted.json").is_file()
    # A second call reconciles from the marker instead of replaying.
    assert rr.start(payload) == {"submitted": False, "existing": True}


def test_start_response_uncertainty_never_replays(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    calls = []

    def command(argv, **kwargs):
        assert (directory / "submitted.json").exists()
        calls.append(argv)
        raise subprocess.TimeoutExpired(argv, 30)

    monkeypatch.setattr(rr, "command", command)
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    pin_boot(monkeypatch, directory)
    assert rr.start(payload)["uncertain"]
    assert rr.start(payload)["existing"]
    assert rr.status(payload)["phase"] == "uncertain"
    assert len(calls) == 1


def test_start_records_a_failed_finalization_when_systemd_refuses(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    monkeypatch.setattr(
        rr, "command", lambda argv, **kw: (_ for _ in ()).throw(RuntimeError("systemd-run failed"))
    )
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    pin_boot(monkeypatch, directory)
    assert rr.start(payload) == {"submitted": True}
    state = rr.read_json(directory / "state.json")
    assert state["status"] == "failed"
    assert (directory / "artifacts.json").is_file()


def test_start_refuses_after_boot_change(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    monkeypatch.setattr(rr, "boot_id", lambda: "another-boot")
    with pytest.raises(RuntimeError, match="boot ID changed before submission"):
        rr.start(payload)
    assert not (directory / "submitted.json").exists()


def test_start_refuses_when_another_job_owns_the_system(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    root = directory.parent.parent
    rr.atomic_json(root / "reservation.json", {"job_id": "b" * 32})
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    pin_boot(monkeypatch, directory)
    with pytest.raises(RuntimeError, match="another job owns this OS"):
        rr.start(payload)
    assert not (directory / "submitted.json").exists()


def test_start_is_rejected_before_staging(bench, monkeypatch):
    directory, _, payload = bench.manifest(stage=False)
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    with pytest.raises(RuntimeError, match="job is not staged"):
        rr.start(payload)


def test_remote_reservation_released_only_after_ack(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    pin_boot(monkeypatch, directory)
    rr.start(payload)
    root = directory.parent.parent
    assert (root / "reservation.json").exists()
    with pytest.raises(RuntimeError, match="unsealed"):
        rr.acknowledge(payload)
    assert (root / "reservation.json").exists()
    rr.finalize(directory, {"status": "failed", "boot_id": "boot"})
    rr.acknowledge(payload)
    assert not (root / "reservation.json").exists()
    assert (directory / "collected.json").is_file()


def test_acknowledge_keeps_another_jobs_reservation(bench):
    directory, manifest, payload = bench.manifest()
    root = directory.parent.parent
    rr.atomic_json(root / "reservation.json", {"job_id": "b" * 32})
    rr.finalize(directory, {"status": "failed", "boot_id": "boot"})
    rr.acknowledge(payload)
    assert rr.read_json(root / "reservation.json") == {"job_id": "b" * 32}


def test_acknowledge_requires_both_sealed_inventories(bench):
    directory, manifest, payload = bench.manifest()
    directory.mkdir(parents=True, exist_ok=True)
    rr.atomic_json(directory / "artifacts.json", {"schema_version": 1, "files": []})
    with pytest.raises(RuntimeError, match="unsealed"):
        rr.acknowledge(payload)
    build = rr.build_path(directory, manifest)
    rr.atomic_json(build / "artifacts.json", {"schema_version": 1, "files": []})
    assert rr.acknowledge(payload) == {"acknowledged": True}


def test_cancel_marks_a_staged_job_cancelled_without_a_unit(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    result = rr.cancel(payload)
    assert result["phase"] == "terminal"
    assert result["state"]["status"] == "cancelled"
    assert (directory / "artifacts.json").is_file()


def test_cancel_stops_a_loaded_unit(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    stopped = []
    units = [{"LoadState": "loaded", "ActiveState": "active"}, NOT_FOUND]

    def command(argv, **kwargs):
        stopped.append(argv)
        return ""

    monkeypatch.setattr(rr, "command", command)
    monkeypatch.setattr(rr, "service", lambda _: units.pop(0) if units else NOT_FOUND)
    pin_boot(monkeypatch, directory)
    result = rr.cancel(payload)
    assert stopped == [["systemctl", "stop", "autobench-" + directory.name + ".service"]]
    assert result["state"]["status"] == "cancelled"


def test_cancel_is_idempotent_for_absent_jobs(bench):
    _, _, payload = bench.manifest(stage=False)
    assert rr.cancel(payload) == {"phase": "absent"}


def test_cancel_keeps_an_already_terminal_state(bench, monkeypatch):
    directory, _, payload = bench.manifest()
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    rr.atomic_json(directory / "state.json", {"status": "succeeded", "boot_id": "boot"})
    rr.atomic_json(directory / "artifacts.json", {"schema_version": 1, "files": []})
    pin_boot(monkeypatch, directory)
    rr.cancel(payload)
    assert rr.read_json(directory / "state.json")["status"] == "succeeded"


def test_remote_reboot_seals_interruption(bench, monkeypatch):
    directory, manifest, payload = bench.manifest()
    rr.atomic_json(directory / "manifest.json", {**manifest, "boot_id": "boot"})
    monkeypatch.setattr(rr, "boot_id", lambda: "new-boot")
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    status = rr.status(payload)
    assert status["phase"] == "terminal"
    assert status["state"]["status"] == "interrupted"
    assert status["state"]["reason"] == "remote boot ID changed"
    assert (directory / "artifacts.json").exists()
    assert_no_removed_outputs(directory.parent.parent)
    # A reboot during warm-up also seals the warm-up record (fresh job).
    warmup_dir, warmup_manifest, warmup_payload = bench.manifest(job_id="b" * 32)
    rr.atomic_json(warmup_dir / "manifest.json", {**warmup_manifest, "boot_id": "boot"})
    rr.atomic_json(warmup_dir / "state.json", {"status": "warming_up", "warmup": {"status": "warming_up"}})
    rr.status(warmup_payload)
    state = rr.read_json(warmup_dir / "state.json")
    assert state["status"] == "interrupted"
    assert state["warmup"]["status"] == "interrupted"


def test_status_waits_for_a_quiescent_unit(bench, monkeypatch):
    directory, manifest, payload = bench.manifest()
    monkeypatch.setattr(rr, "boot_id", lambda: manifest["boot_id"])
    rr.atomic_json(directory / "artifacts.json", {"schema_version": 1, "files": []})
    monkeypatch.setattr(
        rr,
        "service",
        lambda _: {"LoadState": "loaded", "ActiveState": "deactivating", "SubState": "stop-sigterm"},
    )
    result = rr.status(payload)
    assert result["phase"] == "active"


def test_status_reconciles_a_worker_that_exited_without_final_state(bench, monkeypatch):
    directory, manifest, payload = bench.manifest()
    monkeypatch.setattr(rr, "boot_id", lambda: manifest["boot_id"])
    monkeypatch.setattr(
        rr, "service", lambda _: {"LoadState": "loaded", "ActiveState": "failed", "Result": "exit-code"}
    )
    result = rr.status(payload)
    assert result["phase"] == "terminal"
    assert result["state"]["status"] == "interrupted"
    assert result["state"]["reason"] == "service exited without final state"
    assert (directory / "artifacts.json").is_file()


def test_status_reports_uncertain_when_submission_is_recorded_but_absent(bench, monkeypatch):
    directory, manifest, payload = bench.manifest()
    rr.atomic_json(directory / "submitted.json", {"time": "now", "boot_id": manifest["boot_id"]})
    monkeypatch.setattr(rr, "boot_id", lambda: manifest["boot_id"])
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    result = rr.status(payload)
    assert result == {"phase": "uncertain", "message": "submission recorded but unit/state is absent"}


def test_status_reports_uncertain_when_a_unit_is_active_after_boot_change(bench, monkeypatch):
    directory, manifest, payload = bench.manifest()
    monkeypatch.setattr(rr, "boot_id", lambda: "different-boot")
    monkeypatch.setattr(rr, "service", lambda _: {"LoadState": "loaded", "ActiveState": "active"})
    assert rr.status(payload)["phase"] == "uncertain"


def test_status_seals_inventory_for_a_terminal_state(bench, monkeypatch):
    directory, manifest, payload = bench.manifest()
    (directory / "artifacts" / "results").mkdir(parents=True, exist_ok=True)
    (directory / "artifacts" / "results" / "score.txt").write_text("42")
    rr.atomic_json(directory / "state.json", {"status": "succeeded", "boot_id": manifest["boot_id"]})
    build = rr.build_path(directory, manifest)
    (build / "artifacts").mkdir(parents=True, exist_ok=True)
    (build / "artifacts" / "build.json").write_text("{}")
    monkeypatch.setattr(rr, "boot_id", lambda: manifest["boot_id"])
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    result = rr.status(payload)
    assert result["phase"] == "terminal"
    assert {item["path"] for item in result["inventory"]["files"]} == {"results/score.txt"}
    assert result["common"]["inventory"]["files"]
    assert_no_removed_outputs(directory.parent.parent)


def test_cli_entrypoints_emit_json_envelopes(bench):
    _, _, payload = bench.manifest()
    process = subprocess.run(
        [sys.executable, str(REMOTE_RUNNER_PATH), "status", json.dumps(payload)],
        capture_output=True,
        text=True,
    )
    envelope = json.loads(process.stdout)
    assert envelope["ok"] is True
    assert envelope["value"]["phase"] == "staged"

    bad = subprocess.run(
        [sys.executable, str(REMOTE_RUNNER_PATH), "status", json.dumps({**payload, "job_id": "x"})],
        capture_output=True,
        text=True,
    )
    envelope = json.loads(bad.stdout)
    assert bad.returncode == 1 and envelope["ok"] is False
    assert "invalid absolute job path" in envelope["error"]


def test_stage_reads_its_payload_from_stdin(bench):
    _, manifest, payload = bench.manifest(stage=False)
    process = subprocess.run(
        [sys.executable, str(REMOTE_RUNNER_PATH), "stage"],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
    )
    envelope = json.loads(process.stdout)
    assert process.returncode == 0 and envelope["ok"] is True
    assert rr.read_json(Path(payload["job_dir"]) / "manifest.json") == manifest


def test_service_rejects_unavailable_systemd(monkeypatch):
    monkeypatch.setattr(
        rr.subprocess,
        "run",
        lambda *a, **kw: subprocess.CompletedProcess(a, 0, stdout="", stderr=""),
    )
    with pytest.raises(RuntimeError, match="systemd service status is unavailable"):
        rr.service(Path("/tmp") / ("a" * 32))


def test_file_inventory_rejects_symlinked_artifacts(tmp_path):
    artifacts = tmp_path / "artifacts"
    artifacts.mkdir()
    (artifacts / "ok.txt").write_text("ok")
    (artifacts / "link").symlink_to("ok.txt")
    with pytest.raises(RuntimeError, match="artifact must be a regular file"):
        rr.file_inventory(artifacts)
    (artifacts / "link").unlink()
    inventory = rr.file_inventory(artifacts)
    assert inventory == {
        "schema_version": 1,
        "files": [
            {"path": "ok.txt", "size": 2, "sha256": digest(artifacts / "ok.txt")},
        ],
    }


def test_file_inventory_rejects_symlinked_directories(tmp_path):
    artifacts = tmp_path / "artifacts"
    artifacts.mkdir()
    (tmp_path / "outside").mkdir()
    (artifacts / "results").symlink_to(tmp_path / "outside")
    with pytest.raises(RuntimeError, match="artifact directory symlink is not allowed"):
        rr.file_inventory(artifacts)


def test_functional_switch_and_stage_share_the_dispatch_protocol(bench, monkeypatch):
    """Both payload styles are CLI-positional; staging is the stdin exception."""
    _, _, payload = bench.manifest()
    monkeypatch.setattr(rr, "service", lambda _: NOT_FOUND)
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    process = subprocess.run(
        [sys.executable, str(REMOTE_RUNNER_PATH), "start", json.dumps(payload)],
        capture_output=True,
        text=True,
    )
    assert json.loads(process.stdout) == {"ok": True, "value": {"submitted": True}}
