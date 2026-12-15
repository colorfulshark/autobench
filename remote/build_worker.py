"""Standalone Linux build helper sent over SSH. Requires only Python 3.8+."""

import fcntl
import gzip
import hashlib
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager, suppress
from pathlib import Path, PurePosixPath


def write_json(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value))
    tmp.replace(path)


def lock_workspace(root):
    lock = (root / "lock").open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock.close()
        raise RuntimeError("此工作目录已有构建任务")
    return lock


def destination(source, name):
    relative = PurePosixPath(name)
    if not relative.parts or relative.is_absolute() or ".." in relative.parts:
        raise ValueError("无效的同步路径")
    path = source
    for part in relative.parts[:-1]:
        path /= part
        if path.is_symlink():
            raise ValueError("同步目录包含符号链接 " + str(path))
    return path / relative.name


def manifest(path):
    if not path.exists():
        return {"id": None, "files": {}}
    with gzip.open(path) as stream:
        return json.load(stream)


def snapshot(root, job):
    """Detect tracked files removed or changed by the preceding build."""
    path = root / "manifest.gz"
    if not path.is_file():
        return False
    previous = manifest(path)
    for name, entry in previous["files"].items():
        kind, mode, mtime, _ = entry
        if kind == "dir":
            continue
        file = root / "src" / name
        try:
            info = file.lstat()
        except (FileNotFoundError, NotADirectoryError):
            entry[2] = None
            continue
        expected_type = stat.S_ISLNK if kind == "link" else stat.S_ISREG
        if (
            not expected_type(info.st_mode)
            or info.st_mtime_ns != mtime
            or info.st_mode & 0o777 != mode
        ):
            entry[2] = None
    with gzip.open(job / "base.gz", "wt", compresslevel=1) as stream:
        json.dump(previous, stream)
    return True


def validate_link(name, value):
    dest = os.path.normpath(os.path.join(os.path.dirname(name), value))
    if os.path.isabs(value) or dest == ".." or dest.startswith("../"):
        raise ValueError("符号链接指向源码目录外，请排除此路径：" + name)


@contextmanager
def git_reader(repo, enabled):
    if not enabled:
        yield None
        return
    with subprocess.Popen(
        ["git", "cat-file", "--batch"], cwd=repo, stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as proc:
        try:
            yield proc
        finally:
            proc.stdin.close()
            proc.stdout.close()
        if proc.wait():
            raise RuntimeError("Git 读取对象失败，请查看 helper.log")


def read_blob(reader, oid, path, check_cancel):
    reader.stdin.write(oid.encode() + b"\n")
    reader.stdin.flush()
    header = reader.stdout.readline().split()
    if len(header) != 3 or header[:2] != [oid.encode(), b"blob"]:
        raise RuntimeError("Git 对象缺失 " + oid)
    remaining = int(header[2])
    with path.open("xb") as out:
        while remaining:
            check_cancel()
            data = reader.stdout.read(min(remaining, 262144))
            if not data:
                raise RuntimeError("Git 对象不完整 " + oid)
            out.write(data)
            remaining -= len(data)
    if reader.stdout.read(1) != b"\n":
        raise RuntimeError("Git 对象格式错误 " + oid)


class Cancelled(Exception):
    pass


def synchronize(root, job, check_cancel):
    source = root / "src"
    if source.is_symlink():
        raise ValueError("远程源码目录不能是符号链接")
    source.mkdir(exist_ok=True)
    previous = manifest(root / "manifest.gz")
    current = manifest(job / "next.gz")
    if current["id"] != job.name or current["base"] != previous["id"]:
        raise RuntimeError("同步期间工作目录已更新，请重新构建")
    # Invalidate the last build before modifying any source or cached output.
    (root / "success").unlink(missing_ok=True)
    (root / "dirty").touch()
    old, new = previous["files"], current["files"]
    for name in sorted(old, reverse=True):
        check_cancel()
        if name in new and old[name][0] == new[name][0]:
            continue
        path = destination(source, name)
        if path.is_symlink() or path.is_file():
            path.unlink()
        elif path.is_dir():
            with suppress(OSError):  # Never remove generated files in a former source directory.
                path.rmdir()
    method = current["method"]
    incoming = job / "incoming"
    for name, (kind, mode, mtime, value) in new.items():
        check_cancel()
        if kind == "dir":
            path = destination(source, name)
            if path.is_symlink():
                raise ValueError("目录被符号链接替换 " + name)
            path.mkdir(exist_ok=True)
        elif kind == "link":
            validate_link(name, value)
            path = destination(source, name)
            if (
                path.is_symlink()
                and os.readlink(path) == value
                and path.lstat().st_mtime_ns == mtime
            ):
                continue
            tmp = job / "link"
            tmp.symlink_to(value)
            os.utime(tmp, ns=(mtime, mtime), follow_symlinks=False)
            tmp.replace(path)
    with git_reader(incoming, method == "git" and current["changed"]) as reader:
        for index, name in enumerate(current["changed"]):
            check_cancel()
            path = destination(source, name)
            _, mode, mtime, value = new[name]
            if reader:
                tmp = job / "blob"
                read_blob(reader, value, tmp, check_cancel)
            else:
                tmp = incoming / str(index) if method == "scp" else destination(incoming, name)
                if not stat.S_ISREG(tmp.lstat().st_mode):
                    raise ValueError("接收到无效文件 " + name)
                digest = hashlib.sha256()
                with tmp.open("rb") as stream:
                    for chunk in iter(lambda: stream.read(262144), b""):
                        check_cancel()
                        digest.update(chunk)
                if digest.hexdigest() != value:
                    raise ValueError("同步期间文件发生变化，请重试：" + name)
            tmp.chmod(mode & 0o777)
            os.utime(tmp, ns=(mtime, mtime))
            tmp.replace(path)
    (job / "next.gz").replace(root / "manifest.gz")
    (root / "dirty").unlink()


def worker(job, fd, timeout):
    root = job.parent.parent
    state = {"id": job.name, "phase": "syncing", "pid": os.getpid(), "started": time.time()}
    status = job / "status.json"
    write_json(status, state)
    next_check = 0

    def check_cancel(force=False):
        nonlocal next_check
        now = time.monotonic()
        if force or now >= next_check:
            next_check = now + 0.2
            if (job / "cancel").exists():
                raise Cancelled

    try:
        check_cancel()
        synchronize(root, job, check_cancel)
        shutil.rmtree(job / "incoming")
        check_cancel(force=True)
        state.update(phase="building", build_started=time.time())
        write_json(status, state)
        with (job / "output").open("ab", buffering=0) as log:
            proc = subprocess.Popen(
                ["bash", "-e", "-o", "pipefail", str(job / "script")],
                cwd=root / "src",
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                pass_fds=(fd,),
            )
            try:
                deadline = time.monotonic() + timeout
                while True:
                    check_cancel(force=True)
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        state["error"] = "远程构建超时，已终止"
                        break
                    try:
                        state["exit_code"] = proc.wait(timeout=min(0.25, remaining))
                        break
                    except subprocess.TimeoutExpired:
                        continue
            finally:
                with suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
        check_cancel(force=True)
        if state.get("exit_code") == 0:
            (job / "success").write_text(job.name)
            (job / "success").replace(root / "success")
    except Cancelled:
        state["cancelled"] = True
    except Exception as exc:
        state["error"] = str(exc)
    finally:
        state["ended"] = time.time()
        write_json(status, state)
        shutil.rmtree(job / "incoming", ignore_errors=True)
        for name in ("script", "blob", "link", "next.gz"):
            (job / name).unlink(missing_ok=True)


def rpc(action, path, run_id, timeout):
    root = Path(path).expanduser().resolve()
    if sys.version_info < (3, 8) or not shutil.which("bash"):
        raise RuntimeError("构建服务器需要 Python 3.8+ 和 Bash")
    job = root / "jobs" / run_id
    tools = [name for name in ("rsync", "git", "scp") if shutil.which(name)]
    if action == "cancel":
        if len(run_id) != 32 or not run_id.isalnum() or not job.is_dir():
            raise RuntimeError("找不到待取消的远程构建任务")
        # The worker owns its process group. Never signal a PID read from disk.
        (job / "cancel").touch()
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if (job / "status.json").is_file():
                state = json.loads((job / "status.json").read_text())
                if state.get("id") == run_id and "ended" in state:
                    return state
            time.sleep(0.1)
        raise RuntimeError("未能确认远程构建已停止")
    if action == "discard":
        if len(run_id) != 32 or not run_id.isalnum() or (job / "submitted").exists():
            raise RuntimeError("不能清理已提交或未知的任务")
        shutil.rmtree(job)
        return {"discarded": True}
    if action == "check":
        state = json.loads((job / "status.json").read_text())
        if "ended" not in state:
            os.kill(state["pid"], 0)
        return state
    if action == "probe":
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=root):
            return {
                "root": str(root),
                "free": shutil.disk_usage(root).free,
                "python": sys.version.split()[0],
                "bash": shutil.which("bash"),
                "tools": tools,
            }
    root.mkdir(parents=True, exist_ok=True)
    with lock_workspace(root) as lock:
        if action == "latest":
            if not (root / "success").is_file():
                raise RuntimeError("远程工作目录没有可用的成功构建，请先构建")
            return {"id": (root / "success").read_text(), "root": str(root)}
        if action == "prepare":
            (job / "incoming").mkdir(parents=True)
            return {
                "root": str(root),
                "tools": tools,
                "dirty": (root / "dirty").exists(),
                "manifest": snapshot(root, job),
            }
        if action != "start":
            raise ValueError("未知构建操作")
        (job / "base.gz").unlink(missing_ok=True)
        (job / "submitted").touch(exist_ok=False)
        with (job / "helper.log").open("ab") as log:
            proc = subprocess.Popen(
                [
                    sys.executable,
                    str(job / "worker.py"),
                    "worker",
                    str(job),
                    str(lock.fileno()),
                    timeout,
                ],
                pass_fds=(lock.fileno(),),
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        return {"pid": proc.pid}


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1] == "worker":
        worker(Path(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]))
    else:
        try:
            print(json.dumps(rpc(*sys.argv[1:])))
        except Exception as error:
            print(json.dumps({"error": str(error)}))
