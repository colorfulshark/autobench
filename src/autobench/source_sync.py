"""Filtered, incremental transfers over the builder's authenticated SSH connection."""

from __future__ import annotations

import asyncio
import fnmatch
import gzip
import hashlib
import json
import os
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Literal

from autobench import build_worker
from autobench.errors import RemoteError

SyncMethod = Literal["rsync", "git", "scp"]


class UncommittedChanges(RemoteError):
    """The performance agent can commit its edits and request a new build."""


def git(source, *args, data=None):
    result = subprocess.run(["git", *args], cwd=source, input=data, capture_output=True)
    if result.returncode:
        raise RemoteError(
            "无法读取本机 Git 提交：" + result.stderr.decode(errors="replace")[-1024:]
        )
    return result.stdout


def clean_head(source, ignored):
    """Require committed performance edits and pin the revision used by git_entries."""

    def head():
        try:
            return git(source, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
        except RemoteError as exc:
            raise UncommittedChanges(
                "Git 同步需要有效的 HEAD，请检查仓库并提交修改后重试。"
            ) from exc

    commit = head()
    # Porcelain paths are repository-relative even for a source subdirectory.
    prefix = git(source, "rev-parse", "--show-prefix").removesuffix(b"\n")
    status = git(
        source,
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--",
        ".",
    )
    for record in status.split(b"\0"):
        if not record:
            continue
        path = Path(os.fsdecode(record[3:].removeprefix(prefix)))
        if not ignored(path) and not any(ignored(p) for p in path.parents):
            raise UncommittedChanges(
                f"Git 同步范围内有未提交的修改（{path}）。请核对并提交本次修改后重试，不要代为提交无关改动。"
            )
    if head() != commit:
        raise UncommittedChanges("检查期间 HEAD 已变化，请核对源码后重试。")
    return commit


def git_entries(source, ignored, previous, commit):
    # Only selected Git blobs cross the connection. Never push repository history,
    # remotes, credentials, untracked files or changes from the index/worktree.
    tree = git(source, "ls-tree", "-rzl", commit, "--", ".")
    directories = set()
    links = []
    now = time.time_ns()
    for record in tree.split(b"\0"):
        if not record:
            continue
        header, raw = record.split(b"\t", 1)
        mode, kind, oid, size = header.decode().split()
        path = Path(os.fsdecode(raw))
        parents = list(reversed(path.parents))[1:]
        if ignored(path) or any(ignored(parent) for parent in parents):
            continue
        if kind != "blob":
            raise ValueError(f"Git 同步不包含子模块，请排除此路径或使用 rsync：{path}")
        for parent in parents:
            if parent not in directories:
                directories.add(parent)
                yield str(parent), ["dir", 0o755, 0, ""], 0
        name = str(path)
        if mode == "120000":
            links.append((name, oid))
        else:
            old = previous.get(name)
            mtime = old[2] if old and old[3] == oid and old[2] else now
            yield name, ["file", int(mode, 8) & 0o777, mtime, oid], int(size)
    if links:
        blobs = git(
            source, "cat-file", "--batch", data="".join(oid + "\n" for _, oid in links).encode()
        )
        offset = 0
        for name, oid in links:
            end = blobs.index(b"\n", offset)
            length = int(blobs[offset:end].split()[2])
            target = os.fsdecode(blobs[end + 1 : end + 1 + length])
            offset = end + length + 2
            old = previous.get(name)
            mtime = old[2] if old and old[3] == target and old[2] else now
            yield name, ["link", 0o777, mtime, target], 0


def worktree_entries(source, ignored, check_cancel):
    def scan(parent):
        for path in sorted(parent.iterdir()):
            relative = path.relative_to(source)
            if ignored(relative):
                continue
            info = path.lstat()
            size = 0
            if stat.S_ISDIR(info.st_mode):
                kind, value = "dir", ""
            elif stat.S_ISLNK(info.st_mode):
                kind, value = "link", os.readlink(path)
                if not path.resolve().is_relative_to(source):
                    raise ValueError(f"符号链接指向源码目录外，请排除此路径：{relative}")
            elif stat.S_ISREG(info.st_mode):
                kind, size = "file", info.st_size
                digest = hashlib.sha256()
                with path.open("rb") as stream:
                    for chunk in iter(lambda: stream.read(262144), b""):
                        check_cancel()
                        digest.update(chunk)
                value = digest.hexdigest()
            else:
                raise ValueError(f"不支持此文件类型，请排除此路径：{relative}")
            yield str(relative), [kind, info.st_mode & 0o777, info.st_mtime_ns, value], size
            if kind == "dir":
                yield from scan(path)

    yield from scan(source)


def inventory(
    source,
    directory,
    run_id,
    excludes,
    protected,
    dirty,
    method,
    stop=None,
    *,
    require_clean_git=False,
):
    previous = build_worker.manifest(directory / "manifest.gz")
    old = previous["files"]
    patterns = [p.rstrip("/") for p in excludes if p.strip()]

    def check_cancel():
        if stop is not None and stop.is_set():
            raise asyncio.CancelledError

    def ignored(path):
        check_cancel()
        return (
            path.name == ".git"
            or source / path in protected
            or any(fnmatch.fnmatchcase(str(path) if "/" in p else path.name, p) for p in patterns)
        )

    commit = None
    if method == "git":
        commit = (
            clean_head(source, ignored)
            if require_clean_git
            else git(source, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
        )
        entries = git_entries(source, ignored, old, commit)
    else:
        entries = worktree_entries(source, ignored, check_cancel)
    files = {}
    changed = {}
    size = count = 0
    for name, entry, length in entries:
        if entry[0] == "link":
            build_worker.validate_link(name, entry[3])
        files[name] = entry
        if entry[0] != "dir" and (dirty or old.get(name) != entry):
            count += 1
            if entry[0] == "file":
                changed[name] = (length, entry[3])
                size += length
    check_cancel()
    with gzip.open(directory / "next.gz", "wt", compresslevel=1) as stream:
        json.dump(
            {
                "base": previous["id"],
                "id": run_id,
                "files": files,
                "changed": list(changed),
                "method": method,
            },
            stream,
        )
    stats = {"files": count, "bytes": size, "removed": len(old.keys() - files.keys())}
    return changed, stats, commit


@asynccontextmanager
async def local_process(command, source, **kwargs):
    proc = await asyncio.create_subprocess_exec(
        *command, cwd=source, start_new_session=True, stderr=asyncio.subprocess.PIPE, **kwargs
    )
    errors = asyncio.create_task(proc.stderr.read())
    try:
        yield proc
        if await proc.wait():
            raise RemoteError(
                f"{command[0]} 同步失败：" + (await errors).decode(errors="replace")[-2048:]
            )
    finally:
        if proc.returncode is None:
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            await proc.wait()
        await errors


# rsync invokes its remote shell with the negotiated server flags. Pass its two
# pipes back to AsyncSSH, keeping passwords, proxies and host-key checks in one place.
_RSH = """import json, os, socket, sys
s = socket.socket(fileno=int(sys.argv[1]))
socket.send_fds(s, [json.dumps(sys.argv[3:]).encode()], [0, 1])
os.close(0)
os.close(1)
sys.exit(0 if s.recv(1) == b"1" else 1)
"""


async def rsync_progress(stream, progress):
    # %b forces rsync to log each regular file after it has been sent.
    total = 0
    async for line in stream:
        fields = line.split()
        if len(fields) == 3 and fields[0][1:2] == b"f" and fields[1].isdigit():
            total += int(fields[1])
            progress(transferred=total)


async def rsync(conn, source, job, changed, directory, progress):
    listing = directory / "paths"
    listing.write_bytes(b"".join(b"./" + os.fsencode(name) + b"\0" for name in changed))
    parent, child = socket.socketpair()
    with parent, child:
        rsh = shlex.join([sys.executable, "-I", "-c", _RSH, str(child.fileno())])
        args = [
            "rsync",
            "--from0",
            f"--files-from={listing}",
            "--out-format=%i %l %b",
            "--outbuf=L",
            "-e",
            rsh,
            "./",
            "builder:./",
        ]
        async with local_process(
            args, source, pass_fds=(child.fileno(),), stdout=asyncio.subprocess.PIPE
        ) as proc:
            child.close()
            parent.settimeout(15)
            msg, pipes, _, _ = await asyncio.to_thread(socket.recv_fds, parent, 65536, 2)
            if not msg:
                return  # local_process reports the rsync startup error
            argv = json.loads(msg)
            if argv[:2] != ["rsync", "--server"] or len(pipes) != 2:
                for fd in pipes:
                    os.close(fd)
                raise RemoteError("rsync 未返回有效的远端命令")
            command = f"cd {shlex.quote(str(job / 'incoming'))} && {shlex.join(argv)}"
            monitor = asyncio.create_task(rsync_progress(proc.stdout, progress))
            try:
                result = await conn.run(command, stdin=pipes[0], stdout=pipes[1], encoding=None)
                if result.exit_status != 0:
                    raise RemoteError(
                        "远端 rsync 失败：" + result.stderr.decode(errors="replace")[-2048:]
                    )
                parent.sendall(b"1")
                await monitor
            finally:
                if not monitor.done():
                    monitor.cancel()
                    await asyncio.gather(monitor, return_exceptions=True)


async def git_transfer(conn, source, job, changed, directory, commit):
    ids = directory / "objects"
    ids.write_text("".join(oid + "\n" for oid in dict.fromkeys(v[1] for v in changed.values())))
    fmt = "--object-format=sha256" if len(commit) == 64 else ""
    command = (
        f"cd {shlex.quote(str(job / 'incoming'))} && git init --quiet --bare {fmt} ."
        " && git unpack-objects -q"
    )
    with ids.open("rb") as stream:
        async with local_process(
            ["git", "pack-objects", "--stdout", "--quiet"],
            source,
            stdin=stream,
            stdout=asyncio.subprocess.PIPE,
        ) as proc:
            result = await conn.run(command, stdin=proc.stdout, encoding=None)
            if result.exit_status != 0:
                raise RemoteError(
                    "远端 Git 接收对象失败：" + result.stderr.decode(errors="replace")[-2048:]
                )


async def scp(conn, source, job, changed, progress):
    # Use one SCP sink for the entire transfer. Numeric filenames keep arbitrary
    # source names (including newlines) out of the line-oriented SCP protocol.
    command = shlex.join(["scp", "-t", str(job / "incoming")])
    async with conn.create_process(command, encoding=None) as proc:

        async def check():
            status = await proc.stdout.read(1)
            if status != b"\0":
                reason = await proc.stdout.readline() if status else await proc.stderr.read()
                raise RemoteError("SCP 接收失败：" + reason.decode(errors="replace")[-1024:])

        await check()
        sent = 0
        for index, (name, (length, _)) in enumerate(changed.items()):
            proc.stdin.write(f"C0600 {length} {index}\n".encode())
            await check()
            with open(
                source / name, "rb", opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW)
            ) as stream:
                remaining = length
                while remaining:
                    block = stream.read(min(remaining, 262144))
                    if not block:
                        raise ValueError(f"同步期间文件发生变化：{name}")
                    proc.stdin.write(block)
                    await proc.stdin.drain()
                    remaining -= len(block)
                    sent += len(block)
                    progress(transferred=sent)
            proc.stdin.write(b"\0")
            await check()
        proc.stdin.write_eof()
        result = await proc.wait()
        if result.exit_status != 0:
            raise RemoteError("SCP 同步失败：" + result.stderr.decode(errors="replace")[-1024:])


async def transfer(
    conn,
    sftp,
    source,
    job,
    directory,
    software,
    protected,
    info,
    progress,
    *,
    require_clean_git=False,
):
    method = software.sync_method
    if method != "scp" and not shutil.which(method):
        raise RemoteError(f"AutoBench 主机未安装 {method}，请安装或更换同步方式")
    if method not in info["tools"]:
        raise RemoteError(f"构建服务器未安装 {method}，请安装或更换同步方式")
    if info["manifest"]:
        await sftp.get(job / "base.gz", directory / "manifest.gz")
    stop = threading.Event()
    scan = asyncio.to_thread(
        inventory,
        source,
        directory,
        job.name,
        software.excludes,
        protected | {directory},
        info["dirty"],
        method,
        stop,
        require_clean_git=require_clean_git,
    )
    # Cancelling to_thread alone leaves it scanning after the temp directory is removed.
    task = asyncio.create_task(scan)
    try:
        changed, stats, commit = await asyncio.shield(task)
    except asyncio.CancelledError:
        stop.set()
        await asyncio.gather(task, return_exceptions=True)
        raise
    progress(sync=stats, git_commit=commit)
    if changed:
        if method == "rsync":
            progress(transfer_size=stats["bytes"])
            await rsync(conn, source, job, changed, directory, progress)
        elif method == "git":
            await git_transfer(conn, source, job, changed, directory, commit)
        else:
            progress(transfer_size=stats["bytes"])
            await scp(conn, source, job, changed, progress)
    await sftp.put(directory / "next.gz", job / "next.gz")
