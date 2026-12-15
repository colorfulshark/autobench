"""Self-contained fixtures for the remote Python executors.

The local control plane is now Node.js + TypeScript, so nothing here may import
``autobench``.  Both helper scripts are loaded straight from ``remote/`` with
importlib so the tests exercise exactly the files that get shipped to the
target and build hosts.
"""

import hashlib
import importlib.util
import io
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
REMOTE_DIR = REPO_ROOT / "remote"
REMOTE_RUNNER_PATH = REMOTE_DIR / "remote_runner.py"
BUILD_WORKER_PATH = REMOTE_DIR / "build_worker.py"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# Loaded once per session; the worker subprocesses re-execute the same file.
rr = _load("remote_runner", REMOTE_RUNNER_PATH)
bw = _load("build_worker", BUILD_WORKER_PATH)


def digest(path):
    result = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


RUN = """import json, os, pathlib, sys
out = pathlib.Path(os.environ["UB_RESULTDIR"])
(out / "observed.json").write_text(json.dumps(dict(os.environ)))
print("benchmark finished")
"""

DEFAULT_MAKE = "all:\n\t@echo build-ok\n\t@printenv BENCHMARK_ONLY || true\n"

REMOVED_OUTPUTS = {
    "archive-manifest.json",
    "binaries-manifest.json",
    "source-metadata.json",
    "system-before.json",
    "system-after.json",
    "task.json",
    "environment.json",
    "environment-overrides.json",
    "environment-delta.json",
}


def assert_no_removed_outputs(root: Path):
    assert not [path for path in Path(root).rglob("*") if path.name in REMOVED_OUTPUTS]


def source_archive(path: Path, run=RUN, make=None):
    """Build a tiny UnixBench-shaped source archive."""
    make = DEFAULT_MAKE if make is None else make
    with tarfile.open(path, "w:gz") as archive:
        for name, value, mode in (
            ("UnixBench/Run", "#!%s\n" % sys.executable + run, 0o755),
            ("UnixBench/Makefile", make, 0o644),
            ("UnixBench/pgms/probe", "#!/bin/sh\necho fixture-binary\n", 0o755),
            ("UnixBench/testdir/input", "fresh input\n", 0o644),
            (
                "UnixBench/src/probe.c",
                '#include <stdio.h>\nint main(void) { puts("built"); }\n',
                0o644,
            ),
        ):
            data = value.encode()
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = mode
            archive.addfile(member, io.BytesIO(data))
    return path


class Workspace:
    """Plain-dict manifest factory (no Pydantic) matching the remote protocol."""

    def __init__(self, tmp_path: Path):
        self.tmp_path = Path(tmp_path)
        self.root_name = "remote"
        self.source_path = self.tmp_path / "source.tar.gz"
        self.system_env = {"SHARED": "system", "SYSTEM_ONLY": "yes"}
        self.benchmark_env = {"SHARED": "benchmark", "BENCHMARK_ONLY": "yes"}
        self.args = []
        self.tests = []
        self.make_args = []
        self.build_timeout = 30
        self.run_timeout = 30
        self.settle_seconds = 0
        self.source_subdir = "UnixBench"
        self.write_source()

    # -- source archive -------------------------------------------------
    def write_source(self, run=RUN, make=None):
        source_archive(self.source_path, run=run, make=make)
        self.source_sha256 = digest(self.source_path)
        return self.source_path

    # -- manifest -------------------------------------------------------
    def execution(self):
        return {
            "build_argv": ["make", *self.make_args],
            "run_argv": ["./Run", *self.args, *self.tests],
            "source_subdir": self.source_subdir,
            "build_timeout": self.build_timeout,
            "timeout": self.run_timeout,
            "artifact_dir": "results",
            "result_env": "UB_RESULTDIR",
            "compiler_argv": ["gcc"],
        }

    def root(self, name=None):
        return self.tmp_path / (name or self.root_name)

    def manifest(
        self,
        job_id="a" * 32,
        build_id=None,
        *,
        warmup=None,
        init=None,
        root=None,
        stage=True,
    ):
        group = self.root(root)
        directory = group / "jobs" / job_id
        manifest = {
            "schema_version": 2,
            "job_id": job_id,
            "build_id": build_id or job_id,
            "settle_seconds": self.settle_seconds,
            "boot_id": rr.boot_id(),
            "source_path": str(self.source_path),
            "source_sha256": self.source_sha256,
            "system_env": dict(self.system_env),
            "benchmark_env": dict(self.benchmark_env),
            "execution": self.execution(),
        }
        if warmup is not None:
            manifest["warmup"] = warmup
        if init is not None:
            manifest["init_command"] = init
        payload = {"job_id": job_id, "job_dir": str(directory), "manifest": manifest}
        if stage:
            rr.stage(payload)
        return directory, manifest, payload

    # -- worker subprocess ---------------------------------------------
    def launch(self, directory, **kwargs):
        return subprocess.Popen(
            [sys.executable, str(REMOTE_RUNNER_PATH), "worker", str(Path(directory) / "manifest.json")],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **kwargs,
        )

    def run_worker(self, directory, expected=0, **kwargs):
        process = self.launch(directory, **kwargs)
        stdout, stderr = process.communicate(timeout=120)
        assert process.returncode == expected, (
            stdout,
            stderr,
            rr.read_json(Path(directory) / "state.json"),
        )
        assert_no_removed_outputs(Path(directory).parent.parent)
        return rr.read_json(Path(directory) / "state.json")


@pytest.fixture
def bench(tmp_path):
    return Workspace(tmp_path)


# ---------------------------------------------------------------------------
# GRUB fixture: fake host commands/files, mirroring the retired controller tests
# ---------------------------------------------------------------------------

GRUB_HEADER = """\
load_env
if [ "${next_entry}" ]; then
  set default="${next_entry}"
  set next_entry=
  save_env next_entry
else
  set default="${saved_entry}"
fi
"""

GRUB_MENU = """\
menuentry 'New Linux' $menuentry_id_option 'new' {
  linux /vmlinuz-new root=UUID=current ro quiet $vt_handoff
  initrd /initramfs-new
}
submenu 'Older versions' --id advanced {
  menuentry 'Old Linux' --id=old {
    linuxefi /vmlinuz-old root=UUID=current ro quiet
    initrdefi /initramfs-old
  }
}
menuentry 'Other Linux' --id other {
  linux /vmlinuz-other root=UUID=other ro quiet
}
menuentry 'Firmware settings' --id setup {
  fwsetup
}
"""


@pytest.fixture
def grub_host(monkeypatch):
    files = {}
    state = {
        "config": GRUB_HEADER + GRUB_MENU,
        "env": "saved_entry=new\n",
        "cmdline": "BOOT_IMAGE=/vmlinuz-old root=UUID=current ro quiet",
        "grubby": (
            "index=0\nkernel=/boot/vmlinuz-new\ntitle=New Linux\n"
            "index=1\nkernel=/boot/vmlinuz-old\ntitle=Old Linux\n"
            "index=2\nkernel=/boot/vmlinuz-other\ntitle=Other Linux\n"
            "index=3\nnon linux entry\n"
        ),
        "default_kernel": "/boot/vmlinuz-new",
        "default_index": "0",
    }

    def command(argv, privileged=False, **kwargs):
        assert privileged
        if argv[0] == "realpath":
            return argv[-1]
        if argv[0] == "grub-editenv":
            assert argv[-1] == "list"
            return state["env"]
        if argv[0] == "grubby":
            if argv[-1] == "--default-kernel":
                return state["default_kernel"]
            if argv[-1] == "--default-index":
                return state["default_index"]
            assert argv[-1] == "--info=ALL"
            return state["grubby"]
        if argv[0] == "findmnt":
            return "/boot /"
        return {
            "--target=fs": "ext2",
            "--target=fs_uuid": "fs-uuid",
            "--target=abstraction": "",
        }[argv[1]]

    def read_text(path, *args, **kwargs):
        if str(path) == "/proc/cmdline":
            return state["cmdline"]
        raise AssertionError(path)

    monkeypatch.setattr(rr, "grub_tool", lambda name: "grub-" + name)
    monkeypatch.setattr(
        rr,
        "grub_config",
        lambda number, loaders=None: (Path("/boot/grub2/grub.cfg"), state["config"]),
    )
    monkeypatch.setattr(rr, "command", command)
    monkeypatch.setattr(rr, "boot_file", lambda path: files[str(path)])
    monkeypatch.setattr(Path, "read_text", read_text)
    return state, files
