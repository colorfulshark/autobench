"""Local build checkpoints and bounded live views of the private command logs."""

import codecs
import json
import os
import re
import time
from contextlib import ExitStack
from pathlib import Path

from autobench.storage import FileLock, private_dir

LIMIT = 32768


def latest(directory: Path):
    try:
        record = json.loads((directory / "latest.json").read_text())
    except FileNotFoundError:
        return None
    if not re.fullmatch("[0-9a-f]{32}", record["id"]):
        raise ValueError("构建记录 ID 无效")
    if record["status"] == "running":
        record.update(status="stopped", error="控制服务已中断，请核实任务状态")
    return record


class Journal:
    def __init__(self, directory, secrets):
        self.replay = False
        self.directory = private_dir(directory)
        self.secrets = sorted(secrets, key=len, reverse=True)
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.pending = ""

    def start(self, record):
        self.record = record
        self.details = record["details"]
        # A second Web process must not replace a live checkpoint or replay its log.
        with ExitStack() as stack:
            stack.enter_context(FileLock(self.directory / "controller.lock"))
            self.job = private_dir(self.directory / record["id"])
            self.save()
            self.locks = stack.pop_all()

    def save(self):
        tmp = self.job / "record.tmp"
        text = json.dumps(self.record, ensure_ascii=False)
        for path in (self.job / "record.json", self.directory / "latest.json"):
            tmp.write_text(text)
            os.replace(tmp, path)

    def log(self, chunk=b"", final=False):
        phase = self.details["phase"]
        if phase not in {"building", "transferring", "deploying"}:
            return
        text = self.pending + self.decoder.decode(chunk, final=final)
        self.pending = ""
        # A password or multibyte character can straddle two SSH reads.
        for secret in self.secrets:
            text = text.replace(secret, "********")
        if not final:
            split = len(text)
            for secret in self.secrets:
                for n in range(min(len(secret) - 1, len(text)), 0, -1):
                    if text.endswith(secret[:n]):
                        split = min(split, len(text) - n)
                        break
            text, self.pending = text[:split], text[split:]
        if final:
            self.decoder.reset()
        path = self.job / (phase + ".log")
        if self.replay:
            if (
                not chunk
                and final
                and (self.details.get("recoverable") or self.details.get("cancel_requested"))
            ):
                return
            self.replay = False
            self.details["outputs"].clear()
            path.unlink(missing_ok=True)
        with path.open("ab") as stream:
            stream.write(text.encode())
            size = stream.tell()
        outputs = self.details["outputs"]
        outputs[phase] = (outputs.get(phase, "") + text)[-LIMIT:]
        self.details.setdefault("log_sizes", {})[phase] = size

    def progress(self, *, chunk=None, exit_code=None, **changes):
        if chunk is not None:
            self.log(chunk)
            return
        phase = self.details["phase"]
        if phase == "transferring" and changes.get("phase") == "deploying":
            self.log(final=True)
        if exit_code is not None:
            self.log(final=True)
            self.details.setdefault("exit_codes", {})[phase] = exit_code
            changes["recoverable"] = False
        if changes.get("submitted"):
            changes["recoverable"] = True
        checkpoint = exit_code is not None or any(
            k not in {"transferred", "transfer_size", "transfer_bytes"} and v != self.details.get(k)
            for k, v in changes.items()
        )
        self.details.update(changes)
        if checkpoint:
            self.save()

    def finish(self):
        with self.locks:
            self.log(final=True)
            self.details["finished"] = time.time()
            if self.record["status"] == "failed":
                phase = self.details["phase"]
                self.details["error_stage"] = phase
            if self.record["status"] == "completed":
                self.details["phase"] = "done"
            self.save()
