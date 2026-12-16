import { configStateDir } from "./model.js";
import { api, savedBody, show, state } from "./state.js";
import { $, button, heading, hint, icon, node, perform, pill } from "./ui.js";
import { playNavigationMotion } from "./navigation-motion.js";
import { conversation, operationPhases, queryInfo, replyText } from "./performance-conversation.js";

const base = "/api/performance";
const selectionKey = "autobench-performance-selection";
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
const phases = { collection: "性能数据采集", analysis: "性能分析", validation: "性能优化验证", reporting: "最终报告", review: "用户反馈" };
const promptReasons = {
  initial: "初始上下文",
  reporting: "生成最终报告",
  restore: "记忆恢复",
  state: "状态变化",
  resume: "任务继续",
  guidance: "人工指导",
  continue: "继续执行",
};
const kinds = {
  state: "任务状态",
  prompt: "注入提示词",
  agent: "Agent",
  message: "用户消息",
  tool: "工具调用",
  query: "查询记录",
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
  question: "Agent 提问",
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
  const label = [
    operation.tool,
    operationPhases[operation.phase] || operation.phase,
    operation.description,
  ]
    .filter(Boolean)
    .join(" · ");
  if (status === "pausing" || status === "stopping")
    return "已停止安排新操作，正在等待 " + label + " 安全结束。";
  return "正在执行 " + label;
}
const when = (time) => new Date(time * 1000).toLocaleString("zh-CN", { hour12: false });
const view = () => $("performance-view");
const toolbar = () => $("performance-actions");
const secondary = (label, fn, symbol) => button(label, fn, "button secondary", symbol);
const backToList = () => button("返回任务列表", list, "text-button back-to-list", "arrowLeft");
const primary = (label, fn, symbol) => button(label, fn, "button primary", symbol);
const row = (...items) => group("actions", ...items);
const panel = (...items) => group("panel", ...items);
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

function savedSelection() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(selectionKey));
    if (
      saved?.path === reference.path &&
      saved.revision === reference.revision &&
      saved.stateDir === project.state_dir &&
      typeof saved.id === "string" &&
      /^[a-f0-9]{32}$/.test(saved.id)
    ) return saved.id;
  } catch {
    // Opening the list clears an unreadable selection.
  }
  return null;
}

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
    view().scrollTop = 0;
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
function choice(value, selected, text = value) {
  const label = check(text);
  label.firstChild.value = value;
  label.firstChild.checked = selected.includes(value);
  return label;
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
      reasoning_effort: $("model-effort").value || null,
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
      $("model-effort").value = settings.reasoning_effort ?? "";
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
    toolbar().replaceChildren();
    notice("正在读取项目…");
    // Historical tasks need only the saved project path and its journal directory.
    const stateDir = configStateDir(state.document, saved.path, state.info.base_dir);
    const model = await api(base + "/settings");
    if (token !== version) return;
    project = { state_dir: stateDir };
    settings = model;
    const id = selected || savedSelection();
    if (id) await detail(id);
    else await list();
  } catch (e) {
    if (token !== version) return;
    toolbar().replaceChildren(secondary("刷新", () => setPerformanceVisible(true), "refresh"));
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
  sessionStorage.removeItem(selectionKey);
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
      ? "无法找到 dsh 运行时，请重新安装 AutoBench 及其依赖，或设置 AUTOBENCH_DSH_BIN 指向支持 sdk-preset 的可执行文件。"
      : !settings.configured
        ? "请先打开模型设置，配置 DeepSeek API Key。"
        : "",
  );
  const summary = heading("优化任务", reference.path, pill(settings.model, "info"), "layers");
  const content = tasks.length
    ? table(
        ["任务名称与目标", "目标系统", "测试方法", "阶段", "迭代", "状态", "更新时间", "操作"],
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
  toolbar().replaceChildren(backToList());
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
  const systems = node("fieldset", "perf-options");
  const target = select([]);
  const method = select(project.benchmarks);
  const software = node("fieldset", "perf-options");
  const softwareHint = hint("");
  softwareHint.id = "performance-software-hint";
  softwareHint.setAttribute("role", "status");
  software.setAttribute("aria-describedby", softwareHint.id);
  const goal = input("textarea");
  goal.rows = 4;
  goal.required = true;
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
      heading("优化要求", "选择测试范围并填写优化目标后，即可授权启动。", null, "chart"),
      field("优化目标", goal),
      field("补充资料（可选）", context),
      hint("首次采集后固定基线，每轮只复测目标系统。可在目标中说明对照系统、测试项和允许的误差。"),
    ),
  );
  function renderSoftware(selected = checked(software)) {
    const available = project.software.filter((s) => s.target === target.value);
    const others = project.software.filter((s) => s.target !== target.value);
    software.replaceChildren(
      node("legend", "field-label", "关联软件（可选）"),
      ...available.map((s) => choice(s.name, selected)),
      ...others.map((s) => {
        const label = choice(s.name, [], s.name + "（部署到 " + s.target + "）");
        label.firstChild.disabled = true;
        return label;
      }),
    );
    let message = "";
    if (!project.software.length) message = "可在「构建部署」中配置软件。";
    else if (!target.value) message = "选择优化目标系统后，即可关联部署到该系统的软件。";
    else if (others.length) {
      if (!available.length) message = "当前没有部署到 " + target.value + " 的软件。";
      message += "要关联暂不可选的软件，请将「优化目标系统」改为该软件的部署目标。";
    }
    softwareHint.textContent = message + "关联软件直接使用原始源码目录。纯配置调优无需关联软件。";
  }
  function syncTarget(source) {
    const preferred = source?.target ?? target.value;
    const values = checked(systems);
    target.replaceChildren(
      new Option("请选择优化目标系统", ""),
      ...values.map((v) => new Option(v, v)),
    );
    // Never substitute another system when a template's target is unavailable.
    const fallback = !source && values.length === 1 ? values[0] : "";
    target.value = values.includes(preferred) ? preferred : fallback;
    renderSoftware(source?.software);
  }
  systems.oninput = () => syncTarget();
  target.oninput = () => renderSoftware();
  let revision = 0;
  let applied = "";
  function loadingTemplate(loading) {
    review.inert = loading;
    template.setAttribute("aria-busy", String(loading));
  }
  function readyToStart() {
    return target.value && method.value && goal.value.trim() && history.selectedIndex >= 0;
  }
  function selection() {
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
  async function startTask() {
    if (!readyToStart()) throw new Error("请核对测试范围和优化目标。");
    const confirmedVersion = version, rev = revision;
    const task = await api(base + "/tasks", selection());
    if (confirmedVersion !== version || revision !== rev) return;
    selected = task.id;
    try {
      await api(taskUrl("/start"), { authorized: true });
    } finally {
      if (confirmedVersion === version) await detail(task.id);
    }
  }
  function showReview() {
    if (!readyToStart()) {
      review.replaceChildren();
      return;
    }
    review.replaceChildren(panel(authorization(selection(), startTask)));
  }
  fields.oninput = (event) => {
    if (event.target === template) return;
    revision++;
    loadingTemplate(false);
    template.value = applied;
    notice("");
    const grant = review.querySelector('input[type="checkbox"]');
    if (grant && [name, goal, context].includes(event.target) && goal.value.trim()) {
      if (grant.checked) grant.click();
    } else {
      showReview();
    }
  };
  function applyTemplate(source) {
    review.replaceChildren();
    const missing = [];
    systems.replaceChildren(
      node("legend", "field-label", "测试系统"),
      ...project.systems.map((id) => choice(id, source?.systems || [])),
    );
    syncTarget(source);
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
    showReview();
    if (missing.length) {
      templateNote.textContent =
        "以下配置已不可用：" + missing.join("、") + "。请核对并修改当前配置。";
      return;
    }
    templateNote.textContent = "已载入配置。请核对后重新授权，原任务不受影响。";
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
  applyTemplate(null);
  view().replaceChildren(fields, review);
  if (!project.systems.length) notice("请在测试配置中启用至少一个系统。", true);
}

function authorization(t, submit, resume = false) {
  const grant = check("我已核对优化目标，授权 Harness 使用服务账号的完整权限并直接修改原始源码。");
  const start = primary(resume ? "恢复会话" : "开始优化", submit, "play");
  start.disabled = true;
  grant.onchange = () => {
    start.disabled = !grant.firstChild.checked;
  };
  const content = document.createDocumentFragment();
  content.append(
    heading("确认执行权限", "Agent 将依据优化目标和正式测试数据判断是否达标。"),
    node(
      "p",
      "callout warning",
      "已选系统 " +
        t.systems.join("、") +
      "，目标系统 " +
        t.target +
        "，关联软件 " +
        (t.software.join("、") || "无") +
        "。" +
        (t.software.length
          ? "部署前若 EFI 启动项不匹配，AutoBench 会自动重启并切换系统，即使「构建部署」中未勾选自动重启。"
          : "") +
        "Harness 可读写 AutoBench 服务账号能访问的文件、执行命令和访问网络，操作范围不限于所选目录和机器。" +
        "正式测试、系统切换与重启、关联软件构建部署约定使用 MCP，无法强制阻止原生 Shell 绕行。" +
        "代码、数据和输出可能发送至模型服务。任务不限轮数和时长，可能持续产生费用。停止或删除任务不会回滚源码及系统变更。",
    ),
    grant,
    row(start),
  );
  return content;
}

function questionPanel(request, submit) {
  const change = request.questions[0]?.id === "adopt_configuration" && request.id.startsWith("config-");
  const card = document.createDocumentFragment();
  card.append(change
    ? heading("继续优化前请核对配置", "确认后会按新配置重新采集基线。")
    : heading("Agent 正在等待回答", "提交后将继续当前操作。"));
  const readers = request.questions.map((q) => {
    const section = node("fieldset", "perf-options");
    section.append(node("legend", "field-label perf-text", q.question));
    if (q.detail) section.append(node("p", "perf-text", stringify(q.detail)));
    const options = q.options || [];
    const custom = input("textarea");
    custom.rows = 2;
    custom.maxLength = 16000;
    let selection = () => [];
    if (options.length) {
      const label = (o) => o.description ? o.label + "（" + o.description + "）" : o.label;
      if (q.multi_select || q.multiSelect) {
        for (const o of options) section.append(choice(o.label, [], label(o)));
        selection = () => checked(section);
      } else {
        const picker = select([["", "请选择或填写回答"], ...options.map((o) => [o.label, label(o)])]);
        section.append(field("选择回答", picker));
        selection = () => picker.value ? [picker.value] : [];
      }
    }
    if (!change) section.append(field(options.length ? "其他回答或补充" : "填写回答", custom));
    card.append(section);
    return () => ({ id: q.id, selected: selection(), custom: custom.value.trim() });
  });
  const error = hint("");
  error.setAttribute("role", "alert");
  const answer = primary("提交回答", async () => {
    const answers = readers.map((read) => read());
    if (answers.some((item) => !item.selected.length && !item.custom)) {
      error.textContent = "请逐项回答问题。";
      return;
    }
    error.textContent = "";
    try {
      await submit({ request_id: request.id, answers });
      answer.disabled = true;
    } catch (e) {
      error.textContent = e.message;
    }
  }, "arrowUp");
  card.append(row(error, answer));
  return card;
}

const drafts = new Map();
let refreshDetail = () => {};
function runLink(id) {
  const directory = project.state_dir;
  return button(id, () => openRun(directory, id), "perf-link");
}
function disclosure(title, value) {
  const d = node("details", "perf-log");
  d.append(node("summary", "", title));
  d.ontoggle = () => {
    if (!d.open) return;
    d.ontoggle = null;
    d.append(node("pre", "", stringify(value)));
  };
  return d;
}
function promptDisclosure(seq, body) {
  const details = node("details", "perf-log");
  const reasons = body.reasons.map((key) => promptReasons[key] || key).join("、");
  const summary = node("summary", "", phases[body.phase] + " · " + reasons);
  const status = hint("");
  status.setAttribute("role", "status");
  details.append(summary, status);
  const url = taskUrl("/prompts") + "&after=" + (seq - 1) + "&limit=1";
  let loading = false;
  details.ontoggle = async () => {
    if (!details.open || loading) return;
    loading = true;
    status.textContent = "正在加载提示词…";
    try {
      const [entry] = await api(url);
      if (entry?.seq !== seq) throw new Error("找不到这条提示词");
      const raw = entry.body.text;
      const content = node("pre", "", raw);
      content.tabIndex = 0;
      details.ontoggle = null;
      status.remove();
      details.append(content);
    } catch (e) {
      status.textContent = e.message + "，请收起后重新展开。";
      loading = false;
    }
  };
  return details;
}

function memorySection(token) {
  const scope = select([
    ["grouped", "当前记忆"],
    ["focus", "恢复重点"],
    ["history", "全部历史"],
    "当前进度", "环境事实", "分析发现", "剖析证据", ["待验证假设", "全部假设"],
    "配置实验", "实验结论", "失败经验",
  ]);
  scope.setAttribute("aria-label", "筛选 Agent 记忆");
  const search = input("search");
  search.placeholder = "搜索记忆内容";
  search.setAttribute("aria-label", search.placeholder);
  const notes = group("perf-notes");
  const refresh = button("查看新记忆", () => load(), "text-button");
  refresh.hidden = true;
  const header = heading("Agent 记忆", null, refresh, "database");
  const tools = group("perf-memory-tools", scope, search);
  const head = group("perf-memory-head", header, tools);
  const labels = { pending: "待验证", confirmed: "已证实", refuted: "已证伪" };
  let request = 0,
    timeout;
  function render({ seq, body, iteration, at }) {
    const label = [
      body.status ? "假设" + labels[body.status] : body.category,
      body.system,
      body.occurrences > 1 && body.occurrences + " 次",
      body.hypothesis_id && "关联假设 #" + body.hypothesis_id,
      labels[body.hypothesis_status],
      body.superseded_by && "已被 #" + body.superseded_by + " 更新",
    ].filter(Boolean).join(" · ");
    const item = disclosure(label, body.text);
    const text = body.text;
    const preview = typeof text === "string" ? text : text?.detail || text?.reason || text?.hypothesis;
    if (typeof preview === "string" && preview)
      item.firstChild.replaceChildren(
        node("span", "", label),
        node("span", "hint perf-memory-preview", preview.slice(0, 100)),
      );
    item.dataset.seq = seq;
    const original = body.memory_id !== seq ? "（原 #" + body.memory_id + "）" : "";
    item.append(hint("第 " + iteration + " 轮 · " + when(at) + " · #" + seq + original));
    return item;
  }
  async function load(before) {
    if (version !== token) return;
    const serial = ++request;
    if (!before) refresh.hidden = true;
    const mode = scope.value;
    const params = new URLSearchParams({ latest: true, limit: 51, keyword: search.value.trim() });
    if (["grouped", "focus", "history"].includes(mode)) params.set("view", mode);
    else {
      params.set("view", "grouped");
      params.set("category", mode);
    }
    if (before) params.set("before", before);
    try {
      const rows = await api(taskUrl("/memory") + "&" + params);
      if (version !== token || serial !== request) return;
      const open = new Set([...notes.querySelectorAll("details[open]")].map((d) => d.dataset.seq));
      if (!before) notes.replaceChildren();
      else notes.querySelector("button")?.remove();
      const page = rows.reverse().slice(0, 50);
      for (const entry of page) {
        const item = render(entry);
        item.open = open.has(item.dataset.seq);
        notes.append(item);
      }
      if (rows.length > 50)
        notes.append(secondary("加载较早记忆", () => load(page.at(-1).seq)));
      if (!notes.childElementCount) notes.append(hint("暂无匹配的记忆"));
    } catch (error) {
      if (version === token && serial === request) notes.replaceChildren(hint(error.message));
    }
  }
  scope.onchange = search.oninput = () => {
    clearTimeout(timeout);
    request++;
    notes.scrollTop = 0;
    timeout = setTimeout(load, 180);
  };
  function update() {
    // Keep expanded details and earlier pages stable while the agent writes new notes.
    if (notes.scrollTop > 0 || notes.querySelector("details[open]")) refresh.hidden = false;
    else load();
  }
  return { head, notes, update };
}

async function detail(id) {
  clearTimeout(timer);
  const token = ++version;
  selected = id;
  sessionStorage.setItem(
    selectionKey,
    JSON.stringify({ ...reference, stateDir: project.state_dir, id }),
  );
  transition(id);
  toolbar().replaceChildren();
  const status = node("span");
  status.setAttribute("role", "status");
  const controls = row();
  const target = hint("");
  const meta = hint("");
  const goal = node("span");
  const title = node("h2");
  const review = group("perf-review");
  const questions = group("perf-review");
  let questionId, baselineKey;
  const phase = group("perf-phases");
  const progress = node("section", "perf-progress");
  progress.setAttribute("aria-label", "Agent 最新进展");
  const replyTime = hint("");
  const reply = node("div", "perf-text");
  reply.setAttribute("role", "status");
  const operationStatus = hint("");
  const diagnostics = node("details", "perf-log");
  const diagnosticTitle = node("summary");
  const diagnosticList = group("perf-notes perf-scroll");
  diagnostics.append(diagnosticTitle, diagnosticList);
  diagnostics.hidden = true;
  progress.append(row(node("h2", "", "Agent 最新进展"), replyTime), reply, operationStatus);
  progress.hidden = true;
  let latestSeq = 0,
    latestLog;
  const assessment = group("perf-name");
  const iterations = group("perf-notes");
  const runs = group("perf-notes");
  const baselines = group("perf-notes");
  const formal = group(
    "perf-section",
    heading("正式运行", null, null, "flask"),
    group("perf-notes perf-scroll", runs, baselines),
  );
  const overview = panel(
    group("perf-name", backToList(), title, target, meta),
    row(status, controls),
    group(
      "perf-section perf-evaluation",
      heading("目标评估"),
      group("perf-text", node("span", "hint", "优化目标　"), goal),
      group("perf-history perf-scroll", assessment, iterations),
    ),
    phase,
    diagnostics,
    progress,
    questions,
    review,
    formal,
  );
  overview.classList.add("perf-overview");
  const messages = group("perf-stream");
  messages.tabIndex = 0;
  messages.setAttribute("role", "region");
  messages.setAttribute("aria-label", "执行轨迹");
  const chat = group("perf-stream perf-chat");
  chat.tabIndex = 0;
  chat.setAttribute("role", "region");
  chat.setAttribute("aria-label", "工作记录会话");
  const renderChat = conversation(chat, runLink, statuses);
  const stream = () => (chat.hidden ? messages : chat);
  const guidance = input("textarea", drafts.get(id) || "");
  guidance.id = "performance-guidance";
  const guidanceLabel = node("label", "", "向 Agent 补充信息");
  guidanceLabel.htmlFor = guidance.id;
  guidance.oninput = () => drafts.set(id, guidance.value);
  guidance.rows = 3;
  guidance.placeholder = "补充要求、资料或需要解释的问题";
  const pending = hint("");
  pending.setAttribute("role", "status");
  const send = primary(
    "",
    async () => {
      const text = guidance.value;
      if (!text.trim()) return;
      await api(taskUrl("/messages"), { text });
      if (token !== version) return;
      if (guidance.value === text) {
        guidance.value = "";
        drafts.delete(id);
      }
      if (!report.hidden || lastStatus === "succeeded") {
        switchView("chat");
        chat.scrollTop = chat.scrollHeight;
        pending.textContent = "Agent 正在处理反馈…";
      } else pending.textContent = "消息已保存，等待 Agent 接收。";
      refresh();
    },
    "arrowUp",
  );
  send.title = "发送消息";
  send.setAttribute("aria-label", send.title);
  const composer = group(
    "perf-composer",
    group("field-label", guidanceLabel, pending),
    group("perf-message-input", guidance, send),
  );
  const memory = memorySection(token);
  const artifacts = group("perf-notes");
  const proposals = group("perf-notes");
  const iterationRows = new Map();
  let featuredRun;
  const filter = select([
    ["", "全部记录"],
    ["prompt", "注入提示词"],
    ["memory", "Agent 记忆"],
    ["tool", "工具调用"],
    ["query", "查询记录"],
    ["result", "执行结果"],
    ["progress", "操作进度"],
    ["log", "测试日志"],
    ["message", "用户消息"],
    ["agent", "Agent 回复"],
  ]);
  filter.setAttribute("aria-label", "筛选工作记录");
  const promptNote = hint(
    "展开查看 AutoBench 每次调用 Harness 时传入的脱敏原文。调用失败或重试也会记录。旧版本未记录的提示词无法还原。",
  );
  promptNote.hidden = true;
  let oldest = 0,
    oldestPrompt = 0,
    hasEarlier = false;
  filter.onchange = () => {
    // Prompt-only pages can jump over thousands of tool events. Keep the
    // unfiltered timeline's cursor intact when leaving this view.
    for (const entry of messages.querySelectorAll("[data-prompt-page]")) entry.remove();
    oldestPrompt = 0;
    earlier.hidden = !hasEarlier;
    promptNote.hidden = filter.value !== "prompt";
    for (const item of messages.children)
      item.hidden = !!filter.value && item.dataset.kind !== filter.value;
    if (filter.value === "prompt" && hasEarlier && !messages.querySelector('[data-kind="prompt"]'))
      earlier.click();
  };
  const earlier = secondary("加载较早记录", async () => {
    const promptsOnly = filter.value === "prompt";
    const url = promptsOnly ? taskUrl("/prompts") + "&summary=true" : taskUrl("/events");
    const events = await api(url + "&latest=true&before=" + (oldestPrompt || oldest));
    if (token !== version || promptsOnly !== (filter.value === "prompt")) return;
    const box = stream();
    const previous = box.scrollHeight;
    if (!promptsOnly) {
      hasEarlier = events.length === 100;
      renderChat(events, true);
    }
    for (const e of events.reverse()) add(e, true, promptsOnly);
    changes.hidden = !proposals.childElementCount && !artifacts.childElementCount;
    formal.hidden = !runs.childElementCount && !baselines.childElementCount;
    box.scrollTop += box.scrollHeight - previous;
    earlier.hidden = events.length < 100;
  });
  earlier.hidden = true;
  const follow = secondary("回到底部", () => {
    stream().scrollTop = stream().scrollHeight;
  }, "arrowDown");
  const report = node("section", "perf-stream perf-report");
  report.setAttribute("aria-label", "性能优化最终报告");
  report.tabIndex = 0;
  const download = node("a", "button secondary", "下载 Markdown");
  download.href = taskUrl("/report");
  download.download = "autobench-" + id + ".md";
  const showReport = button("最终报告", () => switchView("report"), "button secondary");
  showReport.hidden = true;
  const showChat = button("会话", () => switchView("chat"), "button secondary");
  const showTrace = button("执行轨迹", () => switchView("trace"), "button secondary");
  const views = group("perf-views", showReport, showChat, showTrace);
  views.setAttribute("role", "group");
  views.setAttribute("aria-label", "工作记录视图");
  let chatOffset;
  function switchView(mode) {
    const useChat = mode === "chat";
    const useReport = mode === "report";
    if (!chat.hidden && !useChat) {
      const remaining = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
      chatOffset = remaining > 24 ? chat.scrollTop : undefined;
    }
    showChat.setAttribute("aria-pressed", String(useChat));
    showTrace.setAttribute("aria-pressed", String(mode === "trace"));
    showReport.setAttribute("aria-pressed", String(useReport));
    report.hidden = download.hidden = !useReport;
    follow.hidden = useReport;
    chat.hidden = !useChat;
    messages.hidden = filter.hidden = mode !== "trace";
    if (mode !== "trace" && filter.value) {
      filter.value = "";
      filter.onchange();
    }
    earlier.hidden = useReport || !hasEarlier;
    if (useReport) return;
    stream().scrollTop = useChat ? (chatOffset ?? chat.scrollHeight) : messages.scrollHeight;
  }
  switchView("chat");
  const log = panel(
    heading("工作记录", null, row(views, download, filter, earlier, follow), "timer"),
    promptNote,
    report,
    chat,
    messages,
    composer,
  );
  log.classList.add("perf-records");
  const changes = group(
    "perf-section perf-changes",
    heading("优化方案与产物", null, null, "code"),
    group("perf-notes", proposals, artifacts),
  );
  const side = panel(memory.head, memory.notes, changes);
  side.classList.add("perf-side");
  view().replaceChildren(group("perf-work", overview, log, side));
  let cursor = 0,
    lastStatus,
    lastSessionLive,
    displayedRevision,
    lastUpdate,
    busy = false,
    queued = false,
    delay = 2000,
    messageSeq = 0;
  function add(event, older = false, promptPage = false) {
    const { kind, body, iteration, at, seq } = event;
    const position = older ? "append" : "prepend";
    const item = node("article", "perf-entry");
    const query = queryInfo(event);
    item.dataset.kind = query ? "query" : kind;
    item.hidden = !!filter.value && filter.value !== item.dataset.kind;
    item.append(hint(when(at) + " · 第 " + iteration + " 轮 · " + (kinds[kind] || kind)));
    if (promptPage) {
      item.dataset.promptPage = "";
      oldestPrompt = seq;
    } else if (!oldest || seq < oldest) oldest = seq;
    if (kind === "message") messageSeq = Math.max(messageSeq, seq);
    if (query) {
      const label = [query.title, ...query.details, body.error].filter(Boolean).join(" · ");
      item.append(disclosure(label, body));
    } else if (kind === "prompt") {
      item.append(promptDisclosure(seq, body));
    } else if (kind === "run") {
      item.append(runLink(body));
      runs[position](row(hint(iteration ? "第 " + iteration + " 轮" : "基线"), runLink(body)));
    } else if (kind === "memory") {
      item.append(disclosure(body.category + " · #" + seq, body));
    } else if (kind === "iteration") {
      const verdict = body.reason ? (body.achieved ? "已达标" : "未达标") : "历史验证结果";
      const label = "第 " + iteration + " 轮 · " + verdict;
      const entry = row(disclosure(label, body.reason || body), runLink(body.run_id));
      entry.hidden = body.run_id === featuredRun;
      iterationRows.set(body.run_id, entry);
      iterations[position](entry);
      item.append(disclosure(verdict, body));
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
      const purpose = kind === "tool" && body.params?.description;
      const label =
        body.tool || body.error || statuses[body.status] ||
        operationPhases[body.phase] || body.phase || "查看详情";
      item.append(disclosure(purpose ? label + " · " + purpose : label, body));
      if (body.tool === "apply_configuration" && kind === "result")
        proposals[position](disclosure("第 " + iteration + " 轮 · 配置变更与恢复", body));
    }
    if (older) messages.prepend(item);
    else messages.append(item);
  }
  async function command(action) {
    await api(taskUrl("/" + action), { authorized: true });
    if (version === token) refresh();
  }
  function updateProgress(t, events) {
    // The detail snapshot and timeline page are fetched concurrently.
    let latest = t.latest_agent;
    for (const event of events) {
      if (event.kind === "agent" && (!latest || event.seq > latest.seq)) latest = event;
      if (event.kind === "log") latestLog = event;
    }
    const op = t.operation;
    const running = t.status === "running" && op.status === "running";
    progress.hidden = !!t.final_report || (!latest && !latestSeq && !running);
    reply.hidden = !latest && !latestSeq;
    if (latest && latest.seq > latestSeq) {
      latestSeq = latest.seq;
      replyTime.textContent = when(latest.at) + " · 第 " + latest.iteration + " 轮";
      reply.replaceChildren(replyText(latest.body.replace(/^BLOCKED:\s*/, "")));
      reply.scrollTop = 0;
      reply.tabIndex = reply.scrollHeight > reply.clientHeight ? 0 : -1;
    }
    operationStatus.hidden = !running;
    if (running) {
      const log =
        op.tool === "start_benchmark" && latestLog?.at >= op.started ? latestLog.body : "";
      const info = [operationNotice(t), op.started && when(op.started) + " 开始", log]
        .filter(Boolean)
        .join(" · ");
      if (operationStatus.textContent !== info) operationStatus.textContent = info;
    }
  }
  function update(t) {
    title.textContent = t.name;
    target.textContent = t.target + " · " + t.benchmark;
    target.hidden = t.name === target.textContent;
    const seconds = Math.floor(
      t.elapsed + (t.started ? Math.max(0, Date.now() / 1000 - t.started) : 0),
    );
    meta.textContent =
      "第 " +
      t.iteration +
      " 轮 · 已运行 " +
      Math.floor(seconds / 3600) +
      " 时 " +
      Math.floor((seconds % 3600) / 60) +
      " 分 " +
      (seconds % 60) +
      " 秒";
    const completed = t.status === "succeeded";
    const feedback = completed || t.phase === "review" || t.phase === "reporting";
    guidanceLabel.textContent = feedback ? "向 Agent 反馈" : "向 Agent 补充信息";
    guidance.placeholder = feedback
      ? "可以提问、要求修改报告，或补充验收条件让 Agent 继续优化"
      : "补充要求、资料或需要解释的问题";
    pending.textContent = messageSeq > t.handled
      ? "消息已保存，等待 Agent 接收。"
      : completed ? "等待反馈" : messageSeq ? "Agent 已接收消息。" : "";
    if (lastUpdate === t.updated && lastSessionLive === t.session_live) return;
    lastUpdate = t.updated;
    const items = t.pending_diagnostics || [];
    diagnostics.hidden = !items.length;
    diagnosticTitle.textContent = "诊断待办 · " + items.length + " 项";
    diagnosticList.replaceChildren(
      ...items.map((item) => {
        const labels = { needs_review: "待核验", unknown: "结果未知", suspect: "需核查" };
        const label = item.deferred_reason ? "已延期" : labels[item.status] || "待修复";
        return group(
          "perf-name",
          hint([item.system, label, "第 " + item.attempts + " 次"].join(" · ")),
          node("span", "perf-text", item.description),
          hint(item.deferred_reason || item.detail || item.error || "请核对重试采集结果"),
        );
      }),
    );
    if (questionId !== t.question?.id) {
      questionId = t.question?.id;
      questions.replaceChildren();
      if (t.question) {
        questions.append(questionPanel(t.question, async (answer) => {
          await api(taskUrl("/answers"), answer);
          if (version === token) refresh();
        }));
      }
    }
    goal.textContent = t.goal;
    status.replaceChildren(badge(t.status));
    if (t.final_report && (showReport.hidden || displayedRevision !== t.report_revision)) {
      displayedRevision = t.report_revision;
      download.title = "第 " + displayedRevision + " 版";
      report.replaceChildren(replyText(t.final_report));
      showReport.hidden = false;
      switchView(t.phase === "review" && active(t.status) && lastStatus === undefined ? "chat" : "report");
      report.scrollTop = 0;
    } else if (!t.final_report && !showReport.hidden) {
      report.replaceChildren();
      showReport.hidden = true;
      if (!report.hidden) switchView("chat");
    }
    phase.replaceChildren(
      ...Object.entries(phases).map(([key, label], i) => {
        const e = node("span", "", i + 1 + " · " + label);
        if (t.phase === key) e.setAttribute("aria-current", "step");
        return e;
      }),
    );
    const previous = iterationRows.get(featuredRun);
    if (previous) previous.hidden = false;
    featuredRun = t.pending_assessment ? null : t.assessment?.run_id;
    const featured = iterationRows.get(featuredRun);
    if (featured) featured.hidden = true;
    if (t.pending_assessment) {
      assessment.replaceChildren(
        row(hint("正式复测已完成，Agent 尚未提交评估。"), runLink(t.pending_assessment)),
      );
    } else if (t.assessment) {
      const { iteration, achieved, reason, change_summary } = t.assessment;
      assessment.replaceChildren(
        row(
          node("strong", "", "第 " + iteration + " 轮"),
          pill(achieved ? "已达标" : "未达标", achieved ? "success" : "neutral"),
          runLink(featuredRun),
        ),
        node("p", "perf-text", reason),
        ...(change_summary && !t.final_report ? [disclosure("关键修改摘要", change_summary)] : []),
        ...(t.phase === "reporting" && !t.final_report
          ? [hint(t.status === "running" ? "正在整理关键修改和验证结果，生成最终报告。" : "最终报告尚未完成。")]
          : []),
      );
    } else {
      assessment.replaceChildren(hint("暂无 Agent 评估结果。Agent 根据正式复测数据判断是否达标。"));
    }
    if (lastStatus === t.status && lastSessionLive === t.session_live) return;
    lastStatus = t.status;
    lastSessionLive = t.session_live;
    review.replaceChildren();
    controls.replaceChildren();
    if (t.status === "running") controls.append(secondary("暂停", () => command("pause"), "pause"));
    if (!active(t.status) && ["paused", "blocked", "pending"].includes(t.status)) {
      const resume = t.status !== "pending";
      review.append(
        authorization(t, () => command(resume ? "resume" : "start"), resume),
      );
    }
    composer.hidden = ["stopped", "failed", "stopping"].includes(t.status);
    if ((!completed || t.session_live) && !composer.hidden && t.status !== "pausing")
      controls.append(
        secondary(completed ? "结束会话" : "停止", () => {
          if (
            confirm(
              completed ? "结束会话后将无法再发送消息。保留报告和历史记录，确认结束？"
                : "停止优化任务「" + t.name + "」？已提交的操作可能继续执行，保留测试机最后状态。",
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
      if (!cursor || events.some((e) => e.kind === "memory")) memory.update();
      if (!cursor) {
        hasEarlier = events.length === 100;
        earlier.hidden = !hasEarlier;
      }
      const box = stream();
      const bottom = box.scrollHeight - box.scrollTop <= box.clientHeight + 24;
      renderChat(events, false, t);
      for (const e of events) {
        if (e.seq <= cursor) continue;
        add(e);
        cursor = e.seq;
      }
      if (JSON.stringify(t.baseline) !== baselineKey) {
        baselineKey = JSON.stringify(t.baseline);
        baselines.replaceChildren(
          ...Object.entries(t.baseline).map(([system, run]) =>
            row(hint(system + " 初始值"), runLink(run)),
          ),
        );
      }
      changes.hidden = !proposals.childElementCount && !artifacts.childElementCount;
      formal.hidden = !runs.childElementCount && !baselines.childElementCount;
      updateProgress(t, events);
      update(t);
      const waiting = ["pausing", "stopping"].includes(t.status);
      const trackingPaused = t.operation.status === "tracking_paused";
      notice(t.error || (waiting || trackingPaused ? operationNotice(t) : ""), !!t.error);
      if (bottom && events.length) box.scrollTop = box.scrollHeight;
      again =
        active(t.status) || t.latest_agent?.seq > cursor ||
        events.length === 100 ||
        ["paused", "blocked", "pending"].includes(t.status);
      delay = events.length === 100 ? 50 : active(t.status) ? 2000 : 5000;
    } catch (e) {
      if (token !== version) return;
      if (e.status === 404) {
        return list().catch((error) => notice(error.message, true));
      }
      notice(e.message + "，将重新同步。", true);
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
