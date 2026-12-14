"""Execution primitives for the task-scoped MCP tools."""

import hashlib
import json
import shlex
from pathlib import Path, PurePosixPath
from uuid import uuid4

from autobench import build_deploy, remote_build, remote_runner
from autobench.adapters import get_adapter
from autobench.scheduler import SystemSwitcher
from autobench.storage import machine_lock, private_dir


def method_info(method):
    execution = get_adapter(method.type).execution(method)
    return dict(
        id=method.id,
        build=shlex.join(execution["build_argv"]),
        run=shlex.join(execution["run_argv"]),
        source_sha256=method.source_sha256,
        subdir=method.source_subdir,
        warmup=method.warmup,
        repetitions=method.repetitions,
        environment=list(method.env),
    )


class Actions:
    def __init__(self, root, config, software, protected):
        self.root = private_dir(root)
        self.config = config
        self.method = config.benchmarks[0]
        self.packages = {s.name: s for s in software.software}
        self.builders = {b.name: b for b in software.builders}
        self.protected = protected
        self.systems = {f"{m.id}/{s.id}": (m, s) for m in config.machines for s in m.systems}

    def sources(self):
        sources = {}
        for name, package in self.packages.items():
            info = dict(
                source_dir=package.source_dir,
                builder=package.builder or "local",
                sync_method=package.sync_method if package.builder else None,
                target=f"{package.machine}/{package.system}",
            )
            legacy = self.root / remote_build.key(name)
            if legacy.is_dir() and not legacy.is_symlink():
                info["legacy_copy"] = str(legacy)
            sources[name] = info
        return sources

    def connections(self):
        result = {}
        for name, (machine, system) in self.systems.items():
            ssh = machine.connection(system)
            result[name] = dict(host=ssh.host, port=ssh.port, username=ssh.username)
        return result

    async def build(self, name, op, progress, resume=False):
        # Only switch_system may initiate an agent-requested reboot.
        software = self.packages[name].model_copy(update={"auto_switch": False})
        if not resume:
            # Catch a mismatch before spending time on a build. Deployment still
            # rechecks the EFI installation under the machine lock after building.
            machine, system = software.target(self.config)
            with machine_lock(self.config.policy.state_dir, machine.id):
                await build_deploy.prepare_target(
                    self.config,
                    machine,
                    system.model_copy(update={"grub_entry": None}),
                    False,
                    progress,
                )
        builder = self.builders.get(software.builder)
        remote = None
        if builder:
            remote = remote_build.RemoteBuild(
                builder,
                self.config.policy,
                self.root,
                software,
                op["id"],
                progress,
                require_clean_git=True,
            )
            if resume:
                remote.root = PurePosixPath(op["work_dir"]).parent
        await build_deploy.execute(
            self.config,
            software,
            Path(software.source_dir),
            "build_and_deploy",
            progress,
            remote,
            self.protected,
            resume,
        )

    async def kernels(self, system):
        machine, target = self.systems[system]
        with machine_lock(self.config.policy.state_dir, machine.id):
            client = SystemSwitcher(self.config).client(machine, target)
            probe = await client.probe(grub=True, grub_boot_entry=target.boot_entry)
            if probe["efi"].get("current") != target.boot_entry:
                raise ValueError("部署后未能核验目标系统")
            return [
                dict(id=e["id"], kernel=e["kernel"], current=e["matches_boot"])
                for e in probe.get("grub", {}).get("entries", [])
                if e.get("selectable") and e.get("same_os")
            ]

    async def remote(self, tool, system, args, progress):
        machine, target = self.systems[system]
        switching = tool == "switch_system"
        with machine_lock(self.config.policy.state_dir, machine.id):
            candidate = args.get("candidate_grub")
            if candidate:
                target = target.model_copy(update={"grub_entry": candidate})
                # Require a verified, selectable entry, including on a shared EFI installation.
                switcher = SystemSwitcher(self.config)
                _, probe = await switcher.find_current(machine, target)
                switcher.grub_target(machine, target, probe)
            client, probe = await build_deploy.prepare_target(
                self.config,
                machine,
                target,
                switching,
                progress,
                **({"force_reboot": True} if candidate else {}),
            )
            if switching:
                if candidate:
                    self.systems[system][1].grub_entry = candidate
                return dict(system=system, boot_id=probe["boot_id"], grub=target.grub_entry)
            root = client.root(probe)
            method = self.method
            work = PurePosixPath(root) / "performance" / self.root.name
            result = {}

            async def execute(connection):
                async def run(script, env=None, timeout=1800):
                    data = bytearray()

                    total = 0
                    limit = 8 * 1024 * 1024 if args.get("save_as") else 65536

                    def output(chunk):
                        nonlocal total
                        total += len(chunk)
                        data.extend(chunk)
                        del data[:-limit]

                    code = await client.run_deploy_command(
                        connection, script, env or {}, output, timeout
                    )
                    return dict(
                        exit_code=code,
                        output=data.decode(errors="replace"),
                        truncated=total > limit,
                    )

                if tool == "apply_configuration":
                    for key, command in [
                        ("before", args["inspect_command"]),
                        ("apply", args["command"]),
                        ("after", args.get("verify_command") or args["inspect_command"]),
                    ]:
                        result[key] = await run(command)
                        if result[key]["exit_code"]:
                            break
                    result["restore"] = args["restore"]
                elif tool in {"get_benchmark_method", "run_quick_check"}:
                    adapter = get_adapter(method.type)
                    boot = probe["boot_id"]
                    build_id = hashlib.sha256(f"{system}:{boot}".encode()).hexdigest()[:32]
                    job = work / "jobs" / build_id
                    sample = uuid4().hex
                    archive = str(job / "source.tar")
                    await client.upload(method.source_archive, archive)
                    await client.upload(Path(remote_runner.__file__), str(job / "runner.py"))
                    manifest = dict(
                        build_id=build_id,
                        boot_id=boot,
                        system_env=target.env,
                        benchmark_env=method.env,
                        source_path=archive,
                        source_sha256=method.source_sha256,
                        execution=adapter.execution(method),
                    )
                    payload = dict(
                        manifest=manifest,
                        sample=sample,
                        run=tool == "run_quick_check",
                        prefix=args.get("profile_prefix", []),
                    )
                    script = (
                        f"cd {shlex.quote(str(job))}\npython3 runner.py diagnostic <<'AB_PAYLOAD'\n"
                        + json.dumps(payload)
                        + "\nAB_PAYLOAD\n"
                    )
                    result.update(
                        await run(script, timeout=method.timeout + method.build_timeout + 30)
                    )
                    if result["exit_code"] == 0:
                        result.update(
                            method_info(method),
                            cwd=str(job / sample / "work"),
                            binary_dir=str(
                                work
                                / "builds"
                                / build_id
                                / "source"
                                / method.source_subdir
                                / "pgms"
                            ),
                            system_env=list(target.env),
                            official=False,
                        )
                else:
                    result.update(await run(args["command"]))

            await client.deploy_with_lock(root, probe["boot_id"], execute)
            return result
