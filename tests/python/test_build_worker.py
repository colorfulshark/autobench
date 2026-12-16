"""``build_worker``: the build-host side of remote builds.

Covers the unpack/safety checks, incremental ``synchronize`` (manifest
validation, sha256 verification, deletion of stale entries), the workspace lock
and the ``worker`` lifecycle (status.json, output log, success/dirty markers).
"""

import gzip
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time

import pytest
from conftest import BUILD_WORKER_PATH, bw

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="build host is Linux")

MISSING_TOOLS = [name for name in ("bash", "git") if not bw.shutil.which(name)]
if MISSING_TOOLS:
    pytestmark = [
        pytestmark,
        pytest.mark.skipif(True, reason="missing build tools: " + ", ".join(MISSING_TOOLS)),
    ]


RUN_ID = "a" * 32
ROOT_ID = "p" * 32


def sha(data):
    return hashlib.sha256(data).hexdigest()


def write_manifest(path, value):
    with gzip.open(path, "wt", compresslevel=1) as stream:
        json.dump(value, stream)


def read_manifest(path):
    with gzip.open(path) as stream:
        return json.load(stream)


def make_workspace(root):
    root.mkdir(parents=True, exist_ok=True)
    (root / "src").mkdir(exist_ok=True)
    return root


def job_for(root, run_id=RUN_ID):
    job = root / "jobs" / run_id
    job.mkdir(parents=True, exist_ok=True)
    (job / "incoming").mkdir(exist_ok=True)
    return job


# ---------------------------------------------------------------------------
# destination / validate_link: path traversal and symlink escape
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "name",
    ["/etc/passwd", "../other", "some/../../other", "..", "", "/"],
)
def test_destination_rejects_escaping_paths(tmp_path, name):
    source = tmp_path / "src"
    source.mkdir()
    with pytest.raises(ValueError, match="无效的同步路径"):
        bw.destination(source, name)


@pytest.mark.parametrize("name", ["file", "dir/file", "a/b/c"])
def test_destination_builds_nested_paths(tmp_path, name):
    source = tmp_path / "src"
    source.mkdir()
    assert bw.destination(source, name) == source / name


def test_destination_rejects_symlinked_intermediate_directory(tmp_path):
    source = make_workspace(tmp_path / "root")
    (source / "escape").symlink_to(tmp_path)
    with pytest.raises(ValueError, match="符号链接"):
        bw.destination(source, "escape/child")


@pytest.mark.parametrize(
    "name, value",
    [
        ("link", "/etc/passwd"),
        ("link", ".."),
        ("link", "../../other"),
        ("nested/link", "../../../other"),
    ],
)
def test_validate_link_rejects_escaping_targets(name, value):
    with pytest.raises(ValueError, match="符号链接指向源码目录外"):
        bw.validate_link(name, value)


@pytest.mark.parametrize(
    "name, value",
    [
        ("link", "target"),
        ("nested/link", "../sibling"),
        ("nested/link", "inside/child"),
    ],
)
def test_validate_link_accepts_internal_targets(name, value):
    bw.validate_link(name, value)


# ---------------------------------------------------------------------------
# manifests
# ---------------------------------------------------------------------------


def test_manifest_defaults_when_absent(tmp_path):
    assert bw.manifest(tmp_path / "manifest.gz") == {"id": None, "files": {}}


def test_manifest_roundtrips_gzip_json(tmp_path):
    path = tmp_path / "manifest.gz"
    value = {"id": RUN_ID, "files": {"a": ["file", 0o644, 123, "abc"]}}
    write_manifest(path, value)
    assert bw.manifest(path) == value


def test_snapshot_detects_changed_and_removed_files(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    source = root / "src"
    (source / "kept").write_text("same")
    (source / "changed").write_text("old")
    (source / "removed").write_text("gone")
    (source / "dir").mkdir()
    for name in ("kept", "changed", "removed"):
        (source / name).chmod(0o644)
        os.utime(source / name, ns=(1_000_000_000, 1_000_000_000))
    entries = {
        "kept": ["file", 0o644, (source / "kept").stat().st_mtime_ns, sha(b"same")],
        "changed": ["file", 0o644, (source / "changed").stat().st_mtime_ns, sha(b"old")],
        "removed": ["file", 0o644, (source / "removed").stat().st_mtime_ns, sha(b"gone")],
        "dir": ["dir", 0o755, 0, None],
    }
    write_manifest(root / "manifest.gz", {"id": ROOT_ID, "files": entries})
    (source / "changed").write_text("new content")
    (source / "removed").unlink()

    assert bw.snapshot(root, job) is True
    base = read_manifest(job / "base.gz")
    assert base["files"]["changed"][2] is None
    assert base["files"]["removed"][2] is None
    assert base["files"]["kept"][2] == entries["kept"][2]
    assert base["files"]["dir"][2] == 0


def test_snapshot_returns_false_without_previous_manifest(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    assert bw.snapshot(root, job) is False
    assert not (job / "base.gz").exists()


# ---------------------------------------------------------------------------
# synchronize
# ---------------------------------------------------------------------------


def test_synchronize_writes_files_dirs_and_links(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    previous = {"id": None, "files": {}}
    write_manifest(root / "manifest.gz", previous)
    (root / "success").write_text("old")
    (root / "dirty").touch()
    (job / "incoming/0").write_text("hello")
    (job / "incoming/1").write_text("hello")
    (job / "incoming/2").write_bytes(b"world")
    current = {
        "id": RUN_ID,
        "base": None,
        "method": "scp",
        "changed": ["out", "nested/out", "nested/file"],
        "files": {
            "out": ["file", 0o644, 1000, sha(b"hello")],
            "nested": ["dir", 0o755, 0, None],
            "nested/file": ["file", 0o600, 2000, sha(b"world")],
            "link": ["link", 0o777, 3000, "nested/file"],
            "nested/out": ["file", 0o644, 1500, sha(b"hello")],
        },
        "warnings": [],
    }
    write_manifest(job / "next.gz", current)
    bw.synchronize(root, job, lambda: None)

    assert (root / "src/out").read_text() == "hello"
    assert (root / "src/nested/file").read_bytes() == b"world"
    assert (root / "src/nested/out").read_text() == "hello"
    assert (root / "src/link").is_symlink()
    assert os.readlink(root / "src/link") == "nested/file"
    assert (root / "src/out").stat().st_mode & 0o777 == 0o644
    assert (root / "src/nested/file").stat().st_mode & 0o777 == 0o600
    assert (root / "src/out").stat().st_mtime_ns == 1000
    assert not (root / "success").exists()
    assert not (root / "dirty").exists()
    assert not (job / "next.gz").exists()
    assert read_manifest(root / "manifest.gz") == current


def test_synchronize_deletes_entries_missing_from_the_new_manifest(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    (root / "src/stale").write_text("stale")
    (root / "src/olddir").mkdir()
    (root / "src/olddir/child").write_text("child")
    (root / "src/keep").write_text("keep")
    previous = {
        "id": "p" * 32,
        "files": {
            "stale": ["file", 0o644, (root / "src/stale").stat().st_mtime_ns, sha(b"stale")],
            "olddir": ["dir", 0o755, 0, None],
            "olddir/child": ["file", 0o644, 0, sha(b"child")],
            "keep": ["file", 0o644, (root / "src/keep").stat().st_mtime_ns, sha(b"keep")],
        },
    }
    write_manifest(root / "manifest.gz", previous)
    (job / "incoming/0").write_text("keep")
    current = {
        "id": RUN_ID,
        "base": previous["id"],
        "method": "scp",
        "changed": ["keep"],
        "files": {
            "keep": ["file", 0o644, 5000, sha(b"keep")],
        },
    }
    write_manifest(job / "next.gz", current)
    bw.synchronize(root, job, lambda: None)
    assert (root / "src/keep").read_text() == "keep"
    assert not (root / "src/stale").exists()
    assert not (root / "src/olddir/child").exists()
    assert not (root / "src/olddir").exists()


def test_synchronize_preserves_generated_files_in_a_former_source_directory(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    (root / "src/tree").mkdir()
    (root / "src/tree/generated.o").write_text("generated")
    previous = {"id": "p" * 32, "files": {"tree": ["dir", 0o755, 0, None]}}
    write_manifest(root / "manifest.gz", previous)
    write_manifest(
        job / "next.gz",
        {"id": RUN_ID, "base": previous["id"], "method": "scp", "changed": [], "files": {}},
    )
    bw.synchronize(root, job, lambda: None)
    assert (root / "src/tree/generated.o").read_text() == "generated"


def test_synchronize_rejects_a_stale_base_manifest(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    write_manifest(root / "manifest.gz", {"id": "current", "files": {}})
    write_manifest(
        job / "next.gz",
        {"id": RUN_ID, "base": "outdated", "method": "scp", "changed": [], "files": {}},
    )
    with pytest.raises(RuntimeError, match="同步期间工作目录已更新"):
        bw.synchronize(root, job, lambda: None)


def test_synchronize_rejects_a_mismatched_job_id(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    write_manifest(root / "manifest.gz", {"id": None, "files": {}})
    write_manifest(
        job / "next.gz",
        {"id": "b" * 32, "base": None, "method": "scp", "changed": [], "files": {}},
    )
    with pytest.raises(RuntimeError, match="同步期间工作目录已更新"):
        bw.synchronize(root, job, lambda: None)


def test_synchronize_rejects_a_symlinked_source_directory(tmp_path):
    root = tmp_path / "root"
    root.mkdir()
    (root / "src").symlink_to(tmp_path / "elsewhere")
    job = job_for(root)
    write_manifest(root / "manifest.gz", {"id": None, "files": {}})
    write_manifest(
        job / "next.gz",
        {"id": RUN_ID, "base": None, "method": "scp", "changed": [], "files": {}},
    )
    with pytest.raises(ValueError, match="远程源码目录不能是符号链接"):
        bw.synchronize(root, job, lambda: None)


def test_synchronize_verifies_received_file_checksums(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    write_manifest(root / "manifest.gz", {"id": None, "files": {}})
    (job / "incoming/0").write_text("tampered")
    write_manifest(
        job / "next.gz",
        {
            "id": RUN_ID,
            "base": None,
            "method": "scp",
            "changed": ["file"],
            "files": {"file": ["file", 0o644, 0, sha(b"expected")]},
        },
    )
    with pytest.raises(ValueError, match="同步期间文件发生变化"):
        bw.synchronize(root, job, lambda: None)
    assert not (root / "src/file").exists()


def test_synchronize_rejects_a_non_regular_incoming_file(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    write_manifest(root / "manifest.gz", {"id": None, "files": {}})
    (job / "incoming/0").mkdir()
    write_manifest(
        job / "next.gz",
        {
            "id": RUN_ID,
            "base": None,
            "method": "scp",
            "changed": ["file"],
            "files": {"file": ["file", 0o644, 0, sha(b"")]},
        },
    )
    with pytest.raises(ValueError, match="接收到无效文件"):
        bw.synchronize(root, job, lambda: None)


class Cancel:
    def __init__(self, after=0):
        self.calls = 0
        self.after = after

    def __call__(self, force=False):
        self.calls += 1
        if self.calls > self.after:
            raise bw.Cancelled()


def test_synchronize_checks_cancellation_before_touching_sources(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    write_manifest(root / "manifest.gz", {"id": None, "files": {}})
    write_manifest(
        job / "next.gz",
        {
            "id": RUN_ID,
            "base": None,
            "method": "scp",
            "changed": ["file"],
            "files": {"file": ["file", 0o644, 0, sha(b"x")]},
        },
    )
    (job / "incoming/0").write_text("x")
    with pytest.raises(bw.Cancelled):
        bw.synchronize(root, job, Cancel(after=-1))


def test_synchronize_skips_unchanged_links(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    (root / "src").mkdir(exist_ok=True)
    (root / "src/target").write_text("target")
    link = root / "src/link"
    link.symlink_to("target")
    os.utime(link, ns=(4000, 4000), follow_symlinks=False)
    previous = {
        "id": "p" * 32,
        "files": {
            "target": ["file", 0o644, 0, sha(b"target")],
            "link": ["link", 0o777, 4000, "target"],
        },
    }
    write_manifest(root / "manifest.gz", previous)
    write_manifest(
        job / "next.gz",
        {"id": RUN_ID, "base": previous["id"], "method": "scp", "changed": [], "files": previous["files"]},
    )
    bw.synchronize(root, job, lambda: None)
    assert link.is_symlink() and os.readlink(link) == "target"
    assert link.lstat().st_mtime_ns == 4000


# ---------------------------------------------------------------------------
# git transfer
# ---------------------------------------------------------------------------


def git(repo, *args):
    return subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.org", *args],
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
    )


def test_git_synchronize_reads_blobs_by_object_id(tmp_path):
    root = make_workspace(tmp_path / "root")
    job = job_for(root)
    repo = job / "incoming"
    repo.mkdir(parents=True, exist_ok=True)
    git(repo, "init", "-q")
    (repo / "file").write_text("from git")
    git(repo, "add", "file")
    oid = git(repo, "hash-object", "file").stdout.strip()
    write_manifest(root / "manifest.gz", {"id": None, "files": {}})
    write_manifest(
        job / "next.gz",
        {
            "id": RUN_ID,
            "base": None,
            "method": "git",
            "changed": ["file"],
            "files": {"file": ["file", 0o644, 7000, oid]},
        },
    )
    bw.synchronize(root, job, lambda: None)
    assert (root / "src/file").read_text() == "from git"
    assert (root / "src/file").stat().st_mtime_ns == 7000


def test_read_blob_rejects_missing_git_objects(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q")

    class Reader:
        stdin = tempfile.TemporaryFile()
        stdout = tempfile.TemporaryFile()

        def __init__(self):
            self.stdin = tempfile.TemporaryFile()
            self.stdout = tempfile.TemporaryFile()
            self.stdout.write(b"deadbeef missing\n")
            self.stdout.seek(0)

    reader = Reader()
    with pytest.raises(RuntimeError, match="Git 对象缺失"):
        bw.read_blob(reader, "deadbeef", tmp_path / "blob", lambda: None)


# ---------------------------------------------------------------------------
# lock_workspace
# ---------------------------------------------------------------------------


def test_lock_workspace_is_exclusive(tmp_path):
    root = make_workspace(tmp_path / "root")
    first = bw.lock_workspace(root)
    try:
        with pytest.raises(RuntimeError, match="此工作目录已有构建任务"):
            bw.lock_workspace(root)
    finally:
        first.close()
    second = bw.lock_workspace(root)
    second.close()


def test_lock_workspace_records_a_lock_file(tmp_path):
    root = make_workspace(tmp_path / "root")
    with bw.lock_workspace(root):
        assert (root / "lock").is_file()


# ---------------------------------------------------------------------------
# rpc entry points
# ---------------------------------------------------------------------------


def test_rpc_probe_reports_tools_and_root(tmp_path):
    root = tmp_path / "root"
    result = bw.rpc("probe", str(root), RUN_ID, 30)
    assert result["root"] == str(root.resolve())
    assert result["python"]
    assert result["free"] > 0
    assert isinstance(result["tools"], list)
    assert root.is_dir()


def test_rpc_prepare_creates_the_incoming_directory(tmp_path):
    root = tmp_path / "root"
    result = bw.rpc("prepare", str(root), RUN_ID, 30)
    job = root / "jobs" / RUN_ID
    assert (job / "incoming").is_dir()
    assert result["root"] == str(root.resolve())
    assert result["dirty"] is False
    assert result["manifest"] is False


def test_rpc_prepare_reports_dirty_state_and_snapshot(tmp_path):
    root = make_workspace(tmp_path / "root")
    (root / "dirty").touch()
    write_manifest(
        root / "manifest.gz",
        {"id": "p" * 32, "files": {"file": ["file", 0o644, 1, sha(b"x")]}},
    )
    result = bw.rpc("prepare", str(root), RUN_ID, 30)
    job = root / "jobs" / RUN_ID
    assert result["dirty"] is True
    assert result["manifest"] is True
    assert read_manifest(job / "base.gz")["id"] == "p" * 32


def test_rpc_latest_requires_a_successful_build(tmp_path):
    root = make_workspace(tmp_path / "root")
    with pytest.raises(RuntimeError, match="没有可用的成功构建"):
        bw.rpc("latest", str(root), RUN_ID, 30)
    (root / "success").write_text(RUN_ID)
    assert bw.rpc("latest", str(root), RUN_ID, 30) == {
        "id": RUN_ID,
        "root": str(root.resolve()),
    }


def test_rpc_discard_only_removes_unsubmitted_jobs(tmp_path):
    root = tmp_path / "root"
    job = job_for(root)
    assert bw.rpc("discard", str(root), RUN_ID, 30) == {"discarded": True}
    assert not job.exists()
    with pytest.raises(FileNotFoundError):
        bw.rpc("discard", str(root), RUN_ID, 30)
    job = job_for(root)
    (job / "submitted").touch()
    with pytest.raises(RuntimeError, match="不能清理已提交"):
        bw.rpc("discard", str(root), RUN_ID, 30)


def test_rpc_cancel_waits_for_the_worker_status(tmp_path):
    root = tmp_path / "root"
    job = job_for(root)
    (job / "status.json").write_text(json.dumps({"id": RUN_ID, "ended": time.time()}))
    result = bw.rpc("cancel", str(root), RUN_ID, 30)
    assert result["id"] == RUN_ID
    assert (job / "cancel").exists()


def test_rpc_cancel_rejects_invalid_ids(tmp_path):
    root = tmp_path / "root"
    with pytest.raises(RuntimeError, match="找不到待取消的远程构建任务"):
        bw.rpc("cancel", str(root), "short", 30)
    with pytest.raises(RuntimeError, match="找不到待取消的远程构建任务"):
        bw.rpc("cancel", str(root), "b" * 32, 30)


def test_rpc_rejects_unknown_actions(tmp_path):
    root = tmp_path / "root"
    with pytest.raises(ValueError, match="未知构建操作"):
        bw.rpc("bogus", str(root), RUN_ID, 30)


def test_cli_envelope_reports_errors(tmp_path):
    process = subprocess.run(
        [sys.executable, str(BUILD_WORKER_PATH), "latest", str(tmp_path / "root"), RUN_ID, "30"],
        capture_output=True,
        text=True,
    )
    assert process.returncode == 0  # build_worker prints the error inside the envelope
    envelope = json.loads(process.stdout)
    assert "没有可用的成功构建" in envelope["error"]


def test_cli_envelope_reports_prepare(tmp_path):
    root = tmp_path / "root"
    process = subprocess.run(
        [sys.executable, str(BUILD_WORKER_PATH), "prepare", str(root), RUN_ID, "30"],
        capture_output=True,
        text=True,
    )
    envelope = json.loads(process.stdout)
    assert envelope["root"] == str(root.resolve())
    assert (root / "jobs" / RUN_ID / "incoming").is_dir()


# ---------------------------------------------------------------------------
# worker lifecycle
# ---------------------------------------------------------------------------


def prepare_worker_job(root, script, files, *, method="scp", base_id=None, changed=None):
    root = make_workspace(root)
    job = job_for(root)
    previous = {"id": base_id, "files": {}}
    write_manifest(root / "manifest.gz", previous)
    entries = {}
    for index, (name, (data, mode)) in enumerate(files.items()):
        entries[name] = ["file", mode, 0, sha(data)]
        if method == "scp":
            target = job / "incoming" / str(index) if changed is None else job / "incoming" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
    if changed is None:
        changed = list(files)
    write_manifest(
        job / "next.gz",
        {
            "id": job.name,
            "base": previous["id"],
            "method": method,
            "changed": changed,
            "files": entries,
        },
    )
    (job / "script").write_text(script)
    return root, job


def run_worker(root, job, timeout=30, run_id=None):
    lock = bw.lock_workspace(root)
    try:
        bw.worker(job, lock.fileno(), timeout)
    finally:
        lock.close()
    return json.loads((job / "status.json").read_text())


def test_worker_builds_and_marks_success(tmp_path):
    root, job = prepare_worker_job(
        tmp_path / "root",
        "echo building\ntouch built.txt\n",
        {"source.txt": (b"source", 0o644)},
    )
    status = run_worker(root, job)
    assert status["id"] == RUN_ID
    assert status["phase"] == "building"
    assert status["exit_code"] == 0
    assert "ended" in status
    assert (root / "src/source.txt").read_bytes() == b"source"
    assert (root / "src/built.txt").is_file()
    assert (root / "success").read_text() == RUN_ID
    assert not (root / "dirty").exists()
    assert "building" in (job / "output").read_text()
    assert not (job / "incoming").exists()
    assert not (job / "next.gz").exists()
    assert not (job / "script").exists()


def test_worker_is_python38_compatible_invocation(tmp_path):
    """The helper's CLI shape (worker <job> <fd> <timeout>) stays stable."""
    assert bw.__file__ == str(BUILD_WORKER_PATH)
    root, job = prepare_worker_job(
        tmp_path / "root", "echo ok\n", {"source.txt": (b"source", 0o644)}
    )
    fd = os.open(os.devnull, os.O_RDWR)
    process = subprocess.Popen(
        [sys.executable, str(BUILD_WORKER_PATH), "worker", str(job), str(fd), "30"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        pass_fds=(fd,),
    )
    process.communicate(timeout=60)
    assert process.returncode == 0
    assert json.loads((job / "status.json").read_text())["exit_code"] == 0


def test_worker_failure_keeps_output_and_skips_success(tmp_path):
    root, job = prepare_worker_job(
        tmp_path / "root", "echo partial\nexit 7\n", {"source.txt": (b"source", 0o644)}
    )
    status = run_worker(root, job)
    assert status["exit_code"] == 7
    assert "partial" in (job / "output").read_text()
    assert not (root / "success").exists()


def test_worker_times_out_and_reports_it(tmp_path):
    root, job = prepare_worker_job(
        tmp_path / "root", "sleep 30\n", {"source.txt": (b"source", 0o644)}
    )
    status = run_worker(root, job, timeout=0.3)
    assert status["error"] == "远程构建超时，已终止"
    assert not (root / "success").exists()


def test_worker_cancellation_is_recorded(tmp_path):
    root, job = prepare_worker_job(
        tmp_path / "root", "sleep 30\n", {"source.txt": (b"source", 0o644)}
    )
    (job / "cancel").touch()
    status = run_worker(root, job)
    assert status.get("cancelled") is True
    assert "ended" in status
    assert not (root / "success").exists()


def test_worker_records_synchronize_errors(tmp_path):
    root, job = prepare_worker_job(
        tmp_path / "root", "echo never\n", {"source.txt": (b"tampered", 0o644)}
    )
    # Corrupt the incoming file so the checksum check fails before the build.
    (job / "incoming/0").write_text("tampered and changed")
    status = run_worker(root, job)
    assert "同步期间文件发生变化" in status["error"]
    assert "phase" in status


def test_worker_cleans_temporary_protocol_files(tmp_path):
    root, job = prepare_worker_job(
        tmp_path / "root", "echo ok\n", {"source.txt": (b"source", 0o644)}
    )
    (job / "blob").write_text("stale")
    (job / "link").symlink_to("stale")
    run_worker(root, job)
    for name in ("script", "blob", "link", "next.gz", "incoming"):
        assert not (job / name).exists()


def test_build_workspace_layout_matches_the_controller_protocol(tmp_path):
    root = make_workspace(tmp_path / "root")
    assert root.parent == tmp_path
    job = job_for(root)
    # worker() resolves the workspace as job.parent.parent.
    assert job.parent.parent == root
