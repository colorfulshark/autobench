"""Worker execution: builds, warm-up, formal rounds, environments and artifacts.

The worker is started as a real subprocess (exactly how systemd starts it on the
target), using tiny generated archives whose ``Run``/``Makefile`` are Python and
GNU make fixtures.  Each test asserts durable state, not console output.
"""

import json
import os
import signal
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import pytest
from conftest import assert_no_removed_outputs, rr

pytestmark = pytest.mark.skipif(
    sys.platform != "linux", reason="the remote worker targets Linux targets"
)

MISSING_TOOLS = [
    name for name in ("make", "gcc", "bash", "tar") if not rr.shutil.which(name)
]
if MISSING_TOOLS:
    pytestmark = [
        pytestmark,
        pytest.mark.skipif(True, reason="missing build tools: " + ", ".join(MISSING_TOOLS)),
    ]


def iso(value):
    return datetime.fromisoformat(value)


def artifacts_of(directory):
    return directory / "artifacts"


def builder(monkeypatch, bench):
    """Common manifest convenience: small settle window and no warm-up."""
    return bench


@pytest.mark.parametrize(
    "args, tests",
    [
        ([], []),
        (["-c", "1", "-i", "3"], ["execl"]),
        (["-c", "1", "-i", "3"], ["execl", "shell"]),
        (["-c", "1", "pipe"], []),
        (["-c", "1", "pipe"], ["execl", "shell"]),
    ],
)
def test_worker_receives_selected_tests(bench, args, tests):
    bench.args = args
    bench.tests = tests
    bench.write_source(
        run="""import json, os, pathlib, sys
out = pathlib.Path(os.environ["UB_RESULTDIR"])
(out / "argv.json").write_text(json.dumps(sys.argv[1:]))
"""
    )
    directory, _, _ = bench.manifest()
    # The manifest's run_argv is exactly what the controller's adapter produced.
    assert bench.execution()["run_argv"] == ["./Run", *args, *tests]
    bench.run_worker(directory)
    observed = json.loads((artifacts_of(directory) / "results/argv.json").read_text())
    assert observed == [*args, *tests]


def test_worker_actual_environment_and_artifact_hashes(bench, tmp_path, monkeypatch):
    # Record the environment at each executable's entry before make modifies it.
    tool_dir = tmp_path / "toolchain"
    tool_dir.mkdir()
    for name in ("make", "gcc"):
        executable = rr.shutil.which(name)
        assert executable is not None
        wrapper = tool_dir / name
        wrapper.write_text(
            "#!%s\n" % sys.executable
            + "import json, os, pathlib, sys\n"
            + 'phase = "version" if sys.argv[1:] == ["--version"] else "build"\n'
            + "output = pathlib.Path(%r) / (%r + '-' + phase + '.json')\n"
            % (str(tool_dir), name)
            + "output.write_text(json.dumps(dict(os.environ)))\n"
            + "os.execv(%r, [sys.argv[0], *sys.argv[1:]])\n" % executable
        )
        wrapper.chmod(0o755)
    bench.system_env.update(
        {
            "PATH": str(tool_dir) + os.pathsep + os.environ["PATH"],
            "EMPTY": "",
            "LITERAL": "$(echo hi) $PATH `id`\n雪",
            "UB_TMPDIR": str(tmp_path / "custom tmp"),
        }
    )
    directory, manifest, _ = bench.manifest()
    monkeypatch.setenv("BASE_ONLY", "base-value")
    monkeypatch.setenv("SHARED", "base")
    monkeypatch.setenv("SYSTEM_ONLY", "base")
    for name in ("UB_BINDIR", "UB_RESULTDIR", "MAKE"):
        monkeypatch.delenv(name, raising=False)
    bench.run_worker(directory)
    artifacts = directory / "artifacts"
    common = rr.build_path(directory, manifest) / "artifacts"
    observed = json.loads((artifacts / "results/observed.json").read_text())
    archived = json.loads((artifacts / "run-environment.json").read_text())
    assert observed == archived
    assert observed["SHARED"] == "benchmark"
    assert observed["SYSTEM_ONLY"] == "yes" and observed["BASE_ONLY"] == "base-value"
    assert observed["EMPTY"] == "" and observed["LITERAL"] == "$(echo hi) $PATH `id`\n雪"
    assert observed["UB_TMPDIR"] == str(tmp_path / "custom tmp")
    build = json.loads((common / "build-environment.json").read_text())
    assert build == rr.read_json(tool_dir / "make-build.json")
    assert build == rr.read_json(tool_dir / "make-version.json")
    assert build == rr.read_json(tool_dir / "gcc-version.json")
    assert build["BASE_ONLY"] == "base-value"
    for overrides in (bench.system_env, bench.benchmark_env):
        for name in overrides:
            assert build[name] == observed[name]
    assert build["BENCHMARK_ONLY"] == "yes"
    assert "yes" in (common / "build.stdout").read_text()
    for name in ("UB_BINDIR", "UB_RESULTDIR", "MAKE"):
        assert name not in build and name in observed
    toolchain = rr.read_json(common / "toolchain.json")
    assert all("output" in toolchain[name] for name in ("compiler", "make"))
    inventory = json.loads((directory / "artifacts.json").read_text())
    for item in inventory["files"]:
        assert rr.digest(artifacts / item["path"]) == item["sha256"]
    assert (artifacts.stat().st_mode & 0o777) == 0o700
    assert (artifacts / "run-environment.json").stat().st_mode & 0o777 == 0o600
    assert (common / "build-environment.json").stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize("mode", ["build", "run", "timeout", "checksum"])
def test_worker_failures_still_seal_logs(bench, mode):
    if mode == "build":
        bench.write_source(make="all:\n\t@echo broken >&2\n\t@exit 7\n")
    elif mode == "run":
        bench.write_source(run="import sys\nprint('failed')\nsys.exit(9)\n")
    elif mode == "timeout":
        bench.write_source(run="import time\ntime.sleep(60)\n")
        bench.run_timeout = 0.05
    directory, manifest, _ = bench.manifest()
    if mode == "checksum":
        bench.source_path.write_bytes(b"corrupt")
    process = bench.launch(directory)
    _, stderr = process.communicate(timeout=120)
    assert process.returncode == 1, stderr
    assert_no_removed_outputs(directory.parent.parent)
    state = rr.read_json(directory / "state.json")
    assert state["status"] == "failed"
    assert (directory / "artifacts.json").exists()
    if mode in {"run", "timeout"}:
        assert (directory / "artifacts/run-environment.json").is_file()
    else:
        assert not (directory / "artifacts/run-environment.json").exists()
    if mode == "timeout":
        assert state["commands"]["run"]["timed_out"] is True
        assert state["commands"]["run"]["exit_code"] < 0
    if mode == "checksum":
        assert "checksum mismatch" in state["reason"]


def test_worker_cancel_kills_descendants(bench):
    bench.write_source(
        run="""import os, pathlib, subprocess, time
out = pathlib.Path(os.environ["UB_RESULTDIR"])
child = subprocess.Popen(["sleep", "60"])
(out / "child.pid").write_text(str(child.pid))
time.sleep(60)
"""
    )
    directory, _, _ = bench.manifest()
    process = bench.launch(directory)
    pid_file = artifacts_of(directory) / "results/child.pid"
    try:
        deadline = time.monotonic() + 30
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert pid_file.exists()
        process.send_signal(signal.SIGTERM)
        process.communicate(timeout=30)
        assert rr.read_json(directory / "state.json")["status"] == "cancelled"
        child = Path("/proc") / pid_file.read_text() / "stat"
        assert not child.exists() or child.read_text().split()[2] == "Z"
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate()


def test_multiline_initialization_precedes_build_and_warmup(bench, tmp_path):
    bench.write_source(make='all:\n\t@test -f "$$HOME/initialized"\n')
    script = """value="初始化 $SHARED"
if [ "$SYSTEM_ONLY" = yes ]; then
  echo "$value" >> initialized
fi
"""
    directory, _, _ = bench.manifest(warmup=True, init=script)
    state = bench.run_worker(directory, env={**os.environ, "HOME": str(tmp_path)})
    assert (tmp_path / "initialized").read_text() == "初始化 system\n"
    assert state["commands"]["initialize"]["exit_code"] == 0
    assert "初始化" not in str(state)


@pytest.mark.parametrize("command", ["false", "false | true", "sleep 10"])
def test_init_failure_stops_before_build(bench, tmp_path, command):
    if command == "sleep 10":
        bench.build_timeout = 0.1
    script = "echo private-output >&2\n%s\ntouch unexpected" % command
    directory, manifest, _ = bench.manifest(warmup=True, init=script)
    state = bench.run_worker(
        directory, expected=1, env={**os.environ, "HOME": str(tmp_path)}
    )
    assert state["status"] == "failed"
    assert "系统初始化失败" in state["reason"]
    assert "private-output" not in str(state)
    assert not (tmp_path / "unexpected").exists()
    assert not (rr.build_path(directory, manifest) / "source").exists()
    assert (rr.build_path(directory, manifest) / "artifacts.json").exists()
    assert "warmup" not in state


@pytest.mark.parametrize("warmup", [True, False, None])
def test_warmup_once_before_three_formal_rounds_with_isolated_results(bench, tmp_path, warmup):
    calls = tmp_path / "invocations.jsonl"
    bench.benchmark_env["CALLS"] = str(calls)
    bench.args = ["-c", "1"]
    bench.tests = ["execl", "shell"]
    bench.settle_seconds = 0.04
    bench.write_source(
        make="all:\n\t@echo built >> build-count\n",
        run="""import json, os, pathlib, sys
cwd = pathlib.Path.cwd()
assert pathlib.Path("testdir/input").read_text() == "fresh input\\n"
assert not pathlib.Path(os.environ["UB_TMPDIR"], "touched").exists()
assert os.environ["SHARED"] == "benchmark"
assert os.environ["SYSTEM_ONLY"] == "yes"
assert sys.argv[1:] == ["-c", "1", "execl", "shell"]
pathlib.Path("testdir/input").write_text("modified")
pathlib.Path(os.environ["UB_TMPDIR"], "touched").touch()
with open(os.environ["CALLS"], "a") as stream:
    stream.write(json.dumps({"cwd": str(cwd), "binary": os.environ["UB_BINDIR"]}) + "\\n")
kind = "warmup" if cwd.parent.name == "warmup" else "formal"
pathlib.Path(os.environ["UB_RESULTDIR"], kind + ".txt").write_text(kind)
print(kind + " output")
print(kind + " error", file=sys.stderr)
""",
    )
    directories = []
    for index, char in enumerate("abc"):
        directory, manifest, _ = bench.manifest(
            job_id=char * 32,
            build_id="a" * 32,
            warmup=(warmup if index == 0 else False),
        )
        directories.append(directory)
        state = bench.run_worker(directory)
        if index == 0 and warmup:
            record = state["warmup"]
            assert record["status"] == "succeeded"
            assert iso(record["started"]).timestamp() >= record["ready_at"]
            assert (iso(record["wait_finished"]) - iso(record["wait_started"])).total_seconds() >= 0.04
            assert iso(state["wait_started"]) >= iso(record["finished"])
        else:
            assert "warmup" not in state
        assert (iso(state["wait_finished"]) - iso(state["wait_started"])).total_seconds() >= 0.04
        assert iso(state["commands"]["run"]["started"]).timestamp() >= state["ready_at"]
        assert (directory / "artifacts/run.stdout").read_text() == "formal output\n"
        assert (directory / "artifacts/run.stderr").read_text() == "formal error\n"
        inventory = rr.read_json(directory / "artifacts.json")
        assert {item["path"] for item in inventory["files"]} == {
            "run.stdout",
            "run.stderr",
            "run-environment.json",
            "results/formal.txt",
        }
        assert not (directory / "warmup").exists()
    observed = [json.loads(line) for line in calls.read_text().splitlines()]
    assert len(observed) == 3 + bool(warmup)
    assert len({call["cwd"] for call in observed}) == len(observed)
    assert len({call["binary"] for call in observed}) == 1
    assert not list((bench.root()).rglob("warmup.txt"))
    build = rr.build_path(directories[0], manifest)
    assert (build / "source/UnixBench/build-count").read_text() == "built\n"


@pytest.mark.parametrize("mode", ["exit", "timeout"])
def test_failed_warmup_does_not_start_or_archive_formal_test(bench, mode):
    bench.run_timeout = 0.2
    bench.write_source(
        run="""import os, pathlib, sys, time
assert pathlib.Path.cwd().parent.name == "warmup"
pathlib.Path(os.environ["UB_RESULTDIR"], "score.txt").write_text("discard me")
print("discard stdout", flush=True)
print("discard stderr", file=sys.stderr, flush=True)
"""
        + ("sys.exit(7)\n" if mode == "exit" else "time.sleep(60)\n")
    )
    directory, _, _ = bench.manifest(warmup=True)
    state = bench.run_worker(directory, expected=1)
    assert state["status"] == state["warmup"]["status"] == "failed"
    assert "run" not in state["commands"]
    if mode == "timeout":
        assert state["warmup"]["command"]["timed_out"] is True
        assert state["warmup"]["command"]["exit_code"] < 0
    else:
        assert state["warmup"]["command"]["exit_code"] == 7
    assert not (directory / "warmup").exists()
    assert rr.read_json(directory / "artifacts.json")["files"] == []
    assert not (directory / "work").exists()


def test_cancel_during_warmup_kills_descendants_and_removes_results(bench, tmp_path):
    pid_file = tmp_path / "child.pid"
    bench.benchmark_env["CHILD_PID"] = str(pid_file)
    bench.write_source(
        run="""import os, pathlib, subprocess, time
assert pathlib.Path.cwd().parent.name == "warmup"
child = subprocess.Popen(["sleep", "60"])
pathlib.Path(os.environ["UB_RESULTDIR"], "score.txt").write_text("discard me")
pathlib.Path(os.environ["CHILD_PID"]).write_text(str(child.pid))
time.sleep(60)
"""
    )
    directory, _, _ = bench.manifest(warmup=True)
    process = bench.launch(directory)
    try:
        deadline = time.monotonic() + 30
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert pid_file.exists()
        assert rr.read_json(directory / "state.json")["status"] == "warming_up"
        process.send_signal(signal.SIGTERM)
        process.communicate(timeout=30)
        state = rr.read_json(directory / "state.json")
        assert state["status"] == state["warmup"]["status"] == "cancelled"
        child = Path("/proc") / pid_file.read_text() / "stat"
        assert not child.exists() or child.read_text().split()[2] == "Z"
        assert not (directory / "warmup").exists()
        assert rr.read_json(directory / "artifacts.json")["files"] == []
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate()


def test_three_rounds_build_once_and_record_complete_environment(bench):
    bench.write_source(
        make="all:\n\t@mkdir -p pgms\n\t$(CC) -o pgms/probe src/probe.c\n\t@echo built >> build-count\n",
        run="""import hashlib, json, os, pathlib, subprocess
out = pathlib.Path(os.environ["UB_RESULTDIR"])
assert os.system(os.environ["MAKE"] + " check") == 0
assert os.system(os.environ["MAKE"] + " all") == 0
binary = pathlib.Path(os.environ["UB_BINDIR"]) / "probe"
assert subprocess.check_output([str(binary)]).strip() == b"built"
assert pathlib.Path("testdir/input").read_text() == "fresh input\\n"
pathlib.Path("testdir/input").write_text("changed in this round")
(out / "observed.json").write_text(json.dumps(dict(os.environ)))
(out / "binary.json").write_text(
    json.dumps({"path": str(binary), "sha256": hashlib.sha256(binary.read_bytes()).hexdigest()})
)
""",
    )
    bench.settle_seconds = 0.08
    group = bench.tmp_path / "remote with spaces"
    observations = []
    common_inventory = None
    for index, char in enumerate("abc"):
        directory, manifest, _ = bench.manifest(
            job_id=char * 32, build_id="a" * 32, root=group.name
        )
        env = dict(os.environ)
        env.update({"ROUND_CHANGE": str(index), "ROUND_EMPTY": ""})
        env.update({"INVOCATION_ID": char * 32, "JOURNAL_STREAM": "round-%s" % index})
        if index == 0:
            env["FIRST_ONLY"] = "removed later"
        else:
            env["LATER_ONLY"] = "added later"
        state = bench.run_worker(directory, env=env)
        build = rr.build_path(directory, manifest)
        common = build / "artifacts"
        inventory = rr.read_json(build / "artifacts.json")
        if common_inventory is None:
            common_inventory = inventory
            assert rr.read_json(common / "build-environment.json") == {
                **env,
                **bench.system_env,
                **bench.benchmark_env,
            }
        assert inventory == common_inventory
        ready = rr.read_json(build / "ready.json")
        assert ready["binaries"] == rr.file_inventory(build / "source/UnixBench/pgms")
        assert {path.name for path in common.iterdir()} == {
            "build.json",
            "build.stdout",
            "build.stderr",
            "build-environment.json",
            "toolchain.json",
        }
        for item in inventory["files"]:
            assert rr.digest(common / item["path"]) == item["sha256"]
        assert (build / "source/UnixBench/build-count").read_text() == "built\n"
        build_record = rr.read_json(common / "build.json")
        assert iso(build_record["finished"]) <= iso(state["wait_started"])
        assert iso(state["commands"]["run"]["started"]).timestamp() >= state["ready_at"]
        assert (
            iso(state["wait_finished"]).timestamp() - iso(state["wait_started"]).timestamp()
        ) >= 0.08
        artifacts = directory / "artifacts"
        assert iso(state["commands"]["run"]["started"]) >= iso(state["wait_finished"])
        archived = rr.read_json(artifacts / "run-environment.json")
        actual = rr.read_json(artifacts / "results/observed.json")
        assert archived == actual
        assert actual["ROUND_EMPTY"] == ""
        assert actual["ROUND_CHANGE"] == str(index)
        assert actual["UB_RESULTDIR"] == str(artifacts / "results")
        assert actual["UB_TMPDIR"] == str(directory / "work/tmp")
        assert actual["INVOCATION_ID"] == char * 32
        assert actual["JOURNAL_STREAM"] == "round-%s" % index
        if index:
            assert "FIRST_ONLY" not in actual and actual["LATER_ONLY"] == "added later"
        observations.append(rr.read_json(artifacts / "results/binary.json"))
        assert {path.name for path in artifacts.iterdir()} == {
            "run-environment.json",
            "results",
            "run.stdout",
            "run.stderr",
        }
        assert "build" not in state["commands"]
    assert observations == [observations[0]] * 3


@pytest.mark.parametrize("damage", ["change", "remove", "add", "directory", "boot"])
def test_damaged_build_fails_without_rebuilding(bench, damage):
    first, manifest, _ = bench.manifest()
    bench.run_worker(first)
    build = rr.build_path(first, manifest)
    sealed = (build / "artifacts.json").read_bytes()
    program = build / "source/UnixBench/pgms/probe"
    if damage == "change":
        program.write_text("changed")
    elif damage == "remove":
        program.unlink()
    elif damage == "add":
        program.with_name("extra").write_text("added")
    elif damage == "directory":
        rr.shutil.rmtree(program.parent)
    else:
        # A fresh worker is on the real boot, but the persisted build is from another boot.
        ready = rr.read_json(build / "ready.json")
        ready["identity"]["boot_id"] = "previous-boot"
        rr.atomic_json(build / "ready.json", ready)
    second, _, _ = bench.manifest(job_id="b" * 32, build_id="a" * 32)
    state = bench.run_worker(second, expected=1)
    assert "disabled" in state["reason"] or "missing" in state["reason"]
    assert "run" not in state["commands"]
    assert (build / "artifacts.json").read_bytes() == sealed
    assert not (second / "source").exists()


def test_binary_mutation_during_run_is_a_failure(bench):
    bench.write_source(
        run="""import os, pathlib
(pathlib.Path(os.environ["UB_BINDIR"]) / "probe").write_text("mutated")
"""
    )
    directory, _, _ = bench.manifest()
    state = bench.run_worker(directory, expected=1)
    assert state["commands"]["run"]["exit_code"] == 0
    assert "binaries changed" in state["reason"]


@pytest.mark.parametrize("phase", ["building", "stabilizing"])
def test_cancel_during_build_or_wait_never_rebuilds(bench, phase):
    if phase == "building":
        bench.write_source(make="all:\n\t@sleep 60\n")
    else:
        bench.settle_seconds = 60
    directory, manifest, _ = bench.manifest()
    process = bench.launch(directory)
    state = {}
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            state = rr.read_json(directory / "state.json", {})
            if state.get("status") == phase:
                break
            time.sleep(0.01)
        assert state.get("status") == phase
        process.send_signal(signal.SIGTERM)
        stdout, stderr = process.communicate(timeout=30)
        assert process.returncode == 1, (stdout, stderr)
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate()
    state = rr.read_json(directory / "state.json")
    assert state["status"] == "cancelled" and "run" not in state["commands"]
    assert_no_removed_outputs(directory.parent.parent)
    build = rr.build_path(directory, manifest)
    sealed = (build / "artifacts.json").read_bytes()
    if phase == "building":
        assert not (directory / "artifacts/run-environment.json").exists()
        assert rr.read_json(build / "artifacts/build.json")["status"] == "cancelled"
        second, _, _ = bench.manifest(job_id="b" * 32, build_id="a" * 32)
        assert "rebuild is disabled" in bench.run_worker(second, expected=1)["reason"]
    else:
        assert (build / "ready.json").exists()
        assert (directory / "artifacts/run-environment.json").is_file()
    assert (build / "artifacts.json").read_bytes() == sealed
    assert (directory / "artifacts.json").exists()


def test_failed_build_is_sealed_and_not_retried(bench):
    bench.write_source(make="all:\n\t@echo tried >> attempts\n\t@exit 1\n")
    first, manifest, _ = bench.manifest()
    bench.run_worker(first, expected=1)
    build = rr.build_path(first, manifest)
    sealed = (build / "artifacts.json").read_bytes()
    second, _, _ = bench.manifest(job_id="b" * 32, build_id="a" * 32)
    assert "rebuild is disabled" in bench.run_worker(second, expected=1)["reason"]
    assert (build / "source/UnixBench/attempts").read_text() == "tried\n"
    assert (build / "artifacts.json").read_bytes() == sealed
    assert rr.read_json(build / "artifacts/build.json")["status"] == "failed"


def test_separate_build_groups_build_independently(bench):
    directories = []
    for char in "ab":
        directory, manifest, _ = bench.manifest(job_id=char * 32)
        bench.run_worker(directory)
        build = rr.build_path(directory, manifest)
        assert rr.read_json(build / "artifacts/build.json")["status"] == "succeeded"
        directories.append(build)
    assert directories[0] != directories[1]
    assert all((build / "source/UnixBench/pgms/probe").is_file() for build in directories)


@pytest.mark.skipif(not Path("/proc/self/task").exists(), reason="requires /proc")
def test_killed_build_is_sealed_by_status_without_restart(bench, monkeypatch):
    bench.write_source(make="all:\n\t@echo partial-build\n\t@sleep 60\n")
    directory, manifest, payload = bench.manifest()
    build = rr.build_path(directory, manifest)
    process = bench.launch(directory)
    child_groups = []
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            # Wait until make is actually running; its process group models systemd's cgroup.
            children_path = Path("/proc/%s/task/%s/children" % (process.pid, process.pid))
            children = children_path.read_text().split() if children_path.exists() else []
            if (build / "artifacts/build.stdout").exists() and children:
                child_groups = [os.getpgid(int(pid)) for pid in children]
                break
            time.sleep(0.01)
        assert child_groups
        process.kill()
        for group in child_groups:
            try:
                os.killpg(group, signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.communicate(timeout=30)
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate()
    assert not (build / "artifacts.json").exists()
    monkeypatch.setattr(rr, "service", lambda _: {"LoadState": "loaded", "ActiveState": "failed"})
    status = rr.status(payload)
    assert status["phase"] == "terminal" and status["state"]["status"] == "interrupted"
    assert status["common"]["inventory"]["files"]
    assert_no_removed_outputs(directory.parent.parent)
    assert rr.read_json(build / "artifacts/build.json")["status"] == "interrupted"
    sealed = (build / "artifacts.json").read_bytes()
    second, _, _ = bench.manifest(job_id="b" * 32, build_id="a" * 32)
    assert "rebuild is disabled" in bench.run_worker(second, expected=1)["reason"]
    assert (build / "artifacts.json").read_bytes() == sealed


def test_completed_build_cannot_be_reused_after_boot_change(bench, monkeypatch):
    first, manifest, _ = bench.manifest()
    bench.run_worker(first)
    build = rr.build_path(first, manifest)
    monkeypatch.setattr(rr, "boot_id", lambda: "another-boot")
    with pytest.raises(RuntimeError, match="boot ID changed"):
        rr.verify_build(build)


def test_runtime_make_rejects_build_targets(bench):
    first, manifest, _ = bench.manifest()
    bench.run_worker(first)
    build = rr.build_path(first, manifest)
    for target in ("clean", "programs", "-B"):
        result = subprocess.run(
            [sys.executable, str(build / "runner.py"), "check-build", str(build), target],
            capture_output=True,
        )
        assert result.returncode != 0
        assert b"building during a benchmark is disabled" in result.stderr


def test_runtime_make_accepts_check_targets(bench):
    first, manifest, _ = bench.manifest()
    bench.run_worker(first)
    build = rr.build_path(first, manifest)
    for check in ("check", "all"):
        result = subprocess.run(
            [sys.executable, str(build / "runner.py"), "check-build", str(build), check],
            capture_output=True,
        )
        assert result.returncode == 0, result.stderr


def test_worker_does_not_replay_a_completed_round_on_restart(bench, monkeypatch):
    """A finished worker's manifest is immutable: rerunning only re-finalizes."""
    directory, manifest, payload = bench.manifest()
    state = bench.run_worker(directory)
    assert state["status"] == "succeeded"
    inventory = (directory / "artifacts.json").read_bytes()
    monkeypatch.setattr(rr, "service", lambda _: {"LoadState": "not-found", "ActiveState": "inactive"})
    monkeypatch.setattr(rr, "boot_id", lambda: manifest["boot_id"])
    result = rr.status(payload)
    assert result["phase"] == "terminal"
    assert (directory / "artifacts.json").read_bytes() == inventory


def test_boot_change_before_worker_start_fails_without_running(bench):
    directory, manifest, _ = bench.manifest()
    stale = {**manifest, "boot_id": "previous-boot"}
    rr.atomic_json(directory / "manifest.json", stale)
    process = bench.launch(directory)
    process.communicate(timeout=30)
    assert process.returncode == 1
    state = rr.read_json(directory / "state.json")
    assert state["status"] == "failed"
    assert state["reason"] == "boot ID changed before worker startup"
    assert not (directory / "artifacts/run-environment.json").exists()


def test_extract_source_rejects_traversal_and_links(tmp_path):
    import io
    import tarfile

    tmp_path / "extracted"

    def archive_with(members):
        path = tmp_path / "unsafe.tar.gz"
        with tarfile.open(path, "w:gz") as archive:
            for name, kind in members:
                member = tarfile.TarInfo(name)
                if kind == "symlink":
                    member.type = tarfile.SYMTYPE
                    member.linkname = "/etc/passwd"
                    member.size = 0
                    archive.addfile(member)
                else:
                    data = b"x"
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
        return path

    for members in (
        [("../escape", "file")],
        [("/absolute", "file")],
        [("link", "symlink")],
        [("dup", "file"), ("dup", "file")],
    ):
        with pytest.raises(ValueError):
            rr.extract_source(archive_with(members), tmp_path / "target")
        assert not (tmp_path / "target" / "escape").exists()


def test_extract_source_sets_private_modes(tmp_path):
    import io
    import tarfile

    path = tmp_path / "safe.tar.gz"
    with tarfile.open(path, "w:gz") as archive:
        for name, value, mode in (
            ("dir", None, 0o755),
            ("dir/run", b"#!/bin/sh\n", 0o755),
            ("dir/data", b"data", 0o644),
        ):
            member = tarfile.TarInfo(name)
            member.mode = mode
            if value is None:
                member.type = tarfile.DIRTYPE
                member.size = 0
                archive.addfile(member)
            else:
                member.size = len(value)
                archive.addfile(member, io.BytesIO(value))
    destination = tmp_path / "out"
    rr.extract_source(path, destination)
    assert (destination / "dir/run").stat().st_mode & 0o777 == 0o700
    assert (destination / "dir/data").stat().st_mode & 0o777 == 0o600
    assert (destination.stat().st_mode & 0o777) == 0o700
