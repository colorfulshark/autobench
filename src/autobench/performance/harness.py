"""DeepSeek SDK adapter. No model/API credentials cross the MCP boundary."""

import asyncio
import json
import os
import shutil
import sys
import tempfile
from contextlib import asynccontextmanager
from importlib.util import find_spec
from pathlib import Path

import yaml

from autobench.storage import private_dir

DEPENDENCY_ERROR = "请安装 performance 可选依赖、Node.js 和支持 sdk-preset 的官方 dsh 运行时"

MCP_RULES = """AutoBench MCP 同步返回操作结果，冲突操作自动排队。收到结果后可在同一轮继续调用工具。
start_benchmark 和 build_deploy 每次新作业指定任务内唯一 request_id，超时或断线重试必须
复用原 request_id 和参数，勿换 ID 重复提交。结果不明时先用 get_task_context 核对操作。
工具返回 failed 时检查 error、退出码、日志和运行记录，自行诊断修复后继续。确定已失败的作业
修复后另用新 request_id 发起新作业。unknown 表示结果未知，先按 instruction 核实，不盲目重放。
resume_required 表示原作业可能仍在运行，只能用原请求恢复跟踪。其他命令中断时先只读核实现场。
仅在确实无法继续时才请求人工干预。
memory_summary 是从任务记忆摘录的阶段摘要，memory 按类别选取重点，occurrences 是相同失败摘要
出现的次数，不能据此认定根因相同。切换分析方向、系统或验证阶段前，主动用 write_memory
保存实测发现和当前进度（已完成、下一步、未决问题）。环境事实用 system 区分系统。修订已有记忆
时使用最新 seq 作为 supersedes，写完整新内容。旧版本保留备查。
新建“待验证假设”时状态为 pending。后续剖析证据、配置实验和实验结论可用 hypothesis_id
关联该假设的稳定 memory_id。验证后用原分类修订，保留假设内容并写明依据和操作 ID，
status 用 confirmed（证实）或 refuted（证伪）。证据不足保持 pending。除非有新证据，不重复
已证伪的尝试。用 read_memory 按 category、keyword、system、status 或 hypothesis_id 查询，
每页最多 12 条，after 传末条 seq，include_history=true 可查旧版本。
ssh_exec 返回 diagnostic 时跟踪原采集目标，get_task_context 的 pending_diagnostics 列出未完成项。
用 get_operation_status 查看完整报错和脚本。先核实副作用，用小样本检查实际格式、字段索引和单位，
修正后在原系统重跑原分析，ssh_exec 的 retry_of 填待办最新 operation_id。排查格式等辅助命令不填。
重试退出码为 0 后仍须核对负载、样本、解析结果和可比性，再用 resolve_diagnostic 提交最新
operation_id、outcome=verified 和核验依据 reason。失败、结果未知或未经核验的样本禁止用作证据。
切换系统、正式测试或部署前优先完成当前系统采集。确需延期用 deferred 说明原因及补采计划，
不再需要用 abandoned 说明原因、替代证据或影响。延期后重新进入该系统应继续处理。向用户说明
未完成项及影响，不要为通过检查直接放弃。结论和达标评估不得依赖这些缺失数据。
get_performance_data 默认 current=false，读取 baseline 中已有的初始数据，包括用户指定的历史运行。
首次复测前及查询对照系统时均使用 current=false。仅查询目标系统已完成的最新正式复测时使用 current=true。
预设基线采集和正式复测直接调用 start_benchmark，AutoBench 按配置自动切换并核验系统。
关联软件直接调用 build_deploy，构建成功后 AutoBench 在部署前自动核对并按需切换目标 EFI 启动项。
两者均无需预先准备诊断环境或调用 switch_system。system_recovery 只针对远程诊断和配置操作。
get_benchmark_method 只读查询测试配置，默认查询优化目标，可离线使用，不要求切换系统。
需要手动调试的实际工作目录和工具路径时才调用 prepare_benchmark。它会上传并准备工具，不运行测试。
run_quick_check 可直接执行非正式快速验证，无需先调用 prepare_benchmark。
新部署的候选内核仍需先选定并核验。

先定位性能差异，再用实验验证假设。区分观测、待验证假设和有证据支持的结论。绑核后追平、CPU 空闲、
迁移增多或配置不同只能提供线索。核实运行内核和实际生效值，目标与对照使用相同负载、并发、
采样窗口和工具参数，区分预热和稳态，检查丢事件、采样开销、重复波动和反例。
根据现象主动做 profiling 或 tracing。CPU 效率用 perf stat、record 和调用栈；调度不均、等待或迁移
先用 perf sched、ftrace 或 eBPF 对比 sched_switch、sched_wakeup、sched_migrate_task，
关联运行队列、唤醒到运行延迟、空闲和迁移，区分阻塞与可运行但未获调度。锁竞争看 perf lock，
系统调用和文件系统看耗时及 XFS、writeback、filemap 事件，NUMA 看远端访问和迁移。
结合两侧源码定位具体路径。工具不可用时记录原因并改采等价证据。用 write_memory 的“剖析证据”
记录采样条件、实测差异、反例和操作 ID，未证实的解释记为“待验证假设”。

调参前向用户说明目标和对照的实际值、实测依据、机制、预期指标变化和证伪条件。明确区分复现
已观察到的配置差异和主动改变参数验证假设。未比较时说明原因，不把推测当作两侧已有的差异。
临时单参数对照用 run_configuration_experiment，
不要在 ssh_exec 中批量试开关。每次只改变一个因素，重复验证。需保留的变更用 apply_configuration，
verify_command 必须断言生效值，保存真实原值及恢复方法。特殊实验也要记录原值、核验写入、结束后恢复
并回读。ssh_exec 返回 0 只表示脚本最终成功，逐项检查中间错误。写入、测量、回读或恢复失败的样本作废，
恢复不明先查现场。用“实验结论”记录对照数据及支持、否定或不确定的判断。连续实验无稳定结论或
指标与预期矛盾时停止扫参，重新采集能区分假设的 trace 或 profile，再核对源码。"""

PROGRESS_RULES = """用中文向用户汇报进展。开始时简述目标和计划，耗时操作前说明目的和预期结果。
每完成一组相关操作，简述发现和下一步。持续分析时尽量每 1～2 分钟提供一次有实质内容的更新。
发现关键差异、定位瓶颈、改变方向、实施修改或开始正式验证时及时汇报。
用公开文字直接汇报，可在同一条消息中继续调用工具，无需结束回合或等待回复。
调用 bash 和 ssh_exec 时用 description 简述本次操作的目的。不得透露密钥或内部推理。"""

RULES = f"""你是 AutoBench 性能工程师。使用中文，根据 goal 和最新人工指导自主制定和执行优化计划。
使用完整 Harness 原生工具。阶段和方案仅供参考，可自主安排工作，不要求提交方案或生成补丁。
以下操作必须使用 AutoBench MCP：
1. 正式采集和验收用 start_benchmark。先补齐缺失基线，其后每次调用复测目标系统。
2. 主动切换或重启测试系统用 switch_system。重试 system_recovery 中的操作前用指定 system 核验或切换，
不指定 candidate_grub，成功后按 retry 重试原操作。系统不匹配本身无需人工介入。
3. 任务关联软件的构建和部署用 build_deploy。直接编辑 sources 中的原始 source_dir。
远程 Git 同步前核对并提交本次修改，勿代为提交无关变更。rsync 和 SCP 同步工作目录。
有 legacy_copy 时先对比旧副本与原目录，按需迁移修改，保留用户现有工作。
内核构建传 kernel=true，再通过 switch_system 的 candidate_grub 启动并核验。
其他操作可自主执行，包括修改任意代码、构建和部署未关联软件、下载工具、SSH、profiling、
tracing 和快速测试。结合内核及用户态、
构建选项和运行配置，从指令、周期、火焰图和函数耗时等角度进行定量分析。
仅依据正式数据判断达标情况。有 pending_assessment 时，读取本轮目标复测数据（current=true）
和所需基线（current=false），按用户指定的范围和误差要求对照，用 submit_assessment 提交结论和依据。
将重要发现、修改、产物和经验写入记忆。后续只发送状态变化和新增人工指导。
上下文压缩后若尚未收到恢复信息，先调用 get_task_context 恢复任务记忆，更早的证据用 read_memory 查询。
{MCP_RULES}
{PROGRESS_RULES}
需要用户回答时可提问，无法继续时以 BLOCKED: 开头。"""


# Extend the default retry list at the provider level. Replaying
# agent.run() could repeat MCP operations already completed in the same turn.
RETRY_POLICY = dict(
    mode="normal",
    retryableCodes=[
        "EMPTY_RESPONSE",
        "INVALID_TOOL_ARGUMENTS",
        "RATE_LIMIT",
        "SERVER",
        "TIMEOUT",
        "TRANSPORT",
        "STREAM_CLOSED",
    ],
)

# Provider messages can contain request data. Only expose known diagnostics.
MODEL_ERRORS = {
    "STREAM_CLOSED": "模型响应流中断（STREAM_CLOSED），重试后仍未收到完整回复，请稍后重试。",
    "AUTH": "模型服务认证失败，请检查 API Key 和访问权限。",
    "QUOTA": "模型服务可用额度不足，请检查账户余额或配额。",
    "RATE_LIMIT": "模型服务请求频率受限，请稍后重试。",
    "TIMEOUT": "模型请求超时，请稍后重试。",
    "TRANSPORT": "模型服务连接失败，请检查网络和服务地址。",
    "SERVER": "模型服务返回错误，请检查服务地址和服务状态。",
    "INVALID_REQUEST": "模型服务拒绝了请求，请检查模型名称、推理等级和接口兼容性。",
    "EMPTY_RESPONSE": "模型返回空回复，请稍后重试。",
}


def response_text(result):
    if result.finish_reason == "completed":
        if not result.final_response:
            raise ValueError(MODEL_ERRORS["EMPTY_RESPONSE"])
        return result.final_response
    if result.finish_reason == "max-tokens":
        raise ValueError("模型输出达到长度上限，未能完成本轮回复。")
    if result.finish_reason == "error":
        for event in reversed(result.events):
            if event.get("type") != "turn/end":
                continue
            match event.get("data"):
                case {"reason": {"error": {"code": str(code)}}} if code in MODEL_ERRORS:
                    raise ValueError(MODEL_ERRORS[code])
            break
    raise ValueError("模型未正常完成，请稍后重试。若问题持续，请检查模型服务状态。")


def runtime_path():
    # The runtime bundled with the Python SDK 0.2.3a3 predates sdk-preset.
    local = Path(sys.prefix) / "share/autobench/node_modules/.bin/dsh"
    return Path(os.environ.get("AUTOBENCH_DSH_BIN", local)).expanduser().resolve()


def available():
    return (
        all(find_spec(name) for name in ("deepseek_harness", "mcp"))
        and shutil.which("node") is not None
        and shutil.which(str(runtime_path())) is not None
    )


def profile(path, socket=None):
    rows = [dict(id="agent-preset-registry", config=dict(default="standard"))]
    if not socket:
        # Only the isolated connection probe gets a tool-free declaration.
        # Agent tools are children of the preset, not patchable Host rows.
        persona = dict(
            id="persona",
            name="@deepseek-ai/dsh-persona",
            config=dict(prefix="只回答 OK。", complete=True, includeRuntimeContext=False),
        )
        rows.append(
            dict(id="preset-standard", config=dict(id="standard", order=1, plugins=[persona]))
        )
    rows.append(dict(id="llm-deepseek", config=dict(retryPolicy=RETRY_POLICY)))
    if socket:
        rows.append(
            {
                "insert": [
                    dict(
                        id="autobench-mcp",
                        name="@deepseek-ai/dsh-mcp-client",
                        config=dict(
                            serverName="autobench",
                            transport="stdio",
                            command=sys.executable,
                            args=["-m", "autobench.performance.mcp", str(socket)],
                            # Include queue time and multi-day runs. Node timers
                            # overflow to 1 ms above the signed 32-bit limit.
                            toolCallTimeoutMs=2_147_483_647,
                            failOnStartupError=True,
                        ),
                    )
                ]
            }
        )
    path.write_text(yaml.safe_dump(rows, sort_keys=False))


@asynccontextmanager
async def session(
    settings,
    root,
    key,
    dispatch=None,
    resume=False,
    *,
    on_compact=None,
    on_tool=None,
    on_message=None,
    on_question=None,
):
    if not available():
        raise ValueError(DEPENDENCY_ERROR)
    if not settings.api_key:
        raise ValueError("请先在模型设置中保存 API Key")
    from deepseek_harness import DeepSeekHarness

    clients = set()

    async def serve(reader, writer):
        clients.add(asyncio.current_task())
        jobs = []
        try:
            name, params = json.loads(await reader.readline())
            # One socket per invocation. Drop abandoned queue entries on MCP
            # cancellation. The controller owns any operation already started.
            call = asyncio.create_task(dispatch(name, params))
            closed = asyncio.create_task(reader.read(1))
            jobs = [call, closed]
            await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
            if not call.done():
                return
            reply = call.result()
            writer.write(json.dumps(reply, ensure_ascii=False).encode() + b"\n")
            await writer.drain()
        except (ValueError, ConnectionError):
            pass
        finally:
            writer.close()
            for job in jobs:
                job.cancel()
            await asyncio.gather(*jobs, return_exceptions=True)
            clients.discard(asyncio.current_task())

    with tempfile.TemporaryDirectory(prefix="ab-mcp-") as temporary:
        sock = Path(temporary) / "agent.sock" if dispatch else None
        patch = Path(temporary) / "profile.yml"
        profile(patch, sock)
        cwd = private_dir(root / "workspace")
        loop = asyncio.get_running_loop()

        def ask_user(request, cancelled):
            future = asyncio.run_coroutine_threadsafe(on_question(request, cancelled), loop)
            return future.result()

        runtime = DeepSeekHarness(
            profile="sdk-preset",
            dsh_bin=str(runtime_path()),
            patches=(str(patch),),
            dsh_home=str(private_dir(root / "sdk-home")),
            cwd=str(cwd),
            runtime_cwd=str(cwd),
            on_user_question=ask_user if on_question and dispatch else None,
            **settings.model_dump(exclude_none=True),
        )
        server = (
            await asyncio.start_unix_server(serve, sock, limit=4 * 1024 * 1024) if sock else None
        )
        try:
            try:
                if resume:
                    agent = await asyncio.to_thread(
                        runtime.resume_session, key, {"permission_mode": "danger-full-access"}
                    )
                else:
                    agent = await asyncio.to_thread(runtime.start_session, key)
                    if dispatch:
                        permission = await asyncio.to_thread(
                            agent.run, "/permission danger-full-access"
                        )
                        if permission.finish_reason != "completed":
                            raise ValueError("Harness 无法设置执行权限")
            except Exception:
                raise ValueError(
                    "无法启动或恢复 Harness 会话，请检查 dsh 的 sdk-preset 支持、模型设置和会话目录"
                ) from None

            def observe(notification):
                # The SDK invokes observers in the agent.run worker thread, including
                # when it compacts between two tool calls in the same turn.
                if notification.method != "session.event":
                    return
                payload = notification.payload
                event = payload.get("event") or {}
                if on_tool and event.get("type") in {"tool/call", "tool/result"}:
                    loop.call_soon_threadsafe(on_tool, payload.get("sessionId"), event)
                if payload.get("sessionId") != key:
                    return
                if on_message and event.get("type") == "assistant/message":
                    # Only completed public text blocks, never reasoning or tool inputs.
                    message = event.get("data", {}).get("message") or {}
                    text = "".join(
                        part["text"]
                        for part in message.get("content") or []
                        if isinstance(part, dict)
                        and part.get("type") == "text"
                        and isinstance(part.get("text"), str)
                    )
                    if text.strip():
                        loop.call_soon_threadsafe(on_message, text)
                if on_compact and event.get("type") == "compaction/end":
                    loop.call_soon_threadsafe(on_compact)

            async def run(prompt):
                try:
                    result = await asyncio.to_thread(agent.run, prompt, on_notification=observe)
                except Exception:
                    raise ValueError("模型请求失败，请检查服务地址、密钥及模型名称") from None
                return response_text(result)

            yield run
        finally:
            if server:
                server.close()
                for client in clients:
                    client.cancel()
                await asyncio.gather(*clients, return_exceptions=True)
                await server.wait_closed()
            await asyncio.to_thread(runtime.close)


async def ask(settings, prompt):
    with tempfile.TemporaryDirectory(prefix="ab-model-") as path:
        try:
            async with asyncio.timeout(90):
                async with session(settings, Path(path), "preview") as run:
                    return await run(prompt)
        except TimeoutError:
            raise ValueError("模型连接超时") from None
