/**
 * The 17 AutoBench MCP tool declarations.
 *
 * Ported from `src/autobench/performance/mcp.py`. Names, descriptions and
 * parameter sets are byte-identical to the Python server so the model sees the
 * same contract after the migration, including the `request_id` idempotency and
 * `resume_required` guidance embedded in the descriptions.
 *
 * Each tool forwards one JSON line `[tool, params]` to the controller over the
 * private unix socket; `params` carries the *same* keys the Python server got
 * from `locals()` (defaults applied, unset nullable parameters as `null`), so the
 * controller's dispatch logic needs no special cases.
 */

import z from 'zod';

/** Schema description of one tool, kept separate from its handler. */
export interface ToolDeclaration {
  name: string;
  description: string;
  /** Zod object schema; the MCP SDK renders it as JSON Schema for `tools/list`. */
  schema: z.ZodObject<z.ZodRawShape>;
  /**
   * Result schema. FastMCP wraps every `str` return value as `{result: <text>}`,
   * so the Python server advertises exactly this output schema; matching it keeps
   * the tool surface identical for clients that validate results.
   */
  outputSchema: z.ZodObject<z.ZodRawShape>;
  /** Turn validated arguments into the controller's `params` object. */
  params: (args: Record<string, unknown>) => Record<string, unknown>;
  /** Wrap the controller reply the way FastMCP's `str` result conversion does. */
  result: (text: string) => { result: string };
}

/** Categories accepted by `write_memory`, in the Python literal's order. */
export const MEMORY_CATEGORIES = [
  '环境事实',
  '分析发现',
  '失败经验',
  '当前进度',
  '剖析证据',
  '待验证假设',
  '实验结论',
] as const;

/** Hypothesis states accepted by `write_memory` / `read_memory`. */
export const MEMORY_STATUSES = ['pending', 'confirmed', 'refuted'] as const;

const SAVE_AS = ['text', 'svg', 'folded'] as const;
const OUTCOME = ['verified', 'deferred', 'abandoned'] as const;

/**
 * Describe one tool.
 *
 * `parameters` uses zod-v4 classic schemas; `title` metadata reproduces the
 * property titles FastMCP derived from the Python signature, and the integer
 * bounds are cleared because the Python server emitted no such limits.
 */
function tool(
  name: string,
  description: string,
  shape: z.ZodRawShape,
  overrides?: (args: Record<string, unknown>) => Record<string, unknown>,
): ToolDeclaration {
  return {
    name,
    description,
    schema: z.object(shape).meta({ title: `${name}Arguments` }),
    outputSchema: z
      .object({ result: z.string().meta({ title: 'Result' }) })
      .meta({ title: `${name}Output` }),
    params: (args) => overrides?.(args) ?? { ...args },
    result: (text) => ({ result: text }),
  };
}

/** Integer parameter without JSON-Schema safety bounds (Python emitted none). */
function integer(title: string, fallback?: number): z.ZodType<number> {
  const base = z.number().int();
  const withDefault = fallback === undefined ? base : base.default(fallback);
  return withDefault.meta({ title, minimum: undefined, maximum: undefined });
}

/** Nullable integer parameter defaulting to `null`. */
function nullableInteger(title: string): z.ZodType<number | null> {
  return z
    .number()
    .int()
    .meta({ minimum: undefined, maximum: undefined })
    .nullable()
    .default(null)
    .meta({ title }) as z.ZodType<number | null>;
}

/** Nullable string defaulting to `null`. */
function nullableString(title: string): z.ZodType<string | null> {
  return z.string().nullable().default(null).meta({ title }) as z.ZodType<string | null>;
}

/** Nullable enum defaulting to `null`. */
function nullableEnum<T extends readonly [string, ...string[]]>(
  title: string,
  values: T,
): z.ZodType<T[number] | null> {
  return z.enum(values).nullable().default(null).meta({ title }) as z.ZodType<T[number] | null>;
}

/**
 * Declarations in the Python module's definition order.
 *
 * The order is user-visible in `tools/list`, so it is preserved rather than
 * sorted.
 */
export const TOOL_DECLARATIONS: readonly ToolDeclaration[] = [
  tool(
    'get_task_context',
    'Read phase, phase_tools, phase_guidance, goal, constraints and human guidance. Call after compaction.',
    {},
  ),
  tool(
    'get_performance_data',
    "Read up to 30 scores from offset for a machine/system listed in task context.\n\nUse current=false (default) for every baseline, including user-selected history\nand comparison systems. Before the first retest only baselines are available.\nUse current=true only for the target's latest completed official retest.\n",
    {
      system: z.string().meta({ title: 'System' }),
      offset: integer('Offset', 0),
      current: z.boolean().default(false).meta({ title: 'Current' }),
    },
  ),
  tool(
    'start_benchmark',
    'Wait for missing baselines or one official retest. AutoBench switches systems automatically.\nNo diagnostic preparation or manual OS switch is required, even after a diagnostic mismatch.\nUse a new unique request_id per run. On timeout or disconnect retry with the SAME request_id.\n',
    { request_id: z.string().meta({ title: 'Request Id' }) },
  ),
  tool(
    'submit_assessment',
    "Judge the pending official retest against the user's goal. Cite scores and explain the decision.",
    {
      run_id: z.string().meta({ title: 'Run Id' }),
      achieved: z.boolean().meta({ title: 'Achieved' }),
      reason: z.string().meta({ title: 'Reason' }),
    },
  ),
  tool(
    'get_operation_status',
    'Read the status, result and logs of an operation by ID without starting it.',
    { operation_id: z.string().meta({ title: 'Operation Id' }) },
  ),
  tool(
    'switch_system',
    'Boot an authorized system via AutoBench. Optional verified deployed kernel GRUB ID on the target.',
    {
      system: z.string().meta({ title: 'System' }),
      candidate_grub: z.string().default('').meta({ title: 'Candidate Grub' }),
    },
  ),
  tool(
    'ssh_exec',
    'Profile, trace or install tools. Briefly explain the purpose in Chinese in description.\nRuns in a fresh non-interactive Bash in the remote home directory. The shell exit status\ndetermines success. Use && for dependent commands or set -eo pipefail for strict execution.\nCheck intermediate errors. Use run_configuration_experiment for temporary tuning trials.\nFor a corrected rerun of a pending diagnostic on the same system, set retry_of to its latest\noperation_id. Omit it for separate probes. Check the data before calling resolve_diagnostic.\nNo boot switching or formal tests. Optionally retain text output (up to 8 MiB) as an artifact.',
    {
      system: z.string().meta({ title: 'System' }),
      command: z.string().meta({ title: 'Command' }),
      save_as: nullableEnum('Save As', SAVE_AS),
      description: z.string().default('').meta({ title: 'Description' }),
      retry_of: nullableString('Retry Of'),
    },
  ),
  tool(
    'resolve_diagnostic',
    'Review the latest pending diagnostic attempt. Cite checks and evidence for verified\nafter a successful linked retry. Explain why work must wait (deferred) or is unnecessary\n(abandoned). Deferral retains the item across system switches. No commands are executed.',
    {
      operation_id: z.string().meta({ title: 'Operation Id' }),
      outcome: z.enum(OUTCOME).meta({ title: 'Outcome' }),
      reason: z.string().meta({ title: 'Reason' }),
    },
  ),
  tool(
    'get_benchmark_method',
    'Read the configured method, environment and result format offline. Defaults to the\noptimization target. No SSH, system switch, build or test. Use prepare_benchmark for live paths.\n',
    { system: nullableString('System') },
  ),
  tool(
    'prepare_benchmark',
    'Prepare diagnostic tools on the specified machine/system without running a test.\nUpload sources, build or reuse binaries and return cwd, executable, binary_dir and result_dir.\nOptional for manual profiling. Official tests and quick checks prepare their own environments.\n',
    { system: z.string().meta({ title: 'System' }) },
  ),
  tool(
    'run_quick_check',
    'Run an unofficial sample. Optional profiling argv, e.g. ["perf","stat","--"], wraps the exact configured method.',
    {
      system: z.string().meta({ title: 'System' }),
      profile_prefix: z
        .array(z.string())
        .nullable()
        .default(null)
        .meta({ title: 'Profile Prefix' }),
    },
    // Python sent `profile_prefix or []`, so an omitted/null prefix reaches the
    // controller as an empty list rather than null.
    (args) => ({ ...args, profile_prefix: (args.profile_prefix as unknown[] | null) ?? [] }),
  ),
  tool(
    'build_deploy',
    'Build linked software from source_dir and deploy it. AutoBench switches to the\ntarget EFI automatically before deployment. Use a new unique request_id per build.\nOn timeout or disconnect retry with the SAME request_id. Commit changes before remote Git sync.\nSet kernel=true for a kernel image, then use switch_system to boot the intended GRUB entry.\n',
    {
      software: z.string().meta({ title: 'Software' }),
      kernel: z.boolean().meta({ title: 'Kernel' }),
      request_id: z.string().meta({ title: 'Request Id' }),
    },
  ),
  tool(
    'run_configuration_experiment',
    'Run one unofficial A/B pair on the optimization target under one lock.\n\nIn comparison, report both systems\' effective settings or why comparison is unavailable.\nDistinguish a measured difference from a deliberate perturbation to test a hypothesis.\nPass the hypothesis memory_id as hypothesis_id to link this trial to its evidence.\nCite measured evidence and operation IDs, the causal hypothesis, the predicted metric\nchange and what would refute it. Use only reversible, non-secret, single settings.\ninspect_command must print exactly one normalized value. Supply the observed original_value\nand a distinct trial_value. write_command must set that setting from "$AUTOBENCH_VALUE"\nfor BOTH application and restoration. For sched/features write one feature token at a time.\nmeasure_command runs unchanged on each side. Leave settings untouched, print concise metrics\nand fail on errors.\nAutoBench checks values before and after each sample and restores after attempting the change.\nverified only confirms execution and readback. Repeat to check variance before concluding.\n',
    {
      comparison: z.string().meta({ title: 'Comparison' }),
      evidence: z.string().meta({ title: 'Evidence' }),
      hypothesis: z.string().meta({ title: 'Hypothesis' }),
      expected_effect: z.string().meta({ title: 'Expected Effect' }),
      inspect_command: z.string().meta({ title: 'Inspect Command' }),
      original_value: z.string().meta({ title: 'Original Value' }),
      trial_value: z.string().meta({ title: 'Trial Value' }),
      write_command: z.string().meta({ title: 'Write Command' }),
      measure_command: z.string().meta({ title: 'Measure Command' }),
      hypothesis_id: nullableInteger('Hypothesis Id'),
    },
  ),
  tool(
    'apply_configuration',
    'Retain a change for retesting. Use run_configuration_experiment for temporary trials.\nRun read-only inspect_command, then command, then read-only verify_command (defaults\nto inspect_command). Stop at any nonzero exit. For new files, report expected absence\nbefore applying and explicitly verify the new state afterwards. Only record restore.',
    {
      command: z.string().meta({ title: 'Command' }),
      inspect_command: z.string().meta({ title: 'Inspect Command' }),
      restore: z.string().meta({ title: 'Restore' }),
      verify_command: nullableString('Verify Command'),
    },
  ),
  tool(
    'read_memory',
    'Read up to 12 matching notes in sequence order. Use the last seq as after.\nDefaults to current revisions. Filter by category, case-insensitive literal keyword,\nsystem, hypothesis status or a hypothesis memory_id (includes linked notes and trials).\nSet include_history to inspect earlier revisions.',
    {
      after: integer('After', 0),
      category: nullableString('Category'),
      keyword: nullableString('Keyword'),
      system: nullableString('System'),
      status: nullableEnum('Status', MEMORY_STATUSES),
      hypothesis_id: nullableInteger('Hypothesis Id'),
      include_history: z.boolean().default(false).meta({ title: 'Include History' }),
    },
  ),
  tool(
    'write_memory',
    'Save a factual note, optionally scoped to a system. Returns stable memory_id and revision seq.\nTo revise, supply the latest seq as supersedes and the complete replacement text.\n待验证假设 starts pending. Revise it with status confirmed or refuted and cite the evidence.\nOn related notes, pass the hypothesis memory_id as hypothesis_id.',
    {
      category: z.enum(MEMORY_CATEGORIES).meta({ title: 'Category' }),
      text: z.string().meta({ title: 'Text' }),
      system: nullableString('System'),
      supersedes: nullableInteger('Supersedes'),
      status: nullableEnum('Status', MEMORY_STATUSES),
      hypothesis_id: nullableInteger('Hypothesis Id'),
    },
  ),
  tool('submit_proposal', 'Optionally record a proposal and the evidence supporting it.', {
    evidence: z.string().meta({ title: 'Evidence' }),
    hypothesis: z.string().meta({ title: 'Hypothesis' }),
    changes: z.string().meta({ title: 'Changes' }),
    benefit: z.string().meta({ title: 'Benefit' }),
    risks: z.string().meta({ title: 'Risks' }),
    verification: z.string().meta({ title: 'Verification' }),
  }),
];

/** Lookup by tool name (the MCP SDK already guarantees registration uniqueness). */
export function declarationFor(name: string): ToolDeclaration | undefined {
  return TOOL_DECLARATIONS.find((entry) => entry.name === name);
}

/** All 17 tool names in declaration order, for parity assertions. */
export const TOOL_NAMES: readonly string[] = TOOL_DECLARATIONS.map((entry) => entry.name);
