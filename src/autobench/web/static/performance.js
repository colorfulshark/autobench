import { api, savedBody, show } from "./state.js";
import { $, button, heading, hint, icon, node, perform, pill } from "./ui.js";
import { playNavigationMotion } from "./navigation-motion.js";

const base = "/api/performance";
const statuses = {
  pending: "待确认",
  running: "运行中",
  pausing: "正在暂停",
  paused: "已暂停",
  blocked: "受阻",
  stopping: "正在停止",
  stopped: "已停止",
  succeeded: "已达标",
  failed: "失败",
};
const phases = { collection: "性能数据采集", analysis: "性能分析", validation: "性能优化验证" };
const kinds = {
  state: "任务状态",
  agent: "Agent",
  message: "人工指导",
  tool: "工具调用",
  result: "执行结果",
  proposal: "优化方案",
  iteration: "正式验证",
  memory: "Agent 记忆",
  artifact: "任务产物",
  run: "运行记录",
  progress: "操作进度",
  log: "运行日志",
  received: "已接收人工指导",
  configuration: "配置变更",
  rejected: "操作被拒绝",
};
const active = (status) => ["running", "pausing", "stopping"].includes(status);
function operationNotice({ status, operation }) {
  if (operation.status === "tracking_paused") {
    const action = operation.run_id ? "测试调度" : "远程构建跟踪";
    const state = status === "stopped" || status === "stopping" ? "已停止" : "已暂停";
    const resume = status === "paused" ? "继续优化时将按原 ID 恢复跟踪。" : "";
    return action + state + "，已提交的远端作业可能仍在运行。" + resume;
  }
  if (operation.status !== "running") return "";
  const label = operation.tool + (operation.phase ? " · " + operation.phase : "");
  if (status === "pausing" || status === "stopping")
    return "已停止安排新操作，正在等待 " + label + " 安全结束。";
  return "正在执行 " + label;
}
const when = (time) => new Date(time * 1000).toLocaleString("zh-CN", { hour12: false });
const view = () => $("performance-view");
const toolbar = () => $("performance-actions");
const secondary = (label, fn, symbol) => button(label, fn, "button secondary", symbol);
const primary = (label, fn, symbol) => button(label, fn, "button primary", symbol);
const row = (...items) => group("actions", ...items);
const panel = (...items) => group("panel", ...items);
const percent = (value) => (value == null ? "—" : (value > 0 ? "+" : "") + value.toFixed(2) + "%");
const score = (value) =>
  value == null ? "—" : value.toLocaleString("zh-CN", { maximumFractionDigits: 4 });
const stringify = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
let visible,
  project,
  settings,
  reference,
  openRun,
  selected,
  timer,
  version = 0,
  currentScreen;
const query = () => new URLSearchParams({ state_dir: project.state_dir });
const taskUrl = (suffix = "") => base + "/tasks/" + selected + suffix + "?" + query();

function group(cls, ...items) {
  const div = node("div", cls);
  div.append(...items);
  return div;
}
function notice(message = "", error = false, id = "performance-status") {
  const e = $(id);
  e.textContent = message;
  e.classList.toggle("error", error);
  e.hidden = !message;
}
function badge(status) {
  return pill(
    statuses[status] || "状态未知",
    { running: "info", succeeded: "success", blocked: "warning", failed: "error" }[status],
  );
}
function table(headers, rows) {
  const e = node("table", "perf-table");
  const tr = e.createTHead().insertRow();
  for (const label of headers) {
    const th = node("th", "", label);
    th.scope = "col";
    tr.append(th);
  }
  const body = e.createTBody();
  for (const cells of rows) {
    const r = body.insertRow();
    for (const value of cells) r.insertCell().append(value);
  }
  const wrap = group("perf-scroll", e);
  wrap.tabIndex = 0;
  return wrap;
}
function transition(screen) {
  const change = currentScreen && currentScreen !== screen;
  currentScreen = screen;
  if (change) {
    window.scrollTo(0, 0);
    playNavigationMotion(view());
    $("page-performance").focus({ preventScroll: true });
  }
}
function field(label, input) {
  const e = node("label", "field");
  e.append(node("span", "field-label", label), input);
  return e;
}
function input(type, value = "") {
  const e = node(type === "textarea" ? "textarea" : "input");
  if (type !== "textarea") e.type = type;
  e.value = value;
  return e;
}
function select(options, value) {
  const e = node("select");
  for (const option of options) {
    const [key, label] = Array.isArray(option) ? option : [option, option];
    e.add(new Option(label, key));
  }
  if (value != null) e.value = value;
  return e;
}
function check(text) {
  const label = node("label", "perf-check");
  label.append(input("checkbox"), node("span", "", text));
  return label;
}
function options(title, values) {
  const list = node("fieldset", "perf-options");
  list.append(node("legend", "field-label", title), ...values.map(check));
  for (const [i, box] of [...list.querySelectorAll("input")].entries()) box.value = values[i];
  return list;
}
const checked = (list) => Array.from(list.querySelectorAll("input:checked"), (box) => box.value);

export function initPerformance(navigate) {
  openRun = navigate;
  $("tab-performance").prepend(icon("chart"));
  const dialog = $("model-editor");
  dialog.addEventListener("close", () => {
    $("model-key").value = "";
  });
  $("model-cancel").onclick = () => dialog.close();
  function modelRequest(save) {
    if (!$("model-form").reportValidity()) return;
    const body = {
      base_url: $("model-base").value.trim(),
      model: $("model-name").value.trim(),
      api_key: $("model-key").value,
    };
    return perform($(save ? "model-save" : "model-test"), async () => {
      notice(save ? "正在保存…" : "正在连接模型…", false, "model-status");
      try {
        const result = await api(
          base + "/settings" + (save ? "" : "/test"),
          body,
          save ? "PUT" : "POST",
        );
        if (!save) return notice("模型连接成功。", false, "model-status");
        Object.assign(settings, result);
        dialog.close();
        show("模型设置已保存。");
        if (currentScreen === "list") await list();
      } catch (e) {
        notice(e.message, true, "model-status");
      }
    });
  }
  $("model-test").onclick = () => modelRequest(false);
  $("model-form").onsubmit = (e) => {
    e.preventDefault();
    modelRequest(true);
  };
  document.addEventListener("visibilitychange", () => {
    if (visible && !document.hidden && selected) refreshDetail();
  });
}
function modelButton() {
  return secondary(
    "模型设置",
    async () => {
      settings = await api(base + "/settings");
      $("model-base").value = settings.base_url;
      $("model-name").value = settings.model;
      $("model-key-hint").textContent = settings.configured
        ? "已配置。留空沿用原密钥。"
        : "尚未配置。";
      notice("", false, "model-status");
      $("model-editor").showModal();
    },
    "settings",
  );
}

export async function setPerformanceVisible(value) {
  visible = value;
  clearTimeout(timer);
  const token = ++version;
  if (!value) return;
  try {
    const saved = savedBody();
    if (
      currentScreen === "form" &&
      saved.path === reference?.path &&
      saved.revision === reference.revision
    ) {
      notice("");
      return;
    }
    if (saved.path !== reference?.path || saved.revision !== reference?.revision) {
      selected = null;
      currentScreen = null;
      view().replaceChildren();
    }
    reference = saved;
    toolbar().replaceChildren(modelButton());
    notice("正在读取项目…");
    const data = await Promise.all([api(base + "/project", saved), api(base + "/settings")]);
    if (token !== version) return;
    [project, settings] = data;
    if (selected) await detail(selected);
    else await list();
  } catch (e) {
    if (token !== version) return;
    toolbar().replaceChildren(
      modelButton(),
      secondary("刷新", () => setPerformanceVisible(true), "refresh"),
    );
    view().replaceChildren();
    currentScreen = null;
    notice(e.message, true);
  }
}

function deleteButton(task, index = 0) {
  const remove = button("删除", null, "text-button run-delete", "trash");
  remove.setAttribute("aria-label", "删除优化任务 " + task.name);
  remove.setAttribute("aria-haspopup", "dialog");
  remove.onclick = () => {
    const dialog = $("performance-delete");
    const cancel = $("performance-delete-cancel");
    const submit = $("performance-delete-confirm");
    const error = $("performance-delete-error");
    const token = version;
    const url = base + "/tasks/" + encodeURIComponent(task.id) + "/delete?" + query();
    const body = { path: reference.path, updated: task.updated };
    $("performance-delete-target").textContent =
      "「" + task.name + "」 · " + task.target + " · " + task.benchmark + " · " + when(task.created);
    error.hidden = true;
    cancel.onclick = () => dialog.close();
    dialog.oncancel = (event) => {
      if (cancel.disabled) event.preventDefault();
    };
    submit.onclick = () => perform(submit, async () => {
      cancel.disabled = true;
      submit.textContent = "正在删除…";
      error.hidden = true;
      let result;
      try {
        result = await api(url, body);
      } catch (e) {
        error.textContent = e.status ? e.message : "无法确认删除结果，请关闭弹窗并刷新任务列表核对。";
        error.hidden = false;
        return;
      } finally {
        cancel.disabled = false;
        submit.textContent = "删除任务";
      }
      drafts.delete(task.id);
      dialog.close();
      if (token !== version) return;
      if (result.cleanup_pending)
        show("任务记录已删除，部分本地文件未能清理，请检查任务目录权限。", "warning");
      else show("已删除优化任务「" + task.name + "」。");
      view().replaceChildren();
      await list(index);
    });
    dialog.showModal();
    cancel.focus();
  };
  return remove;
}

async function list(focusIndex) {
  clearTimeout(timer);
  selected = null;
  const token = ++version;
  const create = primary("新建优化任务", () => createForm(tasks), "plus");
  create.disabled = true;
  toolbar().replaceChildren(
    modelButton(),
    secondary("刷新", () => setPerformanceVisible(true), "refresh"),
    create,
  );
  const tasks = await api(
    base + "/tasks?" + query() + "&path=" + encodeURIComponent(reference.path),
  );
  if (token !== version) return;
  create.disabled = false;
  transition("list");
  notice(
    !settings.available
      ? "未安装性能工程依赖。请在服务端运行 pip install -e '.[performance]' 并重启 Web 服务。"
      : !settings.configured
        ? "请先打开模型设置，配置 DeepSeek API Key。"
        : "",
  );
  const summary = heading("优化任务", reference.path, pill(settings.model, "info"), "layers");
  const content = tasks.length
    ? table(
        ["任务名称与目标", "目标系统", "测试方法", "阶段", "迭代", "变化率", "状态", "更新时间", "操作"],
        tasks.map((t, index) => [
          group(
            "perf-name",
            button(t.name, () => detail(t.id), "perf-link"),
            hint(t.goal),
          ),
          t.target,
          t.benchmark,
          phases[t.phase],
          String(t.iteration),
          percent(t.latest[0]?.change),
          badge(t.status),
          when(t.updated),
          t.can_delete ? deleteButton(t, index) : "—",
        ]),
      )
    : group(
        "perf-empty",
        icon("chart"),
        node("strong", "", "暂无优化任务"),
        hint("新建任务后，Agent 将采集性能数据、分析瓶颈并验证优化方案。"),
      );
  view().replaceChildren(panel(summary, content));
  if (focusIndex !== undefined) {
    const links = content.querySelectorAll(".perf-link");
    (links[focusIndex] || links[focusIndex - 1] || create).focus();
  }
  function refreshList() {
    if (token !== version) return;
    if (!$("performance-delete").open && !view().contains(document.activeElement) && !document.hidden)
      list().catch((e) => notice(e.message, true));
    else timer = setTimeout(refreshList, 5000);
  }
  if (tasks.some((t) => active(t.status))) timer = setTimeout(refreshList, 5000);
}

async function createForm(tasks) {
  clearTimeout(timer);
  const token = ++version;
  // Runs and deployment settings may have changed since the list opened.
  const current = await api(base + "/project", reference);
  if (token !== version) return;
  project = current;
  transition("form");
  toolbar().replaceChildren(secondary("返回任务列表", list, "arrowLeft"), modelButton());
  notice("");
  const template = select([
    ["", "不使用模板（空白配置）"],
    ...tasks.map((t) => [t.id, [t.name, t.target, t.benchmark, when(t.created)].join(" · ")]),
  ]);
  const templateLabel = node("label", "field-label", "配置模板（可选）");
  template.id = "performance-template";
  templateLabel.htmlFor = template.id;
  const templateHelp = "选择当前项目的历史任务会替换表单配置，保留新任务名称。";
  const templateNote = hint(templateHelp);
  templateNote.id = "performance-template-note";
  templateNote.setAttribute("role", "status");
  template.setAttribute("aria-describedby", templateNote.id);
  const templateField = group("field", templateLabel, template, templateNote);
  templateField.hidden = !tasks.length;
  const name = input("text");
  name.maxLength = 128;
  name.placeholder = "留空时使用目标系统和测试方法";
  const history = select([
    ["", "自动采集"],
    ...project.runs.map((r) => [r.id, [r.plan_name, r.id].filter(Boolean).join(" · ")]),
  ]);
  const systems = options("测试系统", project.systems);
  const target = select([]);
  const method = select(project.benchmarks);
  const software = options(
    "关联软件（可选）",
    project.software.map((s) => s.name),
  );
  const softwareHint = hint("");
  const goal = input("textarea");
  goal.rows = 4;
  goal.placeholder = "例如，单并发 UnixBench 综合得分比目标系统初始值提升至少 5%";
  const context = input("textarea");
  context.rows = 5;
  context.placeholder = "输入文档、链接、代码片段或分析思路。请勿填写凭据。";
  const review = group("perf-review");
  const fields = group(
    "perf-columns",
    panel(
      heading("测试范围", "使用当前已保存的测试配置。", null, "server"),
      templateField,
      field("任务名称", name),
      field("初始性能数据", history),
      systems,
      field("优化目标系统", target),
      field("测试方法", method),
      software,
      softwareHint,
    ),
    panel(
      heading("优化要求", "首次采集后固定基线，每轮只复测目标系统。", null, "chart"),
      field("优化目标", goal),
      field("补充资料（可选）", context),
      hint("解析目标会向已配置的模型发送目标描述、所选系统标识和测试方法。"),
    ),
  );
  function filterSoftware() {
    software.querySelectorAll("input").forEach((box, i) => {
      box.parentElement.hidden = project.software[i].target !== target.value;
      if (box.parentElement.hidden) box.checked = false;
    });
    software.hidden = !software.querySelector("label:not([hidden])");
    softwareHint.textContent =
      (software.hidden && target.value
        ? "该目标暂无可关联的软件，可先在「构建部署」中配置。"
        : "仅列出部署到目标系统且已配置构建和部署的项目。") + "纯配置调优无需关联软件。";
  }
  function sync() {
    const previous = target.value;
    const values = checked(systems);
    target.replaceChildren(
      new Option("请选择优化目标系统", ""),
      ...values.map((v) => new Option(v, v)),
    );
    target.value = values.includes(previous) ? previous : values.length === 1 ? values[0] : "";
    filterSoftware();
  }
  sync();
  systems.onchange = sync;
  target.onchange = filterSoftware;
  let revision = 0;
  let applied = "";
  function loadingTemplate(loading) {
    parse.disabled = loading;
    review.inert = loading;
    template.setAttribute("aria-busy", String(loading));
  }
  function selection() {
    if (!target.value || !method.value || !goal.value.trim())
      throw new Error("请选择测试系统、目标系统和测试方法，并填写优化目标。");
    if (history.selectedIndex < 0) throw new Error("请重新选择初始性能数据或自动采集。");
    return {
      ...reference,
      name: name.value.trim(),
      systems: checked(systems),
      target: target.value,
      benchmark: method.value,
      software: checked(software),
      software_revision: project.software_revision,
      initial: history.value || null,
      goal: goal.value,
      context: context.value,
    };
  }
  function clearReview() {
    review.replaceChildren();
    parse.classList.add("primary");
    parse.classList.remove("secondary");
  }
  function showReview(conditions) {
    parse.classList.remove("primary");
    parse.classList.add("secondary");
    review.replaceChildren(
      authorization({ ...selection(), conditions }, async (changed) => {
        const confirmedVersion = version, rev = revision;
        const task = await api(base + "/tasks", { ...selection(), conditions: changed });
        if (confirmedVersion !== version || revision !== rev) return;
        selected = task.id;
        try {
          await api(taskUrl("/start"), { authorized: true });
        } finally {
          if (confirmedVersion === version) await detail(task.id);
        }
      }),
    );
  }
  fields.oninput = (event) => {
    if (event.target === template) return;
    revision++;
    loadingTemplate(false);
    template.value = applied;
    notice("");
    // Name and supplemental material do not affect the parsed metrics.
    if (event.target === name || event.target === context) {
      const grant = review.querySelector('input[type="checkbox"]:checked');
      if (grant) grant.click();
    } else {
      clearReview();
      if (applied) templateNote.textContent = "配置已修改，请重新解析优化目标。";
    }
  };
  const parse = primary(
    "解析优化目标",
    async () => {
      const token = version, rev = revision;
      try {
        const spec = selection();
        notice("正在解析目标…");
        const conditions = await api(base + "/goals/parse", spec);
        if (token !== version || revision !== rev) return;
        notice("");
        templateNote.textContent = "";
        showReview(conditions);
        review.querySelector("input,select").focus();
      } catch (e) {
        if (token === version && revision === rev) notice(e.message, true);
      }
    },
    "scan",
  );
  function applyTemplate(source) {
    clearReview();
    const missing = [];
    function restore(boxes, values) {
      for (const box of boxes.querySelectorAll("input")) box.checked = values.includes(box.value);
    }
    restore(systems, source?.systems || []);
    sync();
    target.value = source && checked(systems).includes(source.target) ? source.target : "";
    restore(software, source?.software || []);
    filterSoftware();
    goal.value = source?.goal || "";
    context.value = source?.context || "";
    method.value = source?.benchmark ?? project.benchmarks[0] ?? "";
    history.value = source?.initial || "";
    templateNote.textContent = templateHelp;
    if (!source) return;
    for (const id of source.systems)
      if (!project.systems.includes(id)) missing.push("系统 " + id);
    if (!method.value) missing.push("测试方法 " + source.benchmark);
    if (history.selectedIndex < 0) missing.push("运行记录 " + source.initial);
    for (const id of source.software)
      if (!checked(software).includes(id)) missing.push("软件 " + id);
    if (missing.length) {
      templateNote.textContent =
        "以下配置已不可用：" + missing.join("、") + "。请核对当前配置并重新解析目标。";
      return;
    }
    showReview(source.conditions);
    templateNote.textContent = "已载入配置和验收条件。请核对后重新授权，原任务不受影响。";
  }
  template.onchange = async () => {
    const key = template.value;
    const rev = ++revision;
    loadingTemplate(true);
    notice(key ? "正在读取历史任务配置…" : "");
    try {
      const source = key ? await api(base + "/tasks/" + key + "/template", reference) : null;
      if (rev !== revision || !view().contains(fields)) return;
      applyTemplate(source);
      applied = key;
      notice("");
    } catch (e) {
      if (rev !== revision || !view().contains(fields)) return;
      template.value = applied;
      notice(e.message, true);
    } finally {
      if (rev === revision) loadingTemplate(false);
    }
  };
  view().replaceChildren(fields, row(parse), review);
  if (!project.systems.length) notice("请在测试配置中启用至少一个系统。", true);
}

function authorization(t, submit, resume = false) {
  const rows = group("perf-rules");
  const readers = t.conditions.map((c) => {
    const copies = input("number", c.copies);
    copies.min = 1;
    const metric = select(
      [
        ["index", "INDEX"],
        ["result", "RESULT"],
      ],
      c.metric,
    );
    const test = input("text", c.test || "");
    test.placeholder = "留空为综合分";
    const aggregation = select(
      [
        ["mean", "均值"],
        ["median", "中位数"],
      ],
      c.aggregation,
    );
    const reference = select(
      [["", "绝对阈值"], ...t.systems.map((s) => [s, s + " 初始值"])],
      c.reference || "",
    );
    const op = select([">=", "<=", ">", "<"], c.op);
    const threshold = input("number", c.threshold);
    threshold.step = "any";
    const unit = field("变化率（%）", threshold);
    reference.onchange = () => {
      unit.firstChild.textContent = reference.value ? "变化率（%）" : "绝对阈值";
    };
    reference.onchange();
    rows.append(
      group(
        "perf-rule",
        field("并发数", copies),
        field("指标", metric),
        field("测试项", test),
        field("统计方式", aggregation),
        field("比较基准", reference),
        field("比较符", op),
        unit,
      ),
    );
    return () => ({
      copies: copies.valueAsNumber,
      metric: metric.value,
      test: test.value.trim() || null,
      aggregation: aggregation.value,
      reference: reference.value || null,
      op: op.value,
      threshold: threshold.valueAsNumber,
    });
  });
  const grant = check("我已核对验收条件，并授权 Agent 在上述范围内自动执行。");
  const start = primary(
    resume ? "继续优化" : "开始优化",
    () => submit(readers.map((read) => read())),
    "play",
  );
  start.disabled = true;
  grant.onchange = () => {
    start.disabled = !grant.firstChild.checked;
  };
  rows.oninput = () => {
    grant.firstChild.checked = false;
    start.disabled = true;
  };
  return panel(
    heading("确认验收条件", "全部条件满足时达标。相对初始值提高 5% 时，变化率填写 5。"),
    rows,
    node(
      "p",
      "callout warning",
      "已选系统 " +
        t.systems.join("、") +
        "，优化目标 " +
        t.target +
        "，关联软件 " +
        (t.software.join("、") || "无") +
        "。Agent 可执行通用 SSH 命令、安装工具、重启切换系统、构建部署和测试。分析资料、代码和输出可能发送到模型服务。" +
        "提示词和命令审计无法强制阻止 Shell 绕过限制。任务不限轮数和时长，可能产生持续费用，停止后保留现场。",
    ),
    grant,
    row(start),
  );
}

const drafts = new Map();
let refreshDetail = () => {};
function runLink(id) {
  const directory = project.state_dir;
  return button(id, () => openRun(directory, id), "perf-link");
}
function disclosure(title, value) {
  const d = node("details", "perf-log");
  d.append(node("summary", "", title), node("pre", "", stringify(value)));
  return d;
}
function comparison(t) {
  return table(
    ["验收指标", "初始值", "基准值", "当前值", "变化率", "样本数", "条件"],
    t.conditions.map((c, i) => {
      const r = t.latest[i];
      const label =
        c.copies +
        " 并发 · " +
        (c.test || "综合分") +
        " · " +
        c.metric.toUpperCase() +
        (r?.partial ? "（部分）" : "");
      const rule =
        (c.reference ? c.reference + " 变化率 " : "绝对值 ") +
        c.op +
        " " +
        c.threshold +
        (c.reference ? "%" : "");
      return [
        group(
          "perf-name",
          node("strong", "", label),
          hint(c.aggregation === "mean" ? "均值" : "中位数"),
        ),
        score(r?.initial),
        score(r?.base),
        score(r?.current),
        percent(r?.change),
        String(r?.samples ?? "—"),
        group(
          "perf-name",
          node("span", "", rule),
          r ? pill(r.passed ? "满足" : "未满足", r.passed ? "success" : "neutral") : "待采集",
        ),
      ];
    }),
  );
}

async function detail(id) {
  clearTimeout(timer);
  const token = ++version;
  selected = id;
  transition(id);
  toolbar().replaceChildren(secondary("返回任务列表", list, "arrowLeft"), modelButton());
  const status = node("span");
  status.setAttribute("role", "status");
  const controls = row();
  const meta = hint("");
  const goal = node("p", "perf-text");
  const title = node("h2");
  const review = group("perf-review");
  const phase = group("perf-phases");
  const comparisonBox = group("perf-comparison");
  const history = group("perf-history");
  const summary = panel(
    group("section-heading", group("perf-name", title, meta), row(status, controls)),
    goal,
    phase,
  );
  const messages = group("perf-stream");
  messages.tabIndex = 0;
  const guidance = input("textarea", drafts.get(id) || "");
  guidance.oninput = () => drafts.set(id, guidance.value);
  guidance.rows = 3;
  guidance.placeholder = "补充要求、资料或需要解释的问题";
  const pending = hint("");
  pending.setAttribute("role", "status");
  const send = primary(
    "发送消息",
    async () => {
      const text = guidance.value;
      if (!text.trim()) return;
      await api(taskUrl("/messages"), { text });
      if (guidance.value === text) {
        guidance.value = "";
        drafts.delete(id);
      }
      pending.textContent = "消息已保存，等待 Agent 接收。";
      refresh();
    },
    "arrowUp",
  );
  const composer = group("perf-composer", field("向 Agent 补充信息", guidance), row(pending, send));
  const memory = group("perf-notes");
  const artifacts = group("perf-notes");
  const proposals = group("perf-notes");
  const runs = group("perf-notes");
  const iterations = group("perf-notes");
  const filter = select([
    ["", "全部记录"],
    ["memory", "Agent 记忆"],
    ["tool", "工具调用"],
    ["message", "人工指导"],
    ["agent", "Agent 回复"],
  ]);
  filter.setAttribute("aria-label", "筛选工作记录");
  filter.onchange = () => {
    for (const item of messages.children)
      item.hidden = !!filter.value && item.dataset.kind !== filter.value;
  };
  let oldest = 0;
  const earlier = secondary("加载较早记录", async () => {
    const events = await api(taskUrl("/events") + "&latest=true&before=" + oldest);
    if (token !== version) return;
    const previous = messages.scrollHeight;
    for (const e of events.reverse()) add(e, true);
    changes.hidden = !proposals.childElementCount && !artifacts.childElementCount;
    formal.hidden = !runs.childElementCount && !baselines.childElementCount;
    messages.scrollTop += messages.scrollHeight - previous;
    earlier.hidden = events.length < 100;
  });
  earlier.hidden = true;
  const follow = secondary("回到底部", () => {
    messages.scrollTop = messages.scrollHeight;
  });
  const log = panel(
    heading("工作记录", null, row(filter, earlier, follow), "timer"),
    messages,
    composer,
  );
  const more = panel(
    heading(
      "Agent 记忆",
      "按时间记录任务目标、证据和人工指导。较早内容可从工作记录加载。",
      null,
      "database",
    ),
    memory,
  );
  const changes = panel(heading("优化方案与产物", null, null, "code"), proposals, artifacts);
  const formal = panel(heading("正式运行", null, null, "flask"), runs);
  const side = group("perf-side", more, changes, formal);
  const baselines = group("perf-notes");
  formal.append(baselines);
  history.append(
    heading("性能对比", "变化率按各条件指定的初始基准计算。"),
    comparisonBox,
    iterations,
  );
  view().replaceChildren(summary, review, panel(history), group("perf-work", log, side));
  let cursor = 0,
    lastStatus,
    lastUpdate,
    busy = false,
    queued = false,
    delay = 2000,
    messageSeq = 0;
  function add(event, older = false) {
    const { kind, body, iteration, at, seq } = event;
    const position = older ? "append" : "prepend";
    const item = node("article", "perf-entry");
    item.dataset.kind = kind;
    item.hidden = !!filter.value && filter.value !== kind;
    item.append(hint(when(at) + " · 第 " + iteration + " 轮 · " + (kinds[kind] || kind)));
    if (!oldest || seq < oldest) oldest = seq;
    if (kind === "message") messageSeq = Math.max(messageSeq, seq);
    if (kind === "run") {
      item.append(runLink(body));
      runs[position](row(hint(iteration ? "第 " + iteration + " 轮" : "基线"), runLink(body)));
    } else if (kind === "memory") {
      item.append(disclosure(body.category, body.text));
      memory[position](
        disclosure(
          "第 " + iteration + " 轮 · " + body.category + " · " + when(at),
          body.conditions ? body : body.text,
        ),
      );
    } else if (kind === "iteration") {
      const values = body.scores
        .map((r) => score(r.current) + "（" + percent(r.change) + "）")
        .join(" / ");
      iterations[position](row(hint("第 " + iteration + " 轮 · " + values), runLink(body.run_id)));
      item.append(disclosure(body.passed ? "全部条件满足" : "未达标", body));
    } else if (kind === "proposal") {
      item.append(disclosure(body.hypothesis, body));
      proposals[position](disclosure("第 " + iteration + " 轮 · " + body.hypothesis, body));
    } else if (kind === "artifact") {
      const label = body.software
        ? body.software + " 补丁"
        : body.system + " 分析产物（" + body.file.split(".").at(-1) + "）";
      const link = node("a", "perf-link", "第 " + iteration + " 轮 · 下载 " + label);
      link.href = taskUrl("/artifacts/" + encodeURIComponent(body.file));
      link.download = body.file;
      artifacts[position](link);
      item.append(link.cloneNode(true));
    } else if (kind === "received") {
      item.append("Agent 已接收消息。");
    } else if (typeof body === "string") {
      item.append(node("p", "perf-text", body.replace(/^BLOCKED:\s*/, "")));
    } else {
      item.append(
        disclosure(
          body.tool || body.error || statuses[body.status] || body.phase || "查看详情",
          body,
        ),
      );
      if (body.tool === "apply_configuration" && kind === "result")
        proposals[position](disclosure("第 " + iteration + " 轮 · 配置变更与恢复", body));
    }
    if (older) messages.prepend(item);
    else messages.append(item);
  }
  async function command(action, conditions) {
    await api(taskUrl("/" + action), { authorized: true, conditions });
    if (version === token) refresh();
  }
  function update(t) {
    title.textContent = t.name;
    const seconds = Math.floor(
      t.elapsed + (t.started ? Math.max(0, Date.now() / 1000 - t.started) : 0),
    );
    meta.textContent =
      t.target +
      " · " +
      t.benchmark +
      " · 第 " +
      t.iteration +
      " 轮 · 已运行 " +
      Math.floor(seconds / 3600) +
      " 时 " +
      Math.floor((seconds % 3600) / 60) +
      " 分 " +
      (seconds % 60) +
      " 秒";
    pending.textContent =
      messageSeq > t.handled
        ? "消息已保存，等待 Agent 接收。"
        : messageSeq
          ? "Agent 已接收消息。"
          : "";
    if (lastUpdate === t.updated) return;
    lastUpdate = t.updated;
    goal.textContent = t.goal;
    status.replaceChildren(badge(t.status));
    phase.replaceChildren(
      ...Object.entries(phases).map(([key, label], i) => {
        const e = node("span", "", i + 1 + " · " + label);
        if (t.phase === key) e.setAttribute("aria-current", "step");
        return e;
      }),
    );
    comparisonBox.replaceChildren(comparison(t));
    if (lastStatus === t.status) return;
    lastStatus = t.status;
    review.replaceChildren();
    controls.replaceChildren();
    if (t.status === "running") controls.append(secondary("暂停", () => command("pause"), "pause"));
    if (!active(t.status) && ["paused", "blocked", "pending"].includes(t.status)) {
      const resume = t.status !== "pending";
      review.append(
        authorization(t, (conditions) => command(resume ? "resume" : "start", conditions), resume),
      );
    }
    composer.hidden = ["stopped", "failed", "succeeded", "stopping"].includes(t.status);
    if (!composer.hidden && t.status !== "pausing")
      controls.append(
        secondary("停止", () => {
          if (
            confirm(
              "停止优化任务「" + t.name + "」？已提交的操作可能继续执行，保留测试机最后状态。",
            )
          )
            return command("stop");
        }),
      );
    if (t.can_delete) controls.append(deleteButton(t));
  }
  async function refresh() {
    if (token !== version) return;
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    clearTimeout(timer);
    let again = false;
    try {
      const [t, events] = await Promise.all([
        api(taskUrl()),
        api(taskUrl("/events") + "&after=" + cursor + (cursor ? "" : "&latest=true")),
      ]);
      if (token !== version) return;
      if (!cursor) earlier.hidden = events.length < 100;
      const bottom = messages.scrollHeight - messages.scrollTop <= messages.clientHeight + 24;
      for (const e of events) {
        if (e.seq <= cursor) continue;
        add(e);
        cursor = e.seq;
      }
      if (bottom && events.length) messages.scrollTop = messages.scrollHeight;
      if (Object.keys(t.baseline).length !== baselines.childElementCount) {
        baselines.replaceChildren(
          ...Object.entries(t.baseline).map(([system, run]) =>
            row(hint(system + " 初始值"), runLink(run)),
          ),
        );
      }
      changes.hidden = !proposals.childElementCount && !artifacts.childElementCount;
      formal.hidden = !runs.childElementCount && !baselines.childElementCount;
      update(t);
      notice(t.error || operationNotice(t), !!t.error);
      again =
        active(t.status) ||
        events.length === 100 ||
        ["paused", "blocked", "pending"].includes(t.status);
      delay = events.length === 100 ? 50 : active(t.status) ? 2000 : 5000;
    } catch (e) {
      if (token === version) notice(e.message + "，将重新同步。", true);
      delay = Math.min(30000, delay * 2);
      again = true;
    } finally {
      busy = false;
      if (token === version && (again || queued))
        timer = setTimeout(refresh, queued ? 0 : document.hidden ? 30000 : delay);
      queued = false;
    }
  }
  refreshDetail = refresh;
  await refresh();
}
