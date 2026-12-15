"""AutoBench runs official tests. The agent judges the results against the user goal."""

import asyncio
import json
import time
from contextlib import closing
from itertools import islice
from uuid import uuid4

from autobench import services
from autobench.errors import AutoBenchError, ConnectionLost, TargetMismatch, UncertainSubmission
from autobench.performance import diagnostics, goals, harness, tool_policy
from autobench.performance.actions import SYSTEM_OPERATIONS, method_info
from autobench.performance.experiment import WRITE_ERROR, validate_experiment
from autobench.performance.store import ACTIVE, scrub
from autobench.storage import HISTORY_TERMINAL, FileLock, Store, private_dir

# Only these query arguments belong in the journal. In particular, never copy
# memory text, task context or command output into a query record.
QUERY_PARAMS = {
    "get_task_context": (),
    "get_operation_status": ("operation_id",),
    "get_performance_data": ("system", "current", "offset"),
    "get_benchmark_method": ("system",),
    "read_memory": ("after",),
}
JOB_TOOLS = {"start_benchmark", "build_deploy"}
KERNEL_RECHECK = (
    "内核已部署。请检查 GRUB 配置，调用 switch_system 核验目标系统（不传 candidate_grub）"
    "并重新查询候选内核，无需重复部署。"
)


def configuration_error(result):
    for stage, label, advice in (
        ("before", "配置应用前检查", "未执行应用命令，请核对检查命令。"),
        ("apply", "配置应用", "配置可能已部分生效，请先核对实际状态。"),
        ("after", "配置应用后核验", "已执行应用命令，请核对实际状态和核验条件。"),
    ):
        step = result.get(stage, {})
        code = step.get("exit_code")
        if code == 0:
            continue
        if code is None:
            return f"{label}结果缺失，请核对实际状态。"
        # Keep arbitrary command output out of the task summary.
        reason = ""
        output = step.get("output", "").rstrip()
        if output.endswith(("No such file or directory", "没有那个文件或目录")):
            reason = "文件或目录不存在。"
        elif output.endswith(("Permission denied", "权限不够", "拒绝访问")):
            reason = "权限不足。"
        return f"{label}失败（退出码 {code}）。{reason}{advice}详见工作记录中的「配置变更」。"
    return ""


def before_command(op):
    phase = op.get("phase")
    if op["tool"] == "build_deploy":
        return phase in {"connecting", "checking"} or (
            phase == "reconnecting" and "exit_code" in op
        )
    return op["tool"] in SYSTEM_OPERATIONS and phase in {"checking", "connecting", "reconnecting"}


def resumable(op):
    """Only detach operations with a durable ID and a recovery path."""
    if op["tool"] == "start_benchmark":
        return bool(op.get("run_id"))
    return (
        op["tool"] == "build_deploy"
        and op.get("submitted")
        and op.get("work_dir")
        and "exit_code" not in op
        and op.get("recoverable", True)
        and op.get("phase") in {"building", "reconnecting", "syncing"}
    )


class Controller:
    def __init__(self, db, task, actions, settings, secrets):
        self.db = db
        self.t = task
        self.spec = goals.TaskSpec.model_validate(task["spec"])
        self.actions = actions
        self.settings = settings
        self.secrets = secrets
        self.work = None
        self.failure = ""
        self.wake = asyncio.Event()
        self.gate = asyncio.Lock()
        self.lock = FileLock(actions.root / "controller.lock")
        self.native_calls = {}
        self.last_reply = None
        self.question_lock = asyncio.Lock()
        self.question = None
        self.answer = None
        self.read_run_id = None
        self.inbox = task["handled"]
        self.sent_state = None
        self.resuming = task["status"] in {"paused", "blocked"}
        self.output = bytearray()
        if task.get("grub"):
            actions.systems[self.spec.target][1].grub_entry = task["grub"]

    def clean(self, data):
        return scrub(data, self.secrets)

    def record(self, kind, data):
        self.db.record(self.t, kind, self.clean(data))

    def memory(self, category, text, *, hypothesis_id=None):
        note = dict(category=category, text=text)
        if hypothesis_id is not None:
            note["hypothesis_id"] = hypothesis_id
        self.record("memory", note)

    def agent_message(self, text):
        if self.t["status"] in ACTIVE:
            self.received()
            self.last_reply = self.clean(text)
            self.db.save(self.t, "agent", self.last_reply)

    def native_tool(self, session_id, event):
        """Audit the SDK's native tools without storing source files or raw output."""
        if self.t["status"] not in ACTIVE:
            return
        data = event["data"]
        if event["type"] == "tool/call":
            name = data["name"]
            if name.startswith("mcp__autobench__"):
                return  # Already audited by dispatch.
            self.received()
            call_id = data["callId"]
            self.native_calls[session_id, call_id] = name
            args = data.get("arguments", {})
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except ValueError:
                    args = {}
            keys = ("description", "command", "workdir", "path", "file_path", "filePath")
            params = {
                k: self.clean(args[k])[:4096]
                for k in keys
                if isinstance(args, dict) and isinstance(args.get(k), str)
            }
            self.record("tool", dict(tool=name, origin="Harness", id=call_id, params=params))
        else:
            message = data.get("message") or {}
            call_id = message.get("toolCallId")
            name = self.native_calls.pop((session_id, call_id), None)
            if name:
                failed = data.get("error") or message.get("isError")
                self.record(
                    "result",
                    dict(
                        tool=name,
                        origin="Harness",
                        id=call_id,
                        status="failed" if failed else "completed",
                        error_code=(data.get("error") or {}).get("code"),
                        output_chars=sum(
                            len(block.get("text", ""))
                            for block in message.get("content", [])
                            if isinstance(block, dict) and isinstance(block.get("text"), str)
                        ),
                    ),
                )

    async def ask_user(self, request, cancelled):
        # The SDK can issue concurrent questions from different sessions.
        async with self.question_lock:
            if self.t["status"] != "running" or cancelled.is_set():
                raise ValueError("提问已取消")
            self.received()
            self.question = self.clean(dict(id=request.request_id, questions=request.questions))
            self.answer = asyncio.get_running_loop().create_future()
            self.db.save(self.t, "question", self.question)
            try:
                while not cancelled.is_set() and self.t["status"] == "running":
                    done, _ = await asyncio.wait([self.answer], timeout=0.5)
                    if done and not self.answer.cancelled():
                        return self.answer.result()
                raise ValueError("提问已取消")
            finally:
                self.question = self.answer = None
                if self.t["status"] in ACTIVE:
                    self.db.save(self.t)

    def respond(self, request_id, answers):
        if (
            not self.question
            or request_id != self.question["id"]
            or self.answer.done()
            or self.t["status"] != "running"
        ):
            raise ValueError("问题已过期，请刷新任务详情")
        items = self.question["questions"]
        if [a["id"] for a in answers] != [q["id"] for q in items]:
            raise ValueError("请依次回答所有问题")
        for item, answer in zip(items, answers):
            allowed = {o["label"] for o in item.get("options", [])}
            selected = answer["selected"]
            if not (selected or answer.get("custom", "").strip()):
                raise ValueError("请填写回答或选择选项")
            if not set(selected) <= allowed or (
                len(selected) > 1 and not (item.get("multi_select") or item.get("multiSelect"))
            ):
                raise ValueError("所选选项无效")
        reply = self.clean(dict(answers=answers))
        self.memory("人工问答", dict(question=self.question, **reply))
        self.answer.set_result(reply)

    def require_switch(self, op):
        # Keep only the already sanitized arguments. The agent submits a new
        # MCP call after verification, subject to current guidance and policy.
        system = op["params"].get("system", self.spec.target)
        self.t["system_recovery"] = dict(system=system, tool=op["tool"], params=op["params"])
        op.update(
            needs_switch=True,
            status="failed",
            error=f"当前系统与 {system} 不匹配，重试此操作前请调用 switch_system。",
        )

    def switch_request(self):
        if recovery := self.t.get("system_recovery"):
            return dict(
                system=recovery["system"],
                tool=recovery["tool"],
                instruction=f"重试 {recovery['tool']} 前请调用 switch_system(system={recovery['system']!r})，"
                "核验成功后重试原操作。start_benchmark 和 build_deploy 由 AutoBench 自动切换系统。",
            )

    def context(self):
        t = self.t
        spec = self.spec

        return self.clean(
            dict(
                goal=spec.goal,
                systems=spec.systems,
                target=spec.target,
                software=spec.software,
                sources=self.actions.sources(),
                connections=self.actions.connections(),
                method=method_info(self.actions.method),
                context=spec.context,
                **tool_policy.phase_context(t["phase"], bool(t.get("pending_assessment"))),
                iteration=t["iteration"],
                missing=self.missing(),
                baseline={k: v["run_id"] for k, v in t["baseline"].items()},
                pending_assessment=t.get("pending_assessment"),
                tested_changes=t.get("tested_changes"),
                assessment=t.get("assessment"),
                proposal=t["proposal"],
                changes=t["changes"],
                kernel_candidates=t.get("kernel_candidates"),
                system_recovery=self.switch_request(),
                pending_diagnostics=diagnostics.pending(t),
                operation=t["operation"],
                **self.db.memory(t["id"]).recovery(),
                guidance=[
                    r["body"]
                    for r in self.db.records(
                        t["id"], "message", limit=10, latest=True, before=t["handled"] + 1
                    )
                ],
                rules=harness.RULES,
            )
        )

    def prompt_state(self):
        """Snapshot only state that can change outside the agent's own tool replies."""
        t = self.t
        op = t["operation"]
        return dict(
            mcp_rules_version=9,
            progress_rules_version=1,
            phase=t["phase"],
            iteration=t["iteration"],
            missing=self.missing(),
            baseline={k: v["run_id"] for k, v in t["baseline"].items()},
            pending_assessment=t.get("pending_assessment"),
            kernel_candidates=t.get("kernel_candidates"),
            system_recovery=self.switch_request(),
            operation=[op["id"], op["status"]] if op else None,
        )

    def prompt(self, pending):
        t = self.t
        previous = t.get("prompt_state")
        state = self.prompt_state()
        self.sent_state = state
        if previous is None:
            text = "已从任务记忆恢复，请继续执行。" if t.get("session") else "请开始执行优化任务。"
            data = self.context()
        else:
            text = "继续执行。"
            data = {k: v for k, v in state.items() if v != previous.get(k)}
            rules_changed = data.pop("mcp_rules_version", None)
            if rules_changed:
                # Refresh the MCP rules once for sessions created before the upgrade.
                data["updated_mcp_rules"] = harness.MCP_RULES
            if data.pop("progress_rules_version", None):
                data["updated_progress_rules"] = harness.PROGRESS_RULES
            if rules_changed or "phase" in data or "pending_assessment" in data:
                data.update(
                    tool_policy.phase_context(t["phase"], bool(t.get("pending_assessment")))
                )
            if data.get("operation"):
                # Keep build logs in get_operation_status. Benchmark
                # results and kernel candidates are already in the state delta.
                op = t["operation"]
                data["operation"] = {
                    k: op[k]
                    for k in ("id", "tool", "status", "run_id", "error", "instruction")
                    if k in op
                }
                if request_id := op.get("params", {}).get("request_id"):
                    data["operation"]["request_id"] = request_id
                if op["tool"] != "start_benchmark" and "result" in op:
                    data["operation"]["result"] = {
                        k: v for k, v in op["result"].items() if k != "kernel_candidates"
                    }
            if t.get("pending_diagnostics"):
                data["pending_diagnostics"] = diagnostics.pending(t)
            if rules_changed or (self.resuming and not t.get("pending_assessment")):
                recovery = self.db.memory(t["id"]).recovery()
                if recovery["memory"]:
                    data.update(recovery)
            data = self.clean(data)
        if self.resuming and (t["operation"] or {}).get("resume_required"):
            text += t["operation"]["instruction"]
        elif self.resuming and t["phase"] != "collection" and not t.get("pending_assessment"):
            if state["system_recovery"]:
                data["system_recovery"] = self.clean(state["system_recovery"])
            else:
                text += "任务已恢复。诊断或应用配置前先用 switch_system 核验所需系统。正式测试和构建部署由 AutoBench 自动切换系统。"
        if data:
            text += "\n" + json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        if pending:
            self.inbox = pending[-1]["seq"]
            text += "\n新要求：" + json.dumps(
                self.clean([r["body"] for r in pending]), ensure_ascii=False
            )
        return text

    async def send_prompt(self, run, pending):
        """Record each handoff to Harness, without acknowledging delivery."""
        t = self.t
        if t["status"] != "running":
            return ""
        previous = t.get("prompt_state")
        text = self.prompt(pending)
        reasons = []
        if previous is None:
            reasons.append("restore" if t.get("session") else "initial")
        elif any(v != previous.get(k) for k, v in self.sent_state.items()):
            reasons.append("state")
        if self.resuming:
            reasons.append("resume")
        if pending:
            reasons.append("guidance")
        # prompt() scrubs structured values before serializing them. Scrubbing
        # the flattened JSON again could swallow the rest of a whole line.
        self.db.record(
            t, "prompt", dict(phase=t["phase"], reasons=reasons or ["continue"], text=text)
        )
        return await run(text)

    def compacted(self):
        if self.t["status"] not in ACTIVE:
            return
        # Invalidate even an in-flight snapshot. A tool call can restore context
        # immediately, otherwise the next prompt does so, including after a pause.
        self.sent_state = None
        self.read_run_id = None
        self.t["session"] = True
        self.t.pop("prompt_state", None)
        self.db.save(self.t, "state", "会话上下文已压缩，将从任务记忆恢复。")

    def missing(self):
        return [s for s in self.spec.systems if s not in self.t["baseline"]]

    def progress(self, chunk=None, **fields):
        op = self.t["operation"]
        if self.t["status"] in {"pausing", "stopping"} and before_command(op):
            # A lock callback can already be scheduled when pause is requested.
            raise asyncio.CancelledError
        if chunk:
            self.output.extend(chunk)
            del self.output[:-65536]
        reason = fields.pop("retry_error", None)
        fields = {
            k: v
            for k, v in fields.items()
            if k in ("phase", "submitted", "work_dir", "exit_code", "git_commit", "recoverable")
        }
        if reason or any(op.get(k) != v for k, v in fields.items()):
            op.update(fields)
            if reason:
                fields["reason"] = reason
            self.db.save(self.t, "progress", self.clean(fields))

    def finish(self, status, error=""):
        t = self.t
        if t["started"]:
            t["elapsed"] += time.time() - t["started"]
        t.update(status=status, started=None, error=self.clean(error))
        self.db.save(t, "state", dict(status=status, error=t["error"]))

    def begin(self):
        self.lock.__enter__()
        try:
            if self.t.get("harness_profile") not in {"sdk", "sdk-preset"}:
                # Older JSONL sessions need a fresh start. Existing sdk sessions
                # can resume in place and will adopt the default agent preset.
                self.t.pop("prompt_state", None)
                self.t.pop("session", None)
                self.t.pop("fix_attempts", None)
                self.t.pop("pending_builds", None)
                self.memory(
                    "当前进度", "已升级到完整 Harness。请先核对旧副本与原始源码，再按需迁移修改。"
                )
            self.t["harness_profile"] = "sdk-preset"
            self.t.update(status="running", started=time.time(), error="")
            self.db.save(self.t, "state", "开始执行")
            self.job = asyncio.create_task(self.run())
        except BaseException:
            self.lock.__exit__()
            raise

    def request(self, action):
        self.t["status"] = "pausing" if action == "pause" else "stopping"
        self.db.save(self.t, "state", dict(status=self.t["status"]))
        self.wake.set()
        if self.answer and not self.answer.done():
            self.answer.cancel()
        op = self.t["operation"]
        if self.work and op["status"] == "running" and (resumable(op) or before_command(op)):
            # Stop the local scheduler/watcher, never request remote cancellation.
            self.work.cancel()

    async def initialize(self):
        t = self.t
        op = t["operation"]
        if t["status"] != "running":
            return
        # Earlier versions required a switch for method queries and builds.
        # Do not turn an old query into an unsolicited remote preparation.
        recovery_tool = (t.get("system_recovery") or {}).get("tool")
        if recovery_tool in {"get_benchmark_method", "build_deploy"}:
            del t["system_recovery"]
            if op and op["tool"] == "get_benchmark_method" and op.get("needs_switch"):
                # Keep the historical failure in the journal, not as a live instruction.
                t["operation"] = op = None
            self.db.save(t, "state", f"{recovery_tool} 已无需预先切换系统。")
        # Older controllers blocked on this exact preflight error. Never infer
        # retryability from arbitrary remote output or an interrupted operation.
        if (
            op
            and op["tool"] in SYSTEM_OPERATIONS
            and op["status"] == "failed"
            and op.get("phase") == "checking"
            and op.get("error") == str(TargetMismatch())
        ):
            self.require_switch(op)
            self.db.save(t, "state", self.switch_request())
        if op and op["status"] == "failed" and resumable(op):
            # Older controllers could label a disconnected watcher as failed.
            if self.job_pending(op):
                self.require_resume(op)
            elif op["tool"] == "start_benchmark":
                # The run may have succeeded before local sample collection failed.
                try:
                    result = await self.benchmark(op, collect_only=True)
                except (AutoBenchError, ValueError, OSError) as exc:
                    self.operation_failed(op, exc)
                else:
                    if result is not None:
                        op.pop("error", None)
                        op.update(status="completed", result=self.clean(result))
            self.db.save(t, "result", self.clean(op))
            if t["status"] != "running":
                return
        if op and op["status"] in {"running", "tracking_paused"}:
            if resumable(op):
                self.work = asyncio.create_task(self.operate(op, recover=True))
                try:
                    await self.work
                finally:
                    self.work = None
                if t["status"] != "running":
                    return
            else:
                try:
                    self.operation_failed(op, UncertainSubmission("上次操作中断，结果未知"))
                finally:
                    self.db.save(t, "result", self.clean(op))
        if t.get("kernel_candidates") == []:
            # A failed post-deployment query must not prevent Harness from
            # starting, diagnosing the host or retrying just the query.
            self.memory("当前进度", KERNEL_RECHECK)
        if t["phase"] != "collection":
            return
        if self.spec.initial and not t.get("imported"):
            t["baseline"] = await asyncio.to_thread(
                goals.collect, self.actions.config, self.spec.initial
            )
            t["imported"] = True
            self.memory("性能基线", dict(history=self.spec.initial, missing=self.missing()))
            self.db.save(t)
        if not self.missing():
            self.begin_analysis()
            self.db.save(t)

    def begin_analysis(self):
        self.t["phase"] = "analysis"
        self.memory("性能基线", {k: v["run_id"] for k, v in self.t["baseline"].items()})

    async def run(self):
        t = self.t
        failure = ""
        try:
            await self.initialize()
            if t["status"] == "running":
                async with harness.session(
                    self.settings,
                    self.actions.root,
                    t["id"],
                    self.dispatch,
                    t.get("session", False),
                    on_compact=self.compacted,
                    on_tool=self.native_tool,
                    on_message=self.agent_message,
                    on_question=self.ask_user,
                ) as run:
                    await self.loop(run)
        except asyncio.CancelledError:
            if self.work:
                self.work.cancel()
                await asyncio.gather(self.work, return_exceptions=True)
            failure = "服务已关闭，继续前将核对未完成的操作。"
        except Exception as exc:
            failure = self.error(exc)
            if self.work:
                await asyncio.gather(self.work, return_exceptions=True)
        finally:
            try:
                if t["status"] in ACTIVE:
                    state = {"pausing": "paused", "stopping": "stopped"}.get(t["status"], "blocked")
                    self.finish(state, self.failure or failure)
            finally:
                self.lock.__exit__()

    @staticmethod
    def error(exc):
        if isinstance(exc, (AutoBenchError, ValueError, FileNotFoundError)):
            return str(exc)[:2048]
        return f"操作失败（{type(exc).__name__}），请检查任务配置及操作记录。"

    async def loop(self, run):
        t = self.t
        while t["status"] == "running":
            pending = self.db.records(t["id"], "message", t["handled"], limit=10)
            self.last_reply = None
            reply = asyncio.create_task(self.send_prompt(run, pending))
            signal = asyncio.create_task(self.wake.wait())
            try:
                await asyncio.wait((reply, signal), return_when=asyncio.FIRST_COMPLETED)
                if reply.done():
                    answer = reply.result()
                    self.received()
                    # Harness normally emits the final text as a message before returning.
                    if answer.strip() and self.clean(answer) != self.last_reply:
                        self.agent_message(answer)
                else:
                    answer = ""
            finally:
                signal.cancel()
                reply.cancel()
                await asyncio.gather(signal, reply, return_exceptions=True)
            # A disconnected MCP client can leave a real job behind. Never
            # issue a new prompt or release the task lock while it is running.
            if self.work:
                await asyncio.shield(self.work)
            if self.failure or t["status"] != "running":
                break
            if self.db.records(t["id"], "message", t["handled"], 1):
                continue
            if answer.strip().startswith("BLOCKED:"):
                raise ValueError(answer.removeprefix("BLOCKED:").strip() or "等待人工处理")

    def received(self):
        # A tool request or public reply confirms delivery. Until then, keep
        # guidance in the durable queue even if the model request is cancelled.
        self.resuming = False
        if self.sent_state is not None:
            self.t["session"] = True
            self.t["prompt_state"] = self.sent_state
            self.sent_state = None
        if self.inbox > self.t["handled"]:
            self.t["handled"] = self.inbox
            self.db.save(self.t, "received", self.inbox)

    def query_summary(self, name, params, reply):
        if name == "get_performance_data":
            source = "retest" if params["current"] else "baseline"
            if source == "baseline" and reply["run_id"] == self.spec.initial:
                source = "history"
            return dict(
                source=source,
                run_id=reply["run_id"],
                count=len(reply["scores"]),
                total=reply["total"],
            )
        if name == "get_operation_status":
            return dict(tool=reply["tool"], status=reply["status"])
        if name == "get_benchmark_method":
            return dict(system=reply["system"], benchmark=reply["id"])
        if name == "read_memory":
            return dict(count=len(reply))
        if name == "get_task_context":
            return dict(phase=reply["phase"])

    async def dispatch(self, name, params):
        record = dict(tool=name)
        try:
            # Queries and memory writes do not take the machine operation lock.
            # Keep each lookup in a single record, separate from resumable jobs.
            if name in QUERY_PARAMS:
                if name == "get_performance_data":
                    params = {"current": False, "offset": 0, **params}
                record["params"] = {k: params[k] for k in QUERY_PARAMS[name] if k in params}
                reply = await self.tool(name, params)
                summary = self.query_summary(name, params, reply)
                self.record("query", dict(**record, status="completed", result=summary))
                return self.clean(reply)
            if name == "write_memory":
                return self.clean(await self.tool(name, params))
            # asyncio.Lock is FIFO. Check policy and the current task state
            # *after* waiting, since an earlier call may have changed both.
            async with self.gate:
                if self.work:
                    # The previous waiter disconnected, but its job still owns
                    # the machine. Cancelling another waiter must not cancel it.
                    await asyncio.shield(self.work)
                return self.clean(await self.tool(name, params))
        except Exception as exc:
            message = self.clean(self.error(exc))
            self.record("rejected", dict(**record, error=message))
            return {"error": message}

    def operation_reply(self, op):
        reply = dict(operation_id=op["id"], status=op["status"])
        if request_id := op["params"].get("request_id"):
            reply["request_id"] = request_id
        for key in (
            "result",
            "error",
            "run_id",
            "exit_code",
            "phase",
            "instruction",
            "diagnostic",
            "resume_required",
        ):
            if key in op:
                reply[key] = op[key]
        if op.get("output") and op["status"] in {"failed", "unknown"}:
            reply["output"] = op["output"][-4096:]
        if op.get("needs_switch"):
            reply["system_recovery"] = self.switch_request()
        if op["tool"] == "start_benchmark" and op["status"] == "completed":
            reply.update(
                pending_assessment=self.t.get("pending_assessment"),
                iteration=self.t["iteration"],
                memory_summary=self.db.memory(self.t["id"]).summary(),
                **tool_policy.phase_context(
                    self.t["phase"], bool(self.t.get("pending_assessment"))
                ),
            )
        return reply

    async def execute(self, op, params, recover=False):
        try:
            await self.operate(op, recover=recover, params=params)
        except Exception as exc:
            # A failed boot transition or controller fault still needs intervention.
            # Stop new submissions before the next waiter acquires the gate.
            self.failure = self.clean(self.error(exc))
            self.wake.set()
        finally:
            self.work = None

    async def tool(self, name, p):
        t = self.t
        spec = self.spec
        op = t["operation"]
        if self.failure or t["status"] != "running":
            raise ValueError(self.failure or "任务已暂停或结束")
        self.received()
        pending = t.get("pending_assessment")
        if name not in tool_policy.TOOLS:
            raise ValueError("未知的 AutoBench MCP 工具")
        if name == "get_task_context":
            messages = self.db.records(t["id"], "message", t["handled"], limit=10)
            context = self.context()
            if messages:
                context["new_guidance"] = [r["body"] for r in messages]
                self.inbox = messages[-1]["seq"]
            state = self.prompt_state()
            if t.get("prompt_state") != state:
                t["prompt_state"] = state
                self.db.save(t)
            return context
        if "prompt_state" not in t and t.get("session"):
            raise ValueError("上下文已压缩，请先用 get_task_context 恢复任务记忆。")
        if name == "get_benchmark_method":
            system = spec.target if p.get("system") is None else p["system"]
            if system not in spec.systems:
                raise ValueError("系统未获授权")
            return self.actions.benchmark_method(system)
        if name == "get_operation_status":
            if not op or op["id"] != p["operation_id"]:
                op = self.db.operation(t["id"], operation_id=p["operation_id"])
            if not op:
                raise ValueError("未知操作")
            return op
        if name in {"read_memory", "write_memory"}:
            if p.get("system") is not None and p["system"] not in spec.systems:
                raise ValueError("系统未获授权")
            notes = self.db.memory(t["id"])
            if name == "read_memory":
                return list(islice(notes.search(**p), 12))
            note = notes.prepare(**self.clean(p))
            seq = self.db.record(t, "memory", note)
            if p["category"] == "剖析证据":
                t["experiments_since_profile"] = 0
                self.db.save(t)
            return dict(saved=True, seq=seq, memory_id=note.get("memory_id", seq))
        if name == "get_performance_data":
            system = p["system"]
            if system not in spec.systems:
                raise ValueError("系统未获授权，请使用 get_task_context 中的完整机器/系统标识。")
            if p["current"] and system != spec.target:
                raise ValueError("仅目标系统有复测数据。请使用 current=false 读取对照系统基线。")
            data = t.get("current") if p["current"] else t["baseline"].get(system)
            if not data:
                if p["current"] and system in t["baseline"]:
                    raise ValueError(
                        "尚无已完成的正式复测，请使用 current=false 读取已有基线数据。"
                    )
                raise ValueError("此系统尚无基线数据，请先用 start_benchmark 采集缺失的基线。")
            start = p["offset"]
            if start < 0:
                raise ValueError("数据偏移量不能为负数")
            scores = data["scores"][start : start + 30]
            if p["current"] and scores:
                self.read_run_id = data["run_id"]
            return dict(run_id=data["run_id"], scores=scores, total=len(data["scores"]))
        if "system" in p and p["system"] not in spec.systems:
            raise ValueError("系统未获授权")
        if name == "run_configuration_experiment":
            if p.get("system", spec.target) != spec.target:
                raise ValueError("配置实验只能在优化目标系统上执行")
            validate_experiment(p)
            if p.get("hypothesis_id") is not None:
                self.db.memory(t["id"]).hypothesis(p["hypothesis_id"])
        if "software" in p and p["software"] not in spec.software:
            raise ValueError("软件未获授权")
        recover = False
        if op and op.get("resume_required"):
            if name != op["tool"] or self.clean(p) != op["params"]:
                raise ValueError(op["instruction"])
            recover = True
        if name in JOB_TOOLS:
            request_id = p.get("request_id")
            if not isinstance(request_id, str) or not request_id.strip() or len(request_id) > 128:
                raise ValueError("请为本次作业指定 1 至 128 字符的唯一 request_id")
            if request_id != self.clean(request_id):
                raise ValueError("请勿在 request_id 中使用敏感信息")
            previous = self.db.operation(t["id"], request_id=request_id)
            if previous and not recover:
                if previous["tool"] != name or previous["params"] != self.clean(p):
                    raise ValueError("request_id 已用于其他操作，请核对原请求参数")
                # Legacy builds could fail a system check before submission.
                # Never replay a build that reached submission or completion.
                if not (
                    name == "build_deploy"
                    and previous.get("needs_switch")
                    and not previous.get("submitted")
                    and "exit_code" not in previous
                ):
                    return dict(self.operation_reply(previous), reused=True)
        if self.db.records(t["id"], "message", t["handled"], 1):
            raise ValueError("有新人工要求，请先调用 get_task_context 读取 new_guidance")
        if name == "resolve_diagnostic":
            note = diagnostics.resolve(t, p["operation_id"], p["outcome"], self.clean(p["reason"]))
            self.db.save(t, "memory", dict(category="诊断处理", text=note))
            return dict(saved=True, operation_id=p["operation_id"], outcome=p["outcome"])
        if name == "ssh_exec" and p.get("retry_of") is not None:
            item = diagnostics.lookup(t, p["retry_of"])
            if item["system"] != p["system"]:
                raise ValueError("请在原诊断系统上重试")
        # Only direct machine operations depend on the diagnostic preflight.
        # Official runs and deployments handle their own boot verification.
        if (name in SYSTEM_OPERATIONS or name == "switch_system") and (
            request := self.switch_request()
        ):
            if (
                name != "switch_system"
                or p.get("system") != request["system"]
                or p.get("candidate_grub")
            ):
                raise ValueError(request["instruction"])
        if name == "submit_assessment":
            if not pending or p["run_id"] != pending:
                raise ValueError("只能评估当前待评估的正式复测记录")
            if self.read_run_id != pending:
                raise ValueError(
                    "请先用 get_performance_data 读取本轮目标系统复测数据（current=true）"
                )
            if not isinstance(p["achieved"], bool) or not p["reason"].strip():
                raise ValueError("请说明是否达标，并提供实测数据和判断依据")
            result = dict(
                run_id=pending,
                iteration=t["iteration"],
                achieved=p["achieved"],
                reason=self.clean(p["reason"].strip()),
            )
            t.update(assessment=result, pending_assessment=None)
            snapshot = t.pop("tested_changes", None) or dict(
                proposal=t["proposal"], changes=t["changes"]
            )
            self.record("iteration", dict(**result, **snapshot))
            self.memory("目标评估", result)
            if result["achieved"]:
                self.finish("succeeded")
                self.wake.set()
                return dict(status="succeeded")
            t["phase"] = "analysis"
            # The tool reply itself supplies the phase transition.
            t["prompt_state"] = self.prompt_state()
            self.db.save(t)
            return dict(
                **tool_policy.phase_context(t["phase"]),
                memory_summary=self.db.memory(t["id"]).summary(),
            )
        if name == "submit_proposal":
            if not all(v.strip() for v in p.values()):
                raise ValueError("请完整填写方案")
            t["proposal"] = self.clean(p)
            if t["phase"] == "analysis":
                t["phase"] = "validation"
            t["prompt_state"] = self.prompt_state()
            self.db.save(t, "proposal", t["proposal"])
            self.memory("优化方案", t["proposal"])
            return dict(
                iteration=t["iteration"],
                **tool_policy.phase_context(t["phase"]),
                memory_summary=self.db.memory(t["id"]).summary(),
            )
        if name == "start_benchmark" and not recover:
            if pending:
                raise ValueError(tool_policy.ASSESSMENT)
            if t.get("kernel_candidates") == []:
                raise ValueError(KERNEL_RECHECK)
            if "kernel_candidates" in t:
                raise ValueError("请通过 switch_system 启动并核验本轮部署的内核")
        if p.get("candidate_grub") and (
            p["system"] != spec.target
            or p["candidate_grub"] not in {e["id"] for e in t.get("kernel_candidates", [])}
        ):
            raise ValueError("只能核验已部署的目标内核")
        if any(
            not v.strip()
            for k, v in p.items()
            if k not in {"candidate_grub", "description"} and isinstance(v, str)
        ):
            raise ValueError("操作内容不能为空")
        if not recover:
            if name == "switch_system":
                diagnostics.check_switch(t, [p["system"]], reboot=bool(p.get("candidate_grub")))
            elif name in JOB_TOOLS:
                collecting = name == "start_benchmark" and t["phase"] == "collection"
                diagnostics.check_switch(t, self.missing() if collecting else [spec.target])
            op = dict(
                id=uuid4().hex,
                tool=name,
                status="running",
                params=self.clean(p),
                started=time.time(),
            )
            t["operation"] = op
            self.db.save(t, "tool", op)
        self.work = asyncio.create_task(self.execute(op, p, recover))
        await asyncio.shield(self.work)
        # As with a prompt, acknowledge the delivered state on the next
        # agent action. A dropped response must still be recoverable.
        if "prompt_state" in t:
            self.sent_state = self.prompt_state()
        return self.operation_reply(op)

    def record_experiment(self, op, result):
        t = self.t
        params = op["params"]
        count = t.get("experiments_since_profile", 0) + 1
        t["experiments_since_profile"] = count
        note = dict(
            operation_id=op["id"],
            system=self.spec.target,
            comparison=params["comparison"][:500],
            hypothesis=params["hypothesis"][:500],
            evidence=params["evidence"][:500],
            expected_effect=params["expected_effect"][:500],
            original_value=params["original_value"],
            trial_value=params["trial_value"],
            verified=result["verified"],
            restored=result["restored"],
        )
        if result["verified"]:
            for key in ("control", "trial"):
                note[key] = self.clean(result[key]["output"])[:500]
            op["instruction"] = (
                "配置和恢复已核验。比较两组指标、波动和反例，记录实验结论，不能以单次结果认定根因。"
            )
        else:
            note["error"] = op["instruction"] = result["error"]
        if count >= 2:
            op["instruction"] += (
                f" 已连续进行 {count} 组配置实验。若结果不稳定或与预测矛盾，请停止扫参，"
                "补做针对性 tracing 或 profiling 并用 write_memory 记录剖析证据。"
            )
        self.memory("配置实验", note, hypothesis_id=params.get("hypothesis_id"))
        if not result["verified"]:
            op["result"] = self.clean(result)
            raise ValueError(result["error"])

    async def operate(self, op, recover=False, params=None):
        t = self.t
        name = op["tool"]
        p = params or op["params"]
        self.output.clear()
        try:
            if t["status"] != "running":
                if not recover:
                    op["status"] = "skipped"
                return
            if recover:
                for key in ("error", "instruction", "resume_required", "result", "output"):
                    op.pop(key, None)
                if name == "start_benchmark":
                    op.pop("phase", None)
                op["status"] = "running"
                self.db.save(t)
            if name == "start_benchmark":
                result = await self.benchmark(op)
            elif name == "build_deploy":
                await self.actions.build(p["software"], op, self.progress, recover)
                # Deployment has verified the target EFI and may have rebooted.
                t.pop("system_recovery", None)
                t["deployed"].append(p["software"])
                result = dict(deployed=p["software"])
                if op.get("git_commit"):
                    result["git_commit"] = op["git_commit"]
                t["changes"].append(result.copy())
                if p["kernel"]:
                    t["kernel_candidates"] = []
                    op["result"] = self.clean(result)
                    self.db.save(t)
                    await self.query_kernels(op, result)
            else:
                system = p.get("system", self.spec.target)
                result = await self.actions.remote(name, system, p, self.progress)
                if name == "run_configuration_experiment":
                    self.record_experiment(op, result)
                if (
                    name == "ssh_exec"
                    and not result["exit_code"]
                    and WRITE_ERROR.search(result["output"])
                ):
                    op["instruction"] = (
                        "脚本退出码为 0，但输出包含疑似写入错误。先回读核对实际值，"
                        "核验前不得采用实验结果。临时对照用 run_configuration_experiment。"
                    )
                if name == "switch_system" and t.get("system_recovery"):
                    result.update(
                        retry=t.pop("system_recovery"),
                        instruction="系统已核验，请按 retry 中的工具和原参数重新调用 MCP，"
                        "遵守最新人工指导，不得将脱敏占位符作为实参。",
                    )
                if name == "switch_system":
                    outstanding = [d for d in diagnostics.pending(t) if d["system"] == system]
                    if outstanding:
                        result["pending_diagnostics"] = [d.copy() for d in outstanding]
                        for item in outstanding:
                            item.pop("deferred_reason", None)
                        op["instruction"] = (
                            "当前系统有未完成诊断，请查看 pending_diagnostics 并优先补采或核验。"
                        )
                if p.get("save_as") and not result["exit_code"] and not result["truncated"]:
                    ext = {"text": "txt", "svg": "svg", "folded": "folded"}[p["save_as"]]
                    file = f"iteration-{t['iteration']}-{uuid4().hex}.{ext}"
                    dest = private_dir(self.actions.root / "artifacts") / file
                    sanitized = await asyncio.to_thread(self.clean, result["output"])
                    await asyncio.to_thread(dest.write_text, sanitized)
                    self.record("artifact", dict(file=file, system=system))
                    result.update(file=file, output=sanitized[:4096])
                elif p.get("save_as"):
                    result["output"] = result["output"][-8192:]
                if p.get("candidate_grub"):
                    t["grub"] = p["candidate_grub"]
                    del t["kernel_candidates"]
                elif (
                    name == "switch_system"
                    and system == self.spec.target
                    and t.get("kernel_candidates") == []
                ):
                    await self.query_kernels(op, result)
                if name == "apply_configuration":
                    t["changes"].append(self.clean(dict(command=p["command"], **result)))
                    if error := configuration_error(result):
                        self.record("configuration", result)
                        op["result"] = self.clean(result)
                        raise ValueError(error)
                    t["deployed"].append("configuration")
                if name == "prepare_benchmark" and not result["exit_code"]:
                    self.memory("环境事实", dict(system=system, **result))
                if result.get("exit_code"):
                    op.update(result=self.clean(result), exit_code=result["exit_code"])
                    raise ValueError(f"{name} 命令失败，退出码 {result['exit_code']}")
            op.update(status="completed", result=self.clean(result))
            if name == "ssh_exec":
                if item := diagnostics.track(t, op):
                    self.memory(
                        "诊断重试" if item["status"] == "needs_review" else "失败经验", item
                    )
        except asyncio.CancelledError:
            if t["status"] not in {"pausing", "stopping"}:
                raise
            if before_command(op):
                op["status"] = "skipped"
            elif resumable(op):
                op["status"] = "tracking_paused"
            else:
                raise
            return
        except Exception as exc:
            if isinstance(exc, TargetMismatch) and name in SYSTEM_OPERATIONS:
                self.require_switch(op)
                return
            self.operation_failed(op, exc)
        finally:
            if self.output and (name != "start_benchmark" or op["status"] != "completed"):
                op["output"] = self.clean(self.output.decode(errors="replace"))
            self.db.save(t, "result", self.clean(op))

    async def query_kernels(self, op, result):
        self.progress(phase="checking")
        try:
            candidates = await self.actions.kernels(self.spec.target)
            if not candidates:
                raise ValueError("未发现可核验的候选内核")
        except (AutoBenchError, ValueError, OSError):
            op["instruction"] = KERNEL_RECHECK
            raise
        self.t["kernel_candidates"] = result["kernel_candidates"] = candidates

    def job_pending(self, op):
        if not resumable(op):
            return False
        if op["tool"] == "start_benchmark":
            with closing(Store(self.db.state)) as store:
                return store.run(op["run_id"])["status"] not in HISTORY_TERMINAL
        return True

    @staticmethod
    def require_resume(op):
        # Legacy tasks predate request IDs. Bind a receipt to the existing job.
        if not op["params"].get("request_id"):
            op["params"]["request_id"] = uuid4().hex
        op.update(
            status="unknown",
            resume_required=True,
            instruction=f"{op['tool']} 作业可能仍在运行。请先用 get_task_context 核对 operation，"
            "使用原 request_id 和全部原参数恢复跟踪，禁止换 ID 重复提交。",
        )

    def operation_failed(self, op, exc):
        """Return tool failures to Harness while protecting unresolved remote work."""
        name = op["tool"]
        op.update(status="failed", error=self.clean(self.error(exc)))
        if self.job_pending(op):
            self.require_resume(op)
        elif isinstance(exc, UncertainSubmission) or (
            isinstance(exc, (ConnectionLost, TimeoutError))
            and op.get("phase") in {"executing", "deploying", "transferring"}
        ):
            op.update(
                status="unknown",
                instruction="命令可能已执行，AutoBench 未重放。请先只读核实现状，再决定下一步，勿盲目重试。",
            )
        if (
            name == "run_configuration_experiment"
            and op.get("phase") == "executing"
            and "result" not in op
        ):
            op["instruction"] = (
                "配置实验中断，本组无效，恢复状态未确认。请先只读核对原值和现场，勿重放实验。"
            )
            self.memory(
                "配置实验",
                dict(
                    operation_id=op["id"],
                    system=self.spec.target,
                    error=op["instruction"],
                    verified=False,
                ),
                hypothesis_id=op["params"].get("hypothesis_id"),
            )
        item = diagnostics.track(self.t, op) if name == "ssh_exec" else None
        if not item:
            item = dict(tool=name, reason=op["error"], status=op["status"], operation_id=op["id"])
            if name in SYSTEM_OPERATIONS or name == "switch_system":
                item["system"] = op["params"].get("system", self.spec.target)
        self.memory("失败经验", item, hypothesis_id=op["params"].get("hypothesis_id"))
        # A failed boot transition requires reconciliation. Storage/controller
        # faults also must not be treated as a routine remote tool failure.
        if op.get("phase") == "switching" or not isinstance(
            exc, (AutoBenchError, ValueError, OSError)
        ):
            raise ValueError(op["error"]) from None

    async def benchmark(self, op, *, collect_only=False):
        t = self.t
        spec = self.spec
        first = t["phase"] == "collection"
        systems = self.missing() if first else [spec.target]
        config = goals.subset(self.actions.config, systems, spec.benchmark)
        if not collect_only and not op.get("run_id"):
            iteration = t["iteration"] if first else t["iteration"] + 1
            config.policy.plan_name = f"性能工程 · {spec.name} · {iteration}"
            op["run_id"] = services.create_run(config)
            # The scheduler now owns the boot state. A later direct operation
            # will preflight again instead of replaying the old diagnostic.
            t.pop("system_recovery", None)
            if not first:
                t.update(phase="validation", iteration=iteration)
            self.db.save(t, "run", op["run_id"])
        run_id = op["run_id"]
        with closing(Store(self.db.state)) as store:
            status = store.run(run_id)["status"]
        if collect_only and status != "succeeded":
            return None
        if status not in HISTORY_TERMINAL:

            def report(line):
                self.record("log", line)
                self.progress(chunk=(self.clean(line) + "\n").encode())

            status = await services.execute_run(run_id, self.db.state, report=report)
        if status != "succeeded":
            failures = []
            with closing(Store(self.db.state)) as store:
                for job in store.jobs(run_id):
                    if job["status"] in {"blocked", "pending", "succeeded"}:
                        continue
                    details = job["details"]
                    if not details.get("remote_dir") and (
                        details.get("switch") or details.get("efi_bootstrap")
                    ):
                        op["phase"] = "switching"
                    failures.append(
                        {
                            **{
                                k: job[k]
                                for k in ("id", "machine", "system", "repetition", "status")
                            },
                            **{
                                k: details[k]
                                for k in ("reason", "exit_code", "output")
                                if k in details
                            },
                        }
                    )
            op["result"] = self.clean(dict(failed_jobs=failures[:3]))
            reason = (
                "，".join(
                    f"{job['machine']}/{job['system']}：{job['reason']}"
                    for job in failures[:3]
                    if job.get("reason")
                )
                or "请检查运行记录"
            )
            raise ValueError(f"运行 {run_id} 未成功（{status}），{reason}")
        data = await asyncio.to_thread(goals.collect, config, run_id)
        if set(data) != set(systems):
            raise ValueError("正式样本不完整或指标与测试方法不匹配，请检查运行报告")
        if first:
            t["baseline"].update(data)
            self.begin_analysis()
            return dict(run_id=run_id, systems=systems)
        t["current"] = data[spec.target]
        t["pending_assessment"] = run_id
        t["tested_changes"] = dict(proposal=t["proposal"], changes=t["changes"])
        t.update(proposal=None, changes=[], deployed=[])
        return dict(run_id=run_id, instruction=tool_policy.ASSESSMENT)
