import { state, api, waitOperation, change, emit } from "./state.js";
import { mergedSSH, connectionTestSignature } from "./model.js";
import {
  node,
  icon,
  button,
  inputField,
  statusIndicator,
  updateStatusIndicator,
} from "./ui.js";

const records = new WeakMap();
const targets = new WeakMap();
function bootEntrySelect() {
  const select = node("select");
  if (
    CSS.supports("appearance: base-select") &&
    CSS.supports("selector(select::picker(select))")
  ) {
    const trigger = node("button");
    trigger.type = "button";
    trigger.append(node("selectedcontent"));
    select.append(trigger);
  }
  return select;
}
function entryModeButton(record, key, label, id) {
  const manual = !!record[key];
  const name = manual ? `选择已识别的 ${label}` : `手动编辑 ${label}`;
  const edit = button("", () => {
    record[key] = !manual;
    if (key === "manual") record.automatic = undefined;
    emit(true);
    document.getElementById(id)?.focus({ preventScroll: true });
  }, "icon-button boot-entry-edit");
  edit.setAttribute("aria-label", name);
  edit.title = name;
  edit.append(icon(manual ? "arrowDown" : "edit"));
  return edit;
}
function detectedGrub(machine, system) {
  const menu = fresh(machine, system) ? records.get(system).grub : null;
  return menu?.boot_entry === String(system.boot_entry ?? "").toUpperCase() ? menu : null;
}
function applyDetectedGrub(machine, system) {
  const value = detectedGrub(machine, system)?.default_entry;
  const record = records.get(system);
  if (
    !value || state.mode !== "form" || system.grub_entry === value ||
    (system.grub_entry !== undefined && system.grub_entry !== record?.automatic)
  )
    return;
  const mi = state.document.machines?.indexOf(machine) ?? -1;
  const si = machine.systems.indexOf(system);
  if (mi < 0 || si < 0) return;
  record.automatic = value;
  change(["machines", mi, "systems", si, "grub_entry"], value);
}
function fresh(machine, system) {
  const record = records.get(system);
  if (!record || record.invalidated) return false;
  if (
    record.epoch !== state.epoch ||
    record.signature !==
      connectionTestSignature(
        machine,
        system,
        state.target,
        state.document.policy?.connect_timeout ?? 15,
      )
  )
    record.invalidated = true;
  return !record.invalidated;
}
async function identify(machine, system) {
  const previous = records.get(system);
  if (previous?.running && fresh(machine, system)) return;
  const record = {
    running: true,
    signature: connectionTestSignature(
      machine,
      system,
      state.target,
      state.document.policy?.connect_timeout ?? 15,
    ),
    epoch: state.epoch,
    entries: fresh(machine, system) ? previous?.entries : null,
    grub: fresh(machine, system) ? previous?.grub : null,
    automatic: previous?.automatic,
    manual: previous?.manual,
    manualUEFI: previous?.manualUEFI,
    error: null,
  };
  records.set(system, record);
  emit(true);
  try {
    const operation = await api("/api/systems/boot-entries", {
      ssh: mergedSSH(machine, system),
      config_path: state.target || null,
      connect_timeout: state.document.policy?.connect_timeout ?? 15,
    });
    const result = await waitOperation(operation);
    if (!result?.entries?.length)
      throw new Error(
        "未识别到 UEFI 启动项，请检查 efibootmgr 与非交互 sudo 权限。",
      );
    if (records.get(system) === record && fresh(machine, system)) {
      record.entries = result.entries;
      record.grub = result.grub ?? null;
      record.manual = false;
      record.manualUEFI = false;
      applyDetectedGrub(machine, system);
    }
  } catch (error) {
    if (records.get(system) === record && fresh(machine, system))
      record.error = error.message;
  } finally {
    record.running = false;
    if (records.get(system) === record) emit(true);
  }
}
export function bootEntryField(machine, system, path, actions, feedback) {
  const field = inputField("UEFI 启动项", path, {
    placeholder: "例如 0001",
    required: true,
    leadingIcon: "play",
  });
  field.classList.add("boot-entry-field");
  targets.set(field, { machine, system, path, actions, feedback });
  const controls = field.querySelector(".input-controls");
  controls.classList.add("boot-entry-controls", "boot-target-controls");
  const record = records.get(system);
  const detected = fresh(machine, system) && record.entries?.length;
  if (detected && !record.manualUEFI) {
    const input = controls.querySelector("input");
    const select = bootEntrySelect();
    select.id = input.id;
    for (const attr of ["aria-invalid", "aria-describedby", "aria-required"])
      if (input.hasAttribute(attr)) select.setAttribute(attr, input.getAttribute(attr));
    const value = String(system.boot_entry ?? "");
    const selected = record.entries.find(
      (entry) => entry.id === value.toUpperCase(),
    );
    if (!selected) {
      const option = new Option(
        value ? `Boot${value}（当前填写值）` : "请选择启动项",
        value,
      );
      option.disabled = true;
      select.add(option);
    }
    for (const entry of record.entries)
      select.add(
        new Option(
          `Boot${entry.id}${entry.label ? " · " + entry.label : ""}${entry.active ? "" : "（未激活）"}`,
          entry.id,
        ),
      );
    select.value = selected?.id || value;
    select.addEventListener("change", () => change(path, select.value, true));
    input.replaceWith(select);
  }
  if (detected) {
    const id = controls.querySelector("input, select").id;
    controls.append(entryModeButton(record, "manualUEFI", "UEFI 启动项", id));
  }
  const identifyButton = button(
    "自动识别",
    () => identify(machine, system),
    "button secondary boot-entry-identify system-action",
  );
  identifyButton.setAttribute("aria-label", "自动识别");
  identifyButton.prepend(statusIndicator("boot-entry-status"));
  actions.classList.add("boot-entry-actions");
  actions.querySelectorAll(".boot-entry-identify, .boot-entry-status").forEach(
    (item) => item.remove(),
  );
  actions.append(identifyButton);
  updateField(field);
  return field;
}
export function grubEntryField(machine, system, path, feedback) {
  const record = records.get(system);
  const menu = detectedGrub(machine, system);
  const value = system.grub_entry ?? "";
  const options = menu?.entries ?? [];
  const field = inputField("GRUB 启动项", path, {
    placeholder: "不指定",
    emptyValue: null,
  });
  field.classList.add("grub-entry-field");
  targets.set(field, { machine, system, path, menu, feedback });
  const controls = field.querySelector(".input-controls");
  controls.classList.add("boot-target-controls");
  const input = controls.querySelector("input");
  input.setAttribute("aria-describedby", [input.getAttribute("aria-describedby"), feedback.id]
    .filter(Boolean).join(" "));
  input.addEventListener("input", () => {
    if (record) record.automatic = undefined;
    input.setAttribute("aria-describedby", feedback.id);
  });
  if (!options.length) return field;
  if (!record.manual) {
    const select = bootEntrySelect();
    select.id = input.id;
    for (const attr of ["aria-invalid", "aria-describedby"])
      if (input.hasAttribute(attr)) select.setAttribute(attr, input.getAttribute(attr));
    select.add(new Option("不指定", ""));
    if (value && !options.some((entry) => entry.id === value))
      select.add(new Option(`${value}（手动填写）`, value));
    for (const entry of options) {
      const option = new Option(entry.label, entry.id);
      option.disabled = !entry.selectable;
      select.add(option);
    }
    select.value = value;
    select.addEventListener("change", () => {
      record.automatic = undefined;
      change(path, select.value || null, true);
    });
    input.replaceWith(select);
  }
  controls.append(entryModeButton(record, "manual", "GRUB 启动项", input.id));
  return field;
}
function updateField(field) {
  const { machine, system, actions, feedback } = targets.get(field);
  const record = records.get(system),
    valid = fresh(machine, system);
  const ssh = mergedSSH(machine, system);
  actions.querySelector(".boot-entry-identify").disabled =
    (!!record?.running && valid) || !ssh.host || !ssh.username;
  let phase = "idle",
    message = "";
  if (record && !valid) {
    phase = "stale";
    message = "连接信息或配置位置已改变，请重新识别。";
  } else if (record?.running) {
    phase = "running";
    message = "正在识别启动项";
  } else if (record?.error) {
    phase = "error";
    message = record.error;
  } else if (record?.entries?.length) {
    phase = "success";
    message = "启动项识别成功";
  }
  updateStatusIndicator(
    actions.querySelector(".boot-entry-status"),
    phase,
    message,
    phase === "idle" || phase === "stale" ? "scan" : undefined,
  );
  actions.querySelector(".status-message")?.classList.replace("status-message", "visually-hidden");
  const menu = valid ? record?.grub : null;
  const differentUEFI = menu?.boot_entry &&
    menu.boot_entry !== String(system.boot_entry ?? "").toUpperCase();
  const detail = phase === "error" || phase === "stale" ? message : differentUEFI
    ? `当前为 Boot${menu.boot_entry}；所选 UEFI 的内核将在进入目标系统后使用 grubby 校验。`
    : menu?.error || "";
  feedback.textContent = detail || (menu && !menu.default_entry
    ? "未能确认当前系统的默认项，请选择或手动填写。"
    : "可选。请选择或手动填写；留空时使用 UEFI 入口原有的启动行为。");
  feedback.classList.toggle(
    "boot-entry-feedback-error", phase === "error" || (!differentUEFI && !!menu?.error),
  );
}
export function updateBootEntryFields() {
  document.querySelectorAll(".boot-entry-field").forEach((field) => {
    const { machine, system, path, actions, feedback } = targets.get(field);
    if (!fresh(machine, system) && field.querySelector("select"))
      field.replaceWith(bootEntryField(machine, system, path, actions, feedback));
    else updateField(field);
  });
  document.querySelectorAll(".grub-entry-field").forEach((field) => {
    const { machine, system, path, menu, feedback } = targets.get(field);
    if (menu !== detectedGrub(machine, system))
      field.replaceWith(grubEntryField(machine, system, path, feedback));
  });
}
