"""Stdio MCP adapter. The private socket binds this process to exactly one controller."""

import asyncio
import json
import sys
from typing import Literal

from mcp.server.fastmcp import FastMCP

from autobench.performance.memory import Category, Status

server = FastMCP("AutoBench", log_level="ERROR")


async def call(tool, params):
    reader, writer = await asyncio.open_unix_connection(sys.argv[1], limit=4 * 1024 * 1024)
    try:
        writer.write(json.dumps([tool, params]).encode() + b"\n")
        await writer.drain()
        reply = await reader.readline()
        if not reply:
            raise ConnectionError(
                "AutoBench 连接中断，操作可能已提交。先用 get_task_context 核对操作。"
                "作业重试须复用原 request_id，其他操作先只读核实现场，勿直接重放。"
            )
        return reply.decode()
    finally:
        writer.close()
        await writer.wait_closed()


@server.tool()
async def get_task_context() -> str:
    """Read phase, phase_tools, phase_guidance, goal, constraints and human guidance. Call after compaction."""
    return await call("get_task_context", {})


@server.tool()
async def get_performance_data(system: str, offset: int = 0, current: bool = False) -> str:
    """Read up to 30 scores from offset for a machine/system listed in task context.

    Use current=false (default) for every baseline, including user-selected history
    and comparison systems. Before the first retest only baselines are available.
    Use current=true only for the target's latest completed official retest.
    """
    return await call("get_performance_data", locals())


@server.tool()
async def start_benchmark(request_id: str) -> str:
    """Wait for missing baselines or one official retest. AutoBench switches systems automatically.
    No diagnostic preparation or manual OS switch is required, even after a diagnostic mismatch.
    Use a new unique request_id per run. On timeout or disconnect retry with the SAME request_id.
    """
    return await call("start_benchmark", locals())


@server.tool()
async def submit_assessment(run_id: str, achieved: bool, reason: str) -> str:
    """Judge the pending official retest against the user's goal. Cite scores and explain the decision."""
    return await call("submit_assessment", locals())


@server.tool()
async def get_operation_status(operation_id: str) -> str:
    """Read the status, result and logs of an operation by ID without starting it."""
    return await call("get_operation_status", locals())


@server.tool()
async def switch_system(system: str, candidate_grub: str = "") -> str:
    """Boot an authorized system via AutoBench. Optional verified deployed kernel GRUB ID on the target."""
    return await call("switch_system", locals())


@server.tool()
async def ssh_exec(
    system: str,
    command: str,
    save_as: Literal["text", "svg", "folded"] | None = None,
    description: str = "",
    retry_of: str | None = None,
) -> str:
    """Profile, trace or install tools. Briefly explain the purpose in Chinese in description.
    Runs in a fresh non-interactive Bash in the remote home directory. The shell exit status
    determines success. Use && for dependent commands or set -eo pipefail for strict execution.
    Check intermediate errors. Use run_configuration_experiment for temporary tuning trials.
    For a corrected rerun of a pending diagnostic on the same system, set retry_of to its latest
    operation_id. Omit it for separate probes. Check the data before calling resolve_diagnostic.
    No boot switching or formal tests. Optionally retain text output (up to 8 MiB) as an artifact."""
    return await call("ssh_exec", locals())


@server.tool()
async def resolve_diagnostic(
    operation_id: str, outcome: Literal["verified", "deferred", "abandoned"], reason: str
) -> str:
    """Review the latest pending diagnostic attempt. Cite checks and evidence for verified
    after a successful linked retry. Explain why work must wait (deferred) or is unnecessary
    (abandoned). Deferral retains the item across system switches. No commands are executed."""
    return await call("resolve_diagnostic", locals())


@server.tool()
async def get_benchmark_method(system: str | None = None) -> str:
    """Read the configured method, environment and result format offline. Defaults to the
    optimization target. No SSH, system switch, build or test. Use prepare_benchmark for live paths.
    """
    return await call("get_benchmark_method", locals())


@server.tool()
async def prepare_benchmark(system: str) -> str:
    """Prepare diagnostic tools on the specified machine/system without running a test.
    Upload sources, build or reuse binaries and return cwd, executable, binary_dir and result_dir.
    Optional for manual profiling. Official tests and quick checks prepare their own environments.
    """
    return await call("prepare_benchmark", locals())


@server.tool()
async def run_quick_check(system: str, profile_prefix: list[str] | None = None) -> str:
    """Run an unofficial sample. Optional profiling argv, e.g. ["perf","stat","--"], wraps the exact configured method."""
    return await call("run_quick_check", dict(system=system, profile_prefix=profile_prefix or []))


@server.tool()
async def build_deploy(software: str, kernel: bool, request_id: str) -> str:
    """Build linked software from source_dir and deploy it. AutoBench switches to the
    target EFI automatically before deployment. Use a new unique request_id per build.
    On timeout or disconnect retry with the SAME request_id. Commit changes before remote Git sync.
    Set kernel=true for a kernel image, then use switch_system to boot the intended GRUB entry.
    """
    return await call("build_deploy", locals())


@server.tool()
async def run_configuration_experiment(
    comparison: str,
    evidence: str,
    hypothesis: str,
    expected_effect: str,
    inspect_command: str,
    original_value: str,
    trial_value: str,
    write_command: str,
    measure_command: str,
    hypothesis_id: int | None = None,
) -> str:
    """Run one unofficial A/B pair on the optimization target under one lock.

    In comparison, report both systems' effective settings or why comparison is unavailable.
    Distinguish a measured difference from a deliberate perturbation to test a hypothesis.
    Pass the hypothesis memory_id as hypothesis_id to link this trial to its evidence.
    Cite measured evidence and operation IDs, the causal hypothesis, the predicted metric
    change and what would refute it. Use only reversible, non-secret, single settings.
    inspect_command must print exactly one normalized value. Supply the observed original_value
    and a distinct trial_value. write_command must set that setting from "$AUTOBENCH_VALUE"
    for BOTH application and restoration. For sched/features write one feature token at a time.
    measure_command runs unchanged on each side. Leave settings untouched, print concise metrics
    and fail on errors.
    AutoBench checks values before and after each sample and restores after attempting the change.
    verified only confirms execution and readback. Repeat to check variance before concluding.
    """
    return await call("run_configuration_experiment", locals())


@server.tool()
async def apply_configuration(
    command: str, inspect_command: str, restore: str, verify_command: str | None = None
) -> str:
    """Retain a change for retesting. Use run_configuration_experiment for temporary trials.
    Run read-only inspect_command, then command, then read-only verify_command (defaults
    to inspect_command). Stop at any nonzero exit. For new files, report expected absence
    before applying and explicitly verify the new state afterwards. Only record restore."""
    return await call("apply_configuration", locals())


@server.tool()
async def read_memory(
    after: int = 0,
    category: str | None = None,
    keyword: str | None = None,
    system: str | None = None,
    status: Status | None = None,
    hypothesis_id: int | None = None,
    include_history: bool = False,
) -> str:
    """Read up to 12 matching notes in sequence order. Use the last seq as after.
    Defaults to current revisions. Filter by category, case-insensitive literal keyword,
    system, hypothesis status or a hypothesis memory_id (includes linked notes and trials).
    Set include_history to inspect earlier revisions."""
    return await call("read_memory", locals())


@server.tool()
async def write_memory(
    category: Category,
    text: str,
    system: str | None = None,
    supersedes: int | None = None,
    status: Status | None = None,
    hypothesis_id: int | None = None,
) -> str:
    """Save a factual note, optionally scoped to a system. Returns stable memory_id and revision seq.
    To revise, supply the latest seq as supersedes and the complete replacement text.
    待验证假设 starts pending. Revise it with status confirmed or refuted and cite the evidence.
    On related notes, pass the hypothesis memory_id as hypothesis_id."""
    return await call("write_memory", locals())


@server.tool()
async def submit_proposal(
    evidence: str, hypothesis: str, changes: str, benefit: str, risks: str, verification: str
) -> str:
    """Optionally record a proposal and the evidence supporting it."""
    return await call("submit_proposal", locals())


if __name__ == "__main__":
    server.run(transport="stdio")
