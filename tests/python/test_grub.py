"""GRUB menu discovery: traditional grub.cfg, BLS fragments and grubby inventory.

Everything runs against the fake host built by the ``grub_host`` fixture, so no
root, real UEFI or real GRUB installation is needed.
"""

import json
from pathlib import Path

import pytest
from conftest import GRUB_HEADER, GRUB_MENU, rr


@pytest.mark.parametrize(
    "default, expected",
    [
        ("${saved_entry}", "new"),
        ("1>0", "advanced>old"),
        ("other", "advanced>old"),
    ],
)
def test_grub_traditional_discovery_selects_default_for_current_linux(
    grub_host, default, expected
):
    state, _ = grub_host
    state["config"] = state["config"].replace("${saved_entry}", default)
    if default != "${saved_entry}":
        state["default_kernel"] = (
            "/boot/vmlinuz-old" if default == "1>0" else "/boot/vmlinuz-other"
        )
        state["default_index"] = "1" if default == "1>0" else "2"
    state["env"] += "next_entry=other\n"
    menu, _, _ = rr.grub_boot_menu("0001")
    assert menu["one_shot"] and menu["default_entry"] == expected
    assert menu["next_entry"] == "other"
    assert menu["identity"] == ["fs-uuid", "/grub2/grubenv"]
    assert [entry["id"] for entry in menu["entries"]] == [
        "new",
        "advanced>old",
        "other",
        "setup",
    ]
    assert rr.resolve_grub_entry(menu["entries"], "Older versions>0")["matches_boot"]
    assert not rr.resolve_grub_entry(menu["entries"], "new")["matches_boot"]
    assert not rr.resolve_grub_entry(menu["entries"], "setup")["selectable"]


def test_kernel_candidates_equivalent_to_action_inspection(grub_host):
    """The retired Actions.kernels filtered probe output; keep that contract.

    Instead of instantiating the deleted controller classes, call the remote
    script exactly as the controller did (probe with grub) and apply the same
    filter: selectable and same_os entries, exposed as id/kernel/current.
    """
    state, _ = grub_host
    menu, _, _ = rr.grub_boot_menu("0001")
    probe_reply = {"efi": {"current": "0001"}, "grub": menu}
    assert probe_reply["efi"]["current"] == "0001"
    candidates = [
        dict(id=entry["id"], kernel=entry["kernel"], current=entry["matches_boot"])
        for entry in probe_reply["grub"]["entries"]
        if entry.get("selectable") and entry.get("same_os")
    ]
    assert candidates == [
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
        cmdline=(
            "driver_sync_probe=sd,nvme BOOT_IMAGE=(hd0,gpt2)/vmlinuz-9.1 "
            "root=UUID=current ro quiet"
        ),
    )
    for release in ("10.1", "9.1"):
        files["/boot/loader/entries/linux-%s.conf" % release] = (
            "title Linux %s\nlinux /vmlinuz-%s\n"
            "initrd /initramfs-%s.img\noptions $kernelopts $tuned_params\n"
            % (release, release, release)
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
        env=(
            "kernelopts=root=UUID=current ro quiet\n"
            "tuned_initrd=%s\n" % tuned_initrd
        ),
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
    efi += r"/File(EFI/ubuntu/shimx64.efi)"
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
    files = {
        Path("/mnt/esp/EFI/ubuntu/grub.cfg"): stub,
        Path("/boot/grub/grub.cfg"): GRUB_MENU,
    }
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


def test_grub_esp_mount_requires_unique_partition():
    def command(argv, **kwargs):
        if argv[0] == "lsblk":
            return json.dumps(
                {
                    "blockdevices": [
                        {"partuuid": "aaaa", "maj:min": "8:1"},
                        {"partuuid": "aaaa", "maj:min": "8:2"},
                    ]
                }
            )
        raise AssertionError(argv)

    rr.command, original = command, rr.command
    try:
        with pytest.raises(RuntimeError, match="cannot identify a unique EFI system partition"):
            rr.grub_esp_mount("aaaa", "0001")
    finally:
        rr.command = original


def test_grub_esp_mount_prefers_boot_efi_over_other_mounts(monkeypatch):
    def command(argv, **kwargs):
        if argv[0] == "lsblk":
            return json.dumps({"blockdevices": [{"partuuid": "aaaa", "maj:min": "8:1"}]})
        if argv[0] == "findmnt":
            return json.dumps(
                {
                    "filesystems": [
                        {"target": "/mnt/esp", "fsroot": "/", "maj:min": "8:1"},
                        {"target": "/boot/efi", "fsroot": "/", "maj:min": "8:1"},
                        {"target": "/", "fsroot": "/", "maj:min": "8:1"},
                    ]
                }
            )
        raise AssertionError(argv)

    monkeypatch.setattr(rr, "command", command)
    assert rr.grub_esp_mount("AAAA", "0001") == Path("/boot/efi")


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


def test_current_grub_menu_uses_the_firmware_current_entry_only(monkeypatch):
    seen = []

    def menu(number, loaders=None):
        seen.append(number)
        return {"boot_entry": number}, "tool", Path("/boot/grubenv")

    monkeypatch.setattr(rr, "grub_boot_menu", menu)
    assert rr.current_grub_menu({"current": "0007"}) == {"boot_entry": "0007"}
    assert seen == ["0007"]


@pytest.mark.parametrize("ambiguous", [False, True])
def test_fallback_loader_resolves_only_its_own_esp(monkeypatch, ambiguous):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "000E"})
    loader = "Boot000E* Linux HD(13,GPT,abcd-1234,0x800,0x1000)"
    loader += r"/File(EFI/BOOT/BOOTX64.EFI)"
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


def test_grub_requires_a_menu_for_the_current_boot_entry(monkeypatch):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001"})
    monkeypatch.setattr(rr, "grub_loaders", lambda: {})
    with pytest.raises(RuntimeError, match="cannot locate the GRUB loader"):
        rr.grub_config("0001")


def test_grub_config_rejects_unsupported_forwarding_stub(monkeypatch):
    monkeypatch.setattr(rr, "efi", lambda: {"current": "0001"})
    monkeypatch.setattr(rr, "grub_loaders", lambda: {"0001": ("aaaa", Path("EFI/ubuntu/grubx64.efi"))})
    monkeypatch.setattr(rr, "grub_esp_mount", lambda partition, entry: Path("/boot/efi"))
    monkeypatch.setattr(rr, "boot_file", lambda path: "echo unsupported\n")
    monkeypatch.setattr(rr, "command", lambda *a, **kw: "")
    monkeypatch.setattr(rr, "grub_tool", lambda name: "grub-" + name)
    with pytest.raises(RuntimeError, match="unsupported GRUB forwarding configuration"):
        rr.grub_config("0001")


def test_resolve_grub_entry_requires_a_unique_match():
    entries = [
        {"id": "a>b", "selectors": [("a", "A", "0"), ("b", "B", "1")]},
        {"id": "a>c", "selectors": [("a", "A", "0"), ("c", "C", "2")]},
    ]
    assert rr.resolve_grub_entry(entries, "a>b")["id"] == "a>b"
    assert rr.resolve_grub_entry(entries, "A>B")["id"] == "a>b"
    assert rr.resolve_grub_entry(entries, "B") is None
    assert rr.resolve_grub_entry(entries, "A") is None
    assert rr.resolve_grub_entry(entries, "") is None
    assert rr.resolve_grub_entry(entries, "missing") is None


def test_grub_words_rejects_unresolved_variables():
    variables = {"kernelopts": "root=UUID=current ro quiet", "tuned_params": ""}
    assert rr.grub_words(["/vmlinuz", "$kernelopts", "${tuned_params}"], variables) == [
        "/vmlinuz",
        "root=UUID=current",
        "ro",
        "quiet",
    ]
    with pytest.raises(ValueError, match="unresolved GRUB variable"):
        rr.grub_words(["$unknown"], variables)
    with pytest.raises(ValueError, match="unresolved GRUB variable"):
        rr.grub_words(["`id`"], variables)


def test_kernel_argument_groups_separates_roots():
    roots, remaining = rr.kernel_argument_groups(
        ["root=UUID=x", "rootflags=noatime", "BOOT_IMAGE=/vmlinuz", "initrd=/x", "ro"]
    )
    assert roots == ["root=UUID=x", "rootflags=noatime"]
    assert remaining == ["ro"]
