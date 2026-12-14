from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shlex
import tempfile
import time
from contextlib import AsyncExitStack, suppress
from pathlib import Path, PurePosixPath
from typing import Annotated

import asyncssh
from pydantic import Field, field_validator

from autobench import build_worker, source_sync
from autobench.config import Model, SSHConfig
from autobench.errors import ConnectionLost, RemoteError
from autobench.ssh import SSHClient

DEFAULT_ROOT = "~/.local/state/autobench/builds"
COMMAND_TIMEOUT = 86400
HELPER = Path(build_worker.__file__).read_text()


class Builder(Model):
    name: str = Field(min_length=1, max_length=128, pattern=r"^[^\r\n\x00]+$")
    ssh: SSHConfig
    root: Annotated[str, Field(max_length=4096)] = DEFAULT_ROOT

    @field_validator("name")
    @classmethod
    def valid_name(cls, value):
        if not value.strip():
            raise ValueError("请填写构建服务器名称")
        return value.strip()

    @field_validator("root")
    @classmethod
    def valid_root(cls, value):
        if not value.startswith(("/", "~/")) or any(c in value for c in "\r\n\0"):
            raise ValueError("工作根目录须为绝对路径或以 ~/ 开头")
        return str(PurePosixPath(value))


def key(name):
    return hashlib.sha256(str(name).encode()).hexdigest()[:16]


async def rpc(conn, action, root, run_id=""):
    cmd = shlex.join(["python3", "-c", HELPER, action, str(root), run_id, str(COMMAND_TIMEOUT)])
    reply = await conn.run(cmd, timeout=60)
    if reply.exit_status in (-1, None):
        raise ConnectionLost("远程构建助手连接中断")
    try:
        result = json.loads(reply.stdout)
        required = {
            "probe": ("root", "free", "python", "bash"),
            "prepare": ("root", "dirty", "manifest", "tools"),
            "start": ("pid",),
            "check": ("id", "phase"),
            "cancel": ("id", "phase", "ended"),
            "discard": ("discarded",),
            "latest": ("id", "root"),
        }
        if not isinstance(result, dict) or (
            not result.get("error") and not all(k in result for k in required[action])
        ):
            raise ValueError()
    except ValueError as exc:
        if action == "start":
            # The worker may be running even if its acknowledgement was truncated.
            # RemoteBuild.run will watch this job instead of submitting it again.
            raise ConnectionLost("未收到有效的远程构建启动回执") from exc
        raise RemoteError(
            f"构建助手响应异常，请检查 Python 3 和登录环境：{reply.stderr[-1024:]}"
        ) from exc
    if result.get("error"):
        raise RemoteError(f"远程构建助手：{result['error']}")
    return result


async def probe(builder, policy):
    async with SSHClient(builder.ssh, policy, builder.name).connection() as conn:
        result = await rpc(conn, "probe", builder.root)
        async with conn.start_sftp_client() as sftp:
            path = PurePosixPath(result["root"]) / (".probe-" + os.urandom(16).hex())
            async with sftp.open(path, "xb") as stream:
                await stream.write(b"test")
            try:
                async with sftp.open(path, "rb") as stream:
                    if await stream.read() != b"test":
                        raise RemoteError("SFTP 文件校验失败")
            finally:
                await sftp.remove(path)
        return result


class RemoteBuild:
    def __init__(
        self,
        builder,
        policy,
        project,
        software,
        run_id,
        progress,
        *,
        require_clean_git=False,
        retry_connect=None,
    ):
        self.client = SSHClient(builder.ssh, policy, builder.name)
        self.root = PurePosixPath(builder.root) / key(project) / key(software.name)
        self.software = software
        self.run_id = run_id
        self.progress = progress
        self.require_clean_git = require_clean_git
        self.retry_connect = retry_connect
        self.offset = 0
        self.submitted = False
        self.disconnected_at = None

    @property
    def job(self):
        return self.root / "jobs" / self.run_id

    def environment(self):
        ssh = self.client.ssh
        return {
            "AUTOBENCH_BUILD_HOST": ssh.host,
            "AUTOBENCH_BUILD_PORT": str(ssh.port),
            "AUTOBENCH_BUILD_USER": ssh.username,
            "AUTOBENCH_BUILD_DIR": str(self.root / "src"),
            "AUTOBENCH_BUILD_ID": self.run_id,
        }

    async def latest(self):
        async with self.client.connection() as conn:
            result = await rpc(conn, "latest", self.root)
            self.root = PurePosixPath(result["root"])
            if not re.fullmatch("[a-f0-9]{32}", result["id"]):
                raise RemoteError("远程工作目录中的构建 ID 无效，已停止部署")
            self.run_id = result["id"]
            self.progress(build_id=self.run_id, work_dir=str(self.root / "src"))

    async def submit(self, source, protected):
        self.progress(phase="connecting")
        async with AsyncExitStack() as stack:
            # Never retry prepare, upload or start as a unit. The remote
            # staging directory may already exist even after a lost reply.
            async def connect():
                return await stack.enter_async_context(self.client.connection())

            conn = await self.retry_connect(connect) if self.retry_connect else await connect()
            self.progress(phase="syncing")
            info = await rpc(conn, "prepare", self.root, self.run_id)
            self.root = PurePosixPath(info["root"])
            self.progress(phase="syncing", work_dir=str(self.root / "src"))
            try:
                await self.upload(conn, source, protected, info)
            except (Exception, asyncio.CancelledError):
                # Only this run's staging directory exists before submission.
                with suppress(Exception):
                    await rpc(conn, "discard", self.root, self.run_id)
                raise
            # Once submission is possible, never repeat it, even if its SSH reply is lost.
            self.submitted = True
            self.progress(submitted=True)
            try:
                await rpc(conn, "start", self.root, self.run_id)
            except RemoteError:
                self.progress(recoverable=False)
                raise

    async def upload(self, conn, source, protected, info):
        async with conn.start_sftp_client() as sftp:
            state_dir = self.client.policy.state_dir
            state_dir.mkdir(parents=True, exist_ok=True)
            try:
                with tempfile.TemporaryDirectory(dir=state_dir) as tmp:
                    await source_sync.transfer(
                        conn,
                        sftp,
                        source,
                        self.job,
                        Path(tmp),
                        self.software,
                        protected,
                        info,
                        self.progress,
                        require_clean_git=self.require_clean_git,
                    )
            except OSError as exc:
                raise RemoteError(f"{self.software.sync_method} 同步源码失败：{exc}") from exc
            for filename, text in (
                ("worker.py", HELPER),
                ("script", self.software.build_command),
            ):
                async with sftp.open(self.job / filename, "wb") as stream:
                    await stream.write(text.encode())

    async def read_output(self, sftp, state):
        if state["phase"] == "building" and await sftp.exists(self.job / "output"):
            # A single request per read leaves no parallel SFTP tasks behind on cancel.
            async with sftp.open(self.job / "output", "rb", block_size=None) as stream:
                while chunk := await stream.read(
                    min(262144, sftp.limits.max_read_len), self.offset
                ):
                    self.progress(chunk=chunk)
                    self.offset += len(chunk)

    @staticmethod
    def exit_code(state):
        if state.get("error"):
            raise RemoteError(state["error"])
        if not isinstance(state.get("exit_code"), int):
            raise RemoteError("远程构建助手未返回退出码")
        return state["exit_code"]

    async def cancel(self) -> int | None:
        confirmed = False
        try:
            async with asyncio.timeout(20), self.client.connection() as conn:
                state = await rpc(conn, "cancel", self.root, self.run_id)
                if (
                    state["id"] != self.run_id
                    or state["phase"] not in {"syncing", "building"}
                    or not isinstance(state["ended"], (int, float))
                ):
                    raise RemoteError("远程任务状态不匹配")
                self.progress(phase=state["phase"], remote_ended=state["ended"])
                confirmed = True
                async with conn.start_sftp_client() as sftp:
                    await self.read_output(sftp, state)
        except Exception as exc:
            if not confirmed:
                raise RemoteError(
                    f"无法确认远程任务已停止，请在构建服务器核实任务 {self.run_id}。不会继续部署。"
                ) from exc
            self.progress(log_incomplete=True)
        return None if state.get("cancelled") else self.exit_code(state)

    async def watch(self, conn):
        async with conn.start_sftp_client() as sftp:
            last_check = time.monotonic()
            missing = 0
            while True:
                try:
                    async with sftp.open(self.job / "status.json", "rb", block_size=None) as stream:
                        state = json.loads(await stream.read(16384))
                except (ValueError, TypeError) as exc:
                    raise RemoteError("远程构建助手返回了无效的状态文件") from exc
                except asyncssh.SFTPNoSuchFile:
                    missing += 1
                    if missing > 10:
                        diagnostic = ""
                        if await sftp.exists(self.job / "helper.log"):
                            async with sftp.open(self.job / "helper.log", "rb") as log:
                                diagnostic = (await log.read(4096)).decode(errors="replace")
                        raise RemoteError(
                            "未找到远程任务状态，提交结果未知，已停止部署。"
                            + (diagnostic or f"请检查 {self.job}/helper.log")
                        )
                    await asyncio.sleep(0.3)
                    continue
                if (
                    not isinstance(state, dict)
                    or state.get("id") != self.run_id
                    or state.get("phase")
                    not in {
                        "syncing",
                        "building",
                    }
                ):
                    raise RemoteError("远程任务状态不匹配")
                self.progress(phase=state["phase"], remote_started=state["started"])
                await self.read_output(sftp, state)
                self.disconnected_at = None
                if "ended" in state:
                    self.progress(remote_ended=state["ended"], recoverable=False)
                    if state.get("cancelled"):
                        raise RemoteError("远程构建已取消")
                    return self.exit_code(state)
                if time.monotonic() - last_check > 30:
                    await rpc(conn, "check", self.root, self.run_id)
                    last_check = time.monotonic()
                await asyncio.sleep(min(1, max(0.2, self.client.policy.poll_interval)))

    async def run(self, source, protected, resume=False):
        if not resume:
            try:
                await self.submit(source, protected)
            except ConnectionLost:
                if not self.submitted:
                    raise
        while True:
            try:
                async with self.client.connection() as conn:
                    return await self.watch(conn)
            except ConnectionLost as exc:
                self.progress(phase="reconnecting")
                self.disconnected_at = self.disconnected_at or time.monotonic()
                if time.monotonic() - self.disconnected_at >= self.client.policy.reconnect_timeout:
                    raise RemoteError(
                        "重连超时，远程任务可能仍在运行。请恢复跟踪以确认结果。"
                    ) from exc
                await asyncio.sleep(min(3, max(0.1, self.client.policy.poll_interval)))
