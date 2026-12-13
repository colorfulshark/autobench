"""Shared phase policy for the controller, Harness instructions and MCP descriptions."""

COMMON = (
    "get_task_context",
    "get_performance_data",
    "get_operation_status",
    "read_memory",
    "write_memory",
    "inspect_source",
)

PHASES = {
    "collection": "性能数据采集",
    "analysis": "性能分析",
    "validation": "性能优化验证",
}

STEPS = {
    "collection": ("start_benchmark",),
    "analysis": (
        "switch_system",
        "get_benchmark_method",
        "ssh_exec",
        "run_quick_check",
        "submit_proposal",
    ),
    "validation": (
        "apply_patch",
        "build_deploy",
        "apply_configuration",
        "switch_system",
        "start_benchmark",
        "submit_assessment",
    ),
}

GUIDANCE = {
    "collection": (
        "测试方法已在 method 中。missing 非空时直接调用一次 start_benchmark，"
        "AutoBench 自动切换系统并采集所有缺失基线。等待 phase 变为 analysis 后再准备诊断环境。"
    ),
    "analysis": (
        "先用 switch_system 核验或切换系统，完成后调用 get_benchmark_method 准备诊断环境并获取实际路径、命令。"
        "用 ssh_exec 做剖析和跟踪，用 run_quick_check 按配置快速验证。快速结果不参与验收。"
        "收集证据后调用 submit_proposal 提交方案，成功即进入 validation。"
    ),
    "validation": (
        "源码方案用 apply_patch 修改已关联软件的副本，再对 pending_builds 中的每项调用 build_deploy。"
        "内核构建传 kernel=true，核对内核文件与启动项，再用 switch_system 的 candidate_grub 启动并核验。"
        "配置方案用 apply_configuration。inspect_command 只读检查现状，默认也用于应用后核验。"
        "首次创建文件时，预检要明确记录预期的文件缺失，另传 verify_command 严格核验文件和生效值。"
        "任一步非零即停止，不得用 || true 掩盖错误。预检失败时未执行应用命令，继续前先修正预检。"
        "完成变更和全部待构建项后，用 start_benchmark 正式复测目标。"
        "正式复测完成后，根据 pending_assessment 评估结果。"
    ),
}

ASSESSMENT = (
    "pending_assessment 是待评估的正式复测运行 ID。用 get_performance_data 读取目标系统的复测数据"
    "（current=true）和所需的初始数据（current=false），根据 goal 和最新人工指导自行判断。"
    "调用 submit_assessment，传入该 run_id、是否达标 achieved 和包含实测数据及判断依据的 reason。"
    "达标时任务结束，未达标时回到 analysis。"
)


def phase_tools(phase, pending=False):
    if phase == "validation":
        if pending:
            return COMMON + ("submit_assessment",)
        return COMMON + tuple(tool for tool in STEPS[phase] if tool != "submit_assessment")
    return COMMON + STEPS[phase]


def phase_context(phase, pending=False):
    return dict(
        phase=phase,
        phase_tools=phase_tools(phase, pending),
        phase_guidance=ASSESSMENT if pending else GUIDANCE[phase],
    )


def scope(tool):
    if tool in COMMON:
        return "所有阶段"
    return "、".join(phase for phase, tools in STEPS.items() if tool in tools)


def phase_guide(phase):
    return (
        f"{PHASES[phase]}（{phase}）除通用工具外仅可使用 {'、'.join(STEPS[phase])}。"
        + GUIDANCE[phase]
    )


GUIDE = (
    "按当前 phase 选择工具。MCP 列表包含其他阶段的工具，禁止提前调用。\n"
    f"通用工具有 {'、'.join(COMMON)}。"
    "可读取任务上下文、已有正式数据和最近的操作状态，读写记忆。inspect_source 仅可查看已关联软件。\n"
    + "\n".join(phase_guide(phase) for phase in PHASES)
    + "\n"
    + ASSESSMENT
)
