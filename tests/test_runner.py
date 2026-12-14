import ast
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import pytest
from conftest import assert_no_removed_outputs, source_archive

from autobench import remote_runner as rr
from autobench.adapters import get_adapter
from autobench.build_deploy import SoftwareList
from autobench.config import inspect_archive
from autobench.performance.actions import Actions


def manifest_for(config, tmp_path, job_id="a" * 32, build_id=None, *, warmup=None, init=None):
    benchmark = config.benchmarks[0]
    directory = tmp_path / "remote" / "jobs" / job_id
    manifest = {
        "schema_version": 2,
        "job_id": job_id,
        "build_id": build_id or job_id,
        "settle_seconds": config.policy.settle_seconds,
        "boot_id": rr.boot_id(),
        "source_path": str(benchmark.source_archive),
        "source_sha256": benchmark.source_sha256,
        "system_env": config.machines[0].systems[0].env,
        "benchmark_env": benchmark.env,
        "execution": get_adapter("unixbench").execution(benchmark),
    }
    if warmup is not None:
        manifest["warmup"] = warmup
    if init is not None:
        manifest["init_command"] = init
    payload = {"job_id": job_id, "job_dir": str(directory), "manifest": manifest}
    rr.stage(payload)
    return directory, manifest, payload


def launch(directory, **kwargs):
    return subprocess.Popen(
        [sys.executable, rr.__file__, "worker", str(directory / "manifest.json")],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        **kwargs,
    )


def test_remote_runner_is_python38_compatible():
    ast.parse(Path(rr.__file__).read_text(), feature_version=(3, 8))


@pytest.mark.parametrize(
    "args,tests",
    [
        ([], []),
        (["-c", "1", "-i", "3"], ["execl"]),
        (["-c", "1", "-i", "3"], ["execl", "shell"]),
        (["-c", "1", "pipe"], []),
        (["-c", "1", "pipe"], ["execl", "shell"]),
    ],
)
def test_worker_receives_selected_tests(config, tmp_path, args, tests):
    benchmark = config.benchmarks[0]
    source_archive(
        benchmark.source_archive,
        run="""import json, os, pathlib, sys
out = pathlib.Path(os.environ["UB_RESULTDIR"])
(out / "argv.json").write_text(json.dumps(sys.argv[1:]))
""",
    )
    benchmark.source_sha256 = None
    benchmark.args = args
    benchmark.tests = tests
    inspect_archive(benchmark)
    adapter = get_adapter("unixbench")
    assert adapter.execution(benchmark)["run_argv"] == ["./Run", *args, *tests]
    assert adapter.metadata(benchmark)["tests"] == tests
    directory, _, _ = manifest_for(config, tmp_path)
    process = launch(directory)
    stdout, stderr = process.communicate(timeout=30)
    assert process.returncode == 0, (stdout, stderr)
    observed = json.loads((directory / "artifacts/results/argv.json").read_text())
    assert observed == [*args, *tests]


def test_probe_reads_only_boot_state_from_files(monkeypatch):
    def read_boot(path):
        assert path == Path("/proc/sys/kernel/random/boot_id")
        return "boot-1\n"

    monkeypatch.setattr(Path, "read_text", read_boot)
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001", "entries": {}})
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: "systemd 250\n")
    probe = rr.probe({})
    assert probe["boot_id"] == "boot-1"
    assert probe["efi"]["current"] == "0001"
    assert probe["systemd_available"] is True


def test_worker_actual_environment_and_artifact_hashes(config, tmp_path, monkeypatch):
    # Record the environment at each executable's entry before make modifies it.
    tool_dir = tmp_path / "toolchain"
    tool_dir.mkdir()
    for name in ("make", "gcc"):
        executable = shutil.which(name)
        assert executable is not None
        wrapper = tool_dir / name
        wrapper.write_text(
            f"#!{sys.executable}\n"
            "import json, os, pathlib, sys\n"
            'phase = "version" if sys.argv[1:] == ["--version"] else "build"\n'
            f"output = pathlib.Path({str(tool_dir)!r}) / ({name!r} + '-' + phase + '.json')\n"
            "output.write_text(json.dumps(dict(os.environ)))\n"
            f"os.execv({executable!r}, [sys.argv[0], *sys.argv[1:]])\n"
        )
        wrapper.chmod(0o755)
    config.machines[0].systems[0].env.update(
        {
            "PATH": str(tool_dir) + os.pathsep + os.environ["PATH"],
            "EMPTY": "",
            "LITERAL": "$(echo hi) $PATH `id`\n雪",
            "UB_TMPDIR": str(tmp_path / "custom tmp"),
        }
    )
    directory, _, _ = manifest_for(config, tmp_path)
    monkeypatch.setenv("BASE_ONLY", "base-value")
    monkeypatch.setenv("SHARED", "base")
    monkeypatch.setenv("SYSTEM_ONLY", "base")
    for name in ("UB_BINDIR", "UB_RESULTDIR", "MAKE"):
        monkeypatch.delenv(name, raising=False)
    process = launch(directory)
    stdout, stderr = process.communicate(timeout=30)
    assert process.returncode == 0, (stdout, stderr)
    artifacts = directory / "artifacts"
    common = rr.build_path(directory, rr.read_json(directory / "manifest.json")) / "artifacts"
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
    for overrides in (config.machines[0].systems[0].env, config.benchmarks[0].env):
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
def test_worker_failures_still_seal_logs(config, tmp_path, mode):
    benchmark = config.benchmarks[0]
    if mode == "build":
        source_archive(benchmark.source_archive, make="all:\n\t@echo broken >&2\n\t@exit 7\n")
    elif mode == "run":
        source_archive(benchmark.source_archive, run="import sys\nprint('failed')\nsys.exit(9)\n")
    elif mode == "timeout":
        source_archive(benchmark.source_archive, run="import time\ntime.sleep(60)\n")
        benchmark.timeout = 0.05
    if mode != "checksum":
        benchmark.source_sha256 = None
        inspect_archive(benchmark)
    directory, _, _ = manifest_for(config, tmp_path)
    if mode == "checksum":
        benchmark.source_archive.write_bytes(b"corrupt")
    process = launch(directory)
    _, stderr = process.communicate(timeout=30)
    assert process.returncode == 1, stderr
    assert_no_removed_outputs(tmp_path / "remote")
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


def test_worker_cancel_kills_descendants(config, tmp_path):
    benchmark = config.benchmarks[0]
    source_archive(
        benchmark.source_archive,
        run="""import os, pathlib, subprocess, time
out = pathlib.Path(os.environ["UB_RESULTDIR"])
child = subprocess.Popen(["sleep", "60"])
(out / "child.pid").write_text(str(child.pid))
time.sleep(60)
""",
    )
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    directory, _, _ = manifest_for(config, tmp_path)
    process = launch(directory)
    pid_file = directory / "artifacts/results/child.pid"
    try:
        deadline = time.monotonic() + 15
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert pid_file.exists()
        process.send_signal(signal.SIGTERM)
        process.communicate(timeout=15)
        assert rr.read_json(directory / "state.json")["status"] == "cancelled"
        child = Path("/proc") / pid_file.read_text() / "stat"
        assert not child.exists() or child.read_text().split()[2] == "Z"
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate()


def test_start_response_uncertainty_never_replays(config, tmp_path, monkeypatch):
    directory, _, payload = manifest_for(config, tmp_path)
    calls = []

    def command(argv, **kwargs):
        assert (directory / "submitted.json").exists()
        calls.append(argv)
        raise subprocess.TimeoutExpired(argv, 30)

    monkeypatch.setattr(rr, "command", command)
    monkeypatch.setattr(
        rr, "service", lambda d: {"LoadState": "not-found", "ActiveState": "inactive"}
    )
    assert rr.start(payload)["uncertain"]
    assert rr.start(payload)["existing"]
    assert rr.status(payload)["phase"] == "uncertain"
    assert len(calls) == 1


def test_remote_reboot_seals_interruption(config, tmp_path, monkeypatch):
    directory, _, payload = manifest_for(config, tmp_path)
    monkeypatch.setattr(rr, "boot_id", lambda: "new-boot")
    monkeypatch.setattr(
        rr, "service", lambda d: {"LoadState": "not-found", "ActiveState": "inactive"}
    )
    status = rr.status(payload)
    assert status["state"]["status"] == "interrupted"
    assert (directory / "artifacts.json").exists()
    assert_no_removed_outputs(directory.parent.parent)


def test_remote_reservation_released_only_after_ack(config, tmp_path, monkeypatch):
    directory, _, payload = manifest_for(config, tmp_path)
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(
        rr, "service", lambda d: {"LoadState": "not-found", "ActiveState": "inactive"}
    )
    rr.start(payload)
    root = directory.parent.parent
    assert (root / "reservation.json").exists()
    with pytest.raises(RuntimeError, match="unsealed"):
        rr.acknowledge(payload)
    rr.finalize(directory, {"status": "failed"})
    rr.acknowledge(payload)
    assert not (root / "reservation.json").exists()


def test_efi_parse_and_switch_guards(tmp_path, monkeypatch):
    monkeypatch.setattr(
        rr,
        "command",
        lambda *a, **kw: (
            "BootCurrent: 0001\nBootNext: 0002\nBoot0001* Linux One\nBoot0002* Linux Two\n"
        ),
    )
    parsed = rr.efi()
    assert parsed["current"] == "0001" and parsed["next"] == "0002"
    assert parsed["entries"]["0002"]["active"]
    payload = {
        "root": str(tmp_path / "remote"),
        "previous_boot_id": rr.boot_id(),
        "boot_entry": "0002",
        "token": "a" * 32,
    }
    with pytest.raises(RuntimeError, match="BootNext"):
        rr.switch(payload)
    commands = []
    sequence = [dict(parsed, next=None), dict(parsed, next="0002")]
    monkeypatch.setattr(rr, "efi", lambda: sequence.pop(0))
    monkeypatch.setattr(rr, "command", lambda argv, **kw: commands.append(argv) or "")
    assert rr.switch(payload)["reboot_requested"]
    assert commands == [["efibootmgr", "-n", "0002"], ["systemctl", "reboot", "--no-block"]]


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


def test_grub_tool_finds_admin_commands_with_unprivileged_login_path(monkeypatch):
    monkeypatch.setenv("PATH", "/usr/bin")

    def which(name, *, path):
        return "/usr/sbin/grub2-probe" if name == "grub2-probe" and "/usr/sbin" in path else None

    monkeypatch.setattr(shutil, "which", which)
    assert rr.grub_tool("probe") == "/usr/sbin/grub2-probe"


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


@pytest.mark.parametrize(
    "default, expected",
    [
        ("${saved_entry}", "new"),
        ("1>0", "advanced>old"),
        ("other", "advanced>old"),
    ],
)
def test_grub_traditional_discovery_selects_default_for_current_linux(grub_host, default, expected):
    state, _ = grub_host
    state["config"] = state["config"].replace("${saved_entry}", default)
    if default != "${saved_entry}":
        state["default_kernel"] = "/boot/vmlinuz-old" if default == "1>0" else "/boot/vmlinuz-other"
        state["default_index"] = "1" if default == "1>0" else "2"
    state["env"] += "next_entry=other\n"
    menu, _, _ = rr.grub_boot_menu("0001")
    assert menu["one_shot"] and menu["default_entry"] == expected
    assert menu["next_entry"] == "other"
    assert menu["identity"] == ["fs-uuid", "/grub2/grubenv"]
    assert [entry["id"] for entry in menu["entries"]] == ["new", "advanced>old", "other", "setup"]
    assert rr.resolve_grub_entry(menu["entries"], "Older versions>0")["matches_boot"]
    assert not rr.resolve_grub_entry(menu["entries"], "new")["matches_boot"]
    assert not rr.resolve_grub_entry(menu["entries"], "setup")["selectable"]


async def test_performance_kernel_candidates_from_grub_menu(config, grub_host, monkeypatch):
    class Remote:
        async def probe(self, *, grub, grub_boot_entry):
            assert grub and grub_boot_entry == "0001"
            menu, _, _ = rr.grub_boot_menu(grub_boot_entry)
            return {"efi": {"current": "0001"}, "grub": menu}

    monkeypatch.setattr("autobench.scheduler.RemoteClient", lambda *args: Remote())
    actions = Actions(config.policy.state_dir, config, SoftwareList(software=[]), set())
    assert await actions.kernels("host1/os1") == [
        {"id": "new", "kernel": "/vmlinuz-new", "current": False},
        {"id": "advanced>old", "kernel": "/vmlinuz-old", "current": True},
    ]


def test_grub_bls_entries_match_kernel_with_extra_boot_arguments(grub_host):
    state, files = grub_host
    state.update(
        config=GRUB_HEADER.replace("${saved_entry}", "0") + "blscfg\n",
        grubby=(
            'index=0\nid="linux-10.1"\nkernel="/boot/vmlinuz-10.1"\ntitle="Linux 10.1"\n'
            'index=1\nid="linux-9.1"\nkernel="/boot/vmlinuz-9.1"\ntitle="Linux 9.1"\n'
        ),
        default_kernel="/boot/vmlinuz-10.1",
        default_index="0",
        env="kernelopts=root=UUID=current ro quiet\n",
        cmdline="driver_sync_probe=sd,nvme BOOT_IMAGE=(hd0,gpt2)/vmlinuz-9.1 root=UUID=current ro quiet",
    )
    for release in ("10.1", "9.1"):
        files[f"/boot/loader/entries/linux-{release}.conf"] = (
            f"title Linux {release}\nlinux /vmlinuz-{release}\n"
            f"initrd /initramfs-{release}.img\noptions $kernelopts $tuned_params\n"
        )
    menu, _, _ = rr.grub_boot_menu("0001")
    assert menu["one_shot"] and menu["default_entry"] == "linux-10.1"
    assert [entry["id"] for entry in menu["entries"] if entry["matches_boot"]] == ["linux-9.1"]


@pytest.mark.parametrize(
    "initrd",
    [
        "initrd /early.img /initramfs-9.1.img {variable}\n",
        "initrd /early.img\ninitrd /initramfs-9.1.img {variable}\n",
    ],
)
@pytest.mark.parametrize(
    "tuned_initrd, variable",
    [("", "$tuned_initrd"), ("/tuned.img", "${tuned_initrd}"), ("", "$unknown")],
)
def test_grub_bls_disk_boot_discovery_with_initrd_arguments(
    grub_host, monkeypatch, initrd, tuned_initrd, variable
):
    state, files = grub_host
    state.update(
        config=GRUB_HEADER.replace("${saved_entry}", "0") + "blscfg\n",
        grubby='index=0\nid="linux-9.1"\nkernel="/boot/vmlinuz-9.1"\ntitle="Linux 9.1"\n',
        default_kernel="/boot/vmlinuz-9.1",
        default_index="0",
        env=f"kernelopts=root=UUID=current ro quiet\ntuned_initrd={tuned_initrd}\n",
        cmdline="BOOT_IMAGE=(hd1,gpt2)/vmlinuz-9.1 root=UUID=current ro quiet",
    )
    files["/boot/loader/entries/linux-9.1.conf"] = (
        "title Linux 9.1\nlinux /vmlinuz-9.1\noptions $kernelopts\n"
        + initrd.format(variable=variable)
    )
    firmware = {
        "current": "0004",
        "entries": {number: {"active": True} for number in ("0002", "0004")},
    }
    menu = rr.current_grub_menu(firmware)
    if variable == "$unknown":
        assert not menu["entries"][0]["selectable"]
        assert menu["default_entry"] is None
        return
    assert menu["boot_entry"] == "0004"
    assert menu["one_shot"] and menu["default_entry"] == "linux-9.1"
    (entry,) = menu["entries"]
    assert entry["selectable"] and entry["same_os"] and entry["matches_boot"]
    expected_initrd = ["/early.img", "/initramfs-9.1.img"]
    if tuned_initrd:
        expected_initrd.append(tuned_initrd)
    assert entry["signature"] == rr.grub_digest(
        ["/vmlinuz-9.1", ["root=UUID=current", "ro", "quiet"], expected_initrd, []]
    )


def test_grub_config_follows_only_matching_esp_stub(monkeypatch):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001"})
    efi = "Boot0001* ubuntu HD(1,GPT,6ca3fd03-abd1-4197-97b5-088612d62512,0x800,0x80000)"
    efi += r"/File(\EFI\ubuntu\shimx64.efi)"
    stub = (
        "search.fs_uuid 96e80efb-8b2b-415d-a20f-9aee60c71cef root hd0,gpt2\n"
        "set prefix=($root)'/boot/grub'\nconfigfile $prefix/grub.cfg\n"
    )
    results = {
        ("efibootmgr", "-v"): efi,
        ("lsblk", "--json", "--list", "--output", "PARTUUID,MAJ:MIN"): json.dumps(
            {
                "blockdevices": [
                    {"partuuid": "6ca3fd03-abd1-4197-97b5-088612d62512", "maj:min": "8:1"}
                ],
            }
        ),
        ("findmnt", "--json", "--list", "--output", "TARGET,FSROOT,MAJ:MIN"): json.dumps(
            {
                "filesystems": [{"target": "/mnt/esp", "fsroot": "/", "maj:min": "8:1"}],
            }
        ),
        (
            "grub-probe",
            "--target=fs_uuid",
            "/boot/grub/grub.cfg",
        ): "96e80efb-8b2b-415d-a20f-9aee60c71cef",
        ("findmnt", "-nro", "TARGET,FSROOT", "--target", "/boot/grub/grub.cfg"): "/ /",
    }
    monkeypatch.setattr(rr, "grub_tool", lambda name: "grub-" + name)
    monkeypatch.setattr(rr, "command", lambda argv, **kwargs: results[tuple(argv)])
    files = {Path("/mnt/esp/EFI/ubuntu/grub.cfg"): stub, Path("/boot/grub/grub.cfg"): GRUB_MENU}
    monkeypatch.setattr(rr, "boot_file", files.__getitem__)
    assert rr.grub_config("0001") == (Path("/boot/grub/grub.cfg"), GRUB_MENU)
    with pytest.raises(RuntimeError, match="enter Boot0002"):
        rr.grub_config("0002")
    results["findmnt", "--json", "--list", "--output", "TARGET,FSROOT,MAJ:MIN"] = json.dumps(
        {
            "filesystems": [{"target": "/boot/efi", "fsroot": "/", "maj:min": "8:4"}],
        }
    )
    with pytest.raises(rr.GrubEspNotMounted, match="Boot0001"):
        rr.grub_config("0001")


def test_grub_discovery_does_not_inspect_other_uefi_entries(monkeypatch):
    firmware = {
        "current": "0002",
        "entries": {entry: {"active": True} for entry in ("0002", "0004", "0005")},
    }
    calls = []

    def menu(number):
        calls.append(number)
        raise RuntimeError("missing GRUB loader")

    monkeypatch.setattr(rr, "grub_boot_menu", menu)
    with pytest.raises(RuntimeError, match="missing GRUB loader"):
        rr.current_grub_menu(firmware)
    assert calls == ["0002"]


@pytest.mark.parametrize("ambiguous", [False, True])
def test_fallback_loader_resolves_only_its_own_esp(monkeypatch, ambiguous):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "000E"})
    loader = "Boot000E* Linux HD(13,GPT,abcd-1234,0x800,0x1000)"
    loader += r"/File(\EFI\BOOT\BOOTX64.EFI)"
    candidates = ["/esp/EFI/scaleos/grub.cfg", "/esp/EFI/BOOT/grub.cfg"]

    def command(argv, **kwargs):
        if argv == ["efibootmgr", "-v"]:
            return loader
        if argv[0] == "find":
            assert argv[1] == "/esp/EFI"
            return "\n".join(candidates)
        assert argv[:3] == ["realpath", "-e", "--"]
        return argv[-1]

    def config(path):
        assert str(path) in candidates
        target = "/boot/grub2/grub.cfg"
        if ambiguous and path.parent.name == "BOOT":
            target = "/esp/EFI/BOOT/grub.cfg"
        return Path(target), GRUB_HEADER + GRUB_MENU

    monkeypatch.setattr(rr, "command", command)
    monkeypatch.setattr(rr, "grub_esp_mount", lambda partition, number: Path("/esp"))
    monkeypatch.setattr(rr, "grub_config_from_stub", config)
    if ambiguous:
        with pytest.raises(RuntimeError, match="unique GRUB menu"):
            rr.grub_config("000E")
    else:
        assert rr.grub_config("000E")[0] == Path("/boot/grub2/grub.cfg")
    with pytest.raises(RuntimeError, match="enter Boot000A"):
        rr.grub_config("000A")


def test_explicit_grub_probe_never_reads_noncurrent_menu(monkeypatch):
    monkeypatch.setattr(
        rr, "efi", lambda: {"current": "0004", "entries": {"000E": {"active": True}}}
    )
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: "systemd 255")

    def menu(*args, **kwargs):
        pytest.fail("GRUB must not be inspected before entering the requested UEFI")

    monkeypatch.setattr(rr, "grub_boot_menu", menu)
    result = rr.probe({"grub": True, "grub_boot_entry": "000E"})
    assert result["grub_error_code"] == "uefi_not_current"
    assert "grub" not in result


@pytest.mark.parametrize(
    "output, message",
    [
        ("", "did not return"),
        ("index=0\nnon linux entry\n", "did not return"),
        ("index=0\nkernel=/boot/vmlinuz\n", "incomplete"),
        ("index=no\n", "invalid grubby index"),
        ("index=0\nkernel=/boot/vmlinuz\ntitle=Linux\nindex=0\n", "duplicate grubby index"),
        ("index=0\nkernel=/a\nkernel=/b\n", "duplicate grubby field"),
    ],
)
def test_grubby_rejects_incomplete_or_ambiguous_inventory(output, message):
    with pytest.raises(RuntimeError, match=message):
        rr.parse_grubby_info(output)


def test_grubby_accepts_legacy_and_bls_output_without_executing_values():
    records = rr.parse_grubby_info(
        'index=0\nkernel=/boot/vmlinuz-old\nargs="ro quiet"\n'
        "root=/dev/mapper/test-root\ntitle=Linux with spaces\n"
        "index=1\nnon linux entry\n"
        'index=2\nid="linux-new"\nkernel="/boot/vmlinuz-new"\n'
        'title="Linux $(do-not-execute)"\nargs=""\n'
    )
    assert len(records) == 2
    assert records[0]["root"] == "/dev/mapper/test-root"
    assert records[0]["title"] == "Linux with spaces"
    assert records[1]["title"] == "Linux $(do-not-execute)"
    assert records[1]["args"] == ""


def test_grubby_default_readback_must_agree(grub_host):
    state, _ = grub_host
    state["default_index"] = "1"
    with pytest.raises(RuntimeError, match="default kernel and index"):
        rr.grub_boot_menu("0001")


def test_grubby_kernel_inventory_is_required_for_selection(grub_host):
    state, _ = grub_host
    state["grubby"] = state["grubby"].replace("/boot/vmlinuz-old", "/boot/vmlinuz-unexpected")
    menu, _, _ = rr.grub_boot_menu("0001")
    assert not rr.resolve_grub_entry(menu["entries"], "advanced>old")["selectable"]
    assert rr.resolve_grub_entry(menu["entries"], "new")["selectable"]


@pytest.mark.parametrize(
    "failure", [None, "pending", "efi", "grub", "grub_readback", "reboot", "reboot_timeout"]
)
def test_grub_one_time_switch_and_rollback(tmp_path, monkeypatch, failure):
    current = {"current": "0001", "next": None, "entries": {"0001": {"active": True}}}
    env = {"saved_entry": "permanent"}
    target = {"id": "advanced>old", "signature": "expected", "identity": ["fs", "grubenv"]}
    menu = {
        "identity": target["identity"],
        "one_shot": True,
        "entries": [
            {
                **target,
                "selectors": [["advanced", "Advanced", "1"], ["old", "Old Linux", "0"]],
                "selectable": True,
            }
        ],
        "next_entry": "another" if failure == "pending" else None,
        "prev_saved_entry": None,
    }
    calls = []

    def command(argv, privileged=False):
        assert privileged
        calls.append(argv)
        if argv[:2] == ["efibootmgr", "-n"]:
            current["next"] = argv[2]
            if failure == "efi":
                raise RuntimeError("firmware failed to set BootNext")
        elif argv == ["efibootmgr", "-N"]:
            current["next"] = None
        elif argv[2:3] == ["set"]:
            assert current["next"] == "0001"
            if failure != "grub_readback":
                env["next_entry"] = argv[3].split("=", 1)[1]
            if failure == "grub":
                raise RuntimeError("GRUB write failed after updating the environment")
        elif argv[2:3] == ["unset"]:
            del env["next_entry"]
        elif argv[0] == "systemctl" and failure == "reboot":
            raise RuntimeError("systemd refused the request")
        elif argv[0] == "systemctl" and failure == "reboot_timeout":
            raise subprocess.TimeoutExpired(argv, 15)
        return ""

    monkeypatch.setattr(rr, "efi", lambda: current.copy())
    monkeypatch.setattr(rr, "grub_boot_menu", lambda *args: (menu, "grub-editenv", "/boot/grubenv"))
    monkeypatch.setattr(rr, "grub_env", lambda *args: env.copy())
    monkeypatch.setattr(rr, "command", command)
    payload = {
        "root": str(tmp_path),
        "previous_boot_id": rr.boot_id(),
        "boot_entry": "0001",
        "token": "a" * 32,
        "grub": target,
    }
    if failure and failure != "reboot_timeout":
        with pytest.raises(RuntimeError):
            rr.switch(payload)
        assert env == {"saved_entry": "permanent"} and current["next"] is None
        if failure == "pending":
            assert not calls
        if failure in ("efi", "grub", "grub_readback"):
            assert not any(argv[0] == "systemctl" for argv in calls)
    else:
        assert rr.switch(payload)["reboot_requested"]
        assert env == {"saved_entry": "permanent", "next_entry": "advanced>old"}
        assert calls == [
            ["efibootmgr", "-n", "0001"],
            ["grub-editenv", "/boot/grubenv", "set", "next_entry=advanced>old"],
            ["systemctl", "reboot", "--no-block"],
        ]


@pytest.mark.parametrize("failure", ["efi", "readback", "reboot", "timeout"])
def test_efi_only_switch_rolls_back_or_reconciles(tmp_path, monkeypatch, failure):
    firmware = {"current": "0004", "next": None, "entries": {"000E": {"active": True}}}
    calls = []

    def command(argv, **kwargs):
        calls.append(argv)
        if argv[:2] == ["efibootmgr", "-n"]:
            firmware["next"] = None if failure == "readback" else "000E"
            if failure == "efi":
                raise RuntimeError("UEFI write failed after setting BootNext")
        elif argv == ["efibootmgr", "-N"]:
            firmware["next"] = None
        elif argv[0] == "systemctl":
            if failure == "timeout":
                raise subprocess.TimeoutExpired(argv, 15)
            raise RuntimeError("reboot refused")
        return ""

    monkeypatch.setattr(rr, "efi", lambda: firmware.copy())
    monkeypatch.setattr(rr, "command", command)
    payload = {
        "root": str(tmp_path),
        "previous_boot_id": rr.boot_id(),
        "boot_entry": "000E",
        "token": "a" * 32 + "-efi",
    }
    if failure == "timeout":
        assert rr.switch(payload)["reboot_requested"]
        assert firmware["next"] == "000E"
    else:
        with pytest.raises(RuntimeError):
            rr.switch(payload)
        assert firmware["next"] is None
        if failure != "reboot":
            assert not any(argv[0] == "systemctl" for argv in calls)
    marker = rr.read_json(tmp_path / "switches" / (payload["token"] + ".json"))
    assert marker["phase"] == ("reboot_requested" if failure == "timeout" else "rolled_back")


def test_grub_switch_refuses_noncurrent_uefi_before_any_write(tmp_path, monkeypatch):
    monkeypatch.setattr(
        rr, "efi", lambda: {"current": "0004", "entries": {"000E": {"active": True}}}
    )

    def forbidden(*args, **kwargs):
        pytest.fail("must not inspect or modify a noncurrent GRUB")

    monkeypatch.setattr(rr, "command", forbidden)
    monkeypatch.setattr(rr, "grub_boot_menu", forbidden)
    with pytest.raises(RuntimeError, match="enter target UEFI"):
        rr.switch(
            {
                "root": str(tmp_path),
                "previous_boot_id": rr.boot_id(),
                "boot_entry": "000E",
                "token": "a" * 32,
                "grub": {"id": "kernel"},
            }
        )


def test_grub_rollback_failure_preserves_diagnostic_marker(tmp_path, monkeypatch):
    firmware = {"current": "000E", "next": None, "entries": {"000E": {"active": True}}}
    env = {"saved_entry": "permanent"}
    target = {"id": "kernel", "signature": "signature", "identity": ["fs", "grubenv"]}
    menu = {
        "one_shot": True,
        "identity": target["identity"],
        "entries": [{**target, "selectable": True, "selectors": [["kernel"]]}],
        "next_entry": None,
        "prev_saved_entry": None,
    }

    def command(argv, **kwargs):
        if argv[:2] == ["efibootmgr", "-n"]:
            firmware["next"] = "000E"
        elif argv == ["efibootmgr", "-N"]:
            firmware["next"] = None
        elif argv[2:3] == ["set"]:
            env["next_entry"] = "kernel"
        elif argv[2:3] == ["unset"]:
            raise RuntimeError("cannot clear GRUB selection")
        elif argv[0] == "systemctl":
            raise RuntimeError("reboot refused")
        return ""

    monkeypatch.setattr(rr, "efi", lambda: firmware.copy())
    monkeypatch.setattr(rr, "grub_boot_menu", lambda *args: (menu, "grub-editenv", "/boot/grubenv"))
    monkeypatch.setattr(rr, "grub_env", lambda *args: env.copy())
    monkeypatch.setattr(rr, "command", command)
    token = "a" * 32
    with pytest.raises(RuntimeError, match="Boot rollback failed.*cannot clear GRUB"):
        rr.switch(
            {
                "root": str(tmp_path),
                "previous_boot_id": rr.boot_id(),
                "boot_entry": "000E",
                "token": token,
                "grub": target,
            }
        )
    assert firmware["next"] is None
    assert env == {"saved_entry": "permanent", "next_entry": "kernel"}
    marker = rr.read_json(tmp_path / "switches" / (token + ".json"))
    assert marker["phase"] == "rollback_failed"
    assert marker["rollback_errors"] == ["cannot clear GRUB selection"]


def completed_worker(directory, expected=0, **kwargs):
    process = launch(directory, **kwargs)
    stdout, stderr = process.communicate(timeout=30)
    assert process.returncode == expected, (stdout, stderr, rr.read_json(directory / "state.json"))
    assert_no_removed_outputs(directory.parent.parent)
    return rr.read_json(directory / "state.json")


def test_multiline_initialization_precedes_build_and_warmup(config, tmp_path):
    benchmark = config.benchmarks[0]
    source_archive(benchmark.source_archive, make='all:\n\t@test -f "$$HOME/initialized"\n')
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    script = """value="初始化 $SHARED"
if [ "$SYSTEM_ONLY" = yes ]; then
  echo "$value" >> initialized
fi
"""
    directory, _, _ = manifest_for(config, tmp_path, warmup=True, init=script)
    state = completed_worker(directory, env={**os.environ, "HOME": str(tmp_path)})
    assert (tmp_path / "initialized").read_text() == "初始化 system\n"
    assert state["commands"]["initialize"]["exit_code"] == 0
    assert "初始化" not in str(state)


@pytest.mark.parametrize("command", ["false", "false | true", "sleep 10"])
def test_init_failure_stops_before_build(config, tmp_path, command):
    if command == "sleep 10":
        config.benchmarks[0].build_timeout = 0.1
    script = f"echo private-output >&2\n{command}\ntouch unexpected"
    directory, manifest, _ = manifest_for(config, tmp_path, warmup=True, init=script)
    state = completed_worker(directory, expected=1, env={**os.environ, "HOME": str(tmp_path)})
    assert state["status"] == "failed"
    assert "系统初始化失败" in state["reason"]
    assert "private-output" not in str(state)
    assert not (tmp_path / "unexpected").exists()
    assert not (rr.build_path(directory, manifest) / "source").exists()
    assert (rr.build_path(directory, manifest) / "artifacts.json").exists()
    assert "warmup" not in state


@pytest.mark.parametrize("warmup", [True, False, None])
def test_warmup_once_before_three_formal_rounds_with_isolated_results(config, tmp_path, warmup):
    benchmark = config.benchmarks[0]
    calls = tmp_path / "invocations.jsonl"
    benchmark.env["CALLS"] = str(calls)
    benchmark.args = ["-c", "1"]
    benchmark.tests = ["execl", "shell"]
    config.policy.settle_seconds = 0.04
    source_archive(
        benchmark.source_archive,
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
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    directories = []
    for index, char in enumerate("abc"):
        directory, manifest, _ = manifest_for(
            config,
            tmp_path,
            job_id=char * 32,
            build_id="a" * 32,
            warmup=warmup if index == 0 else False,
        )
        directories.append(directory)
        state = completed_worker(directory)
        if index == 0 and warmup:
            record = state["warmup"]
            assert record["status"] == "succeeded"
            assert datetime.fromisoformat(record["started"]).timestamp() >= record["ready_at"]
            assert (
                datetime.fromisoformat(record["wait_finished"])
                - datetime.fromisoformat(record["wait_started"])
            ).total_seconds() >= 0.04
            assert datetime.fromisoformat(state["wait_started"]) >= datetime.fromisoformat(
                record["finished"]
            )
        else:
            assert "warmup" not in state
        assert (
            datetime.fromisoformat(state["wait_finished"])
            - datetime.fromisoformat(state["wait_started"])
        ).total_seconds() >= 0.04
        assert (
            datetime.fromisoformat(state["commands"]["run"]["started"]).timestamp()
            >= state["ready_at"]
        )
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
    assert not list((tmp_path / "remote").rglob("warmup.txt"))
    build = rr.build_path(directories[0], manifest)
    assert (build / "source/UnixBench/build-count").read_text() == "built\n"


@pytest.mark.parametrize("mode", ["exit", "timeout"])
def test_failed_warmup_does_not_start_or_archive_formal_test(config, tmp_path, mode):
    benchmark = config.benchmarks[0]
    benchmark.timeout = 0.2
    source_archive(
        benchmark.source_archive,
        run="""import os, pathlib, sys, time
assert pathlib.Path.cwd().parent.name == "warmup"
pathlib.Path(os.environ["UB_RESULTDIR"], "score.txt").write_text("discard me")
print("discard stdout", flush=True)
print("discard stderr", file=sys.stderr, flush=True)
"""
        + ("sys.exit(7)\n" if mode == "exit" else "time.sleep(60)\n"),
    )
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    directory, _, _ = manifest_for(config, tmp_path, warmup=True)
    state = completed_worker(directory, expected=1)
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


def test_cancel_during_warmup_kills_descendants_and_removes_results(config, tmp_path):
    benchmark = config.benchmarks[0]
    pid_file = tmp_path / "child.pid"
    benchmark.env["CHILD_PID"] = str(pid_file)
    source_archive(
        benchmark.source_archive,
        run="""import os, pathlib, subprocess, time
assert pathlib.Path.cwd().parent.name == "warmup"
child = subprocess.Popen(["sleep", "60"])
pathlib.Path(os.environ["UB_RESULTDIR"], "score.txt").write_text("discard me")
pathlib.Path(os.environ["CHILD_PID"]).write_text(str(child.pid))
time.sleep(60)
""",
    )
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    directory, _, _ = manifest_for(config, tmp_path, warmup=True)
    process = launch(directory)
    try:
        deadline = time.monotonic() + 15
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert pid_file.exists()
        assert rr.read_json(directory / "state.json")["status"] == "warming_up"
        process.send_signal(signal.SIGTERM)
        process.communicate(timeout=15)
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


def test_reboot_during_warmup_cleans_up_without_replaying(config, tmp_path, monkeypatch):
    directory, _, payload = manifest_for(config, tmp_path, warmup=True)
    results = directory / "warmup/artifacts/results"
    results.mkdir(parents=True)
    (results / "score.txt").write_text("discard me")
    rr.atomic_json(
        directory / "state.json",
        {
            "status": "warming_up",
            "warmup": {"status": "warming_up"},
        },
    )
    monkeypatch.setattr(rr, "boot_id", lambda: "new-boot")
    monkeypatch.setattr(
        rr, "service", lambda d: {"LoadState": "not-found", "ActiveState": "inactive"}
    )
    result = rr.status(payload)
    assert result["state"]["status"] == "interrupted"
    assert result["state"]["warmup"]["status"] == "interrupted"
    assert not (directory / "warmup").exists()
    assert result["inventory"]["files"] == []
    assert rr.start(payload)["existing"] is True


def test_three_rounds_build_once_and_record_complete_environment(config, tmp_path):
    benchmark = config.benchmarks[0]
    source_archive(
        benchmark.source_archive,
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
(out / "binary.json").write_text(json.dumps({"path": str(binary), "sha256": hashlib.sha256(binary.read_bytes()).hexdigest()}))
""",
    )
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    config.policy.settle_seconds = 0.08
    group = tmp_path / "remote with spaces"
    observations = []
    common_inventory = None
    for index, char in enumerate("abc"):
        directory, manifest, _ = manifest_for(config, group, job_id=char * 32, build_id="a" * 32)
        env = dict(os.environ)
        env.update({"ROUND_CHANGE": str(index), "ROUND_EMPTY": ""})
        env.update({"INVOCATION_ID": char * 32, "JOURNAL_STREAM": f"round-{index}"})
        if index == 0:
            env["FIRST_ONLY"] = "removed later"
        else:
            env["LATER_ONLY"] = "added later"
        state = completed_worker(directory, env=env)
        build = rr.build_path(directory, manifest)
        common = build / "artifacts"
        inventory = rr.read_json(build / "artifacts.json")
        if common_inventory is None:
            common_inventory = inventory
            assert rr.read_json(common / "build-environment.json") == {
                **env,
                **config.machines[0].systems[0].env,
                **benchmark.env,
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
        assert datetime.fromisoformat(build_record["finished"]) <= datetime.fromisoformat(
            state["wait_started"]
        )
        assert (
            datetime.fromisoformat(state["commands"]["run"]["started"]).timestamp()
            >= state["ready_at"]
        )
        assert (
            datetime.fromisoformat(state["wait_finished"]).timestamp()
            - datetime.fromisoformat(state["wait_started"]).timestamp()
            >= 0.08
        )
        artifacts = directory / "artifacts"
        assert datetime.fromisoformat(
            state["commands"]["run"]["started"]
        ) >= datetime.fromisoformat(state["wait_finished"])
        archived = rr.read_json(artifacts / "run-environment.json")
        actual = rr.read_json(artifacts / "results/observed.json")
        assert archived == actual
        assert actual["ROUND_EMPTY"] == ""
        assert actual["ROUND_CHANGE"] == str(index)
        assert actual["UB_RESULTDIR"] == str(artifacts / "results")
        assert actual["UB_TMPDIR"] == str(directory / "work/tmp")
        assert actual["INVOCATION_ID"] == char * 32
        assert actual["JOURNAL_STREAM"] == f"round-{index}"
        if index:
            assert "FIRST_ONLY" not in actual and actual["LATER_ONLY"] == "added later"
        observations.append(rr.read_json(artifacts / "results/binary.json"))
        assert set(path.name for path in artifacts.iterdir()) == {
            "run-environment.json",
            "results",
            "run.stdout",
            "run.stderr",
        }
        assert "build" not in state["commands"]
    assert observations == [observations[0]] * 3


@pytest.mark.parametrize("damage", ["change", "remove", "add", "directory", "boot"])
def test_damaged_build_fails_without_rebuilding(config, tmp_path, damage):
    first, manifest, _ = manifest_for(config, tmp_path)
    completed_worker(first)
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
        shutil.rmtree(program.parent)
    else:
        # A fresh worker is on the real boot, but the persisted build is from another boot.
        ready = rr.read_json(build / "ready.json")
        ready["identity"]["boot_id"] = "previous-boot"
        rr.atomic_json(build / "ready.json", ready)
    second, _, _ = manifest_for(config, tmp_path, job_id="b" * 32, build_id="a" * 32)
    state = completed_worker(second, expected=1)
    assert "disabled" in state["reason"] or "missing" in state["reason"]
    assert "run" not in state["commands"]
    assert (build / "artifacts.json").read_bytes() == sealed
    assert not (second / "source").exists()


def test_binary_mutation_during_run_is_a_failure(config, tmp_path):
    benchmark = config.benchmarks[0]
    source_archive(
        benchmark.source_archive,
        run="""import os, pathlib
(pathlib.Path(os.environ["UB_BINDIR"]) / "probe").write_text("mutated")
""",
    )
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    directory, _, _ = manifest_for(config, tmp_path)
    state = completed_worker(directory, expected=1)
    assert state["commands"]["run"]["exit_code"] == 0
    assert "binaries changed" in state["reason"]


@pytest.mark.parametrize("phase", ["building", "stabilizing"])
def test_cancel_during_build_or_wait_never_rebuilds(config, tmp_path, phase):
    benchmark = config.benchmarks[0]
    if phase == "building":
        source_archive(benchmark.source_archive, make="all:\n\t@sleep 60\n")
        benchmark.source_sha256 = None
        inspect_archive(benchmark)
    else:
        config.policy.settle_seconds = 60
    directory, manifest, _ = manifest_for(config, tmp_path)
    process = launch(directory)
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            state = rr.read_json(directory / "state.json", {})
            if state.get("status") == phase:
                break
            time.sleep(0.01)
        assert state.get("status") == phase
        process.send_signal(signal.SIGTERM)
        stdout, stderr = process.communicate(timeout=15)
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
        second, _, _ = manifest_for(config, tmp_path, job_id="b" * 32, build_id="a" * 32)
        assert "rebuild is disabled" in completed_worker(second, expected=1)["reason"]
    else:
        assert (build / "ready.json").exists()
        assert (directory / "artifacts/run-environment.json").is_file()
    assert (build / "artifacts.json").read_bytes() == sealed
    assert (directory / "artifacts.json").exists()


def test_failed_build_is_sealed_and_not_retried(config, tmp_path):
    benchmark = config.benchmarks[0]
    source_archive(benchmark.source_archive, make="all:\n\t@echo tried >> attempts\n\t@exit 1\n")
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    first, manifest, _ = manifest_for(config, tmp_path)
    completed_worker(first, expected=1)
    build = rr.build_path(first, manifest)
    sealed = (build / "artifacts.json").read_bytes()
    second, _, _ = manifest_for(config, tmp_path, job_id="b" * 32, build_id="a" * 32)
    assert "rebuild is disabled" in completed_worker(second, expected=1)["reason"]
    assert (build / "source/UnixBench/attempts").read_text() == "tried\n"
    assert (build / "artifacts.json").read_bytes() == sealed
    assert rr.read_json(build / "artifacts/build.json")["status"] == "failed"


def test_separate_build_groups_build_independently(config, tmp_path):
    directories = []
    for char in "ab":
        directory, manifest, _ = manifest_for(config, tmp_path, job_id=char * 32)
        completed_worker(directory)
        build = rr.build_path(directory, manifest)
        assert rr.read_json(build / "artifacts/build.json")["status"] == "succeeded"
        directories.append(build)
    assert directories[0] != directories[1]
    assert all((build / "source/UnixBench/pgms/probe").is_file() for build in directories)


def test_killed_build_is_sealed_by_status_without_restart(config, tmp_path, monkeypatch):
    benchmark = config.benchmarks[0]
    source_archive(benchmark.source_archive, make="all:\n\t@echo partial-build\n\t@sleep 60\n")
    benchmark.source_sha256 = None
    inspect_archive(benchmark)
    directory, manifest, payload = manifest_for(config, tmp_path)
    build = rr.build_path(directory, manifest)
    process = launch(directory)
    child_groups = []
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            # Wait until make is actually running; its process group models systemd's cgroup.
            children_path = Path(f"/proc/{process.pid}/task/{process.pid}/children")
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
        process.communicate(timeout=15)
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
    second, _, _ = manifest_for(config, tmp_path, job_id="b" * 32, build_id="a" * 32)
    assert "rebuild is disabled" in completed_worker(second, expected=1)["reason"]
    assert (build / "artifacts.json").read_bytes() == sealed


def test_completed_build_cannot_be_reused_after_boot_change(config, tmp_path, monkeypatch):
    first, manifest, _ = manifest_for(config, tmp_path)
    completed_worker(first)
    build = rr.build_path(first, manifest)
    monkeypatch.setattr(rr, "boot_id", lambda: "another-boot")
    with pytest.raises(RuntimeError, match="boot ID changed"):
        rr.verify_build(build)


def test_runtime_make_rejects_build_targets(config, tmp_path):
    first, manifest, _ = manifest_for(config, tmp_path)
    completed_worker(first)
    build = rr.build_path(first, manifest)
    for target in ("clean", "programs", "-B"):
        result = subprocess.run(
            [sys.executable, str(build / "runner.py"), "check-build", str(build), target],
            capture_output=True,
        )
        assert result.returncode != 0
        assert b"building during a benchmark is disabled" in result.stderr
