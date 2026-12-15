"""EFI variable parsing and the reboot-switch guard rails.

``switch`` is the only remote operation that changes firmware state, so the
tests pin down: BootNext/BootCurrent parsing, refusal to touch a non-current
UEFI entry, readback verification, rollback, and the diagnostic marker that
survives a failed rollback.
"""

import subprocess

import pytest
from conftest import rr


def switch_payload(tmp_path, **kwargs):
    payload = {
        "root": str(tmp_path),
        "previous_boot_id": "boot",
        "boot_entry": "0001",
        "token": "a" * 32,
    }
    payload.update(kwargs)
    return payload


def test_efi_parses_boot_current_next_and_entries(monkeypatch):
    output = (
        "BootCurrent: 0001\n"
        "BootNext: 0002\n"
        "BootOrder: 0001,0002\n"
        "\n"
        "Boot0001* Linux One\n"
        "Boot0002* Linux Two\n"
        "Boot0003  Retired Linux\n"
    )
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: output)
    parsed = rr.efi()
    assert parsed["current"] == "0001"
    assert parsed["next"] == "0002"
    assert parsed["entries"]["0001"] == {"active": True, "label": "Linux One"}
    assert parsed["entries"]["0003"] == {"active": False, "label": "Retired Linux"}
    assert "0002" in parsed["entries"]


def test_efi_tolerates_output_without_boot_next(monkeypatch):
    monkeypatch.setattr(rr, "command", lambda *args, **kwargs: "BootCurrent: 0004\nBoot0004* Linux\n")
    parsed = rr.efi()
    assert parsed["current"] == "0004"
    assert "next" not in parsed
    assert set(parsed["entries"]) == {"0004"}


def test_switch_parses_lowercase_ids_as_uppercase_entries(monkeypatch):
    monkeypatch.setattr(
        rr,
        "command",
        lambda *args, **kwargs: "BootCurrent: 0001\nBootNext: 0002\nBoot0001* a\nBoot0002* b\n",
    )
    parsed = rr.efi()
    assert parsed["current"] == "0001"
    assert parsed["next"] == "0002"
    assert parsed["entries"]["0002"]["active"] is True


def test_efi_parse_and_switch_guards(tmp_path, monkeypatch):
    parsed = None

    def command(argv, *args, **kwargs):
        return "BootCurrent: 0001\nBootNext: 0002\nBoot0001* Linux One\nBoot0002* Linux Two\n"

    monkeypatch.setattr(rr, "command", command)
    parsed = rr.efi()
    assert parsed["current"] == "0001" and parsed["next"] == "0002"
    assert parsed["entries"]["0002"]["active"]

    payload = switch_payload(tmp_path, boot_entry="0002", previous_boot_id=rr.boot_id())
    # An existing BootNext blocks a new reboot request before touching firmware.
    monkeypatch.setattr(rr, "boot_id", lambda: payload["previous_boot_id"])
    with pytest.raises(RuntimeError, match="BootNext"):
        rr.switch(payload)

    commands = []
    sequence = [dict(parsed, next=None), dict(parsed, next="0002")]
    monkeypatch.setattr(rr, "efi", lambda: sequence.pop(0))
    monkeypatch.setattr(rr, "command", lambda argv, **kw: commands.append(argv) or "")
    assert rr.switch(payload)["reboot_requested"]
    assert commands == [["efibootmgr", "-n", "0002"], ["systemctl", "reboot", "--no-block"]]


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

    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    monkeypatch.setattr(rr, "efi", lambda: current.copy())
    monkeypatch.setattr(
        rr, "grub_boot_menu", lambda *args: (menu, "grub-editenv", "/boot/grubenv")
    )
    monkeypatch.setattr(rr, "grub_env", lambda *args: env.copy())
    monkeypatch.setattr(rr, "command", command)
    payload = switch_payload(tmp_path, boot_entry="0001", previous_boot_id="boot", grub=target)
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

    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    monkeypatch.setattr(rr, "efi", lambda: firmware.copy())
    monkeypatch.setattr(rr, "command", command)
    payload = switch_payload(
        tmp_path, boot_entry="000E", previous_boot_id="boot", token="a" * 32 + "-efi"
    )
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
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    with pytest.raises(RuntimeError, match="enter target UEFI"):
        rr.switch(switch_payload(tmp_path, boot_entry="000E", previous_boot_id="boot", grub={"id": "kernel"}))


def test_switch_refuses_inactive_or_missing_target_entry(tmp_path, monkeypatch):
    monkeypatch.setattr(
        rr,
        "efi",
        lambda: {
            "current": "0001",
            "entries": {"0001": {"active": True}, "0002": {"active": False}},
        },
    )
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    with pytest.raises(RuntimeError, match="missing or inactive"):
        rr.switch(switch_payload(tmp_path, boot_entry="0002", previous_boot_id="boot"))
    with pytest.raises(RuntimeError, match="missing or inactive"):
        rr.switch(switch_payload(tmp_path, boot_entry="0009", previous_boot_id="boot"))


@pytest.mark.parametrize("entry", ["0x01", "1", "00011", "abcd"])
def test_switch_rejects_malformed_boot_entry(tmp_path, monkeypatch, entry):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001", "entries": {}})
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    with pytest.raises((RuntimeError, ValueError), match="invalid boot entry"):
        rr.switch(switch_payload(tmp_path, boot_entry=entry, previous_boot_id="boot"))


def test_switch_refuses_when_reservation_is_uncollected(tmp_path, monkeypatch):
    root = tmp_path
    root.mkdir(parents=True, exist_ok=True)
    (root / "reservation.json").write_text('{"job_id":"%s"}' % ("a" * 32))
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001", "entries": {}})
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    with pytest.raises(RuntimeError, match="uncollected job"):
        rr.switch(switch_payload(tmp_path, boot_entry="0001", previous_boot_id="boot"))


def test_switch_refuses_after_boot_change(tmp_path, monkeypatch):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001", "entries": {"0001": {"active": True}}})
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "boot_id", lambda: "new-boot")
    with pytest.raises(RuntimeError, match="boot ID changed"):
        rr.switch(switch_payload(tmp_path, boot_entry="0001", previous_boot_id="old-boot"))


def test_switch_never_resubmits_a_recorded_intent(tmp_path, monkeypatch):
    marker = tmp_path / "switches" / ("a" * 32 + ".json")
    marker.parent.mkdir(parents=True)
    marker.write_text('{"target":"0001","phase":"reboot_requested"}')
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001", "entries": {"0001": {"active": True}}})
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    with pytest.raises(RuntimeError, match="already submitted"):
        rr.switch(switch_payload(tmp_path, boot_entry="0001", previous_boot_id="boot"))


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

    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    monkeypatch.setattr(rr, "efi", lambda: firmware.copy())
    monkeypatch.setattr(
        rr, "grub_boot_menu", lambda *args: (menu, "grub-editenv", "/boot/grubenv")
    )
    monkeypatch.setattr(rr, "grub_env", lambda *args: env.copy())
    monkeypatch.setattr(rr, "command", command)
    token = "a" * 32
    with pytest.raises(RuntimeError, match="Boot rollback failed.*cannot clear GRUB"):
        rr.switch(
            switch_payload(tmp_path, boot_entry="000E", previous_boot_id="boot", token=token, grub=target)
        )
    assert firmware["next"] is None
    assert env == {"saved_entry": "permanent", "next_entry": "kernel"}
    marker = rr.read_json(tmp_path / "switches" / (token + ".json"))
    assert marker["phase"] == "rollback_failed"
    assert marker["rollback_errors"] == ["cannot clear GRUB selection"]
    assert marker["error"]


def test_switch_marker_is_written_before_firmware_changes(tmp_path, monkeypatch):
    seen = {}

    firmware = {"current": "0001", "next": None, "entries": {"0001": {"active": True}}}

    def command(argv, **kwargs):
        if argv[:2] == ["efibootmgr", "-n"]:
            marker = tmp_path / "switches" / ("a" * 32 + ".json")
            seen["marker"] = rr.read_json(marker)
            firmware["next"] = argv[2]
        return ""

    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    monkeypatch.setattr(rr, "efi", lambda: firmware.copy())
    monkeypatch.setattr(rr, "command", command)
    assert rr.switch(switch_payload(tmp_path, boot_entry="0001", previous_boot_id="boot"))
    assert seen["marker"]["phase"] == "setting_efi"
    assert seen["marker"]["target"] == "0001"


def test_switch_refuses_grub_target_without_one_shot_support(tmp_path, monkeypatch):
    target = {"id": "kernel", "signature": "signature", "identity": ["fs", "grubenv"]}
    menu = {
        "one_shot": False,
        "identity": target["identity"],
        "entries": [{**target, "selectable": True, "selectors": [["kernel"]]}],
        "next_entry": None,
        "prev_saved_entry": None,
    }
    firmware = {"current": "0001", "next": None, "entries": {"0001": {"active": True}}}
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    monkeypatch.setattr(rr, "efi", lambda: firmware.copy())
    monkeypatch.setattr(
        rr, "grub_boot_menu", lambda *args: (menu, "grub-editenv", "/boot/grubenv")
    )
    monkeypatch.setattr(rr, "grub_env", lambda *args: {"saved_entry": "x"})
    commands = []
    monkeypatch.setattr(rr, "command", lambda argv, **kw: commands.append(argv) or "")
    with pytest.raises(RuntimeError, match="GRUB menu or target changed"):
        rr.switch(switch_payload(tmp_path, boot_entry="0001", previous_boot_id="boot", grub=target))
    assert commands == []


def test_switch_follows_grub_saved_entry_guard(tmp_path, monkeypatch):
    target = {"id": "kernel", "signature": "signature", "identity": ["fs", "grubenv"]}
    menu = {
        "one_shot": True,
        "identity": target["identity"],
        "entries": [{**target, "selectable": True, "selectors": [["kernel"]]}],
        "next_entry": "pending",
        "prev_saved_entry": None,
    }
    firmware = {"current": "0001", "next": None, "entries": {"0001": {"active": True}}}
    monkeypatch.setattr(rr, "boot_id", lambda: "boot")
    monkeypatch.setattr(rr, "efi", lambda: firmware.copy())
    monkeypatch.setattr(
        rr, "grub_boot_menu", lambda *args: (menu, "grub-editenv", "/boot/grubenv")
    )
    commands = []
    monkeypatch.setattr(rr, "command", lambda argv, **kw: commands.append(argv) or "")
    with pytest.raises(RuntimeError, match="existing GRUB boot selection"):
        rr.switch(switch_payload(tmp_path, boot_entry="0001", previous_boot_id="boot", grub=target))
    assert commands == []


def test_grub_tool_finds_admin_commands_with_unprivileged_login_path(monkeypatch):
    monkeypatch.setenv("PATH", "/usr/bin")

    def which(name, *, path):
        return "/usr/sbin/grub2-probe" if name == "grub2-probe" and "/usr/sbin" in path else None

    monkeypatch.setattr(rr.shutil, "which", which)
    assert rr.grub_tool("probe") == "/usr/sbin/grub2-probe"


def test_grub_tool_reports_missing_utility(monkeypatch):
    monkeypatch.setattr(rr.shutil, "which", lambda name, path=None: None)
    with pytest.raises(RuntimeError, match="missing GRUB utility"):
        rr.grub_tool("probe")


def test_managed_prefixes_privileged_commands_for_non_root(monkeypatch):
    monkeypatch.setattr(rr.os, "geteuid", lambda: 1000)
    assert rr.managed(["efibootmgr"]) == ["sudo", "-n", "efibootmgr"]
    monkeypatch.setattr(rr.os, "geteuid", lambda: 0)
    assert rr.managed(["efibootmgr"]) == ["efibootmgr"]
