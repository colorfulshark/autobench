"""Private, exportable candidate trees. Never apply patches in the project tree."""

import fnmatch
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from uuid import uuid4

from autobench import build_worker, source_sync
from autobench.storage import private_dir


def git(path, *args, data=None):
    result = subprocess.run(
        [
            "git",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=AutoBench",
            "-c",
            "user.email=autobench@localhost",
            *args,
        ],
        cwd=path,
        input=data,
        capture_output=True,
        env={
            "PATH": os.environ["PATH"],
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_TERMINAL_PROMPT": "0",
        },
    )
    if result.returncode:
        raise ValueError("Git 操作失败：" + result.stderr.decode(errors="replace")[-1024:])
    return result.stdout


def prepare(root: Path, software, protected):
    source = Path(software.source_dir).resolve()
    if (
        not source.is_dir()
        or source in protected
        or any(source.is_relative_to(p) for p in protected)
    ):
        raise ValueError("请选择有效且独立的源码目录")
    if root.exists():
        return root
    patterns = [p.rstrip("/") for p in software.excludes if p.strip()]

    def ignore(relative):
        return (
            relative.name == ".git"
            or source / relative in protected
            or any(
                fnmatch.fnmatchcase(str(relative) if "/" in p else relative.name, p)
                for p in patterns
            )
        )

    with tempfile.TemporaryDirectory(dir=root.parent) as tmp:
        tree = Path(tmp) / "tree"
        tree.mkdir()
        if software.sync_method == "git" and software.builder:
            commit = git(source, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
            # The existing Git transport selects blobs under source, including only HEAD.
            with build_worker.git_reader(source, True) as reader:
                for name, entry, _ in source_sync.git_entries(source, ignore, {}, commit):
                    kind, mode, _, value = entry
                    dest = tree / name
                    if kind == "dir":
                        dest.mkdir(exist_ok=True)
                    elif kind == "link":
                        build_worker.validate_link(name, value)
                        dest.symlink_to(value)
                    else:
                        build_worker.read_blob(reader, value, dest, check_cancel=lambda: None)
                        dest.chmod(mode)
        else:

            def excluded(parent, names):
                skip = []
                for name in names:
                    path = Path(parent) / name
                    if ignore(path.relative_to(source)) or path.resolve() in protected:
                        skip.append(name)
                    elif path.is_symlink():
                        build_worker.validate_link(str(path.relative_to(source)), os.readlink(path))
                return skip

            shutil.copytree(source, tree, dirs_exist_ok=True, symlinks=True, ignore=excluded)
        git(tree, "init", "-q")
        git(tree, "add", "-f", ".")
        git(tree, "commit", "--allow-empty", "-qm", "Initial snapshot")
        tree.rename(root)
    return root


def inspect(tree, path, offset, query):
    relative = Path(path)
    if offset < 0 or relative.is_absolute() or ".." in relative.parts or ".git" in relative.parts:
        raise ValueError("无效的源码路径或偏移量")
    file = (tree / relative).resolve()
    if not file.is_relative_to(tree) or ".git" in file.relative_to(tree).parts:
        raise ValueError("路径不在授权源码范围内")
    if file.is_dir():
        if query:
            with subprocess.Popen(
                ["git", "grep", "-n", "-F", "-e", query, "--", str(relative)],
                cwd=tree,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            ) as proc:
                try:
                    for _ in range(offset):
                        if not proc.stdout.read(1):
                            break
                    return proc.stdout.read(16384).decode(errors="replace")
                finally:
                    proc.terminate()
        return sorted(
            p.name + ("/" if p.is_dir() else "") for p in file.iterdir() if p.name != ".git"
        )[offset : offset + 200]
    if not file.is_file():
        raise ValueError("文件不存在")
    with file.open("rb") as f:
        f.seek(offset)
        return f.read(16384).decode(errors="replace")


def patch(tree, content, artifacts, iteration):
    if re.search(
        r"(?m)^(?:(?:new|deleted) file mode|new mode|old mode|index \S+) 120000$", content
    ):
        raise ValueError("任务补丁不能修改符号链接")
    git(tree, "apply", "--index", "--whitespace=nowarn", "-", data=content.encode())
    git(tree, "commit", "-qm", f"Candidate {iteration}")
    base = git(tree, "rev-list", "--max-parents=0", "HEAD").decode().strip()
    diff = git(tree, "diff", "--binary", base, "HEAD")
    name = f"iteration-{iteration}-{uuid4().hex}.patch"
    (private_dir(artifacts) / name).write_bytes(diff)
    return name
