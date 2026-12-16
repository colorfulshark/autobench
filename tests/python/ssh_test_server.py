#!/usr/bin/env python3
"""Minimal AsyncSSH test server for the Node.js controller integration tests.

The fixture keeps the behaviour of the pytest SSH server: password and public
key authentication, SFTP with resumable reads and injectable disconnects, and a
shell/exec bridge that runs real commands locally so remote helpers and rsync /
scp transfers can be exercised without a target machine.

Usage: python3 ssh_test_server.py <config-json-path>

The server writes its port, host key and known_hosts file into the config path
and keeps running until stdin closes.
"""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import signal
import stat
import sys
from pathlib import Path

import asyncssh


def main() -> None:
    config_path = Path(sys.argv[1])
    asyncio.run(run(config_path))


async def run(config_path: Path) -> None:
    workspace = config_path.parent
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    client_key = asyncssh.generate_private_key("ssh-ed25519")
    fault = {"drop": False, "offsets": [], "passwords": [], "public_keys": 0, "commands": []}
    state = {"socks": None}

    class Server(asyncssh.SSHServer):
        def begin_auth(self, username: str) -> bool:
            return True

        def password_auth_supported(self) -> bool:
            return True

        def public_key_auth_supported(self) -> bool:
            return True

        def validate_password(self, username: str, password: str) -> bool:
            fault["passwords"].append(password)
            return username == "bench" and password == "correct-password"

        def validate_public_key(self, username: str, key) -> bool:
            fault["public_keys"] += 1
            return key == client_key.convert_to_public()

    class SFTP(asyncssh.SFTPServer):
        def read(self, file_obj, offset: int, size: int):
            fault["offsets"].append(offset)
            if fault["drop"] and offset >= 128 * 1024:
                fault["drop"] = False
                self.connection.abort()
                raise asyncssh.SFTPFailure("injected disconnect")
            return super().read(file_obj, offset, size)

    # In this mode no client command is ever passed to a shell. Keep the
    # simulated detached jobs alive across controller process restarts.
    jobs = {}

    async def simulate(process):
        argv = shlex.split(process.command)
        action = argv[3]
        data = json.loads(await process.stdin.read() if action == "stage" else argv[4])
        if action == "probe":
            return dict(boot_id="boot1", home=str(magic), disk_free=10**9,
                        efi=dict(current="0001", entries={"0001": dict(active=True)}),
                        commands={name: name for name in data["requirements"]},
                        python=[3, 11], systemd_version=250, systemd_available=True)
        job = data["job_id"]
        if action == "stage":
            jobs[job] = "staged"
            return {"source_valid": False}
        if action == "start":
            with (magic / "starts").open("a") as log:
                print(job, file=log)
            jobs[job] = "running"
            return {}
        if action == "ack":
            return {}
        if action == "cancel":
            jobs[job] = "cancelled"
        elif action != "status":
            raise ValueError(f"unexpected RPC {action}")
        status = jobs.get(job, "absent")
        if status in ("absent", "staged"):
            return dict(phase=status)
        if status == "running":
            if not (magic / "finish").exists():
                return dict(phase="active", state=dict(status=status))
            status = "succeeded"
        inventory = dict(schema_version=1, files=[])
        return dict(phase="terminal", state=dict(status=status), inventory=inventory,
                    common=dict(directory=str(magic), inventory=inventory))

    async def bridge(process) -> None:
        if "--simulate-jobs" in sys.argv:
            try:
                reply = dict(ok=True, value=await simulate(process))
            except Exception as exc:
                reply = dict(ok=False, error=str(exc))
            process.stdout.write(json.dumps(reply).encode())
            process.exit(0)
            return
        fault["commands"].append(process.command)
        child = await asyncio.create_subprocess_shell(
            process.command,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        await process.redirect(stdin=child.stdin, stdout=child.stdout, stderr=child.stderr)
        process.exit(await child.wait())
        await process.wait_closed()

    listener = await asyncssh.create_server(
        Server,
        "127.0.0.1",
        0,
        server_host_keys=[host_key],
        process_factory=bridge,
        encoding=None,
        sftp_factory=SFTP,
        server_version="AutoBenchTestServer",
    )
    port = listener.get_port()
    known = workspace / "known_hosts"
    known.write_text(f"[127.0.0.1]:{port} " + host_key.export_public_key().decode())
    private = workspace / "client_key"
    private.write_bytes(client_key.export_private_key())
    private.chmod(0o600)
    magic = workspace / "magic"
    magic.mkdir(exist_ok=True)
    config_path.write_text(
        json.dumps(
            {
                "port": port,
                "known_hosts": str(known),
                "private_key": str(private),
                "fault": str(workspace / "fault.json"),
                "root": str(magic),
            }
        )
    )
    (workspace / "fault.json").write_text(json.dumps(fault))

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    # stdin EOF from the parent process also stops the fixture.
    watcher = asyncio.create_task(asyncio.to_thread(sys.stdin.read))
    stopper = asyncio.create_task(stop.wait())
    await asyncio.wait({watcher, stopper}, return_when=asyncio.FIRST_COMPLETED)
    listener.close()
    await listener.wait_closed()


if __name__ == "__main__":
    main()
