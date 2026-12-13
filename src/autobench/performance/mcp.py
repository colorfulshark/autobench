"""Stdio MCP adapter. The private socket binds this process to exactly one controller."""

import asyncio
import json
import sys
from typing import Literal

from mcp.server.fastmcp import FastMCP

from autobench.performance.tool_policy import scope

server = FastMCP("AutoBench", log_level="ERROR")


def tool(fn):
    description = f"适用阶段为 {scope(fn.__name__)}。{fn.__doc__}"
    return server.tool(description=description)(fn)


async def call(tool, params):
    reader, writer = await asyncio.open_unix_connection(sys.argv[1], limit=4 * 1024 * 1024)
    try:
        writer.write(json.dumps([tool, params]).encode() + b"\n")
        await writer.drain()
        return (await reader.readline()).decode()
    finally:
        writer.close()
        await writer.wait_closed()


@tool
async def get_task_context() -> str:
    """Read phase, phase_tools, phase_guidance, goal, constraints and human guidance. Call after compaction."""
    return await call("get_task_context", {})


@tool
async def get_performance_data(system: str, offset: int = 0, current: bool = False) -> str:
    """Read initial or latest official scores, 30 at a time. System is machine/system."""
    return await call("get_performance_data", locals())


@tool
async def start_benchmark() -> str:
    """Start missing baseline runs during collection or official target validation after deployment."""
    return await call("start_benchmark", {})


@tool
async def submit_assessment(run_id: str, achieved: bool, reason: str) -> str:
    """Judge the pending official retest against the user's goal. Cite scores and explain the decision."""
    return await call("submit_assessment", locals())


@tool
async def get_operation_status(operation_id: str) -> str:
    """Check the current long operation. If running, finish the turn and wait for AutoBench."""
    return await call("get_operation_status", locals())


@tool
async def switch_system(system: str, candidate_grub: str = "") -> str:
    """Boot an authorized system via AutoBench. Optional verified deployed kernel GRUB ID on the target."""
    return await call("switch_system", locals())


@tool
async def ssh_exec(
    system: str, command: str, save_as: Literal["text", "svg", "folded"] | None = None
) -> str:
    """Profile, trace or install tools. No boot switching or formal tests. Optionally retain text output (up to 8 MiB) as an artifact."""
    return await call("ssh_exec", locals())


@tool
async def get_benchmark_method(system: str) -> str:
    """Prepare diagnostics after switch_system. Return exact commands and working paths. During collection read method from get_task_context instead."""
    return await call("get_benchmark_method", locals())


@tool
async def run_quick_check(system: str, profile_prefix: list[str] | None = None) -> str:
    """Run an unofficial sample. Optional profiling argv, e.g. ["perf","stat","--"], wraps the exact configured method."""
    return await call("run_quick_check", dict(system=system, profile_prefix=profile_prefix or []))


@tool
async def inspect_source(software: str, path: str = ".", offset: int = 0, query: str = "") -> str:
    """List directory, search literal text or read source (offset entries for list, bytes for text)."""
    return await call("inspect_source", locals())


@tool
async def apply_patch(software: str, patch: str) -> str:
    """Apply unified git diff with a/ b/ paths in an authorized private copy."""
    return await call("apply_patch", locals())


@tool
async def build_deploy(software: str, kernel: bool) -> str:
    """Build and deploy the patched candidate. Set kernel=true for a kernel image; then switch to its verified GRUB entry."""
    return await call("build_deploy", locals())


@tool
async def apply_configuration(
    command: str, inspect_command: str, restore: str, verify_command: str | None = None
) -> str:
    """Run read-only inspect_command, then command, then read-only verify_command (defaults
    to inspect_command). Stop at any nonzero exit. For new files, report expected absence
    before applying and explicitly verify the new state afterwards. Only record restore."""
    return await call("apply_configuration", locals())


@tool
async def read_memory(after: int = 0) -> str:
    """Read the next page of task memory ordered by sequence."""
    return await call("read_memory", locals())


@tool
async def write_memory(
    category: Literal["环境事实", "分析发现", "失败经验", "当前进度"], text: str
) -> str:
    """Save a compact, factual note and evidence references for future steps."""
    return await call("write_memory", locals())


@tool
async def submit_proposal(
    evidence: str, hypothesis: str, changes: str, benefit: str, risks: str, verification: str
) -> str:
    """Conclude analysis with a concrete proposal before applying any candidate changes."""
    return await call("submit_proposal", locals())


if __name__ == "__main__":
    server.run(transport="stdio")
