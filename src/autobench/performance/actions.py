"""Execution primitives for the task-scoped MCP tools."""

import hashlib
import json
import shlex
from pathlib import Path, PurePosixPath
from uuid import uuid4

from autobench import build_deploy, remote_build, remote_runner
from autobench.adapters import get_adapter
from autobench.performance.experiment import run_experiment
from autobench.performance.store import sensitive_env
from autobench.scheduler import SystemSwitcher
from autobench.storage import machine_lock, private_dir

SYSTEM_OPERATIONS = {
    "ssh_exec",
    "prepare_benchmark",
    "run_quick_check",
    "run_configuration_experiment",
    "apply_configuration",
}


def public_env(env):
    return {k: v for k, v in env.items() if not sensitive_env(k, v)}


def method_info(method):
    execution = get_adapter(method.type).execution(method)
    return dict(
        id=method.id,
        type=method.type,
        build=shlex.join(execution["build_argv"]),
        run=shlex.join(execution["run_argv"]),
        source_sha256=method.source_sha256,
        subdir=method.source_subdir,
        warmup=method.warmup,
        repetitions=method.repetitions,
        environment=list(public_env(method.env)),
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

    def benchmark_method(self, system):
        """Describe the frozen test without probing a host or opening the archive."""
        _, target = self.systems[system]
        method = self.method

        return dict(
            **method_info(method),
            system=system,
            source_archive=str(method.source_archive),
            build_timeout=method.build_timeout,
            timeout=method.timeout,
            settle_seconds=self.config.policy.settle_seconds,
            system_env=public_env(target.env),
            benchmark_env=public_env(method.env),
            env_order="测试环境变量覆盖同名系统变量。仅列出非敏感配置，运行目录由 AutoBench 设置。",
            results=dict(
                round_dir=str(
                    self.config.policy.output_dir
                    / "{run_id}"
                    / system
                    / method.id
                    / "round-{repetition:03d}"
                ),
                reports="优先解析 results/ 下的文本报告，无可解析结果时读取 run.stdout。",
                metrics="按并发副本数和测试项读取 UnixBench 最终表格。result 为原始结果，index 为相对基准的指数。综合分仅取自 Index Score。",
                aggregation="按正式轮次返回 samples、算术平均值 mean 和中位数 median，预热不计入。",
            ),
        )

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
        # Let the shared deployment path check and switch EFI under the
        # machine lock after a successful build. Keep the saved setting intact.
        software = self.packages[name].model_copy(update={"auto_switch": True})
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
                retry_connect=SystemSwitcher(self.config).retry,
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
            retry_connections=True,
        )

    async def kernels(self, system):
        machine, target = self.systems[system]
        with machine_lock(self.config.policy.state_dir, machine.id):
            switcher = SystemSwitcher(self.config)
            client = switcher.client(machine, target)
            probe = await switcher.retry(
                lambda: client.probe(grub=True, grub_boot_entry=target.boot_entry)
            )
            if probe["efi"].get("current") != target.boot_entry:
                raise ValueError("部署后未能核验目标系统")
            return [
                dict(id=e["id"], kernel=e["kernel"], current=e["matches_boot"])
                for e in probe.get("grub", {}).get("entries", [])
                if e.get("selectable") and e.get("same_os")
            ]

    async def remote(self, tool, system, args, progress):
        switching = tool == "switch_system"
        if not switching and tool not in SYSTEM_OPERATIONS:
            raise ValueError("此工具不执行远程操作")
        machine, target = self.systems[system]
        switcher = SystemSwitcher(self.config)
        with machine_lock(self.config.policy.state_dir, machine.id):
            candidate = args.get("candidate_grub")
            if candidate:
                target = target.model_copy(update={"grub_entry": candidate})
                # Require a verified, selectable entry, including on a shared EFI installation.
                _, probe = await switcher.retry(lambda: switcher.find_current(machine, target))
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
            progress(phase="connecting")
            root = client.root(probe)
            method = self.method
            work = PurePosixPath(root) / "performance" / self.root.name
            result = {}

            async def execute(connection):
                async def run(script, env=None, timeout=1800):
                    progress(phase="executing")
                    data = bytearray()

                    total = 0
                    limit = 8 * 1024 * 1024 if args.get("save_as") else 65536

                    def output(chunk):
                        nonlocal total
                        total += len(chunk)
                        data.extend(chunk)
                        del data[:-limit]

                    code = await client.run_deploy_command(
                        connection, script, env or {}, output, timeout, strict=tool != "ssh_exec"
                    )
                    return dict(
                        exit_code=code,
                        output=data.decode(errors="replace"),
                        truncated=total > limit,
                    )

                if tool == "run_configuration_experiment":
                    result.update(await run_experiment(args, run))
                elif tool == "apply_configuration":
                    for key, command in [
                        ("before", args["inspect_command"]),
                        ("apply", args["command"]),
                        ("after", args.get("verify_command") or args["inspect_command"]),
                    ]:
                        result[key] = await run(command)
                        if result[key]["exit_code"]:
                            break
                    result["restore"] = args["restore"]
                elif tool in {"prepare_benchmark", "run_quick_check"}:
                    adapter = get_adapter(method.type)
                    boot = probe["boot_id"]
                    build_id = hashlib.sha256(f"{system}:{boot}".encode()).hexdigest()[:32]
                    job = work / "jobs" / build_id
                    sample = uuid4().hex
                    archive = str(job / "source.tar")
                    await switcher.retry(lambda: client.upload(method.source_archive, archive))
                    await switcher.retry(
                        lambda: client.upload(Path(remote_runner.__file__), str(job / "runner.py"))
                    )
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
                        cwd = job / sample / "work"
                        execution = manifest["execution"]
                        result.update(
                            method_info(method),
                            cwd=str(cwd),
                            executable=str(cwd / execution["run_argv"][0]),
                            result_dir=str(job / sample / "artifacts" / execution["artifact_dir"]),
                            binary_dir=str(
                                work
                                / "builds"
                                / build_id
                                / "source"
                                / method.source_subdir
                                / "pgms"
                            ),
                            system_env=list(public_env(target.env)),
                            official=False,
                        )
                else:
                    result.update(await run(args["command"]))

            await build_deploy.retry_target_lock(self.config, client, probe, execute, progress)
            return result
