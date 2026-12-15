"""``deployment-script``: the stdin/stdout protocol used for target-side scripts.

The remote side reads exactly one JSON line, keeps stdin open as a cancellation
channel, and must translate the child's fate into a stable exit code.  These
tests spawn the real ``remote_runner.py`` entry point as a subprocess, exactly
like the SSH client does.
"""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from conftest import REMOTE_RUNNER_PATH

TIMEOUT_MESSAGE = "测试系统上的部署命令运行超时，已终止"


def start(home, payload, env=None):
    process = subprocess.Popen(
        [sys.executable, str(REMOTE_RUNNER_PATH), "deployment-script"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env={"HOME": str(home), "PATH": os.environ["PATH"], **(env or {})},
    )
    process.stdin.write(json.dumps(payload).encode() + b"\n")
    process.stdin.flush()
    return process


def wait(process, timeout=30):
    """Wait for exit without closing stdin: EOF itself is a cancellation."""
    deadline = time.monotonic() + timeout
    while process.poll() is None:
        if time.monotonic() >= deadline:
            process.kill()
            process.communicate()
            raise AssertionError("deployment-script did not exit in time")
        time.sleep(0.01)
    try:
        process.stdin.close()
    except (BrokenPipeError, OSError):
        pass
    output = process.stdout.read()
    process.wait()
    return process.returncode, output


def test_payload_is_a_single_json_line_and_stdout_is_streamed(tmp_path):
    process = start(tmp_path, {"script": "echo one; echo two >&2\n", "env": {}, "timeout": 10})
    code, output = wait(process)
    assert code == 0
    assert output == b"one\ntwo\n"


def test_script_stdin_is_private_and_cannot_consume_the_protocol(tmp_path):
    # A command which reads stdin must not eat the remainder of the script, and
    # must not see the cancellation channel.
    script = 'read value || echo "read-failed:$?"\necho "value=[$value]"\n'
    process = start(tmp_path, {"script": script, "env": {}, "timeout": 10})
    code, output = wait(process)
    assert code == 0, output
    assert output == b"read-failed:1\nvalue=[]\n"


def test_multiline_script_runs_individually_not_via_stdin(tmp_path):
    script = "".join("echo line-%d\n" % index for index in range(5))
    process = start(tmp_path, {"script": script, "env": {}, "timeout": 10})
    code, output = wait(process)
    assert code == 0
    assert output == b"line-0\nline-1\nline-2\nline-3\nline-4\n"


def test_script_runs_in_the_login_home_and_applies_payload_env(tmp_path):
    # The controller already strips the environment before opening the SSH
    # channel; the helper inherits that environment and layers payload env on it.
    process = start(
        tmp_path,
        {"script": 'echo "HOME=$HOME FOO=$FOO INHERITED=$INHERITED"\n', "env": {"FOO": "bar"}, "timeout": 10},
        env={"INHERITED": "kept"},
    )
    code, output = wait(process)
    assert code == 0
    assert output == b"HOME=%s FOO=bar INHERITED=kept\n" % str(tmp_path).encode()


@pytest.mark.parametrize(
    "script, expected",
    [
        ("exit 3\n", 3),
        ("echo out\nexit 255\n", 255),
        ("kill -TERM $$\n", 143),
        ("kill -KILL $$\n", 137),
    ],
)
def test_exit_codes_are_reported_verbatim(tmp_path, script, expected):
    process = start(tmp_path, {"script": script, "env": {}, "timeout": 10})
    code, _ = wait(process)
    assert code == expected


def test_extra_stdin_bytes_mean_cancellation(tmp_path):
    process = start(tmp_path, {"script": "sleep 5; echo finished\n", "env": {}, "timeout": 10})
    time.sleep(0.5)
    process.stdin.write(b"x\n")
    process.stdin.flush()
    time.sleep(0.5)
    assert process.poll() == 130
    code, output = wait(process)
    assert code == 130
    assert b"finished" not in output


def test_stdin_eof_means_cancellation(tmp_path):
    process = start(tmp_path, {"script": "sleep 5; echo finished\n", "env": {}, "timeout": 10})
    time.sleep(0.5)
    process.stdin.close()
    code, output = wait(process)
    assert code == 130
    assert b"finished" not in output


def test_eof_immediately_after_payload_is_a_cancellation(tmp_path):
    payload = json.dumps({"script": "sleep 1; echo finished\n", "env": {}, "timeout": 10}).encode()
    process = subprocess.Popen(
        [sys.executable, str(REMOTE_RUNNER_PATH), "deployment-script"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env={"HOME": str(tmp_path), "PATH": os.environ["PATH"]},
    )
    process.stdin.write(payload + b"\n")
    process.stdin.close()
    output = process.stdout.read()
    process.wait()
    assert process.returncode == 130
    assert b"finished" not in output


def test_timeout_returns_124_with_a_message(tmp_path):
    process = start(tmp_path, {"script": "sleep 30\n", "env": {}, "timeout": 0.2})
    code, output = wait(process)
    assert code == 124
    assert TIMEOUT_MESSAGE.encode() in output


def test_timeout_kills_the_whole_process_group(tmp_path):
    pid_file = tmp_path / "child.pid"
    script = "sleep 60 & echo $! > %s\nsleep 60\n" % pid_file
    process = start(tmp_path, {"script": script, "env": {}, "timeout": 0.5})
    deadline = time.monotonic() + 10
    while not pid_file.exists() and time.monotonic() < deadline:
        time.sleep(0.02)
    assert pid_file.exists()
    child_pid = int(pid_file.read_text())
    code, _ = wait(process)
    assert code == 124
    time.sleep(0.2)
    assert not Path("/proc/%d" % child_pid).exists()


def test_strict_mode_is_the_default(tmp_path):
    process = start(tmp_path, {"script": "false\necho after\n", "env": {}, "timeout": 10})
    code, output = wait(process)
    assert code == 1
    assert b"after" not in output


def test_strict_mode_enables_pipefail(tmp_path):
    process = start(tmp_path, {"script": "false | true\necho after\n", "env": {}, "timeout": 10})
    code, output = wait(process)
    assert code == 1
    assert b"after" not in output


def test_non_strict_mode_relaxes_errexit_and_pipefail(tmp_path):
    payload = {"script": "false | true\necho after\n", "env": {}, "timeout": 10, "strict": False}
    process = start(tmp_path, payload)
    code, output = wait(process)
    assert code == 0
    assert output == b"after\n"


def test_cancel_kills_the_whole_process_group(tmp_path):
    pid_file = tmp_path / "child.pid"
    script = "sleep 60 & echo $! > %s\nsleep 60\n" % pid_file
    process = start(tmp_path, {"script": script, "env": {}, "timeout": 30})
    deadline = time.monotonic() + 10
    while not pid_file.exists() and time.monotonic() < deadline:
        time.sleep(0.02)
    assert pid_file.exists()
    child_pid = int(pid_file.read_text())
    process.stdin.write(b"cancel\n")
    process.stdin.flush()
    code, _ = wait(process)
    assert code == 130
    time.sleep(0.2)
    assert not Path("/proc/%d" % child_pid).exists()


def test_a_failed_payload_exits_non_zero(tmp_path):
    process = subprocess.Popen(
        [sys.executable, str(REMOTE_RUNNER_PATH), "deployment-script"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env={"HOME": str(tmp_path), "PATH": os.environ["PATH"]},
    )
    output, _ = process.communicate(b"not json\n")
    assert process.returncode != 0


def test_payload_with_unicode_commands(tmp_path):
    process = start(tmp_path, {"script": "echo '雪 山'\n", "env": {}, "timeout": 10})
    code, output = wait(process)
    assert code == 0
    assert output.decode() == "雪 山\n"
