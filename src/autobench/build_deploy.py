from __future__ import annotations

import asyncio
import hashlib
import os
import signal
import tempfile
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import Field, field_validator, model_validator

from autobench.config import Config, Machine, Model, System
from autobench.deploy_files import DeployFile, transfer_files
from autobench.errors import (
    ChecksumError,
    ConnectionLost,
    Paused,
    RemoteError,
    TargetMismatch,
    UncertainSubmission,
)
from autobench.remote_build import COMMAND_TIMEOUT, Builder, RemoteBuild
from autobench.scheduler import SystemSwitcher
from autobench.source_sync import SyncMethod
from autobench.storage import FileLock, machine_lock

Action = Literal["build", "deploy", "build_and_deploy"]


class Software(Model):
    name: str = Field(max_length=128)
    source_dir: str = Field(max_length=4096)
    machine: str = Field(default="", max_length=64)
    system: str = Field(default="", max_length=64)
    builder: str | None = None
    sync_method: SyncMethod = "rsync"
    excludes: list[str] = Field(default_factory=list, max_length=256)
    build_command: str = Field(default="", max_length=65536, repr=False)
    deploy_files: list[DeployFile] = Field(default_factory=list, max_length=256)
    deploy_command: str = Field(default="", max_length=65536, repr=False)
    auto_switch: bool = False

    @field_validator("name", "source_dir", "build_command", "deploy_command")
    @classmethod
    def valid_text(cls, value: str, info):
        if "\0" in value:
            raise ValueError("不能包含空字符")
        if info.field_name in {"name", "source_dir"}:
            if not value.strip() or "\n" in value or "\r" in value:
                raise ValueError("请填写单行文本")
            return value.strip() if info.field_name == "name" else value
        return value.replace("\r\n", "\n")

    @model_validator(mode="after")
    def has_command(self):
        if bool(self.machine) != bool(self.system):
            raise ValueError("请同时选择目标机器和系统")
        if not (self.build_command.strip() or self.deploy_command.strip() or self.deploy_files):
            raise ValueError("请至少配置构建命令、部署文件或部署命令中的一项")
        return self

    def commands(self, action: Action) -> list[tuple[str, str]]:
        commands = []
        if action in {"build", "build_and_deploy"}:
            if not self.build_command.strip():
                raise ValueError("请先填写并保存构建命令")
            commands.append(("building", self.build_command))
        if action in {"deploy", "build_and_deploy"}:
            if not self.deploy_files and not self.deploy_command.strip():
                raise ValueError("请先配置部署文件或部署命令")
            commands.append(("deploying", self.deploy_command))
        return commands

    def target(self, config: Config) -> tuple[Machine, System]:
        for machine in config.machines:
            if machine.id == self.machine:
                for system in machine.systems:
                    if system.id == self.system:
                        return machine, system
        raise ValueError("目标系统已不在当前配置的参与测试系统中，请重新选择")


class SoftwareList(Model):
    software: Annotated[list[Software], Field(max_length=100)]
    builders: list[Builder] = Field(default_factory=list, max_length=100)

    @model_validator(mode="after")
    def references(self):
        names = {b.name for b in self.builders}
        if len(names) != len(self.builders):
            raise ValueError("构建服务器名称不能重复")
        if any(s.builder is not None and s.builder not in names for s in self.software):
            raise ValueError("软件引用的构建服务器不存在，请先更改软件配置")
        return self

    @field_validator("software")
    @classmethod
    def unique_names(cls, values: list[Software]):
        if len({item.name for item in values}) != len(values):
            raise ValueError("软件名称不能重复")
        return values


async def run_local_build(source: Path, script: str, progress: Callable) -> int:
    with tempfile.TemporaryFile() as script_file:
        script_file.write(script.encode())
        script_file.seek(0)
        fd = script_file.fileno()
        try:
            process = await asyncio.create_subprocess_exec(
                "bash",
                "-e",
                "-o",
                "pipefail",
                f"/dev/fd/{fd}",
                cwd=source,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                start_new_session=True,
                pass_fds=(fd,),
            )
        except OSError as exc:
            raise RemoteError(f"无法在 AutoBench 主机启动 Bash：{exc}") from exc

        try:
            async with asyncio.timeout(COMMAND_TIMEOUT):
                while chunk := await process.stdout.read(8192):
                    progress(chunk=chunk)
                status = await process.wait()
        except TimeoutError as exc:
            raise RemoteError("命令运行超过 24 小时，已终止") from exc
        finally:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            await process.communicate()
    return status


async def prepare_target(
    config: Config,
    machine: Machine,
    system: System,
    auto_switch: bool,
    progress: Callable,
    *,
    force_reboot: bool = False,
):
    switcher = SystemSwitcher(config)

    async def reboot(current, probe, *, grub=None, efi_only=False):
        progress(phase="switching")
        switch = switcher.prepare_switch(probe, system, grub=grub, efi_only=efi_only)
        await switcher.submit_switch(current, probe, system, uuid4().hex, grub)
        try:
            return await switcher.wait_boot(machine, system, switch)
        except Paused as exc:
            raise RemoteError("等待目标系统启动超时，请先确认机器当前状态") from exc

    progress(phase="checking")
    current, probe = await switcher.retry(lambda: switcher.find_current(machine, system))
    firmware = probe.get("efi", {})
    if not firmware.get("current"):
        raise RemoteError("无法识别当前 UEFI 启动项，已停止部署")
    grub = None
    if force_reboot or not switcher.is_target(probe, system):
        if not auto_switch:
            raise TargetMismatch()
        if system.grub_entry and firmware["current"] != system.boot_entry:
            current, probe = await reboot(current, probe, efi_only=True)
        if force_reboot or not switcher.is_target(probe, system):
            if system.grub_entry:
                grub = switcher.grub_target(machine, system, probe)
            _, probe = await reboot(current, probe, grub=grub)

    progress(phase="checking")
    target = switcher.client(machine, system)
    verified = await switcher.retry(lambda: switcher.probe_system(target, system))
    if not switcher.is_target(verified, system, grub) or verified["boot_id"] != probe["boot_id"]:
        raise RemoteError("目标系统在准备期间发生变化，已停止部署")
    return target, verified


async def retry_target_lock(config, target, probe, operation, progress):
    """Retry only connection and reservation. The remote lock checks the original boot ID."""
    entered = False

    async def locked(connection):
        nonlocal entered
        entered = True
        await operation(connection)

    async def attempt():
        try:
            await target.deploy_with_lock(target.root(probe), probe["boot_id"], locked)
        except (ConnectionLost, ChecksumError) as exc:
            if entered:
                # Also covers the race where the lock channel closes before the
                # command channel reports its exit code. Never replay the callback.
                raise UncertainSubmission(f"远端操作期间通信中断：{exc}") from exc
            progress(phase="reconnecting", retry_error=str(exc))
            raise

    try:
        await SystemSwitcher(config).retry(attempt)
    except Paused as exc:
        if entered:
            raise
        raise RemoteError(f"重连超时，未执行远端操作：{exc}") from exc


async def execute(
    config: Config,
    software: Software,
    source: Path,
    action: Action,
    progress: Callable,
    remote: RemoteBuild | None = None,
    protected: set[Path] | None = None,
    resume: bool = False,
    *,
    retry_connections: bool = False,
) -> None:
    commands = software.commands(action)

    def check_status(label: str, status: int):
        progress(exit_code=status)
        if status != 0:
            raise RemoteError(f"{label}命令失败，退出码 {status}")

    source_key = hashlib.sha256(os.fsencode(source)).hexdigest()
    directory = config.policy.state_dir
    with FileLock(directory / "locks" / f"software-source-{source_key}.lock"):
        if not source.is_dir():
            raise ValueError("AutoBench 主机上不存在此源码目录")
        for phase, command in commands:
            if phase == "building":
                if remote:
                    status = await remote.run(source, protected or set(), resume)
                else:
                    progress(phase=phase)
                    status = await run_local_build(source, command, progress)
                check_status("构建", status)
                continue

            machine, system = software.target(config)
            if remote:
                progress(phase="connecting")
                expected = remote.run_id
                if retry_connections:
                    await SystemSwitcher(config).retry(remote.latest)
                else:
                    await remote.latest()
                if action != "deploy" and remote.run_id != expected:
                    raise RemoteError("远程工作目录已被其他构建更新，已停止部署")
            with machine_lock(directory, machine.id):
                # Deployment targets the EFI installation, regardless of the test kernel.
                deploy_system = system.model_copy(update={"grub_entry": None})
                target, verified = await prepare_target(
                    config, machine, deploy_system, software.auto_switch, progress
                )
                ssh = machine.connection(system)
                env = {
                    **(remote.environment() if remote else {}),
                    "AUTOBENCH_TARGET_MACHINE": machine.id,
                    "AUTOBENCH_TARGET_SYSTEM": system.id,
                    "AUTOBENCH_TARGET_HOST": ssh.host,
                    "AUTOBENCH_TARGET_PORT": str(ssh.port),
                    "AUTOBENCH_TARGET_USER": ssh.username,
                }

                async def deploy(connection):
                    if software.deploy_files:
                        await transfer_files(
                            software.deploy_files, source, remote, connection, progress
                        )
                    if command.strip():
                        progress(phase="deploying")
                        status = await target.run_deploy_command(
                            connection, command, env, progress, COMMAND_TIMEOUT
                        )
                        check_status("部署", status)

                if retry_connections:
                    await retry_target_lock(config, target, verified, deploy, progress)
                    continue
                try:
                    await target.deploy_with_lock(
                        target.root(verified), verified["boot_id"], deploy
                    )
                except ConnectionLost as exc:
                    raise RemoteError("无法保持与部署目标的 SSH 连接，请检查目标系统状态") from exc
