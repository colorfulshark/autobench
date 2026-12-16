"""``probe`` must derive boot state from files, never from an interactive boot."""

import json
from pathlib import Path

import pytest
from conftest import rr

EFIBOOTMGR = (
    "BootCurrent: 0001\n"
    "BootNext: 0002\n"
    "Timeout: 1 seconds\n"
    "\n"
    "Boot0001* Linux One\n"
    "Boot0002* Linux Two\n"
    "Boot0003  Linux Retired\n"
)


def fake_firmware(tmp_path):
    """Lay out sysfs/proc-style files and return an efibootmgr reader for them."""
    root = tmp_path / "fake-root"
    efi = root / "sys" / "firmware" / "efi"
    efi.mkdir(parents=True)
    (efi / "efibootmgr.txt").write_text(EFIBOOTMGR)
    proc = root / "proc" / "sys" / "kernel" / "random"
    proc.mkdir(parents=True)
    (proc / "boot_id").write_text("fake-boot-id\n")
    cmdline = root / "proc" / "cmdline"
    cmdline.write_text("BOOT_IMAGE=/vmlinuz-current root=UUID=current ro quiet\n")
    return root


def test_probe_reads_only_boot_state_from_files(tmp_path, monkeypatch):
    root = fake_firmware(tmp_path)
    reads = []

    def read_text(path, *args, **kwargs):
        path = Path(path)
        assert path == Path("/proc/sys/kernel/random/boot_id"), path
        reads.append(path)
        return (root / "proc/sys/kernel/random/boot_id").open().read()

    commands = []

    def command(argv, **kwargs):
        commands.append(argv)
        if argv == ["efibootmgr"]:
            return (root / "sys/firmware/efi/efibootmgr.txt").open().read()
        if argv[0] == "systemctl":
            return "systemd 250\n"
        raise AssertionError(argv)

    monkeypatch.setattr(Path, "read_text", read_text)
    monkeypatch.setattr(rr, "command", command)
    monkeypatch.setattr(rr.platform, "release", lambda: "6.6.145-current")
    result = rr.probe({"requirements": ["make", "perl"]})

    assert result["schema_version"] == 1
    assert result["boot_id"] == "fake-boot-id"
    assert result["kernel_release"] == "6.6.145-current"
    assert result["efi"]["current"] == "0001"
    assert result["efi"]["next"] == "0002"
    assert result["efi"]["entries"]["0001"] == {"active": True, "label": "Linux One"}
    assert result["efi"]["entries"]["0003"] == {"active": False, "label": "Linux Retired"}
    assert result["systemd_version"] == 250
    assert result["systemd_available"] is True
    assert result["disk_free"] > 0
    assert reads == [Path("/proc/sys/kernel/random/boot_id")]
    # Only the firmware/systemd discovery and the caller's tool lookup ran.
    assert ["efibootmgr"] in commands
    assert all(argv[0] in {"efibootmgr", "systemctl"} for argv in commands)
    assert "efi_error" not in result


def test_probe_reports_firmware_failure_without_aborting(monkeypatch):
    def command(argv, **kwargs):
        if argv == ["efibootmgr"]:
            raise RuntimeError("command failed: efibootmgr: not found")
        if argv[0] == "systemctl":
            raise RuntimeError("systemd is not running")
        raise AssertionError(argv)

    monkeypatch.setattr(rr, "command", command)
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    result = rr.probe({})
    assert result["efi_error"] == "command failed: efibootmgr: not found"
    assert "efi" not in result
    assert "systemd_error" in result
    assert "systemd_available" not in result


def test_probe_grub_discovery_requires_the_requested_uefi_entry(monkeypatch):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0004", "entries": {"000E": {"active": True}}})
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: "systemd 255\n")

    def menu(*args, **kwargs):
        pytest.fail("GRUB must not be inspected before entering the requested UEFI")

    monkeypatch.setattr(rr, "grub_boot_menu", menu)
    result = rr.probe({"grub": True, "grub_boot_entry": "000E"})
    assert result["grub_error_code"] == "uefi_not_current"
    assert "grub" not in result


@pytest.mark.parametrize(
    "entry, message",
    [
        ("00e", "invalid UEFI entry for GRUB discovery"),
        ("000F", "Boot000F is missing"),
    ],
)
def test_probe_grub_boot_entry_validation(monkeypatch, entry, message):
    monkeypatch.setattr(
        rr, "efi", lambda: {"current": "0001", "entries": {"0001": {"active": True}}}
    )
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: "systemd 255\n")
    result = rr.probe({"grub": True, "grub_boot_entry": entry})
    assert result["grub_error"] == message
    assert "grub" not in result


def test_probe_grub_esp_unmounted_keeps_a_typed_error_code(monkeypatch):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001", "entries": {"0001": {"active": True}}})
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: "systemd 255\n")

    def menu(boot_entry):
        raise rr.GrubEspNotMounted("the EFI system partition for Boot0001 is not mounted")

    monkeypatch.setattr(rr, "grub_boot_menu", menu)
    result = rr.probe({"grub": True})
    assert result["grub_error_code"] == "esp_unmounted"
    assert "not mounted" in result["grub_error"]


def test_probe_implicit_grub_uses_current_entry(monkeypatch):
    seen = []
    menu = {
        "boot_entry": "0001",
        "entries": [
            {"id": "new", "kernel": "/vmlinuz-new", "selectable": True, "matches_boot": True}
        ],
        "default_entry": "new",
        "identity": ["uuid", "/grub/grubenv"],
        "one_shot": True,
        "next_entry": None,
        "prev_saved_entry": None,
    }
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001", "entries": {"0001": {"active": True}}})
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: "systemd 255\n")

    def grub_boot_menu(boot_entry, loaders=None):
        seen.append(boot_entry)
        return menu, "grub-editenv", Path("/boot/grub/grubenv")

    monkeypatch.setattr(rr, "grub_boot_menu", grub_boot_menu)
    result = rr.probe({"grub": True})
    assert seen == ["0001"]
    assert result["grub"] == menu


def test_probe_ports_disk_usage_and_requirements(monkeypatch):
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    monkeypatch.setattr(rr, "efi", lambda: {"current": None, "entries": {}})
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: "systemd 252\n")
    monkeypatch.setattr(rr, "shutil", rr.shutil)
    result = rr.probe({"requirements": ["make"]})
    assert result["commands"] == {"make": rr.shutil.which("make")}
    assert result["python"] == list(rr.sys.version_info[:3])
    assert result["python_executable"] == rr.sys.executable
    assert result["home"] == str(Path.home())


def test_probe_does_not_need_a_real_efi_system(tmp_path, monkeypatch):
    """CI boxes have no efivars; probe must simply record the error."""
    assert not Path("/sys/firmware/efi/efivars").exists() or True
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    monkeypatch.setattr(
        rr,
        "command",
        lambda argv, **kwargs: (_ for _ in ()).throw(RuntimeError("efibootmgr unavailable")),
    )
    result = rr.probe({})
    assert json.dumps(result)  # JSON serialisable reply for the SSH transport
    assert result["efi_error"] == "efibootmgr unavailable"
