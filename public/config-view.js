import {
  state,
  configSteps,
  reviewStep,
  change,
  dirty,
  emit,
  switchMode,
} from "./state.js";
import {
  at,
  own,
  put,
  copy,
  mergedSSH,
  authMode,
  applyAuth,
  authKeys,
  connectionKeys,
  trustKeys,
  overrides,
  resetGroup,
  newMachine,
  newSystem,
  newBenchmark,
  systemEnabled,
  testPlan,
  policyDefaults,
  pathParent,
} from "./model.js";
import {
  $,
  node,
  icon,
  button,
  row,
  hint,
  heading,
  advanced,
  inputField,
  select,
  toggle,
  empty,
  listEditor,
  envEditor,
  table,
  friendlyError,
} from "./ui.js";
import { bootEntryField, grubEntryField, updateBootEntryFields } from "./boot-entries.js";
import { chooseFile } from "./files.js";
import { connectionTestPanel, updateConnectionTestPanels } from "./checks.js";
import { unixbenchTestsEditor } from "./unixbench-tests.js";
const modes = new WeakMap(),
  credentials = new WeakMap();
const asList = (value) => (Array.isArray(value) ? value : []);
const machines = () => asList(state.document.machines);
const benchmarks = () => asList(state.document.benchmarks);
const configViewKey = "autobench-config-view";
let systemListOrigin;
function openSystem(machine, system) {
  systemListOrigin = { machine, system, scroll: window.scrollY };
  Object.assign(state, { machine, system });
  emit(true);
  $("config-body").querySelector(".system-back")?.focus();
}
function closeSystem() {
  const { machine, system } = state;
  const origin = systemListOrigin;
  state.system = null;
  emit(true);
  const control = $("config-body").querySelectorAll(".systems-board .object-title")[system];
  if (origin?.machine === machine && origin.system === system)
    window.scrollTo(0, origin.scroll);
  control?.focus();
}
function mutateGroup(path, keys) {
  const object = at(state.document, path);
  if (object && typeof object === "object") {
    resetGroup(object, keys);
    dirty(true);
  }
}
function fileStart(current) {
  return current?.startsWith("/") || current?.startsWith("~")
    ? current
    : (state.target ? pathParent(state.target) : state.info.base_dir) +
        "/" +
        (current || "");
}
async function browse(path, current, kind = "file") {
  const chosen = await chooseFile(fileStart(current), { kind });
  if (chosen) change(path, chosen, true);
}
function field(label, path, options = {}) {
  return inputField(label, path, {
    ...options,
    browse: options.file
      ? (p, v) => browse(p, v, options.file === true ? "file" : options.file)
      : null,
  });
}
function authEditor(path, effective, machineLayout = false) {
  const raw = at(state.document, path) || {};
  const mode = modes.get(raw) || authMode(effective);
  const box = node("section", "auth-editor");
  box.dataset.mode = mode;
  const switchAuth = (selected) => {
    const existing = at(state.document, path) || {};
    if (selected === "custom") {
      credentials.delete(existing);
      modes.set(existing, "custom");
      dirty(true);
      return;
    }
    const remembered = credentials.get(existing) || {};
    const password = own(existing, "password")
      ? existing.password
      : effective.password;
    const keys = own(existing, "client_keys")
      ? existing.client_keys
      : effective.client_keys;
    if (password !== null && password !== undefined)
      remembered.password = password;
    if (Array.isArray(keys) && keys.length) remembered.client_keys = copy(keys);
    credentials.set(existing, remembered);
    applyAuth(existing, selected, remembered);
    modes.set(existing, selected);
    change(path, existing, true);
  };
  box.append(
    select(
      "认证方式",
      [
        ["password", "密码认证"],
        ["key", "密钥认证"],
        ["custom", "自定义认证（高级）"],
      ],
      mode === "agent" ? "key" : mode,
      switchAuth,
      "auth-" + path.join("-"),
    ),
  );
  if (mode === "key" || mode === "agent")
    box.append(
      select(
        "密钥来源",
        [
          ["key", "服务器上的私钥文件"],
          ["agent", "服务器的 SSH Agent"],
        ],
        mode,
        switchAuth,
        "key-source-" + path.join("-"),
      ),
    );
  if (mode === "password")
    box.append(
      field("登录密码", [...path, "password"], {
        type: "password",
        fallback: effective.password ?? "",
        placeholder: machineLayout ? "请输入密码" : "",
        leadingIcon: machineLayout ? "lock" : "",
        required: true,
        help:
          !machineLayout && effective.password === "" && !!state.path
            ? "当前值为空密码；如非预期，请填写密码。"
            : "",
      }),
    );
  else if (mode === "key") {
    const keys = asList(raw.client_keys ?? effective.client_keys);
    const keyField = field("私钥文件", [...path, "client_keys", 0], {
      fallback: keys[0] || "",
      file: true,
      required: true,
      help: machineLayout
        ? ""
        : "选择 Web 服务器上的私钥文件。加密私钥可改用 SSH Agent。",
    });
    keyField.classList.add("span-full");
    box.append(keyField);
    box.append(
      advanced(
        "更多密钥",
        [[...path, "client_keys"]],
        (content) =>
          content.append(
            listEditor("密钥列表", [...path, "client_keys"], {
              browse: (current) => chooseFile(fileStart(current)),
              help: machineLayout ? "" : "支持多个密钥文件，顺序保持不变。",
            }),
          ),
        "keys-" + path.join("-"),
      ),
    );
  } else if (mode === "agent") {
    if (!machineLayout)
      box.append(
        node(
          "p",
          "callout",
          "使用 Web 服务所在服务器的 ssh-agent。请先在该服务器加载私钥。",
        ),
      );
  } else {
    if (!machineLayout)
      box.append(
        node(
          "p",
          "callout",
          "保留当前认证组合。修改下面的选项，或切换到一种单独的认证方式。",
        ),
      );
    box.append(
      field("密码（可选）", [...path, "password"], {
        fallback: effective.password ?? "",
        type: "password",
        reset: true,
        nullable: true,
      }),
    );
    box.append(
      listEditor("密钥列表", [...path, "client_keys"], {
        browse: (current) => chooseFile(fileStart(current)),
        help: machineLayout ? "" : "空列表表示不使用密钥文件。",
      }),
    );
    box.append(
      toggle("同时使用 SSH Agent", raw.agent ?? effective.agent, (checked) =>
        change([...path, "agent"], checked, true),
      ),
    );
  }
  return box;
}
function connectionFields(path, effective, machineLayout = false) {
  return row(
    field("主机地址", [...path, "host"], {
      fallback: effective.host || "",
      placeholder: "IP 地址或域名",
      required: true,
      width: "host-field",
      leadingIcon: machineLayout ? "globe" : "",
    }),
    field("端口", [...path, "port"], {
      fallback: effective.port ?? 22,
      type: "number",
      width: "port-field",
    }),
    field("用户名", [...path, "username"], {
      fallback: effective.username || "",
      placeholder: "例如 bench",
      required: true,
      width: "user-field",
      leadingIcon: machineLayout ? "user" : "",
    }),
  );
}
function proxyEditor(path, inherited = false) {
  const object = at(state.document, path) || {},
    has = own(object, "proxy"),
    proxy = object.proxy;
  const mode =
    inherited && !has
      ? "inherit"
      : proxy && typeof proxy === "object"
        ? "proxy"
        : "direct";
  const options = inherited
    ? [
        ["inherit", "沿用机器代理"],
        ["direct", "直连（不使用代理）"],
        ["proxy", "指定 SOCKS5 代理"],
      ]
    : [
        ["direct", "直连（不使用代理）"],
        ["proxy", "使用 SOCKS5 代理"],
      ];
  const e = node("section", "proxy-editor");
  const modeField = select(
    "连接代理",
    options,
    mode,
    (selected) =>
      change(
        [...path, "proxy"],
        selected === "inherit"
          ? undefined
          : selected === "direct"
            ? null
            : { host: "", port: 1080 },
        true,
      ),
    "proxy-" + path.join("-"),
  );
  if (!inherited) {
    const controls = node("div", "input-controls with-input-icon");
    controls.append(
      icon("chain", "icon input-icon"),
      modeField.querySelector("select"),
    );
    modeField.append(controls);
  }
  e.append(modeField);
  if (mode === "proxy") {
    e.append(
      row(
        field("代理地址", [...path, "proxy", "host"], { required: true }),
        field("端口", [...path, "proxy", "port"], {
          fallback: 1080,
          type: "number",
          width: "port-field",
        }),
      ),
    );
    const auth =
      (proxy.username !== undefined && proxy.username !== null) ||
      (proxy.password !== undefined && proxy.password !== null);
    e.append(
      toggle("代理需要用户名和密码", auth, (enabled) => {
        if (enabled) {
          change([...path, "proxy", "username"], "");
          change([...path, "proxy", "password"], "", true);
        } else {
          change([...path, "proxy", "username"], undefined);
          change([...path, "proxy", "password"], undefined, true);
        }
      }),
    );
    if (auth)
      e.append(
        row(
          field("代理用户名", [...path, "proxy", "username"]),
          field("代理密码", [...path, "proxy", "password"], {
            type: "password",
          }),
        ),
      );
  }
  return e;
}
function systemTrustFields(path, effective) {
  const e = node("div");
  const raw = at(state.document, path) || {};
  const checkPath = [...path, "verify_host_key"];
  const check = select(
    "主机密钥检查",
    [
      ["inherit", "沿用机器设置"],
      ["verify", "启用校验"],
      ["ignore", "忽略校验"],
    ],
    own(raw, "verify_host_key")
      ? raw.verify_host_key
        ? "verify"
        : "ignore"
      : "inherit",
    (mode) =>
      change(
        checkPath,
        mode === "inherit" ? undefined : mode === "verify",
        true,
      ),
    "trust-" + path.join("-"),
  );
  check.dataset.fieldPath = JSON.stringify(checkPath);
  e.append(check);
  if (effective.verify_host_key === false) {
    e.append(
      hint(
        "已忽略 SSH 服务器主机密钥检查；密码、私钥和 SSH Agent 认证照常进行。原有主机密钥文件和别名设置已保留。",
      ),
    );
    return e;
  }
  e.append(
    row(
      field("主机密钥文件", [...path, "known_hosts"], {
        fallback: effective.known_hosts ?? "~/.ssh/known_hosts",
        file: true,
        reset: true,
        help: "主机密钥需要预先核验并登记；不会自动接受未知密钥。",
      }),
      field("主机别名", [...path, "host_key_alias"], {
        fallback: effective.host_key_alias ?? "",
        reset: true,
        nullable: true,
        help: "清除会写入 null；恢复默认会重新继承。",
      }),
    ),
  );
  return e;
}
function machineSection(title, symbol, content) {
  const section = node("section", "machine-connection-section");
  const label = node("h2", "machine-connection-title");
  label.append(icon(symbol), node("span", "", title));
  section.append(label, content);
  return section;
}
function machineTrustCheck(ssh, effective) {
  const box = node("div", "machine-trust-check");
  const path = [...ssh, "verify_host_key"];
  box.dataset.fieldPath = JSON.stringify(path);
  const check = toggle(
    "忽略主机密钥检查",
    effective.verify_host_key === false,
    (ignore) => change(path, !ignore, true),
  );
  check.querySelector("input").id = "trust-" + ssh.join("-");
  box.append(check);
  return box;
}
function machineHostKeys(ssh, effective) {
  const knownHosts = field("主机密钥文件", [...ssh, "known_hosts"], {
    fallback: effective.known_hosts ?? "~/.ssh/known_hosts",
    file: true,
    reset: true,
    leadingIcon: "file",
    width: "machine-known-hosts",
  });
  const alias = field("主机别名", [...ssh, "host_key_alias"], {
    fallback: effective.host_key_alias ?? "",
    placeholder: "可选",
    reset: true,
    leadingIcon: "tag",
    width: "machine-host-alias",
  });
  const info = node("span", "machine-alias-info");
  info.title = "可选，用于区分同一地址的多个系统";
  info.setAttribute("aria-hidden", "true");
  info.append(icon("info"));
  alias.querySelector("label").append(info);
  const trust = node("fieldset", "machine-host-keys");
  trust.disabled = effective.verify_host_key === false;
  if (trust.disabled) {
    // Keep caret browsing from placing a caret in the disabled fields.
    trust.addEventListener("pointerdown", (event) => event.preventDefault());
  }
  trust.append(knownHosts, alias);
  return trust;
}
function machineEditor(machine, index) {
  const panel = node("div", "panel machine-connection");
  const path = ["machines", index],
    ssh = [...path, "ssh"],
    effective = mergedSSH(machine);
  const connection = connectionFields(ssh, effective, true);
  connection.classList.add("machine-connection-fields");
  connection.append(connectionTestPanel(machine));
  const authentication = node("div", "machine-authentication");
  authentication.append(
    authEditor(ssh, effective, true),
    machineTrustCheck(ssh, effective),
  );
  panel.append(
    machineSection("连接信息", "chain", connection),
    machineSection("身份认证", "shield", authentication),
    machineSection("主机密钥校验", "key", machineHostKeys(ssh, effective)),
    machineSection("代理设置", "network", proxyEditor(ssh)),
    machineSection(
      "远端环境",
      "folder",
      field("远端工作目录", [...path, "remote_dir"], {
        fallback: ".local/state/autobench",
        reset: true,
        leadingIcon: "folder",
        width: "machine-remote-directory",
      }),
    ),
  );
  return panel;
}
function addMachine() {
  if (state.step !== 0) return;
  const items = machines();
  const machine = newMachine(items);
  change(["machines"], [...items, machine]);
  state.machine = items.length;
  state.system = null;
  emit(true);
}
function focusObject(kind, index) {
  const picker = $("config-body").querySelector(`.${kind}-picker`);
  (
    picker?.querySelectorAll(".chip-button")[index] ||
    picker?.querySelector(".text-button")
  )?.focus();
}
function moveMachine(machine, target) {
  if (state.step !== 0) return;
  const list = machines();
  const index = list.indexOf(machine),
    selected = list[state.machine];
  if (index < 0 || target < 0 || target >= list.length || index === target)
    return;
  list.splice(index, 1);
  list.splice(target, 0, machine);
  state.machine = list.indexOf(selected);
  dirty(true);
  focusObject("machine", target);
}
function removeMachine(machine) {
  if (state.step !== 0) return;
  const list = machines();
  const index = list.indexOf(machine),
    selected = list[state.machine];
  if (index < 0) return;
  list.splice(index, 1);
  if (selected === machine) {
    state.machine = Math.max(0, index - 1);
    state.system = null;
  } else state.machine = list.indexOf(selected);
  dirty(true);
  focusObject("machine", state.machine);
}
function addBenchmark() {
  if (state.step !== 2) return;
  const list = benchmarks();
  change(["benchmarks"], [...list, newBenchmark(list)]);
  state.benchmark = list.length;
  emit(true);
}
function moveBenchmark(benchmark, target) {
  if (state.step !== 2) return;
  const list = benchmarks();
  const index = list.indexOf(benchmark),
    selected = list[state.benchmark];
  if (index < 0 || target < 0 || target >= list.length || index === target)
    return;
  list.splice(index, 1);
  list.splice(target, 0, benchmark);
  state.benchmark = list.indexOf(selected);
  dirty(true);
  focusObject("benchmark", target);
}
function removeBenchmark(benchmark) {
  if (state.step !== 2) return;
  const list = benchmarks();
  const index = list.indexOf(benchmark),
    selected = list[state.benchmark];
  if (index < 0) return;
  list.splice(index, 1);
  state.benchmark =
    selected === benchmark ? Math.max(0, index - 1) : list.indexOf(selected);
  dirty(true);
  focusObject("benchmark", state.benchmark);
}
function addSystem(machine, index) {
  const list = asList(machine.systems),
    system = newSystem(list);
  change(["machines", index, "systems"], [...list, system]);
  openSystem(index, list.length);
}
function editObjectId(label, items, item, path, trigger) {
  const dialog = $("id-dialog"),
    form = $("id-form"),
    input = $("id-value");
  $("id-title").textContent = `修改${label}标识`;
  $("id-label").textContent = `${label}标识`;
  input.value = item.id ?? "";
  input.setCustomValidity("");
  input.oninput = () => input.setCustomValidity("");
  $("id-cancel").onclick = () => dialog.close();
  dialog.addEventListener(
    "close",
    () => {
      if (!dialog.open) form.onsubmit = null;
    },
    { once: true },
  );
  form.onsubmit = (event) => {
    event.preventDefault();
    const id = input.value;
    if (id === item.id || at(state.document, path) !== item) {
      dialog.close();
      return;
    }
    if (items.some((other) => other !== item && other.id === id)) {
      input.setCustomValidity(`此${label}标识已存在。`);
      input.reportValidity();
      return;
    }
    dialog.close();
    change([...path, "id"], id, true);
    $(trigger.id)?.focus({ preventScroll: true });
  };
  dialog.showModal();
  input.select();
}
function objectActions({
  kind,
  label,
  name,
  items,
  item,
  path,
  onRemove,
  removeTitle = `删除${label} ${name}`,
}) {
  const remove = button("", onRemove, `object-tab-action ${kind}-remove`);
  remove.setAttribute("aria-label", `删除${label} ${name}`);
  remove.title = removeTitle;
  remove.append(icon("error"));
  const edit = button("", null, `object-tab-action ${kind}-edit`);
  edit.id = "edit-id-" + path.join("-");
  edit.setAttribute("aria-label", `修改${label}标识 ${name}`);
  edit.setAttribute("aria-haspopup", "dialog");
  edit.title = `修改${label}标识`;
  edit.append(icon("edit"));
  edit.addEventListener("click", () =>
    editObjectId(label, items, item, path, edit),
  );
  return [edit, remove];
}
function systemSection(title, symbol, content) {
  const section = node("section", "system-editor-section");
  const label = node("h2", "system-section-title");
  label.append(icon(symbol), node("span", "", title));
  section.append(label, content);
  return section;
}
function systemEditor(machine, mi, system, si) {
  const panel = node("section", "panel system-card system-editor");
  const path = ["machines", mi, "systems", si],
    ssh = [...path, "ssh"];
  const effective = mergedSSH(machine, system),
    raw = system.ssh || {};
  const customConnection = overrides(raw, connectionKeys),
    customAuth = overrides(raw, authKeys);
  const basic = node("div", "system-basics");
  const fields = node("div", "system-basic-fields");
  const feedback = node("p", "hint boot-entry-feedback");
  feedback.id = `boot-entry-feedback-${mi}-${si}`;
  feedback.tabIndex = 0;
  feedback.setAttribute("role", "status");
  const identifier = field("系统标识", [...path, "id"], {
    required: true,
    help: "使用字母、数字、下划线或连字符，例如 ubuntu。",
    leadingIcon: "database",
  });
  fields.append(
    identifier,
    bootEntryField(
      machine, system, [...path, "boot_entry"], identifier.querySelector(".input-controls"), feedback,
    ),
    grubEntryField(machine, system, [...path, "grub_entry"], feedback),
    feedback,
  );
  const summary = node("div", "inherit-summary");
  const inherited = mergedSSH(machine);
  summary.append(
    icon("info"),
    node(
      "span",
      "",
      `默认沿用 ${machine.id || "机器"} 的连接：${inherited.username || "用户名未填"}@${inherited.host || "地址未填"}:${inherited.port}`,
    ),
  );
  basic.append(fields, summary);

  const options = node("div", "system-options");
  const toggles = node("div", "system-option-toggles");
  toggles.append(
    toggle("单独设置此系统的连接地址或用户名", customConnection, (enabled) =>
      enabled
        ? change([...ssh, "host"], effective.host || "", true)
        : mutateGroup(ssh, connectionKeys),
    ),
    toggle("单独设置此系统的认证方式", customAuth, (enabled) => {
      if (!enabled) {
        mutateGroup(ssh, authKeys);
        return;
      }
      const object = copy(raw);
      for (const key of authKeys) put(object, key, copy(effective[key]));
      change(ssh, object, true);
    }),
  );
  options.append(toggles);
  if (customConnection)
    options.append(
      connectionFields(ssh, effective),
      hint("未改动的字段继续沿用机器设置。"),
    );
  if (customAuth) options.append(authEditor(ssh, effective));
  options.append(
    advanced(
      "系统高级设置",
      [...trustKeys.map((key) => [...ssh, key]), [...ssh, "proxy"]],
      (content) => {
        content.append(
          proxyEditor(ssh, true),
          systemTrustFields(ssh, effective),
        );
      },
      "system-advanced-" + mi + "-" + si,
    ),
    field("启动后初始化命令", [...path, "init_command"], {
      rows: 4,
      width: "init-command",
      placeholder: "可选，支持多行 Bash 命令",
      help: "每次运行在首次编译前以 SSH 用户执行一次。失败后停止该机器的测试。请勿填写凭据。",
    }),
  );

  const env = system.env || {};
  const environment = envEditor([...path, "env"], { showTitle: false });
  if (Object.keys(env).length) {
    environment.append(hint("合并结果预览（测试级变量优先）"));
    for (const b of benchmarks())
      environment.append(
        node(
          "pre",
          "code-block",
          `${b.id}\n` + JSON.stringify({ ...env, ...b.env }, null, 2),
        ),
      );
  }
  panel.append(
    systemSection("基本信息", "layers", basic),
    systemSection("配置选项", "settings", options),
    systemSection("环境变量", "layers", environment),
  );
  return panel;
}
function systemsBoard(machine, index) {
  const board = node("section", "panel system-card systems-board");
  const header = node("header", "systems-board-heading");
  const title = node("h2", "system-section-title");
  title.append(icon("layers"), node("span", "", "参与测试的系统"));
  header.append(
    title,
    button(
      "手动添加系统",
      () => addSystem(machine, index),
      "button secondary system-action system-add",
      "plus",
    ),
  );
  board.append(header);
  const systems = asList(machine.systems);
  if (!systems.length)
    board.append(
      empty("尚未添加系统", "请手动添加系统并填写对应的 UEFI 启动项。"),
    );
  systems.forEach((system, si) => {
    const r = node("div", "system-item");
    const name = system.id || `系统 ${si + 1}`;
    const openEditor = () => openSystem(index, si);
    const validEntry = /^[a-f\d]{4}$/i.test(system.boot_entry || "");
    const entryLabel = validEntry
      ? "Boot" + system.boot_entry
      : system.boot_entry
        ? "启动项无效：" + system.boot_entry
        : "待填写启动项";
    const status = node(
      "span",
      validEntry ? "system-boot-tag mono" : "system-boot-tag",
    );
    status.dataset.valid = String(validEntry);
    if (!validEntry) status.append(icon("warning"));
    const bootTarget = system.grub_entry ? `${entryLabel} / GRUB ${system.grub_entry}` : entryLabel;
    status.title = bootTarget;
    status.append(node("span", "", bootTarget));
    const identity = node("div", "system-identity");
    identity.append(
      node("span", "system-order mono", String(si + 1).padStart(2, "0")),
      button(name, openEditor, "object-title"),
    );
    const edit = button(
      "",
      openEditor,
      "icon-button system-row-action system-edit",
    );
    edit.setAttribute("aria-label", `编辑系统配置 ${name}`);
    edit.title = "编辑系统配置";
    edit.append(icon("edit"));
    const remove = button(
      "",
      () => {
        systems.splice(si, 1);
        state.system = null;
        dirty(true);
        const updatedBoard = $("config-body").querySelector(".systems-board");
        (
          updatedBoard.querySelectorAll(".object-title")[Math.max(0, si - 1)] ||
          updatedBoard.querySelector(".system-add")
        )?.focus();
      },
      "icon-button system-row-action system-remove",
    );
    remove.setAttribute("aria-label", `删除系统 ${name}`);
    remove.title = `删除系统 ${name}`;
    remove.append(icon("trash"));
    const up = button(
      "",
      () => {
        [systems[si - 1], systems[si]] = [systems[si], systems[si - 1]];
        state.system = null;
        dirty(true);
      },
      "icon-button system-row-action",
    );
    up.disabled = si === 0;
    up.setAttribute("aria-label", `上移系统 ${name}`);
    up.append(icon("arrowUp"));
    const down = button(
      "",
      () => {
        [systems[si + 1], systems[si]] = [systems[si], systems[si + 1]];
        state.system = null;
        dirty(true);
      },
      "icon-button system-row-action",
    );
    down.disabled = si === systems.length - 1;
    down.setAttribute("aria-label", `下移系统 ${name}`);
    down.append(icon("arrowDown"));
    const path = ["machines", index, "systems", si, "enabled"];
    const participation = toggle("参与测试", systemEnabled(system), (enabled) => {
      if (enabled)
        state.errors = state.errors.filter((error) => error.code !== "no_enabled_system");
      change(path, enabled);
    });
    participation.classList.add("ui-switch", "system-participation");
    participation.dataset.fieldPath = JSON.stringify(path);
    const input = participation.querySelector("input");
    input.setAttribute("role", "switch");
    input.setAttribute("aria-label", `${name} 参与测试`);
    const actions = node("div", "system-row-actions");
    actions.append(edit, remove, up, down);
    const controls = node("div", "system-controls");
    controls.append(participation, actions);
    r.append(identity, status, controls);
    board.append(r);
  });
  return board;
}
function benchmarkEditor(b, index) {
  const panel = node("section", "panel benchmark-panel");
  const path = ["benchmarks", index];
  panel.append(heading("UnixBench 测试", null, null, "chart"));
  panel.append(
    row(
      field("服务器源码包", [...path, "source_archive"], {
        file: true,
        required: true,
        labelIcon: "layers",
        placeholder: "tar / tar.gz 文件路径",
        help: "相对路径以 YAML 所在目录为准。",
        width: "grow",
      }),
    ),
  );
  const rounds = node("div", "benchmark-rounds");
  const warmup = node("div", "field warmup-field");
  warmup.dataset.fieldPath = JSON.stringify([...path, "warmup"]);
  const control = node("label", "warmup-setting ui-switch");
  const title = node("label", "field-label", "预热");
  title.classList.add("icon-heading");
  title.prepend(icon("flame"));
  const input = node("input");
  input.type = "checkbox";
  input.checked = b.warmup ?? true;
  input.addEventListener("change", () => {
    change([...path, "warmup"], input.checked);
    warmup.classList.remove("invalid");
    input.removeAttribute("aria-invalid");
    warmup.querySelector(".field-error")?.remove();
  });
  input.id = `input-benchmarks-${index}-warmup`;
  title.id = input.id + "-label";
  title.htmlFor = input.id;
  input.setAttribute("aria-labelledby", title.id);
  const description = hint("先完整运行 1 轮，预热结果不保存。");
  description.id = input.id + "-help";
  input.setAttribute("aria-describedby", description.id);
  control.append(input);
  warmup.append(title, control, description);
  const errors = state.errors.filter(
    (error) => JSON.stringify(error.path) === warmup.dataset.fieldPath,
  );
  if (errors.length) {
    warmup.classList.add("invalid");
    input.setAttribute("aria-invalid", "true");
    warmup.append(
      node("p", "field-error", errors.map(friendlyError).join("；")),
    );
  }
  rounds.append(
    field("正式轮数", [...path, "repetitions"], {
      fallback: 1,
      type: "number",
      help: "仅保存正式结果。",
      labelIcon: "settings",
    }),
    warmup,
    node("p", "hint rounds-note", "预热与每轮正式测试前，均等待系统稳定。"),
  );
  panel.append(rounds);
  panel.append(unixbenchTestsEditor([...path, "tests"]));
  panel.append(
    advanced(
      "高级测试设置",
      [
        "id",
        "type",
        "source_subdir",
        "source_sha256",
        "make_args",
        "args",
        "env",
        "build_timeout",
        "timeout",
      ].map((key) => [...path, key]),
      (content) => {
        content.append(
          row(
            field("测试标识", [...path, "id"], { labelIcon: "tag" }),
            field("测试类型", [...path, "type"], {
              fallback: "unixbench",
              help: "当前支持 unixbench。",
              labelIcon: "layers",
            }),
          ),
          row(
            field("源码子目录", [...path, "source_subdir"], {
              reset: true,
              nullable: true,
              help: "默认自动识别唯一的 UnixBench 目录。",
              labelIcon: "folder",
            }),
            field("源码 SHA256", [...path, "source_sha256"], {
              reset: true,
              nullable: true,
            }),
          ),
          row(
            field("编译超时（秒）", [...path, "build_timeout"], {
              fallback: 1800,
              type: "number",
              reset: true,
              labelIcon: "timer",
            }),
            field("运行超时（秒）", [...path, "timeout"], {
              fallback: 21600,
              type: "number",
              reset: true,
              labelIcon: "play",
            }),
          ),
          listEditor("编译参数", [...path, "make_args"]),
          listEditor("运行参数", [...path, "args"]),
          envEditor([...path, "env"]),
        );
      },
      "benchmark-advanced-" + index,
    ),
  );
  return panel;
}
function policyEditor() {
  const panel = node("section", "panel policy-panel");
  panel.append(heading("运行设置", null, null, "layers"));
  panel.append(
    field("测试计划名称", ["policy", "plan_name"], {
      emptyValue: null,
      help: "选填。名称会显示在运行记录中。",
      labelIcon: "tag",
    }),
    row(
      field("结果输出目录", ["policy", "output_dir"], {
        fallback: "results",
        file: "directory",
        help: "用于保存测试结果、日志和中间文件。",
        labelIcon: "folder",
      }),
      field("并行机器数", ["policy", "parallel_machines"], {
        fallback: 4,
        type: "number",
        width: "short-field",
        labelIcon: "layers",
      }),
    ),
  );
  panel.append(
    advanced(
      "高级调度设置",
      [
        "state_dir",
        "poll_interval",
        "settle_seconds",
        "reconnect_timeout",
        "boot_timeout",
        "connect_timeout",
      ].map((key) => ["policy", key]),
      (content) => {
        content.append(
          field("状态目录", ["policy", "state_dir"], {
            fallback: policyDefaults.state_dir,
            file: "directory",
            reset: true,
            help: "恢复运行时须使用创建该运行时的状态目录。",
            labelIcon: "folder",
          }),
        );
        for (const settings of [
          [
            ["poll_interval", "轮询间隔", "timer", "检测任务和机器状态的间隔。"],
            ["settle_seconds", "系统稳定等待", "hourglass", "预热及每轮正式测试前等待系统稳定的时间。"],
          ],
          [
            ["reconnect_timeout", "重连超时", "timer", "断开连接后尝试重连的最长时间。"],
            ["boot_timeout", "启动超时", "power", "等待机器完成启动的最长时间。"],
          ],
          [["connect_timeout", "SSH 连接超时", "code", "建立单次 SSH 连接的最长等待时间。"]],
        ]) {
          const fields = settings.map(([key, label, labelIcon, help]) =>
            field(label + "（秒）", ["policy", key], {
              fallback: policyDefaults[key],
              type: "number",
              reset: true,
              labelIcon,
              help,
            }),
          );
          content.append(row(...fields));
        }
        content.append(
          field("配置版本", ["version"], {
            fallback: 1,
            type: "number",
            help: "当前支持版本 1。",
            labelIcon: "settings",
          }),
        );
      },
      "policy-advanced",
    ),
  );
  return panel;
}
export function review() {
  const panel = node("section", "panel review-panel");
  const { machines, benchmarks, totals: n } = testPlan(state.document);
  panel.append(
    heading(
      "检查测试计划",
      "检查配置时不会连接或重启机器。开始测试后，调度器会按计划切换系统。",
      null,
      "calendar",
    ),
  );
  const stats = node("div", "stat-grid");
  for (const [label, count, symbol] of [
    ["机器", n.machines, "monitor"],
    ["系统", n.systems, "layers"],
    ["测试", n.benchmarks, "flask"],
    ["任务", n.jobs, "clipboard"],
  ]) {
    const item = node("div", "stat");
    const figures = node("div", "stat-value");
    figures.append(node("strong", "", count), node("span", "", label));
    item.append(icon(symbol), figures);
    stats.append(item);
  }
  panel.append(stats);
  const rows = [];
  for (const m of machines)
    for (const s of m.systems)
      for (const b of benchmarks) {
        const scope = node("span", "review-scope");
        scope.append(
          node("span", "mono", m.id),
          node("span", "secondary", s.id),
        );
        if (s.boot_entry)
          scope.append(node("span", "secondary review-boot-target",
            `Boot${s.boot_entry}${s.grub_entry ? ` / GRUB ${s.grub_entry}` : ""}`));
        if (typeof s.init_command === "string" && s.init_command.trim())
          scope.append(node("span", "secondary", "已配置启动后初始化命令"));
        rows.push([
          scope,
          b.id,
          `${b.repetitions ?? 1} 轮`,
          (b.warmup ?? true) ? "1 轮预热" : "关闭",
        ]);
      }
  const wrap = node("div", "table-scroll");
  const plan = table(["机器 / 系统", "测试", "正式轮数", "预热"], rows);
  plan.classList.add("review-plan-table");
  [...plan.tHead.rows[0].cells].forEach((cell, index) => {
    cell.prepend(icon(["layers", "flask", "layers", "flame"][index]));
  });
  wrap.append(plan);
  panel.append(
    rows.length ? wrap : hint("配置机器、系统和测试后，此处会列出测试任务。"),
  );
  const resultPath = node("div", "review-paths");
  const outputDir = state.document.policy?.output_dir ?? "results";
  resultPath.append(
    icon("folder"),
    node("strong", "", "结果输出目录"),
    node("span", "", typeof outputDir === "string" ? fileStart(outputDir) : "—"),
  );
  panel.append(resultPath);
  return panel;
}
function objectTabs({
  kind,
  symbol,
  label,
  collection,
  items,
  selected,
  editable,
  onSelect,
  onMove,
  onRemove,
  onAdd,
  removeTitle = (name) => `删除${label} ${name}`,
}) {
  const e = node("div", `object-tabs ${kind}-picker`);
  let draggedItem = null;
  const clearDropTargets = () => {
    e.querySelectorAll(".drop-target").forEach((tab) =>
      tab.classList.remove("drop-target"),
    );
  };
  items.forEach((item, index) => {
    const tab = node("div", `object-tab ${kind}-tab`);
    const name = item.id || `${label} ${index + 1}`;
    const b = button(
      name,
      () => {
        onSelect(index);
        emit(true);
      },
      "chip-button",
    );
    b.classList.toggle("active", index === selected);
    b.setAttribute("aria-pressed", String(index === selected));
    b.prepend(icon(symbol));
    if (!editable) b.append(icon("lock", "icon object-tab-lock"));
    tab.append(b);
    if (editable) {
      b.draggable = true;
      b.title = "拖动调整顺序；Alt + ← / → 前后移动";
      b.setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight");
      b.addEventListener("keydown", (event) => {
        if (!event.altKey || !["ArrowLeft", "ArrowRight"].includes(event.key))
          return;
        event.preventDefault();
        onMove(
          item,
          items.indexOf(item) + (event.key === "ArrowLeft" ? -1 : 1),
        );
      });
      b.addEventListener("dragstart", (event) => {
        draggedItem = item;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", name);
        tab.classList.add("dragging");
      });
      b.addEventListener("dragend", () => {
        draggedItem = null;
        tab.classList.remove("dragging");
        clearDropTargets();
      });
      tab.addEventListener("dragover", (event) => {
        if (!draggedItem || draggedItem === item) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        clearDropTargets();
        tab.classList.add("drop-target");
      });
      tab.addEventListener("dragleave", (event) => {
        if (!tab.contains(event.relatedTarget))
          tab.classList.remove("drop-target");
      });
      tab.addEventListener("drop", (event) => {
        if (!draggedItem) return;
        event.preventDefault();
        const source = draggedItem;
        draggedItem = null;
        clearDropTargets();
        onMove(source, items.indexOf(item));
      });
      tab.append(
        ...objectActions({
          kind,
          label,
          name,
          items,
          item,
          path: [collection, index],
          onRemove: () => onRemove(item),
          removeTitle: removeTitle(name),
        }),
      );
    }
    e.append(tab);
  });
  if (editable) {
    const add = button(`添加${label}`, onAdd, "text-button");
    add.prepend(icon("plus"));
    e.append(add);
    if (items.length > 1) {
      const item = items[selected];
      const name = item.id || `${label} ${selected + 1}`;
      const order = node("div", "object-order-actions");
      order.setAttribute("role", "group");
      order.setAttribute("aria-label", `调整${label}顺序`);
      for (const [offset, text, symbol] of [
        [-1, "上移", "arrowUp"],
        [1, "下移", "arrowDown"],
      ]) {
        const target = selected + offset;
        const move = button("", () => onMove(item, target), "icon-button");
        move.append(icon(symbol));
        move.setAttribute("aria-label", `${text}${label} ${name}`);
        move.title = `${text}${label} ${name}`;
        move.disabled = target < 0 || target >= items.length;
        order.append(move);
      }
      e.append(order);
    }
  }
  return e;
}
function machineTabs() {
  return objectTabs({
    kind: "machine",
    symbol: "database",
    label: "机器",
    collection: "machines",
    items: machines(),
    selected: state.machine,
    editable: state.step === 0,
    onSelect: (index) => {
      state.machine = index;
      state.system = null;
    },
    onMove: moveMachine,
    onRemove: removeMachine,
    onAdd: addMachine,
    removeTitle: (name) => `删除机器 ${name} 及其系统配置`,
  });
}
function benchmarkTabs() {
  return objectTabs({
    kind: "benchmark",
    symbol: "chart",
    label: "测试",
    collection: "benchmarks",
    items: benchmarks(),
    selected: state.benchmark,
    editable: state.step === 2,
    onSelect: (index) => {
      state.benchmark = index;
    },
    onMove: moveBenchmark,
    onRemove: removeBenchmark,
    onAdd: addBenchmark,
  });
}
export function renderConfig() {
  const body = $("config-body");
  const container = $("config-step-content");
  body.querySelector(":scope > .object-tabs")?.remove();
  container.replaceChildren();
  const sourceMode = state.mode === "yaml";
  if (sourceMode || state.step !== 1 || state.system === null) systemListOrigin = undefined;
  body.classList.toggle("system-step", !sourceMode && state.step === 1);
  const actions = $(sourceMode ? "source-actions" : "wizard-actions");
  const primary = $("primary-action");
  if (primary.parentElement !== actions) actions.append(primary);
  const picker = $("step-picker");
  const stepName = configSteps[state.step];
  const progress = `${state.step + 1}/${configSteps.length}`;
  $("wizard-steps").hidden = sourceMode;
  picker.hidden = sourceMode;
  picker.setAttribute("aria-label", `配置步骤 ${progress} · ${stepName}`);
  $("step-picker-label").textContent = stepName;
  $("step-picker-count").textContent = progress;
  if (sourceMode) setStepPicker(false);
  const options = $("wizard-options");
  if (!options.firstElementChild) {
    options.append(
      ...configSteps.map((text, index) => {
        const option = button("", () => goToStep(index), "wizard-step");
        option.id = `wizard-step-${index}`;
        option.append(node("span", "step-number", index + 1), node("span", "", text));
        return option;
      }),
    );
  }
  for (const [index, option] of [...options.children].entries()) {
    if (index === state.step) option.setAttribute("aria-current", "step");
    else option.removeAttribute("aria-current");
  }
  $("yaml-panel").hidden = !sourceMode;
  body.hidden = sourceMode;
  if (sourceMode) return;
  if (
    !state.document ||
    typeof state.document !== "object" ||
    Array.isArray(state.document)
  ) {
    container.append(empty("配置结构无法显示", "请在 YAML 中修正顶层结构。"));
    return;
  }
  const isObject = (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const malformed =
    ["machines", "benchmarks"].some(
      (key) =>
        own(state.document, key) &&
        (!Array.isArray(state.document[key]) ||
          state.document[key].some((item) => !isObject(item))),
    ) ||
    machines().some(
      (m) =>
        own(m, "systems") &&
        (!Array.isArray(m.systems) || m.systems.some((s) => !isObject(s))),
    );
  if (malformed) {
    container.append(
      empty(
        "配置结构需要修正",
        "机器、系统和测试应为对象列表；原始内容已完整保留，请切换 YAML 修正。",
      ),
    );
    return;
  }
  state.machine = Math.max(0, Math.min(state.machine, machines().length - 1));
  state.benchmark = Math.max(
    0,
    Math.min(state.benchmark, benchmarks().length - 1),
  );
  const m = machines()[state.machine];
  if (state.step === 0 || state.step === 1) body.prepend(machineTabs());
  if (state.step === 0)
    container.append(
      m
        ? machineEditor(m, state.machine)
        : empty(
            "添加第一台机器",
            "填写连接信息后可测试连接及运行环境。",
          ),
    );
  if (state.step === 1) {
    const content = node("div", "system-content");
    if (m) {
      if (state.system !== null && asList(m.systems)[state.system]) {
        const editor = systemEditor(
          m, state.machine, m.systems[state.system], state.system,
        );
        const frame = node("div", "panel system-editor-frame");
        frame.append(
          button(
            "返回系统列表",
            closeSystem,
            "text-button system-back",
            "arrowLeft",
          ),
          editor,
        );
        content.append(frame);
      } else {
        content.append(systemsBoard(m, state.machine));
      }
    } else content.append(empty("请先添加机器", "返回上一步填写连接信息。"));
    container.append(content);
  }
  if (state.step === 2) {
    body.prepend(benchmarkTabs());
    const b = benchmarks()[state.benchmark];
    if (b) container.append(benchmarkEditor(b, state.benchmark));
    else
      container.append(empty("尚未添加测试", "点击添加测试来配置 UnixBench。"));
  }
  if (state.step === 3) container.append(policyEditor());
  if (state.step === reviewStep) container.append(review());
}

export function setStepPicker(open, restoreFocus = false) {
  const picker = $("step-picker");
  if (picker.getAttribute("aria-expanded") === String(open)) return;
  picker.setAttribute("aria-expanded", String(open));
  if (open) $("wizard-steps").querySelector("[aria-current=step]")?.focus();
  if (restoreFocus) picker.focus({ preventScroll: true });
}

export function stepGate() {
  for (let index = 0; index < reviewStep; index++) {
    const problems = stepProblems(index);
    if (problems.length) return { index, problems };
  }
  return { index: reviewStep, problems: [] };
}

function objectId(item) {
  return typeof item?.id === "string" ? item.id : undefined;
}

export function rememberConfigView() {
  const machine = machines()[state.machine];
  const view = JSON.stringify({
    path: state.path,
    step: state.step,
    mode: state.mode,
    machine: objectId(machine),
    system: objectId(asList(machine?.systems)[state.system]),
    benchmark: objectId(benchmarks()[state.benchmark]),
  });
  if (sessionStorage.getItem(configViewKey) !== view)
    sessionStorage.setItem(configViewKey, view);
}

function objectIndex(items, id) {
  return typeof id === "string" ? items.findIndex((item) => item?.id === id) : -1;
}

export function restoreConfigView() {
  let view;
  try {
    view = JSON.parse(sessionStorage.getItem(configViewKey));
  } catch {
    return;
  }
  if (!state.path || view?.path !== state.path) return;
  if (Number.isInteger(view.step) && view.step >= 0 && view.step <= reviewStep)
    state.step = Math.min(view.step, stepGate().index);
  if (view.mode === "yaml") state.mode = "yaml";

  const machine = objectIndex(machines(), view.machine);
  const system = objectIndex(asList(machines()[machine]?.systems), view.system);
  state.machine = Math.max(0, machine);
  state.system = state.step === 1 && system >= 0 ? system : null;
  state.benchmark = Math.max(0, objectIndex(benchmarks(), view.benchmark));
}

export function canGoToStep(index, limit) {
  return index <= state.step || index <= (limit ?? stepGate().index);
}

export function goToStep(index, focusContent = false) {
  if (!canGoToStep(index)) return;
  if (index !== state.step || state.system !== null) {
    state.step = index;
    state.system = null;
    emit(true);
  }
  window.scrollTo(0, 0);
  setStepPicker(false, !focusContent);
  if (focusContent) {
    const title = $("config-body").querySelector("h2, h3");
    if (title) {
      title.tabIndex = -1;
      title.focus({ preventScroll: true });
    }
  }
}

export function nextStep() {
  const { index, problems } = stepGate();
  if (canGoToStep(state.step + 1, index)) {
    goToStep(state.step + 1, true);
    return;
  }
  if (index !== state.step) state.system = null;
  state.step = index;
  state.errors = problems;
  emit(true, { blockedNavigation: true });
  setStepPicker(false);
  window.scrollTo(0, 0);
  $("config-errors").querySelector("button")?.focus();
}

function stepProblems(step) {
  const problems = [];
  if (step === 0) {
    if (!machines().length)
      problems.push({ path: ["machines"], message: "请添加至少一台机器。" });
    machines().forEach((m, i) => {
      if (!m?.ssh?.host)
        problems.push({
          path: ["machines", i, "ssh", "host"],
          message: "请填写主机地址。",
        });
      if (!m?.ssh?.username)
        problems.push({
          path: ["machines", i, "ssh", "username"],
          message: "请填写登录用户名。",
        });
    });
  }
  if (step === 1) {
    let hasEnabledSystem = false;
    machines().forEach((m, i) => {
      if (!asList(m.systems).length)
        problems.push({
          path: ["machines", i, "systems"],
          message: `请为 ${m.id} 添加至少一个系统。`,
        });
      asList(m.systems).forEach((s, j) => {
        if (systemEnabled(s)) hasEnabledSystem = true;
        if (!/^[a-f\d]{4}$/i.test(s?.boot_entry || ""))
          problems.push({
            path: ["machines", i, "systems", j, "boot_entry"],
            message: "启动项应为四位十六进制字符串。",
          });
        if (s?.grub_entry != null && (
          typeof s.grub_entry !== "string" ||
          s.grub_entry.split(">").some((part) => !part.trim()) ||
          Array.from(s.grub_entry).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
        ))
          problems.push({
            path: ["machines", i, "systems", j, "grub_entry"],
            message: "请填写有效的 GRUB 菜单项，或清除该字段。",
          });
        if (s?.init_command !== undefined && (
          typeof s.init_command !== "string" || s.init_command.includes("\0") ||
          Array.from(s.init_command).length > 65536
        ))
          problems.push({
            path: ["machines", i, "systems", j, "init_command"],
            message: "初始化命令须为不超过 65536 个字符的文本，不能包含空字符。",
          });
      });
    });
    if (!problems.length && !hasEnabledSystem)
      problems.push({
        path: [],
        code: "no_enabled_system",
        message: "请至少启用一个系统参与测试。",
      });
  }
  if (step === 2) {
    if (!benchmarks().length)
      problems.push({ path: ["benchmarks"], message: "请添加至少一项测试。" });
    benchmarks().forEach((b, i) => {
      if (!b?.source_archive)
        problems.push({
          path: ["benchmarks", i, "source_archive"],
          message: "请选择服务器上的源码包。",
        });
    });
  }
  return problems;
}
const fieldNames = {
  machines: "机器",
  systems: "系统",
  enabled: "参与测试",
  benchmarks: "测试",
  policy: "运行设置",
  plan_name: "测试计划名称",
  ssh: "连接",
  host: "地址",
  username: "用户名",
  password: "密码",
  client_keys: "私钥",
  known_hosts: "主机校验",
  verify_host_key: "主机密钥检查",
  id: "标识",
  boot_entry: "UEFI 启动项",
  grub_entry: "GRUB 启动项",
  init_command: "启动后初始化命令",
  source_archive: "源码包",
  tests: "测试项",
  repetitions: "正式轮数",
  warmup: "预热",
};
export function errorLabel(error) {
  return error.path?.length
    ? error.path
        .map((part) =>
          typeof part === "number"
            ? String(part + 1)
            : fieldNames[part] || part,
        )
        .join(" / ")
    : "配置检查";
}
export async function focusError(error) {
  if (
    error.code === "extra_forbidden" ||
    (error.path?.length &&
      !["machines", "benchmarks", "policy", "version"].includes(error.path[0]))
  ) {
    await switchMode("yaml");
    $("yaml-editor").focus();
    return;
  }
  if (state.mode === "yaml") {
    const text = $("yaml-editor");
    text.focus();
    if (error.line) {
      const start =
        text.value
          .split("\n")
          .slice(0, error.line - 1)
          .join("\n").length + (error.line > 1 ? 1 : 0);
      text.setSelectionRange(start, start);
    }
    return;
  }
  const path = error.code === "no_enabled_system"
    ? ["machines", state.machine, "systems", 0, "enabled"]
    : error.path || [];
  if (path[0] === "machines") {
    state.step = path[2] === "systems" ? 1 : 0;
    state.machine = Number(path[1]) || 0;
    state.system =
      path[2] === "systems" && path[3] !== undefined && path[4] !== "enabled"
        ? Number(path[3]) || 0
        : null;
  } else if (path[0] === "benchmarks") {
    state.step = 2;
    state.benchmark = Number(path[1]) || 0;
  } else if (path[0] === "policy" || path[0] === "version") {
    state.step = 3;
  }
  emit(true);
  requestAnimationFrame(() => {
    const field = [...document.querySelectorAll("[data-field-path]")].find(
      (e) => e.dataset.fieldPath === JSON.stringify(path),
    );
    if (field) {
      for (let p = field.parentElement; p; p = p.parentElement)
        if (p.tagName === "DETAILS") p.open = true;
      field.scrollIntoView({ block: "center" });
      field.querySelector("input,textarea,select")?.focus({ preventScroll: true });
    } else if (
      path[0] === "machines" &&
      path.length === 3 &&
      path[2] === "id"
    ) {
      $(`edit-id-machines-${state.machine}`)?.focus();
    }
  });
}
export function updateConfig(limit) {
  configSteps.forEach((_, index) => {
    const control = $(`wizard-step-${index}`);
    control.disabled = !canGoToStep(index, limit);
    control.title = control.disabled ? `请先完成「${configSteps[limit]}」` : "";
  });
  updateConnectionTestPanels();
  updateBootEntryFields();
}
