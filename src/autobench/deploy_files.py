"""Stream each build artifact to the SSH session holding the target reservation."""

from __future__ import annotations

import asyncio
import os
import shlex
import signal
from contextlib import asynccontextmanager, nullcontext, suppress
from pathlib import Path, PurePosixPath

import asyncssh
from pydantic import Field, field_validator

from autobench.config import Model
from autobench.errors import ConnectionLost, RemoteError, UncertainSubmission
from autobench.remote_build import COMMAND_TIMEOUT, RemoteBuild, rpc

HOME_PREFIXES = ("~", "$HOME", "${HOME}")


class DeployFile(Model):
    source: str = Field(min_length=1, max_length=4096)
    target_dir: str = Field(min_length=1, max_length=4096)

    @field_validator("source", "target_dir")
    @classmethod
    def validate_path(cls, value, info):
        if not value.strip() or any(c in value for c in "\0\r\n"):
            raise ValueError("请填写非空的单行路径")
        path = PurePosixPath(value)
        if ".." in path.parts:
            raise ValueError("部署路径不能包含 ..，请使用绝对路径")
        if info.field_name == "source":
            if not path.name or str(path) in HOME_PREFIXES:
                raise ValueError("请指定要传输的文件或目录名称")
        elif not path.is_absolute() and (not path.parts or path.parts[0] not in HOME_PREFIXES):
            raise ValueError("目标目录须为绝对路径或以 ~/、$HOME/ 开头")
        return value


def shell_path(path):
    # Only the leading home marker may expand. Treat every other character literally.
    if path.parts and path.parts[0] in HOME_PREFIXES:
        return '"$HOME"/' + shlex.quote(str(PurePosixPath(*path.parts[1:])))
    return shlex.quote(str(path))


@asynccontextmanager
async def archive(builder, base, source):
    path = PurePosixPath(source)
    if path.parts[0] not in HOME_PREFIXES:
        path = PurePosixPath(base) / path
    if builder:
        cmd = f"exec tar -C {shell_path(path.parent)} -czf - -- {shlex.quote(path.name)}"
        async with builder.create_process(cmd, stdin=asyncssh.DEVNULL, encoding=None) as process:
            try:
                yield process
            finally:
                if process.returncode is None:
                    with suppress(OSError, asyncssh.Error):
                        process.terminate()
        return

    if path.parts[0] in HOME_PREFIXES:
        path = Path.home().joinpath(*path.parts[1:])
    try:
        process = await asyncio.create_subprocess_exec(
            "tar",
            "-C",
            str(path.parent),
            "-czf",
            "-",
            "--",
            path.name,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
    except OSError as exc:
        raise RemoteError(f"本机无法启动 tar：{exc}") from exc
    try:
        yield process
    finally:
        if process.returncode is None:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
        await process.communicate()


async def pipe_archive(sender, receiver, progress):
    async def relay():
        sent = 0
        try:
            while data := await sender.stdout.read(256 * 1024):
                receiver.stdin.write(data)
                await receiver.stdin.drain()
                sent += len(data)
                progress(transfer_bytes=sent)
            receiver.stdin.write_eof()
            return sent
        except (BrokenPipeError, ConnectionResetError):
            return None

    async def log_errors(stream, side):
        while data := await stream.read(8192):
            progress(chunk=side + data)

    # Drain stderr on both sides concurrently. An early receiver exit (e.g.
    # permission denied) must stop the producer even if it has more data.
    pump = asyncio.create_task(relay())
    extracted = asyncio.create_task(receiver.wait_closed())
    source_log = asyncio.create_task(log_errors(sender.stderr, "构建端 tar · ".encode()))
    target_log = asyncio.create_task(log_errors(receiver.stderr, "目标端 tar · ".encode()))
    tasks = (pump, extracted, source_log, target_log)
    try:
        done, _ = await asyncio.wait((pump, extracted), return_when=asyncio.FIRST_COMPLETED)
        sent = await pump if pump in done else None
        await extracted
        await target_log
        if sent is not None:
            if isinstance(sender, asyncio.subprocess.Process):
                await sender.wait()
            else:
                await sender.wait_closed()
            await source_log
            if sender.returncode != 0:
                raise RemoteError(f"构建端 tar 打包失败，退出码 {sender.returncode}")
        if receiver.returncode is None:
            raise UncertainSubmission("未收到目标端解压退出码，请核对已传输文件")
        if receiver.returncode != 0:
            raise RemoteError(f"目标端创建目录或解压失败，退出码 {receiver.returncode}")
        if sent is None:
            raise RemoteError("目标端在传输完成前关闭了连接")
        return sent
    except asyncio.CancelledError:
        # End the archive before releasing the deployment lock. A truncated
        # stream makes tar exit without waiting for more input.
        pump.cancel()
        try:
            async with asyncio.timeout(10):
                receiver.stdin.write_eof()
                await receiver.wait_closed()
                if receiver.returncode is None:
                    raise ConnectionLost()
        except (TimeoutError, OSError, asyncssh.Error, ConnectionLost) as exc:
            raise UncertainSubmission("无法确认文件解压已停止，请检查目标系统") from exc
        raise
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def transfer_files(
    files: list[DeployFile], source: Path, remote: RemoteBuild | None, target, progress
):
    base = remote.root / "src" if remote else source
    progress(phase="transferring", transfer_count=len(files))
    try:
        async with remote.client.connection() if remote else nullcontext() as builder:
            if remote:
                # The target may have rebooted since the initial workspace check.
                latest = await rpc(builder, "latest", remote.root)
                if latest["id"] != remote.run_id:
                    raise RemoteError("等待目标系统期间远程构建产物已更新，已停止部署")
            for index, item in enumerate(files, 1):
                progress(
                    transfer_index=index,
                    transfer_source=item.source,
                    transfer_target=item.target_dir,
                    transfer_bytes=0,
                )
                label = f"[{index}/{len(files)}] {item.source} → {item.target_dir}"
                progress(chunk=(label + "\n").encode())
                dest = shell_path(PurePosixPath(item.target_dir))
                command = f"mkdir -p -- {dest} && exec tar -xzf - -C {dest}"
                try:
                    async with asyncio.timeout(COMMAND_TIMEOUT):
                        async with archive(builder, base, item.source) as sender:
                            async with target.create_process(
                                command, stdout=asyncssh.DEVNULL, encoding=None
                            ) as receiver:
                                size = await pipe_archive(sender, receiver, progress)
                except TimeoutError as exc:
                    raise UncertainSubmission(f"{label} 传输超时，请核对已传输文件") from exc
                except RemoteError as exc:
                    raise RemoteError(f"{label} {exc}") from exc
                progress(chunk=f"传输完成，压缩后 {size} 字节\n".encode())
    except ConnectionLost as exc:
        raise UncertainSubmission(f"部署文件传输中断：{exc}") from exc
