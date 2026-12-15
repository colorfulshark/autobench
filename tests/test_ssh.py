import asyncio
import hashlib
import json
import os
import socket
from contextlib import asynccontextmanager
from types import SimpleNamespace

import asyncssh
import pytest
from pydantic import ValidationError

from autobench import remote_runner
from autobench.config import SOCKS5Proxy
from autobench.errors import (
    AuthenticationFailed,
    ChecksumError,
    ConnectionLost,
    RemoteError,
    UncertainSubmission,
)
from autobench.ssh import RemoteClient, validate_inventory


@pytest.mark.parametrize(
    "error,reason",
    [
        (TimeoutError, "超时"),
        (ConnectionResetError, "连接被重置"),
        (ConnectionRefusedError, "连接被拒绝"),
    ],
)
async def test_ssh_connect_diagnostics_hide_peer_details(config, monkeypatch, error, reason):
    client = RemoteClient(config.machines[0], None, config.policy)
    client.ssh.verify_host_key = False

    async def fail(**kwargs):
        raise error("private transport detail")

    monkeypatch.setattr(asyncssh, "connect", fail)
    with pytest.raises(ConnectionLost, match=reason) as failure:
        await client.probe()
    assert "private transport detail" not in str(failure.value)


@pytest.mark.parametrize("timeout", [False, True])
async def test_ssh_lock_failure_precedes_command(config, monkeypatch, timeout):
    client = RemoteClient(config.machines[0], None, config.policy)

    async def readline():
        if timeout:
            raise TimeoutError
        return ""

    @asynccontextmanager
    async def process():
        yield SimpleNamespace(stdout=SimpleNamespace(readline=readline))

    async def create_process(command):
        return process()

    @asynccontextmanager
    async def connection():
        yield SimpleNamespace(create_process=create_process)

    monkeypatch.setattr(client, "connection", connection)
    with pytest.raises(ConnectionLost, match="远端操作锁"):
        await client.deploy_with_lock("/work", "boot", lambda _: pytest.fail("unexpected command"))


@pytest.mark.parametrize(
    "action, stdout, exit_status, error, message",
    [
        ("switch", "", None, UncertainSubmission, "reboot acknowledgement"),
        ("switch", '{"ok":', 0, UncertainSubmission, "reboot acknowledgement"),
        ("switch", '{"ok":true}', 0, UncertainSubmission, "reboot acknowledgement"),
        ("switch", '{"ok":false,"error":"BootNext conflict"}', 1, RemoteError, "BootNext conflict"),
        ("probe", "", -1, ConnectionLost, "SSH command ended"),
        ("probe", "login banner", 0, RemoteError, "remote helper did not return JSON"),
    ],
)
async def test_ssh_rpc_classifies_unacknowledged_reboots(
    config, monkeypatch, action, stdout, exit_status, error, message
):
    client = RemoteClient(config.machines[0], None, config.policy)

    async def run(*args, **kwargs):
        return SimpleNamespace(stdout=stdout, exit_status=exit_status)

    @asynccontextmanager
    async def connection():
        yield SimpleNamespace(run=run)

    monkeypatch.setattr(client, "connection", connection)
    with pytest.raises(error, match=message):
        await client.call(action)


@pytest.fixture
async def socks_server():
    state = SimpleNamespace(
        requests=[],
        passwords=[],
        tasks=set(),
        writers=set(),
        auth=False,
        malformed=False,
        disconnect=False,
        reject=False,
        stall=False,
        delay=0,
        accepted=asyncio.Event(),
        closed=asyncio.Event(),
    )

    async def relay(reader, writer):
        try:
            while block := await reader.read(65536):
                writer.write(block)
                await writer.drain()
        finally:
            writer.close()

    async def handle(reader, writer):
        task = asyncio.current_task()
        state.tasks.add(task)
        state.writers.add(writer)
        upstream = None
        try:
            version, count = await reader.readexactly(2)
            assert version == 5
            methods = await reader.readexactly(count)
            state.accepted.set()
            if state.disconnect:
                return
            if state.malformed:
                writer.write(b"\x04\x00")
                await writer.drain()
                return
            if state.stall:
                await reader.read()
                return
            await asyncio.sleep(state.delay)
            method = 2 if state.auth else 0
            writer.write(bytes([5, method if method in methods else 255]))
            await writer.drain()
            if method not in methods:
                return
            if state.auth:
                version, size = await reader.readexactly(2)
                assert version == 1
                username = await reader.readexactly(size)
                size = (await reader.readexactly(1))[0]
                password = await reader.readexactly(size)
                state.passwords.append((username, password))
                valid = (username, password) == (b"proxy-user", b"proxy-secret")
                writer.write(bytes([1, 0 if valid else 1]))
                await writer.drain()
                if not valid:
                    return
            version, command, reserved, kind = await reader.readexactly(4)
            assert (version, command, reserved) == (5, 1, 0)
            if kind == 3:
                size = (await reader.readexactly(1))[0]
                host = (await reader.readexactly(size)).decode("ascii")
            else:
                size, family = (4, socket.AF_INET) if kind == 1 else (16, socket.AF_INET6)
                host = socket.inet_ntop(family, await reader.readexactly(size))
            port = int.from_bytes(await reader.readexactly(2), "big")
            state.requests.append((host, port))
            if state.reject:
                writer.write(b"\x05\x05\x00\x01" + b"\x00" * 6)
                await writer.drain()
                return
            target = "127.0.0.1" if host == "target.internal.invalid" else host
            remote_reader, upstream = await asyncio.open_connection(target, port)
            writer.write(b"\x05\x00\x00\x01" + b"\x00" * 6)
            await writer.drain()
            async with asyncio.TaskGroup() as group:
                group.create_task(relay(reader, upstream))
                group.create_task(relay(remote_reader, writer))
        except (OSError, asyncio.IncompleteReadError):
            pass
        finally:
            for stream in (writer, upstream):
                if stream is not None:
                    stream.close()
                    try:
                        await stream.wait_closed()
                    except OSError:
                        pass
            state.writers.discard(writer)
            state.tasks.discard(task)
            state.closed.set()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    state.port = server.sockets[0].getsockname()[1]
    try:
        yield state
    finally:
        server.close()
        # On Python 3.13 wait_closed also waits for open client connections.
        for writer in state.writers:
            writer.close()
        tasks = list(state.tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await server.wait_closed()


@pytest.fixture(params=["direct", "socks5", "socks5-auth"])
async def ssh_server(tmp_path, config, socks_server, request):
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    client_key = asyncssh.generate_private_key("ssh-ed25519")
    fault = {"drop": False, "offsets": [], "passwords": [], "public_keys": 0}

    class Server(asyncssh.SSHServer):
        def begin_auth(self, username):
            return True

        def password_auth_supported(self):
            return True

        def public_key_auth_supported(self):
            return True

        def validate_password(self, username, password):
            fault["passwords"].append(password)
            return username == "bench" and password == "correct-password"

        def validate_public_key(self, username, key):
            fault["public_keys"] += 1
            return key == client_key.convert_to_public()

    class SFTP(asyncssh.SFTPServer):
        def read(self, file_obj, offset, size):
            fault["offsets"].append(offset)
            if fault["drop"] and offset >= 128 * 1024:
                fault["drop"] = False
                self.connection.abort()
                raise asyncssh.SFTPFailure("injected disconnect")
            return super().read(file_obj, offset, size)

    async def process(process):
        if process.command.endswith(" deployment-script"):
            home = tmp_path / "target-home"
            home.mkdir(exist_ok=True)
            child = await asyncio.create_subprocess_shell(
                process.command,
                env={"HOME": str(home), "PATH": os.environ["PATH"]},
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            await process.redirect(stdin=child.stdin, stdout=child.stdout)
            process.exit(await child.wait())
            await process.wait_closed()
            return
        if process.command.startswith(("cd ", "scp -t ")):
            child = await asyncio.create_subprocess_shell(
                process.command,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            await process.redirect(stdin=child.stdin, stdout=child.stdout, stderr=child.stderr)
            process.exit(await child.wait())
            await process.wait_closed()
            return
        if process.command.startswith("mkdir -p -- "):
            child = await asyncio.create_subprocess_shell(
                process.command,
                stdin=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )

            async def feed():
                try:
                    while chunk := await process.stdin.read(65536):
                        child.stdin.write(chunk)
                        await child.stdin.drain()
                    child.stdin.close()
                except (BrokenPipeError, ConnectionResetError):
                    pass

            writer = asyncio.create_task(feed())
            try:
                process.stderr.write(await child.stderr.read())
                process.exit(await child.wait())
            finally:
                writer.cancel()
                await asyncio.gather(writer, return_exceptions=True)
            return
        deployment_lock = " deployment-lock " in process.command
        staging = process.command.endswith(" stage")
        child = await asyncio.create_subprocess_shell(
            process.command,
            stdin=asyncio.subprocess.PIPE if deployment_lock or staging else None,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        if deployment_lock:
            process.stdout.write(await child.stdout.readline())
            await process.stdin.read()
        stdout, stderr = await child.communicate(await process.stdin.read() if staging else None)
        process.stdout.write(stdout)
        process.stderr.write(stderr)
        process.exit(child.returncode)

    listener = await asyncssh.create_server(
        Server,
        "127.0.0.1",
        0,
        server_host_keys=[host_key],
        process_factory=process,
        encoding=None,
        sftp_factory=SFTP,
    )
    port = listener.get_port()
    known = tmp_path / "server_known_hosts"
    known.write_text(f"[127.0.0.1]:{port} " + host_key.export_public_key().decode())
    private = tmp_path / "client_key"
    private.write_bytes(client_key.export_private_key())
    private.chmod(0o600)
    machine = config.machines[0].model_copy(deep=True)
    machine.ssh.host, machine.ssh.port = "127.0.0.1", port
    machine.ssh.known_hosts, machine.ssh.agent = known, False
    machine.ssh.client_keys = [private]
    if request.param != "direct":
        machine.ssh.proxy = SOCKS5Proxy(host="127.0.0.1", port=socks_server.port)
        if request.param == "socks5-auth":
            socks_server.auth = True
            machine.ssh.proxy.username = "proxy-user"
            machine.ssh.proxy.password = "proxy-secret"
    client = RemoteClient(machine, None, config.policy)
    try:
        yield client, fault
    finally:
        listener.close()
        await listener.wait_closed()


async def test_public_key_auth_and_real_remote_helper(ssh_server):
    client, fault = ssh_server
    probe = await client.probe()
    assert probe["boot_id"] and probe["python"] >= [3, 8]
    assert fault["public_keys"] > 0 and fault["passwords"] == []


async def test_deployment_lock_guards_local_callback_on_verified_boot(ssh_server, tmp_path):
    client, _ = ssh_server
    root = tmp_path / "remote"
    boot_id = (await client.probe())["boot_id"]
    entered = []

    async def deploy(connection):
        assert connection is not None
        with pytest.raises(BlockingIOError):
            remote_runner.lock(root / "reservation.lock")
        entered.append(True)

    await client.deploy_with_lock(str(root), boot_id, deploy)
    with remote_runner.lock(root / "reservation.lock"):
        pass
    with pytest.raises(RemoteError, match="启动 ID"):
        await client.deploy_with_lock(str(root), "stale", deploy)

    (root / "reservation.json").write_text('{"job_id":"fixture"}')
    with pytest.raises(RemoteError, match="测试任务"):
        await client.deploy_with_lock(str(root), boot_id, deploy)
    assert entered == [True]


async def test_remote_bash_pipeline_status(ssh_server):
    client, _ = ssh_server
    script = "yes sample | head -n 1; echo done"
    output = bytearray()

    def collect(chunk):
        output.extend(chunk)

    async with client.connection() as connection:
        code = await client.run_deploy_command(connection, script, {}, collect, 5)
        assert code == 141
        assert output == b"sample\n"
        output.clear()
        code = await client.run_deploy_command(connection, script, {}, collect, 5, strict=False)
        assert code == 0
        assert output == b"sample\ndone\n"


async def test_cancel_deploy_stops_remote_shell_before_unlocking(ssh_server, tmp_path):
    client, _ = ssh_server
    root = tmp_path / "remote"
    boot_id = (await client.probe())["boot_id"]
    started = asyncio.Event()

    async def deploy(connection):
        await client.run_deploy_command(
            connection,
            "echo $$ > shell.pid; echo running; sleep 30; touch finished",
            {},
            lambda **kw: started.set(),
            60,
        )

    task = asyncio.create_task(client.deploy_with_lock(str(root), boot_id, deploy))
    await asyncio.wait_for(started.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 5)
    with remote_runner.lock(root / "reservation.lock"):
        with pytest.raises(ProcessLookupError):
            os.kill(int((tmp_path / "target-home/shell.pid").read_text()), 0)
    assert not (tmp_path / "target-home/finished").exists()


async def test_cancel_tar_transfer_skips_remaining_files(ssh_server, tmp_path):
    from autobench.deploy_files import DeployFile, transfer_files

    client, _ = ssh_server
    dest = tmp_path / "target"
    (tmp_path / "large").write_bytes(os.urandom(2 * 1024 * 1024))
    (tmp_path / "next").touch()
    files = [DeployFile(source=name, target_dir=str(dest)) for name in ("large", "next")]
    started = asyncio.Event()

    def progress(**kw):
        if kw.get("transfer_bytes"):
            started.set()

    async with client.connection() as connection:
        task = asyncio.create_task(transfer_files(files, tmp_path, None, connection, progress))
        await asyncio.wait_for(started.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)
    assert not (dest / "next").exists()


async def test_password_authentication(ssh_server):
    client, fault = ssh_server
    client.ssh.client_keys = []
    client.ssh.password = "correct-password"
    assert (await client.probe())["boot_id"]
    assert fault["passwords"] == ["correct-password"]


async def test_bad_password_and_host_key_rejected(ssh_server):
    client, fault = ssh_server
    client.ssh.client_keys = []
    client.ssh.password = "wrong-password"
    with pytest.raises(AuthenticationFailed) as failure:
        await client.probe()
    assert "wrong-password" not in str(failure.value)
    assert "wrong-password" in fault["passwords"]
    replacement = asyncssh.generate_private_key("ssh-ed25519")
    client.ssh.known_hosts.write_text(
        f"[127.0.0.1]:{client.ssh.port} " + replacement.export_public_key().decode()
    )
    with pytest.raises(AuthenticationFailed):
        await client.probe()


async def test_remote_payload_is_shell_literal(ssh_server, tmp_path):
    client, _ = ssh_server
    marker = tmp_path / "must-not-exist"
    strange = tmp_path / ("dir-$(touch " + str(marker).replace("/", "_") + ")-`id`-$HOME")
    job_id = "b" * 32
    directory = strange / "jobs" / job_id
    source = tmp_path / "source"
    source.write_bytes(b"source")
    manifest = {
        "value": "$(touch %s)\n'\"$HOME`id`" % marker,
        "init_command": "echo '多行'\n" * 6000,
        "source_path": str(source),
        "source_sha256": hashlib.sha256(b"source").hexdigest(),
    }
    await client.call("stage", {"job_id": job_id, "job_dir": str(directory), "manifest": manifest})
    assert json.loads((directory / "manifest.json").read_text()) == manifest
    assert not marker.exists()


def inventory_for(path):
    data = path.read_bytes()
    return {
        "schema_version": 1,
        "files": [
            {"path": path.name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        ],
    }


async def test_real_sftp_disconnect_resume_and_atomic_commit(ssh_server, tmp_path):
    client, fault = ssh_server
    remote = tmp_path / "remote-job"
    (remote / "artifacts").mkdir(parents=True)
    data = b"0123456789abcdef" * 150000
    source = remote / "artifacts/data.bin"
    source.write_bytes(data)
    destination = tmp_path / "2026-11-03_14-30-25/host1/os1/ub/round-001"
    partial = destination.with_name("round-001.partial")
    partial.mkdir(parents=True)
    (partial / "data.bin").write_bytes(data[:65536])
    fault["drop"] = True
    inventory = inventory_for(source)
    with pytest.raises(ConnectionLost):
        await client.download(str(remote), inventory, destination)
    assert not destination.exists()
    await client.download(str(remote), inventory, destination)
    assert (destination / "data.bin").read_bytes() == data
    assert 65536 in fault["offsets"]
    assert {path.name for path in destination.iterdir()} == {"data.bin"}
    assert not partial.exists()


async def test_corrupt_partial_restarts_only_bad_file(ssh_server, tmp_path):
    client, _ = ssh_server
    remote = tmp_path / "remote"
    (remote / "artifacts").mkdir(parents=True)
    source = remote / "artifacts/result.txt"
    source.write_bytes(b"actual-result")
    partial = tmp_path / "result.partial"
    partial.mkdir()
    (partial / "result.txt").write_bytes(b"wrong")
    destination = tmp_path / "result"
    inventory = inventory_for(source)
    with pytest.raises(ChecksumError):
        await client.download(str(remote), inventory, destination)
    assert not (partial / "result.txt").exists()
    await client.download(str(remote), inventory, destination)
    assert (destination / "result.txt").read_bytes() == b"actual-result"


async def test_atomic_source_upload(ssh_server, tmp_path):
    client, _ = ssh_server
    source = tmp_path / "upload-source"
    source.write_bytes(b"archive-content")
    destination = tmp_path / "upload-target" / "archive.tar"
    await client.upload(source, str(destination))
    assert destination.read_bytes() == source.read_bytes()
    assert not list(destination.parent.glob("*.upload-*"))


@pytest.mark.parametrize("name", ["../escape", "/etc/passwd", "a/../../escape"])
def test_inventory_traversal_rejected(name):
    with pytest.raises(RemoteError):
        validate_inventory(
            {"schema_version": 1, "files": [{"path": name, "size": 0, "sha256": "0" * 64}]}
        )


@pytest.fixture
async def proxied_client(ssh_server, socks_server):
    client, fault = ssh_server
    socks_server.auth = False
    client.ssh.proxy = SOCKS5Proxy(host="127.0.0.1", port=socks_server.port)
    client.ssh.host = "target.internal.invalid"
    client.ssh.known_hosts.write_text(
        client.ssh.known_hosts.read_text().replace("127.0.0.1", client.ssh.host)
    )
    return client, fault


async def test_proxy_resolves_target_and_checks_target_key(proxied_client, socks_server):
    client, _ = proxied_client
    assert (await client.probe())["boot_id"]
    assert socks_server.requests == [(client.ssh.host, client.ssh.port)]
    replacement = asyncssh.generate_private_key("ssh-ed25519")
    client.ssh.known_hosts.write_text(
        f"[{client.ssh.host}]:{client.ssh.port} " + replacement.export_public_key().decode()
    )
    with pytest.raises(AuthenticationFailed):
        await client.probe()


async def test_proxy_checks_host_key_alias(proxied_client):
    client, _ = proxied_client
    client.ssh.host_key_alias = "bench-alias"
    client.ssh.known_hosts.write_text(
        client.ssh.known_hosts.read_text().replace(client.ssh.host, "bench-alias")
    )
    assert (await client.probe())["boot_id"]


async def test_proxy_address_is_not_target_identity(proxied_client):
    client, _ = proxied_client
    # This valid server key is only trusted for the proxy IP, not the target hostname.
    client.ssh.known_hosts.write_text(
        client.ssh.known_hosts.read_text().replace(client.ssh.host, "127.0.0.1")
    )
    with pytest.raises(AuthenticationFailed):
        await client.probe()


async def test_proxy_rejects_without_direct_fallback(ssh_server, socks_server):
    client, _ = ssh_server
    client.ssh.proxy = SOCKS5Proxy(host="127.0.0.1", port=socks_server.port)
    socks_server.auth = False
    socks_server.reject = True
    with pytest.raises(ConnectionLost, match="SOCKS5 proxy"):
        await client.probe()
    assert socks_server.requests == [(client.ssh.host, client.ssh.port)]


async def test_proxy_bad_password_is_sanitized(proxied_client, socks_server):
    client, _ = proxied_client
    socks_server.auth = True
    client.ssh.proxy.username = "proxy-user"
    client.ssh.proxy.password = "wrong-proxy-password"
    with pytest.raises(ConnectionLost, match="SOCKS5 proxy") as failure:
        await client.probe()
    assert "wrong-proxy-password" not in str(failure.value)
    assert "wrong-proxy-password" not in repr(client.ssh)
    assert socks_server.requests == []


@pytest.mark.parametrize("password", [None, "", "x" * 256, "秘密"])
async def test_proxy_invalid_password_fails_before_connecting(
    proxied_client, socks_server, password
):
    client, _ = proxied_client
    with pytest.raises(ValidationError, match="SOCKS5 proxy"):
        client.ssh.proxy = SOCKS5Proxy(
            host="127.0.0.1", port=socks_server.port, username="proxy-user", password=password
        )
    assert not socks_server.accepted.is_set()


async def test_proxy_password_can_be_updated(proxied_client, socks_server):
    client, _ = proxied_client
    socks_server.auth = True
    client.ssh.proxy.username = "proxy-user"
    client.ssh.proxy.password = "wrong-proxy-password"
    with pytest.raises(ConnectionLost):
        await client.probe()
    client.ssh.proxy.password = "proxy-secret"
    assert (await client.probe())["boot_id"]
    assert socks_server.passwords[-1] == (b"proxy-user", b"proxy-secret")


@pytest.mark.parametrize("cancel", [False, True])
async def test_proxy_handshake_timeout_and_cancel_close_socket(
    proxied_client, socks_server, cancel
):
    client, _ = proxied_client
    socks_server.stall = True
    client.policy = client.policy.model_copy(update={"connect_timeout": 0.1})
    task = asyncio.create_task(client.probe())
    await asyncio.wait_for(socks_server.accepted.wait(), 2)
    if cancel:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        with pytest.raises(ConnectionLost, match="SOCKS5 proxy"):
            await task
    await asyncio.wait_for(socks_server.closed.wait(), 2)
    assert not socks_server.writers


@pytest.mark.parametrize("cancel", [False, True])
async def test_proxy_and_ssh_share_timeout_and_close_socket(
    proxied_client, socks_server, monkeypatch, cancel
):
    client, _ = proxied_client
    socks_server.delay = 0.2
    client.policy = client.policy.model_copy(update={"connect_timeout": 0.4})
    started = asyncio.Event()
    sockets = []

    async def stalled_connect(**kwargs):
        sockets.append(kwargs["sock"])
        started.set()
        await asyncio.sleep(0.3)
        pytest.fail("SSH handshake exceeded the shared connection budget")

    monkeypatch.setattr(asyncssh, "connect", stalled_connect)
    task = asyncio.create_task(client.probe())
    await asyncio.wait_for(started.wait(), 2)
    if cancel:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        with pytest.raises(ConnectionLost, match="SSH connection through SOCKS5 proxy"):
            await task
    assert sockets[0].fileno() == -1
    await asyncio.wait_for(socks_server.closed.wait(), 2)


async def test_connection_timeout_does_not_limit_operations(proxied_client):
    client, _ = proxied_client
    client.policy = client.policy.model_copy(update={"connect_timeout": 0.2})
    async with client.connection() as connection:
        await asyncio.sleep(0.25)
        result = await connection.run("printf still-connected", check=True)
        assert result.stdout == "still-connected"


async def test_proxy_unavailable_does_not_fall_back(ssh_server, socks_server):
    client, _ = ssh_server
    # A live direct endpoint must remain unused when its configured proxy is unavailable.
    server = await asyncio.start_server(lambda r, w: w.close(), "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    server.close()
    await server.wait_closed()
    client.ssh.proxy = SOCKS5Proxy(host="127.0.0.1", port=port)
    with pytest.raises(ConnectionLost, match="SOCKS5 proxy"):
        await client.probe()


@pytest.mark.parametrize("failure", ["malformed", "disconnect"])
async def test_proxy_negotiation_failure_closes_socket(proxied_client, socks_server, failure):
    client, _ = proxied_client
    setattr(socks_server, failure, True)
    with pytest.raises(ConnectionLost, match="SOCKS5 proxy"):
        await client.probe()
    await asyncio.wait_for(socks_server.closed.wait(), 2)
    assert not socks_server.writers


@pytest.mark.parametrize("known_state", ["missing", "wrong", "invalid"])
async def test_ignored_host_key_allows_rpc_and_sftp(ssh_server, tmp_path, monkeypatch, known_state):
    client, fault = ssh_server
    client.ssh.verify_host_key = False
    client.ssh.host_key_alias = "unused-host-alias"
    if known_state == "missing":
        client.ssh.known_hosts.unlink()
    elif known_state == "wrong":
        key = asyncssh.generate_private_key("ssh-ed25519")
        client.ssh.known_hosts.write_text(
            f"[127.0.0.1]:{client.ssh.port} " + key.export_public_key().decode()
        )
    else:
        client.ssh.known_hosts.write_text("not a valid known_hosts file")

    def forbidden_read(*args, **kwargs):
        raise AssertionError("known_hosts must not be read when verification is disabled")

    monkeypatch.setattr(asyncssh, "read_known_hosts", forbidden_read)
    assert (await client.probe())["boot_id"]
    source = tmp_path / "payload.txt"
    source.write_text("verified transport without host-key verification")
    destination = tmp_path / "uploaded" / "payload.txt"
    await client.upload(source, str(destination))
    assert destination.read_text() == source.read_text()
    assert fault["public_keys"] > 0


async def test_ignored_host_key_still_rejects_bad_password_and_key(ssh_server, tmp_path):
    client, _ = ssh_server
    client.ssh.verify_host_key = False
    client.ssh.known_hosts = tmp_path / "no-hosts"
    client.ssh.client_keys = []
    client.ssh.password = "wrong-password"
    with pytest.raises(AuthenticationFailed):
        await client.probe()
    unauthorized = tmp_path / "unauthorized-key"
    unauthorized.write_bytes(asyncssh.generate_private_key("ssh-ed25519").export_private_key())
    client.ssh.password = None
    client.ssh.client_keys = [unauthorized]
    with pytest.raises(AuthenticationFailed):
        await client.probe()


async def test_common_archive_resumes_then_is_verified_without_redownload(ssh_server, tmp_path):
    client, fault = ssh_server
    remote = tmp_path / "remote-build"
    (remote / "artifacts").mkdir(parents=True)
    source = remote / "artifacts/build.stdout"
    data = b"build log\n" * 200000
    source.write_bytes(data)
    inventory = inventory_for(source)
    destination = tmp_path / "results/host1/os1/ub"
    partial = destination.with_name("ub.partial")
    partial.mkdir(parents=True)
    (partial / "build.stdout").write_bytes(data[:65536])
    fault["drop"] = True
    with pytest.raises(ConnectionLost):
        await client.download(str(remote), inventory, destination)
    assert not destination.exists()
    await client.download(str(remote), inventory, destination)
    assert (destination / "build.stdout").read_bytes() == data
    assert not partial.exists()
    # Existing rounds are outside the common inventory and must survive verification.
    round_dir = destination / "round-001"
    round_dir.mkdir()
    (round_dir / "run.stdout").write_text("result")
    offsets = list(fault["offsets"])
    await client.download(str(remote), inventory, destination)
    assert fault["offsets"] == offsets
    assert (round_dir / "run.stdout").read_text() == "result"


@pytest.mark.parametrize("outcome", ["succeeded", "failed", "cancelled", "cancelled-before-start"])
async def test_real_archives_omit_removed_outputs(
    ssh_server, config, tmp_path, outcome, monkeypatch
):
    import io
    import signal
    import time
    import zipfile
    from pathlib import PurePosixPath

    from conftest import REMOVED_OUTPUTS, assert_no_removed_outputs, source_archive
    from fastapi.testclient import TestClient
    from test_runner import completed_worker, launch, manifest_for

    from autobench import remote_runner as rr
    from autobench.config import inspect_archive
    from autobench.scheduler import Scheduler
    from autobench.storage import Store
    from autobench.web import create_app

    client, _ = ssh_server
    if outcome == "failed":
        benchmark = config.benchmarks[0]
        source_archive(benchmark.source_archive, make="all:\n\t@echo failed >&2\n\t@exit 7\n")
        benchmark.source_sha256 = None
        inspect_archive(benchmark)
    elif outcome == "cancelled":
        config.policy.settle_seconds = 60
    store = Store(config.policy.state_dir)
    run_id = store.create(config)
    job = store.jobs(run_id)[0]
    directory, manifest, payload = manifest_for(config, tmp_path, job_id=job["id"])
    if outcome == "cancelled-before-start":
        monkeypatch.setattr(
            rr, "service", lambda _: {"LoadState": "not-found", "ActiveState": "inactive"}
        )
        assert rr.cancel(payload)["state"]["status"] == "cancelled"
    elif outcome == "cancelled":
        process = launch(directory)
        try:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                if rr.read_json(directory / "state.json", {}).get("status") == "stabilizing":
                    break
                await asyncio.sleep(0.01)
            assert rr.read_json(directory / "state.json")["status"] == "stabilizing"
            process.send_signal(signal.SIGTERM)
            await asyncio.to_thread(process.communicate, timeout=15)
            assert process.returncode == 1
        finally:
            if process.poll() is None:
                process.kill()
                await asyncio.to_thread(process.communicate)
    else:
        await asyncio.to_thread(
            completed_worker, directory, expected=0 if outcome == "succeeded" else 1
        )
    expected_outcome = "cancelled" if outcome == "cancelled-before-start" else outcome
    state = rr.read_json(directory / "state.json")
    assert state["status"] == expected_outcome
    assert_no_removed_outputs(directory.parent.parent)
    root = config.policy.output_dir / run_id
    common = root / "host1/os1/ub"
    round_dir = common / "round-001"
    store.update(job["id"], remote_dir=str(directory))
    rr.atomic_json(directory.parent.parent / "reservation.json", {"job_id": job["id"]})
    remote = rr.terminal_status(directory, manifest, state)
    await Scheduler(store, run_id, report=lambda _: None).collect(
        client, store.job(job["id"]), remote
    )
    archived = store.job(job["id"])
    assert archived["status"] == expected_outcome and archived["details"]["archived"]
    assert rr.read_json(directory / "collected.json")["time"]
    assert not (directory.parent.parent / "reservation.json").exists()
    assert not round_dir.with_name("round-001.partial").exists()
    store.close()
    assert_no_removed_outputs(root)
    assert (common / "build.json").is_file() and round_dir.is_dir()
    if outcome in {"failed", "cancelled-before-start"}:
        assert remote["inventory"]["files"] == []
        assert list(round_dir.iterdir()) == []
    else:
        environment = rr.read_json(round_dir / "run-environment.json")
        assert environment["UB_RESULTDIR"] == str(directory / "artifacts/results")
        if outcome == "succeeded":
            assert environment == rr.read_json(round_dir / "results/observed.json")
    assert not (common / "ready.json").exists()
    assert not (common / "artifacts.json").exists()
    # The normal file API and ZIP expose precisely the generated files, without filters.
    with TestClient(
        create_app(base_dir=tmp_path, state_dir=config.policy.state_dir),
        base_url="http://127.0.0.1:8765",
    ) as web:
        url = f"/api/runs/{run_id}"
        items = web.get(url + "/artifacts").json()
        expected = {path.relative_to(root).as_posix() for path in root.rglob("*") if path.is_file()}
        assert {item["path"] for item in items} == expected
        assert not {PurePosixPath(item["path"]).name for item in items} & REMOVED_OUTPUTS
        response = web.get(url + "/archive")
        assert response.status_code == 200
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            assert set(archive.namelist()) == {f"{run_id}/{name}" for name in expected}
            assert not {PurePosixPath(name).name for name in archive.namelist()} & REMOVED_OUTPUTS


@pytest.mark.parametrize("reply", ["", '{"pid":', "{}"])
async def test_incomplete_build_acknowledgement_watches_original_job(config, tmp_path, reply):
    from autobench.remote_build import Builder, RemoteBuild

    calls = []

    async def run(command, timeout):
        calls.append(command)
        stdout = (
            json.dumps(dict(root="/build", dirty=False, manifest={}, tools=[]))
            if len(calls) == 1
            else reply
        )
        return SimpleNamespace(exit_status=0, stdout=stdout, stderr="")

    @asynccontextmanager
    async def connection():
        yield SimpleNamespace(run=run)

    async def upload(*args):
        pass

    async def watch(conn):
        assert remote.submitted and str(remote.job) == "/build/jobs/original"
        return 0

    builder = Builder(name="builder", ssh=config.machines[0].ssh)
    remote = RemoteBuild(
        builder, config.policy, tmp_path, SimpleNamespace(name="lib"), "original", lambda **kw: None
    )
    remote.client.connection = connection
    remote.upload = upload
    remote.watch = watch
    assert await remote.run(tmp_path, set()) == 0
    assert len(calls) == 2 and " start /build original " in calls[-1]


async def test_remote_build_incremental_and_reconnect(ssh_server, tmp_path):
    from pathlib import Path
    from uuid import uuid4

    from autobench.build_deploy import Software
    from autobench.remote_build import Builder, RemoteBuild, probe

    client, fault = ssh_server
    builder = Builder(name="builder", ssh=client.ssh, root=str(tmp_path / "builder's root"))
    assert (await probe(builder, client.policy))["free"] > 0
    source = tmp_path / "local"
    source.mkdir()
    (source / ".git").mkdir()
    (source / ".git/config").write_text("ignored")
    (source / "test.tmp").touch()
    (source / ".config").write_text("first")
    (source / "delete").touch()
    (source / "file").write_text("data")
    (source / "file").chmod(0o755)
    (source / "link").symlink_to("file")
    software = Software(
        name="linux",
        source_dir=str(source),
        builder=builder.name,
        excludes=["*.tmp"],
        build_command="""test -x link
test ! -e .git
test ! -e test.tmp
cat .config >> cache
echo stderr >&2
head -c 300000 /dev/zero""",
    )
    changes = []

    def run():
        return RemoteBuild(
            builder, client.policy, tmp_path, software, uuid4().hex, lambda **kw: changes.append(kw)
        )

    first = run()
    fault["drop"] = True
    assert await first.run(source, set()) == 0
    assert any(c.get("phase") == "reconnecting" for c in changes)
    assert max(c.get("transferred", 0) for c in changes) == len("firstdata")
    assert b"".join(c.get("chunk", b"") for c in changes) == b"stderr\n" + bytes(300000)
    remote = Path(first.root) / "src"
    assert not (source / "cache").exists()
    assert (remote / "cache").read_text() == "first"
    assert (remote / "link").is_symlink()
    (source / ".config").write_text("second")
    (source / "delete").unlink()
    changes.clear()
    second = run()
    assert await second.run(source, set()) == 0
    assert next(c["sync"] for c in changes if "sync" in c) == {"files": 1, "bytes": 6, "removed": 1}
    assert not (remote / "delete").exists()
    assert (remote / "cache").read_text() == "firstsecond"
    await first.latest()
    assert first.run_id == second.run_id
    (remote / "file").unlink()
    (remote / ".config").write_text("changed remotely")
    changes.clear()
    assert await run().run(source, set()) == 0
    assert next(c["sync"] for c in changes if "sync" in c)["files"] == 2
    assert (remote / ".config").read_text() == "second"
    assert (remote / "file").read_text() == "data"
    software.build_command = "echo fail >&2\nexit 23"
    assert await run().run(source, set()) == 23
    with pytest.raises(RemoteError, match="没有可用的成功构建"):
        await first.latest()


@pytest.mark.parametrize("cancel", [False, True])
async def test_remote_build_web_restart_and_target_deploy(
    ssh_server, config, tmp_path, monkeypatch, cancel
):
    from pathlib import Path

    import httpx
    from test_scheduler import FakeRemote, World

    from autobench.web import create_app

    client, _ = ssh_server
    world = World(config)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)

    async def deploy_with_lock(self, root, boot_id, deploy):
        async with client.connection() as connection:
            await deploy(connection)

    monkeypatch.setattr(FakeRemote, "deploy_with_lock", deploy_with_lock, raising=False)
    monkeypatch.setattr(FakeRemote, "run_deploy_command", client.run_deploy_command, raising=False)
    source = tmp_path / "local"
    source.mkdir()
    path = source / "project.yaml"
    path.write_text(config.model_dump_json())
    app = create_app(base_dir=tmp_path)

    def connect(app):
        return httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        )

    async with connect(app) as web:
        doc = (await web.post("/api/config/load", json={"path": str(path)})).json()
        ref = {"path": str(path), "revision": doc["revision"]}
        ssh = client.ssh.model_dump(mode="json")
        ssh.update(password="correct-password", client_keys=[])
        builder = {"name": "server", "ssh": ssh, "root": str(tmp_path / "remote")}
        software = {
            "name": "linux",
            "builder": "server",
            "source_dir": str(source),
            "machine": "host1",
            "system": "os1",
            "build_command": """test ! -e project.yaml
test ! -e project.yaml.build-deploy.yaml
echo once >> artifact
echo running
sleep 1
echo correct-password >&2""",
            "deploy_files": [{"source": "artifact", "target_dir": str(tmp_path / "target-home")}],
            "deploy_command": """cat artifact > target-copy
test -n "$AUTOBENCH_BUILD_DIR"
echo "$AUTOBENCH_BUILD_HOST $AUTOBENCH_BUILD_PORT $AUTOBENCH_BUILD_USER $AUTOBENCH_BUILD_ID"
echo "$AUTOBENCH_TARGET_MACHINE $AUTOBENCH_TARGET_SYSTEM" """,
        }
        if cancel:
            software["build_command"] = (
                "echo $$ > shell.pid; echo running; sleep 30; touch finished"
            )
        response = await web.post(
            "/api/build-deploy/save",
            json={
                **ref,
                "software_revision": None,
                "software": [software],
                "builders": [builder],
            },
        )
        assert response.status_code == 200, response.text
        data = response.json()
        assert data["builders"][0]["ssh"]["password"] == "********"
        run = {
            **ref,
            "software_revision": data["revision"],
            "name": "linux",
            "action": "build_and_deploy",
        }
        response = await web.post("/api/build-deploy/run", json=run)
        assert response.status_code == 202, response.text
        operation_id = response.json()["id"]
        async with asyncio.timeout(6):
            while True:
                status = (await web.get("/api/operations/" + operation_id)).json()
                assert status["status"] == "running", status
                if "running" in status["details"]["outputs"].get("building", ""):
                    break
                await asyncio.sleep(0.02)
        await app.state.operations.stop()
        assert not (tmp_path / "target-home/target-copy").exists()

    async with connect(create_app(base_dir=tmp_path)) as web:
        data = (await web.post("/api/build-deploy/load", json=ref)).json()
        assert data["operation"]["details"]["recoverable"]
        response = await web.post(
            "/api/build-deploy/recover", json={**run, "operation_id": operation_id}
        )
        assert response.status_code == 202, response.text
        if cancel:
            response = await web.post(
                "/api/build-deploy/cancel", json={"operation_id": operation_id}
            )
            assert response.status_code == 202, response.text
        async with asyncio.timeout(6):
            while True:
                status = (await web.get("/api/operations/" + operation_id)).json()
                if status["status"] != "running":
                    break
                await asyncio.sleep(0.02)
        if cancel:
            assert status["status"] == "cancelled", status
            assert status["details"]["outputs"]["building"] == "running\n"
            assert not status["details"]["recoverable"]
            directory = Path(status["details"]["work_dir"])
            assert not (directory.parent / "success").exists()
            assert not (tmp_path / "target-home/target-copy").exists()
            with pytest.raises(ProcessLookupError):
                os.kill(int((directory / "shell.pid").read_text()), 0)
            response = await web.post(
                "/api/build-deploy/recover", json={**run, "operation_id": operation_id}
            )
            assert response.status_code == 409
            return
        assert status["status"] == "completed", status
        assert (tmp_path / "target-home/target-copy").read_text() == "once\n"
        assert not (source / "target-copy").exists()
        outputs = status["details"]["outputs"]
        assert outputs["building"] == "running\n********\n"
        assert outputs["deploying"] == f"127.0.0.1 {ssh['port']} bench {operation_id}\nhost1 os1\n"
        response = await web.get(f"/api/build-deploy/log/{operation_id}/building?download=true")
        assert response.text == outputs["building"]
        response = await web.post(
            "/api/build-deploy/recover", json={**run, "operation_id": operation_id}
        )
        assert response.status_code == 409


def test_remote_sync_rejects_escaping_links_and_preserves_external_files(tmp_path):
    from autobench.build_worker import destination
    from autobench.source_sync import inventory

    source = tmp_path / "source"
    source.mkdir()
    (source / "escape").symlink_to("../other")
    with pytest.raises(ValueError, match="目录外"):
        inventory(source, tmp_path, "id", [], set(), False, "rsync")
    with pytest.raises(ValueError, match="符号链接"):
        destination(source, "escape/child")
    for path in ("/etc/passwd", "../other", "some/../../other"):
        with pytest.raises(ValueError, match="无效"):
            destination(source, path)


async def test_build_sync_methods_share_workspace(ssh_server, tmp_path):
    import subprocess
    from pathlib import Path
    from uuid import uuid4

    from autobench.build_deploy import Software
    from autobench.remote_build import Builder, RemoteBuild

    client, _ = ssh_server
    builder = Builder(name="builder", ssh=client.ssh, root=str(tmp_path / "remote dir's"))
    source = tmp_path / "local files"
    source.mkdir()

    def git(*args):
        subprocess.run(
            ["git", "-c", "user.name=example", "-c", "user.email=test@example.org", *args],
            cwd=source,
            check=True,
        )

    git("init", "-q")
    (source / "code").mkdir()
    (source / "code/run me").write_text("committed")
    (source / "code/run me").chmod(0o755)
    (source / "link").symlink_to("code/run me")
    (source / "code/ignore.o").write_bytes(bytes(4))
    (source / "private").write_text("private")
    (source / "二进制").write_bytes(bytes(range(256)) * 2048)
    git("add", ".")
    git("commit", "-qm", "initial")
    (source / "code/run me").write_text("modified")
    (source / ".config").write_text("config")
    (source / "empty").touch()
    progress = []
    software = Software(
        name="test",
        source_dir=str(source),
        builder=builder.name,
        excludes=["*.o"],
        build_command="test -x link\ncat link\necho yes >> cache",
    )

    async def sync(method, require_clean_git=False):
        progress.clear()
        software.sync_method = method
        remote = RemoteBuild(
            builder,
            client.policy,
            tmp_path,
            software,
            uuid4().hex,
            lambda **kw: progress.append(kw),
            require_clean_git=require_clean_git,
        )
        assert await asyncio.wait_for(remote.run(source, {source / "private"}), 15) == 0
        path = Path(remote.root) / "src"
        assert not (path / ".git").exists()
        assert not (path / "private").exists()
        assert not (path / "code/ignore.o").exists()
        assert (path / "link").is_symlink()
        assert (path / "二进制").read_bytes() == (source / "二进制").read_bytes()
        return path

    path = await sync("git")
    assert (path / "link").read_text() == "committed"
    assert not (path / ".config").exists()
    assert next(c["git_commit"] for c in progress if "git_commit" in c)
    await sync("git")
    assert next(c["sync"] for c in progress if "sync" in c)["files"] == 0
    await sync("scp")
    assert (path / "link").read_text() == "modified"
    assert (path / ".config").read_text() == "config"
    assert (path / "empty").exists()
    await sync("git")
    assert not (path / ".config").exists()
    assert (path / "link").read_text() == "committed"
    assert (path / "cache").read_text() == "yes\n" * 4

    from autobench.source_sync import UncommittedChanges

    with pytest.raises(UncommittedChanges):
        await sync("git", require_clean_git=True)
    assert (path / "link").read_text() == "committed"
    git("add", ".")
    git("commit", "-qm", "candidate")
    await sync("git", require_clean_git=True)
    assert (path / "link").read_text() == "modified"
    assert (path / ".config").read_text() == "config"


async def test_cancel_before_upload_discards_staging(ssh_server, tmp_path, monkeypatch):
    from pathlib import Path
    from uuid import uuid4

    from autobench import source_sync
    from autobench.build_deploy import Software
    from autobench.remote_build import Builder, RemoteBuild

    client, _ = ssh_server
    source = tmp_path / "local"
    source.mkdir()
    (source / "file").write_text("fixture")
    builder = Builder(name="test", ssh=client.ssh, root=str(tmp_path / "remote"))
    software = Software(name="foo", source_dir=str(source), sync_method="scp", build_command="true")
    remote = RemoteBuild(builder, client.policy, tmp_path, software, uuid4().hex, lambda **kw: None)
    scanning = asyncio.Event()
    loop = asyncio.get_running_loop()
    inventory = source_sync.inventory

    def scan(*args, **kwargs):
        stop = args[-1]
        loop.call_soon_threadsafe(scanning.set)
        assert stop.wait(5)
        return inventory(*args, **kwargs)

    monkeypatch.setattr(source_sync, "inventory", scan)
    task = asyncio.create_task(remote.run(source, set()))
    await asyncio.wait_for(scanning.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 5)
    assert not remote.submitted
    assert not Path(remote.job).exists()
    assert not (Path(remote.root) / "src").exists()


async def test_sync_missing_tools_and_invalid_git_stop_before_build(
    ssh_server, tmp_path, monkeypatch
):
    from pathlib import Path
    from uuid import uuid4

    from autobench.build_deploy import Software
    from autobench.remote_build import Builder, RemoteBuild

    client, _ = ssh_server
    builder = Builder(name="test", ssh=client.ssh, root=str(tmp_path / "remote"))
    source = tmp_path / "not-git"
    source.mkdir()
    software = Software(name="foo", source_dir=str(source), build_command="touch should-not-run")
    changes = []
    remote = RemoteBuild(
        builder, client.policy, tmp_path, software, uuid4().hex, lambda **kw: changes.append(kw)
    )
    software.sync_method = "git"
    with pytest.raises(RemoteError, match="Git 提交"):
        await remote.run(source, set())
    assert not Path(remote.job).exists()
    software.sync_method = "rsync"
    monkeypatch.setattr("autobench.source_sync.shutil.which", lambda name: None)
    with pytest.raises(RemoteError, match="未安装 rsync"):
        await remote.run(source, set())
    assert not remote.submitted
    assert not Path(remote.job).exists()
    assert not (Path(remote.root) / "src").exists()


@pytest.mark.parametrize("builder_mode", ["local", "remote"])
async def test_deploy_tar_transfers_and_post_command(
    ssh_server, config, tmp_path, monkeypatch, builder_mode
):
    import shlex
    from uuid import uuid4

    from autobench import build_deploy, remote_build

    client, _ = ssh_server
    client.machine.remote_dir = str(tmp_path / "target-lock")
    verified = await client.probe()

    async def prepare(*_):
        return client, verified

    monkeypatch.setattr(build_deploy, "prepare_target", prepare)
    source = tmp_path / "local work"
    source.mkdir()
    dest = tmp_path / "target 'lib' $(false)"
    boot = tmp_path / "boot files"
    monkeypatch.setenv("HOME", str(tmp_path))
    (tmp_path / "additional file").write_text("extra")
    files = [
        {"source": "modules/lib/modules/", "target_dir": str(dest)},
        {"source": "-kernel 'image'", "target_dir": str(boot)},
        {"source": "$HOME/additional file", "target_dir": "~/boot files"},
    ]
    (source / "payload").write_bytes(os.urandom(1200000))
    software = build_deploy.Software(
        name="kernel",
        source_dir=str(source),
        machine="host1",
        system="os1",
        build_command="""mkdir -p modules/lib/modules
cp payload modules/lib/modules/module.ko
chmod 755 modules/lib/modules/module.ko
ln -s module.ko modules/lib/modules/link
echo linux > "-kernel 'image'" """,
        deploy_files=files,
        deploy_command=f"""test -x {shlex.quote(str(dest / "modules/module.ko"))}
test -L {shlex.quote(str(dest / "modules/link"))}
cat {shlex.quote(str(boot / "-kernel 'image'"))} > deployed""",
    )
    updates = []

    def progress(**kw):
        updates.append(kw)

    remote = None
    if builder_mode == "remote":
        builder = remote_build.Builder(
            name="builder", ssh=client.ssh, root=str(tmp_path / "builder's workspace")
        )
        remote = remote_build.RemoteBuild(
            builder, config.policy, tmp_path, software, uuid4().hex, progress
        )
    async with asyncio.timeout(15):
        await build_deploy.execute(config, software, source, "build_and_deploy", progress, remote)
    deployed = tmp_path / "target-home/deployed"
    assert deployed.read_text() == "linux\n"
    assert not (source / "deployed").exists()
    assert (boot / "additional file").read_text() == "extra"
    assert (dest / "modules/module.ko").read_bytes() == (source / "payload").read_bytes()
    assert (source / "modules").exists() == (builder_mode == "local")
    assert [u["transfer_index"] for u in updates if "transfer_index" in u] == [1, 2, 3]
    assert max(u.get("transfer_bytes", 0) for u in updates) > 1000000
    deployed.unlink()
    software.deploy_files[1].source = "missing"
    with pytest.raises(RemoteError, match="构建端 tar"):
        await asyncio.wait_for(
            build_deploy.execute(config, software, source, "deploy", progress, remote), 10
        )
    assert not deployed.exists()
    assert "missing" in b"".join(u.get("chunk", b"") for u in updates).decode()
    software.deploy_files[0].target_dir = str(source / "payload")
    with pytest.raises(RemoteError, match="目标端"):
        await asyncio.wait_for(
            build_deploy.execute(config, software, source, "deploy", progress, remote), 10
        )
    assert not deployed.exists()


async def test_deploy_only_uses_target_environment_and_reports_failure(
    ssh_server, config, tmp_path, monkeypatch
):
    from autobench import build_deploy

    client, _ = ssh_server
    client.machine.remote_dir = str(tmp_path / "target-lock")
    verified = await client.probe()

    async def prepare(*_):
        return client, verified

    monkeypatch.setattr(build_deploy, "prepare_target", prepare)
    monkeypatch.setenv("CONTROLLER_ONLY", "must not be forwarded")
    source = tmp_path / "sources"
    source.mkdir()
    software = build_deploy.Software(
        name="kernel",
        source_dir=str(source),
        machine="host1",
        system="os1",
        deploy_command="""test "$PWD" = "$HOME"
test -z "$CONTROLLER_ONLY"
cat
echo "$AUTOBENCH_TARGET_USER@$AUTOBENCH_TARGET_HOST:$AUTOBENCH_TARGET_PORT"
echo '远程命令失败' >&2
(exit 23) | cat
touch unexpected""",
    )
    updates = []
    with pytest.raises(RemoteError, match="部署命令失败，退出码 23"):
        await build_deploy.execute(
            config, software, source, "deploy", lambda **kw: updates.append(kw)
        )
    assert updates[-1] == {"exit_code": 23}
    output = b"".join(update.get("chunk", b"") for update in updates).decode()
    assert output == "bench@localhost:22\n远程命令失败\n"
    assert not (tmp_path / "target-home/unexpected").exists()
    assert not (source / "unexpected").exists()
