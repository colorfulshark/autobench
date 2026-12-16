import { icon, node, pill } from "./ui.js";

export const operationPhases = {
  connecting: "连接机器",
  checking: "核验系统",
  switching: "切换系统",
  syncing: "同步源码",
  building: "构建软件",
  transferring: "传输部署文件",
  deploying: "执行部署",
  executing: "执行命令",
  reconnecting: "等待重连",
};

const tools = {
  ssh_exec: "远程命令",
  resolve_diagnostic: "处理诊断待办",
  switch_system: "切换并核验系统",
  build_deploy: "构建部署",
  prepare_benchmark: "准备测试环境",
  run_quick_check: "快速验证",
  run_configuration_experiment: "配置对照实验",
  apply_configuration: "应用配置",
  start_benchmark: "正式测试",
  read: "读取文件",
  edit: "编辑文件",
  write: "写入文件",
  web_search: "搜索资料",
  subagent: "子 Agent",
};
const outcomes = {
  completed: ["已完成", "success"],
  failed: ["失败", "error"],
  unknown: ["结果未知", "warning"],
  tracking_paused: ["跟踪暂停", "warning"],
  skipped: ["已跳过", "neutral"],
  rejected: ["已拒绝", "error"],
};

const queries = {
  get_performance_data: "读取性能数据",
  get_task_context: "读取任务上下文",
  get_operation_status: "查询操作状态",
  get_benchmark_method: "查询测试方法",
  read_memory: "读取任务记忆",
  read_task_history: "查阅优化记录",
};

export function queryInfo({ kind, body }) {
  if (kind !== "query" && kind !== "rejected") return;
  const { tool, params = {}, result } = body;
  if (!Object.hasOwn(queries, tool)) return;
  const title = queries[tool];
  if (tool === "get_performance_data") {
    // Old rejected calls have no parameters. Do not infer what they requested.
    const source = { history: "历史基线", baseline: "采集基线", retest: "正式复测" }[
      result?.source
    ];
    const requested = params.current == null ? "" : params.current ? "正式复测" : "基线";
    const count =
      result &&
      (result.count === result.total
        ? result.count + " 项指标"
        : "本页 " + result.count + " 项，共 " + result.total + " 项指标");
    return {
      title: [title, source || requested].filter(Boolean).join(" · "),
      details: [params.system, result?.run_id, count],
    };
  }
  if (tool === "read_memory") return { title, details: [result && result.count + " 条"] };
  if (tool === "get_benchmark_method")
    return { title, details: [params.system || result?.system, result?.benchmark] };
  if (tool === "get_operation_status") {
    const status = result?.status === "running" ? "执行中" : outcomes[result?.status]?.[0];
    return { title, details: [tools[result?.tool] || result?.tool, status, params.operation_id] };
  }
  return { title, details: [] };
}

function timestamp(at) {
  const date = new Date(at * 1000);
  const time = node("time", "", date.toTimeString().slice(0, 8));
  time.dateTime = date.toISOString();
  time.title = date.toLocaleString("zh-CN", { hour12: false });
  return time;
}

// Keep model text inert. In particular, never load images or interpret HTML from a reply.
function inline(parent, text) {
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    parent.append(text.slice(offset, match.index));
    parent.append(node(match[1] ? "code" : "strong", "", match[1] || match[2]));
    offset = match.index + match[0].length;
  }
  parent.append(text.slice(offset));
}

export function replyText(text) {
  const content = node("div", "perf-prose");
  const lines = text.split(/\r?\n/);
  const cells = (line) =>
    line
      .trim()
      .slice(1, -1)
      .split("|")
      .map((s) => s.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("```")) {
      const start = i + 1;
      while (++i < lines.length && !lines[i].startsWith("```")) {}
      content.append(node("pre", "", lines.slice(start, i).join("\n")));
    } else if (/^\|.*\|\s*$/.test(line) && /^\|(?:\s*:?-+:?\s*\|)+\s*$/.test(lines[i + 1])) {
      const wrap = node("div", "perf-scroll");
      wrap.tabIndex = 0;
      const table = node("table", "perf-table");
      const head = table.createTHead().insertRow();
      for (const cell of cells(line)) {
        const th = node("th");
        inline(th, cell);
        head.append(th);
      }
      const body = table.createTBody();
      i++;
      while (/^\|.*\|\s*$/.test(lines[i + 1])) {
        const row = body.insertRow();
        for (const cell of cells(lines[++i])) inline(row.insertCell(), cell);
      }
      wrap.append(table);
      content.append(wrap);
    } else if (line.trim()) {
      const part = node(/^#{1,6} /.test(line) ? "strong" : "div");
      inline(part, line.replace(/^#{1,6} /, "").replace(/^[-*] /, "• "));
      content.append(part);
    } else {
      content.append(node("div", "perf-break"));
    }
  }
  return content;
}

function message(event, role, text) {
  const user = role === "用户";
  const item = node("article", user ? "perf-message perf-user" : "perf-message");
  const meta = node("div", "perf-byline");
  meta.append(icon(user ? "user" : "layers"), node("strong", "", role), timestamp(event.at));
  meta.append(event.iteration ? "第 " + event.iteration + " 轮" : "首次复测前");
  item.append(meta, user ? node("p", "perf-text", text) : replyText(text));
  return item;
}

// AutoBench serializes machine operations. Legacy progress and scheduler logs
// have no call ID. Parallel native tools must never take ownership of them.
function conversationRows(events) {
  const rows = [];
  const calls = new Map();
  let machine;
  for (const event of events) {
    const { kind, body } = event;
    if (kind === "query" || kind === "rejected") {
      // A concurrent lookup may arrive between progress updates of a real job.
      rows.push({ event, steps: [] });
    } else if (kind === "tool" || kind === "result") {
      const native = body.origin === "Harness";
      const key = body.id && (native ? "native:" : "machine:") + body.id;
      let row = kind === "result" && key && calls.get(key);
      if (!row && kind === "result" && !native && machine?.partial) row = machine;
      if (!row) {
        row = { event, steps: [] };
        rows.push(row);
      }
      if (kind === "tool") {
        if (key) calls.set(key, row);
        if (!native) machine = row;
      } else {
        row.end = event;
        if (key) calls.delete(key);
        if (machine === row) machine = null;
      }
    } else if (kind === "progress" || kind === "log") {
      // A page may start inside a long operation. Loading its start later
      // will join these steps to the original call.
      if (!machine) {
        machine = { event, steps: [], partial: true };
        rows.push(machine);
      }
      machine.steps.push(event);
    } else if (
      kind === "state" ||
      kind === "agent" ||
      kind === "message" ||
      kind === "question" ||
      kind === "run" ||
      kind === "iteration" ||
      (kind === "memory" && ["人工问答", "诊断处理"].includes(body.category))
    ) {
      rows.push({ event });
    }
  }
  return rows;
}

function toolDetails(row, op) {
  const detail = node("div", "perf-operation-body");
  const params = op.params || {};
  const steps = node("ol", "perf-steps");
  const logs = [];
  for (const event of row.steps) {
    if (event.kind === "log") {
      logs.push(event.body);
      continue;
    }
    const { phase, reason, exit_code, work_dir, git_commit, submitted } = event.body;
    const label = [
      operationPhases[phase] || phase,
      reason,
      exit_code != null && "退出码 " + exit_code,
      work_dir,
      git_commit,
      submitted && "已提交",
    ]
      .filter(Boolean)
      .join(" · ");
    if (label) {
      const step = node("li");
      step.append(timestamp(event.at), label);
      steps.append(step);
    }
  }
  if (steps.childElementCount) detail.append(steps);
  function block(title, value) {
    if (!value) return;
    const pre = node("pre", "", value);
    pre.tabIndex = 0;
    detail.append(node("strong", "", title), pre);
  }
  block("命令", params.command);
  block("重试关联操作", params.retry_of);
  if (op.tool === "run_configuration_experiment") {
    block("两侧配置对比", params.comparison);
    block("实测依据", params.evidence);
    block("待验证假设", params.hypothesis);
    block("预期变化和判断依据", params.expected_effect);
    block("回读命令", params.inspect_command);
    block("写入和恢复命令", params.write_command);
    block("测量命令", params.measure_command);
    for (const [key, label] of [
      ["before", "原值预检"],
      ["control", "对照组测量"],
      ["control_check", "对照组回读"],
      ["apply", "写入实验值 " + params.trial_value],
      ["after", "实验值回读"],
      ["trial", "实验组测量"],
      ["trial_check", "实验组回读"],
      ["restore", "恢复原值 " + params.original_value],
      ["restore_check", "恢复后回读"],
    ]) {
      const step = op.result?.[key];
      if (step) {
        const suffix = step.truncated ? " · 输出已截断" : "";
        block(label + " · 退出码 " + step.exit_code + suffix, step.output || "无输出");
      }
    }
  }
  block("运行日志", logs.join("\n"));
  block("输出", op.result?.output || op.output);
  if (op.result?.truncated) detail.append("输出已截断");
  if (op.instruction) detail.append(node("p", "perf-text", op.instruction));
  if (op.output_chars != null) detail.append("输出 " + op.output_chars + " 个字符");
  const raw = node("details", "perf-log");
  raw.append(node("summary", "", "查看操作记录"));
  raw.ontoggle = () => {
    if (!raw.open) return;
    raw.ontoggle = null;
    const records = row.partial ? [...row.steps] : [row.event, ...row.steps];
    if (row.end && row.end !== row.event) records.push(row.end);
    raw.append(node("pre", "", JSON.stringify(records, null, 2)));
  };
  detail.append(raw);
  return detail;
}

function operation(row, task, item) {
  const { event, end, steps } = row;
  const call = row.partial ? {} : event.body;
  const current = task.operation;
  const live =
    !end && current.id && (call.id === current.id || (row.partial && current.started <= event.at));
  const op = { ...call, ...(live ? current : {}), ...end?.body };
  const params = op.params || {};
  const query = queryInfo(event);
  const name = tools[op.tool] || op.tool || "操作记录";
  const purpose =
    params.description ||
    params.hypothesis ||
    op.description ||
    params.file_path ||
    params.filePath ||
    params.path;
  const title = query?.title || [name, purpose].filter(Boolean).join(" · ");
  const details = query?.details || [params.system || params.software];
  const outcome = event.kind === "rejected" ? "rejected" : op.status;
  const warning = outcome === "completed" && op.tool === "ssh_exec" && op.instruction;
  if (params.retry_of) details.push("修正重试");
  if (op.tool === "run_configuration_experiment" && op.result) {
    details.push(op.result.verified ? "已核验并恢复" : "实验无效");
    if (op.result.restored === false) details.push("未确认恢复");
  } else if (op.tool === "run_configuration_experiment" && outcome === "unknown") {
    details.push("实验无效", "未确认恢复");
  }
  const phase = steps.findLast((e) => e.body.phase)?.body.phase || op.phase;
  const pending =
    ["running", "pausing", "stopping"].includes(task.status) && (live || call.origin === "Harness");
  const [label, tone] = warning
    ? [op.diagnostic?.status === "needs_review" ? "待核验" : "需核查", "warning"]
    : outcomes[outcome] ||
      (pending
        ? [operationPhases[phase] || (live ? "执行中" : "等待结果"), "active"]
        : ["未记录结果", "neutral"]);
  const start = op.started || event.at;
  const elapsed = end && (op.started || event.kind === "tool") ? Math.max(0, end.at - start) : null;
  const duration = elapsed == null ? "" : elapsed < 1 ? "不到 1 秒" : Math.round(elapsed) + " 秒";
  const summary = item.firstChild;
  const caption = node("span", "perf-operation-title", title);
  const meta = node("span", "perf-byline");
  meta.append(timestamp(start));
  for (const text of details) if (text) meta.append(node("span", "", text));
  if (duration) meta.append(duration);
  const content = node("span", "perf-operation-info");
  content.append(caption, meta);
  const error = op.error || op.error_code || (op.exit_code && "退出码 " + op.exit_code);
  if (error) content.append(node("span", "perf-operation-error", error));
  if (op.diagnostic?.detail)
    content.append(node("span", "perf-operation-error", op.diagnostic.detail));
  summary.replaceChildren(icon("chevronRight"), content, pill(label, tone));
  item.dataset.tool = name;
  const body = item.lastElementChild;
  function updateDetails() {
    if (!item.open) return;
    const showRaw = body.querySelector("details")?.open;
    body.replaceChildren(toolDetails(row, op));
    if (showRaw) body.querySelector("details").open = true;
    item.ontoggle = null;
  }
  item.ontoggle = updateDetails;
  updateDetails();
}

function entry({ kind, body, ...event }, runLink, statuses) {
  if (kind === "agent") return message(event, "Agent", body.replace(/^BLOCKED:\s*/, ""));
  if (kind === "message") return message(event, "用户", body);
  if (kind === "question")
    return message(event, "Agent 提问", body.questions.map((q) => q.question).join("\n"));
  if (kind === "memory" && body.category === "诊断处理") {
    const { outcome, system, description, reason } = body.text;
    const label = { verified: "已核验", deferred: "已延期", abandoned: "已放弃" }[outcome];
    return message(event, "诊断" + label, [system, description, reason].join(" · "));
  }
  if (kind === "memory") {
    const answers = body.text.answers.map((a) =>
      [...(a.selected || []), a.custom].filter(Boolean).join("、"),
    );
    return message(event, "用户", answers.join("\n"));
  }
  const line = node("div", "perf-event");
  line.append(timestamp(event.at));
  if (kind === "run") {
    line.append(event.iteration ? "第 " + event.iteration + " 轮复测" : "基线测试", runLink(body));
  } else if (kind === "iteration") {
    const verdict = body.reason ? (body.achieved ? "已达标" : "未达标") : "历史验证结果";
    line.append("第 " + event.iteration + " 轮 · " + verdict, body.reason || body.run_id);
  } else {
    line.append(
      typeof body === "string" ? body : body.error || statuses[body.status] || "任务状态更新",
    );
  }
  return line;
}

export function conversation(stream, runLink, statuses) {
  const history = [];
  const entries = new Map();
  let task;
  return (events, older, snapshot = task) => {
    if (!events.length && snapshot.status === task?.status && snapshot.updated === task?.updated)
      return;
    task = snapshot;
    history[older ? "unshift" : "push"](...events);
    // Rejoin calls across page boundaries but keep untouched DOM nodes so
    // polling preserves focused controls, selections and open disclosures.
    const rows = conversationRows(history);
    const visible = [];
    let completed = [];
    function flush() {
      if (completed.length < 3) visible.push(...completed);
      else {
        const key = "group:" + completed[0].dataset.seq;
        let group = entries.get(key);
        if (!group) {
          group = node("details", "perf-batch");
          group.append(node("summary"));
          group.open = completed.some((item) => item.open);
          entries.set(key, group);
        }
        const names = [...new Set(completed.map((item) => item.dataset.tool))];
        const label = "已完成 " + completed.length + " 项操作 · " + names.join("、");
        if (group.firstChild.textContent !== label) group.firstChild.textContent = label;
        // Existing groups can grow as more results arrive during polling.
        for (const item of completed) if (item.parentNode !== group) group.append(item);
        visible.push(group);
      }
      completed = [];
    }
    for (const row of rows) {
      const { event, steps, end } = row;
      let item = entries.get(event.seq);
      if (!item) {
        if (steps) {
          item = node("details", "perf-operation");
          item.append(node("summary"), node("div"));
        } else item = entry(event, runLink, statuses);
        item.dataset.seq = event.seq;
        entries.set(event.seq, item);
      }
      if (steps) {
        const revision =
          end?.seq ||
          ((event.kind === "query" || event.kind === "rejected") && event.seq) ||
          [
            steps.at(-1)?.seq,
            task.status,
            task.operation.id,
            task.operation.phase,
            task.operation.status,
          ].join("/");
        if (item.dataset.revision !== String(revision)) {
          operation(row, task, item);
          item.dataset.revision = revision;
        }
      }
      if (end?.body.status === "completed" && !end.body.instruction) completed.push(item);
      else {
        flush();
        visible.push(item);
      }
    }
    flush();
    let next = stream.firstChild;
    for (const item of visible) {
      if (item !== next) stream.insertBefore(item, next);
      next = item.nextSibling;
    }
    while (next) {
      const stale = next;
      next = next.nextSibling;
      stale.remove();
    }
  };
}
