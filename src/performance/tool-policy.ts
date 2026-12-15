/**
 * Task MCP capabilities and advisory guidance, independent of native tools.
 *
 * Port of `src/autobench/performance/tool_policy.py`. Tool names, guidance text
 * and the assessment instructions are user-visible contract: the agent prompt,
 * the MCP server schema and the Web UI all read them, so they are copied
 * verbatim from the Python implementation.
 */

export const TOOLS = [
  'get_task_context',
  'get_performance_data',
  'get_operation_status',
  'read_memory',
  'write_memory',
  'start_benchmark',
  'switch_system',
  'get_benchmark_method',
  'prepare_benchmark',
  'ssh_exec',
  'resolve_diagnostic',
  'run_quick_check',
  'run_configuration_experiment',
  'submit_proposal',
  'build_deploy',
  'apply_configuration',
  'submit_assessment',
] as const;

export type ToolName = (typeof TOOLS)[number];

export type Phase = 'collection' | 'analysis' | 'validation';

export const GUIDANCE: Record<Phase, string> = {
  collection:
    '测试方法见 method。调用 start_benchmark 采集 missing 中缺失的基线，' +
    'AutoBench 会自动调度各系统。建议在变更环境前先取得完整基线。',
  analysis:
    '分析初始性能时，对 baseline 中的目标和对照系统分别调用 get_performance_data' +
    '（current=false），包括用户指定的历史运行。仅在目标系统正式复测完成后，' +
    '才可用 current=true 读取其最新复测数据。' +
    '可用 get_benchmark_method 离线查询测试方法。手动分析时可用原生工具或 ssh_exec，' +
    '按需用 prepare_benchmark 准备远程工具并获取路径，或直接用 run_quick_check 快速验证。可用 submit_proposal 记录方案。' +
    '先对两侧做同口径 profiling 或 tracing，区分现象和根因。调度问题优先采集调度事件。' +
    '用 run_configuration_experiment 验证有实测依据的单变量假设，结果不稳定时返回剖析。' +
    '准备好后用 start_benchmark 正式复测，无需先提交方案。',
  validation:
    '临时配置对照用 run_configuration_experiment，核验恢复后再继续。需要保留配置时用 ' +
    'apply_configuration，inspect_command 读取原值，verify_command 断言生效值。核验失败则样本作废。' +
    '已关联软件直接用 build_deploy，AutoBench 在部署前自动切换系统。构建内核时传 kernel=true，' +
    '再通过 switch_system 的 candidate_grub 启动并核验候选内核。用 start_benchmark 正式复测。',
};

export const ASSESSMENT =
  'pending_assessment 是待评估的正式复测运行 ID。用 get_performance_data 读取本轮目标系统' +
  '数据（current=true）和所需的基线（current=false），根据 goal 和最新人工指导判断。' +
  '调用 submit_assessment 提交该 run_id、是否达标 achieved 和包含实测数据的判断依据 reason。';

export interface PhaseContext {
  phase: Phase;
  phase_tools: readonly ToolName[];
  phase_guidance: string;
}

/** Phase tools plus the guidance for the current phase (or the assessment task). */
export function phaseContext(phase: Phase, pending = false): PhaseContext {
  return {
    phase,
    phase_tools: TOOLS,
    phase_guidance: pending ? ASSESSMENT : GUIDANCE[phase],
  };
}
