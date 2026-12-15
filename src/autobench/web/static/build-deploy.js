import { api, savedBody } from './state.js';
import { $, button, icon, node, perform } from './ui.js';
import { initBuilders, renderBuilders } from './build-servers.js';
import { chooseFile } from './files.js';

const actions = {
  build: ['build-only', '仅构建'],
  deploy: ['deploy-only', '仅部署'],
  build_and_deploy: ['build-and-deploy', '构建并部署'],
};
const syncNames = { rsync: 'rsync', git: 'Git', scp: 'SCP' };
function updateSyncHelp() {
  const method = $('build-sync-method').value;
  const text =
    method === 'git'
      ? '仅同步本机当前 HEAD 的已提交文件。未提交的修改和未跟踪的 .config 不会上传。'
      : '同步本机工作树，包括 .config、未提交的修改和未跟踪文件。';
  message('build-sync-help', text + (method === 'scp' ? '文件较多时建议使用 rsync。' : ''));
}

const stageNames = {
  connecting: '连接构建服务器',
  syncing: '同步源码',
  reconnecting: '重新连接',
  building: '构建',
  transferring: '传输部署文件',
  checking: '核验目标系统',
  switching: '切换系统',
  deploying: '部署',
};
const phases = {
  connecting: '正在连接构建服务器',
  syncing: '正在同步源码',
  reconnecting: '正在重新连接构建服务器',
  checking: '正在核验目标系统',
  switching: '正在切换系统并等待重连',
  building: '正在构建',
  transferring: '正在传输部署文件',
  deploying: '正在执行部署命令',
};
let visible = false;
let generation = 0;
let pollTimer, settings, project, selectedName, operation, editingName, requestedAction;
let preview = 0;
let previewTimer;

function workDir(builder, key) {
  return `${builder.root.replace(/\/$/, '')}/${settings.project_key}/${key}/src`;
}

function updateLocation(event) {
  clearTimeout(previewTimer);
  const request = ++preview;
  const builder = settings.builders.find((b) => b.name === $('build-location').value);
  $('build-remote-options').hidden = !builder;
  $('build-remote-help').hidden = !builder;
  if (!builder) return;
  const name = $('build-name').value.trim();
  if (!name) return message('build-work-dir', '填写软件名称后可查看远程工作目录。');
  if (Object.hasOwn(settings.workspace_keys, name)) {
    return message(
      'build-work-dir',
      '远程工作目录 ' + workDir(builder, settings.workspace_keys[name]),
    );
  }
  message('build-work-dir', '正在获取远程工作目录…');
  previewTimer = setTimeout(
    async () => {
      try {
        const { key } = await api('/api/build-deploy/workspace-key', { name });
        if (request === preview) message('build-work-dir', '远程工作目录 ' + workDir(builder, key));
      } catch (error) {
        if (request === preview) message('build-work-dir', error.message);
      }
    },
    event?.type === 'input' ? 200 : 0,
  );
}

function message(id, text, tone) {
  const element = $(id);
  if (element.textContent !== text) element.textContent = text;
  element.hidden = !text;
  if (tone) element.classList.toggle('error', tone === 'error');
}

function selected() {
  return settings?.software.find((item) => item.name === selectedName);
}

function targetIndex(item) {
  return settings.targets.findIndex(
    (target) => target.machine === item?.machine && target.system === item?.system,
  );
}

function renderActions() {
  const item = selected();
  if (!item) return;
  const hasTarget = targetIndex(item) >= 0;
  const build = Boolean(item.build_command.trim());
  const deploy = Boolean(item.deploy_files?.length || item.deploy_command.trim());
  const busy = operation?.status === 'running';
  $('build-only').disabled = !build || busy;
  $('deploy-only').disabled = !hasTarget || !deploy || busy;
  $('build-and-deploy').disabled = !hasTarget || !build || !deploy || busy;
  const reason = busy
    ? '当前任务结束后可提交下一次任务。'
    : !hasTarget
      ? '仅构建无需目标。部署前请在软件配置中选择参与测试的系统。'
      : !build
        ? '填写构建命令后可执行构建。'
        : !deploy
          ? '添加传输项或填写部署命令后可执行部署。'
          : '';
  message('build-action-help', reason);
}

function renderSelection() {
  const item = selected();
  $('build-selected').hidden = !item;
  $('build-empty').hidden = Boolean(item);
  if (!item) return;
  const fields = [
    [
      '构建位置',
      item.builder ? `${item.builder} · ${syncNames[item.sync_method]}` : 'AutoBench 主机',
    ],
    ['目标机器 / 系统', item.machine ? `${item.machine} / ${item.system}` : '未选择'],
    ['源码目录', item.source_dir],
    ['自动重启切换', item.auto_switch ? '已启用' : '已关闭'],
  ];
  if (item.deploy_files?.length) {
    fields.push([
      '部署文件',
      `${item.deploy_files.length} 项${item.deploy_command.trim() ? '，传输后执行命令' : ''}`,
    ]);
  }
  $('build-summary').replaceChildren(
    ...fields.map(([label, value]) => {
      const entry = node('div');
      entry.append(node('dt', 'field-label', label), node('dd', '', value));
      return entry;
    }),
  );
  renderActions();
}

function renderSettings() {
  $('build-settings').hidden = !settings;
  if (!settings) return;
  renderBuilders(settings, project);
  if (!selected()) selectedName = settings.software[0]?.name;
  $('build-software').replaceChildren(
    ...settings.software.map((item) => new Option(item.name, item.name)),
  );
  $('build-software').value = selectedName ?? '';
  renderSelection();
}

function renderLogs(details, status) {
  const container = $('build-output');
  if (container.dataset.operation !== operation.id) {
    container.replaceChildren();
    container.dataset.operation = operation.id;
  }
  for (const [phase, text] of Object.entries(details.outputs)) {
    const title = { building: '构建输出', transferring: '文件传输日志', deploying: '部署输出' }[
      phase
    ];
    const url = `/api/build-deploy/log/${operation.id}/${phase}`;
    let group = $('build-log-' + phase);
    if (!group) {
      group = node('details', 'build-log');
      group.id = 'build-log-' + phase;
      const output = node('pre', 'code-block');
      output.tabIndex = 0;
      output.setAttribute('aria-label', title);
      const download = node('a', 'text-button', '下载完整日志');
      download.href = url + '?download=true';
      download.download = '';
      const history = node('button', 'text-button', '从头查看');
      history.type = 'button';
      history.addEventListener('click', () =>
        perform(history, async () => {
          const page = await api(url + '?offset=' + (group.dataset.offset || 0));
          group.dataset.offset = page.offset;
          output.textContent = page.text;
          output.scrollTop = 0;
          history.hidden = page.offset >= page.size;
          history.textContent = '下一页';
          tail.hidden = false;
        }),
      );
      const tail = node('button', 'text-button', '回到末尾');
      tail.type = 'button';
      tail.hidden = true;
      tail.addEventListener('click', () => {
        delete group.dataset.offset;
        tail.hidden = true;
        history.textContent = '从头查看';
        renderLogs(operation.details, operation.status);
        output.scrollTop = output.scrollHeight;
      });
      const links = node('div', 'actions');
      links.append(history, tail, download);
      group.append(node('summary', '', title), output, links);
      container.append(group);
    }
    const output = group.querySelector('pre');
    if (!group.dataset.offset) {
      const follow = output.scrollHeight - output.clientHeight - output.scrollTop < 4;
      const content = text || '无命令输出';
      if (!group.open || follow) {
        if (output.textContent !== content) output.textContent = content;
        if (follow) output.scrollTop = output.scrollHeight;
      }
      group.querySelector('button').hidden =
        details.log_sizes?.[phase] <= new TextEncoder().encode(text).length;
      group.querySelectorAll('button')[1].hidden = output.textContent === content;
    }
    if (status === 'failed' && phase === details.phase && !group.open) {
      group.open = true;
      if (!group.dataset.offset) output.scrollTop = output.scrollHeight;
    }
  }
}

function renderOperation() {
  $('build-result').hidden = !operation;
  if (!operation) return;
  const { details, status, error } = operation;
  const label =
    status === 'running'
      ? details.cancel_requested
        ? '正在取消'
        : phases[details.phase]
      : {
          completed: '已完成',
          failed: '失败',
          stopped: '跟踪已中断',
          cancelled: '已取消',
        }[status];
  $('build-cancel').hidden = status !== 'running';
  $('build-cancel').disabled = Boolean(details.cancel_requested);
  if (
    $('build-confirm').open &&
    requestedAction?.action === 'cancel' &&
    (status !== 'running' || details.cancel_requested)
  ) {
    $('build-confirm').close();
    $('build-operation-status').focus({ preventScroll: true });
  }
  const target =
    details.action === 'build'
      ? details.builder || 'AutoBench 主机'
      : `${details.machine} / ${details.system}`;
  message(
    'build-operation-status',
    `${details.name} · ${target} · ${actions[details.action][1]} · ${label}`,
  );
  const stage = stageNames[details.error_stage];
  message('build-operation-error', stage && error ? `${stage}阶段 · ${error}` : error || '');
  $('build-recover').hidden = !details.recoverable || status === 'running';
  const seconds = Math.max(0, (details.finished || Date.now() / 1000) - operation.created);
  const info = [`用时 ${seconds.toFixed(1)} 秒`];
  if (details.cancel_stage)
    info.push(`请求取消时的阶段：${stageNames[details.cancel_stage] || details.cancel_stage}`);
  if (details.log_incomplete) info.push('日志未完整取回，请在构建服务器查看原始输出。');
  if (details.builder) info.push(`构建服务器 ${details.builder}（${details.host}）`);
  if (details.sync_method) info.push(`源码同步方式 ${syncNames[details.sync_method]}`);
  if (details.git_commit) info.push(`Git 提交 ${details.git_commit}`);
  if (details.work_dir) info.push(`远程工作目录 ${details.work_dir}`);
  if (details.build_id) info.push(`构建 ID ${details.build_id}`);
  if (details.source) info.push(`本机源码目录 ${details.source}`);
  if (details.sync) {
    const { files, bytes, removed } = details.sync;
    info.push(`同步 ${files} 个文件（${bytes} 字节），移除 ${removed} 个路径`);
    if (details.phase === 'syncing' && details.transfer_size) {
      info.push(`已上传 ${details.transferred} / ${details.transfer_size} 字节`);
    }
  }
  if (details.transfer_index) {
    info.push(
      `传输项 ${details.transfer_index} / ${details.transfer_count} · ${details.transfer_source} → ${details.transfer_target}`,
    );
    if (details.phase === 'transferring')
      info.push(`本项已发送 ${details.transfer_bytes} 字节（压缩后）`);
  }
  for (const [phase, code] of Object.entries(details.exit_codes || {})) {
    info.push(`${phase === 'building' ? '构建' : '部署'}退出码 ${code}`);
  }
  message('build-operation-info', info.join('\n'));
  renderLogs(details, status);
  renderActions();
}

function poll(request, failures = 0) {
  clearTimeout(pollTimer);
  if (!visible || operation?.status !== 'running') return;
  pollTimer = setTimeout(
    async () => {
      try {
        const result = await api(`/api/operations/${operation.id}`);
        if (request !== generation) return;
        operation = result;
        if (failures) message('build-load-status', '');
        renderOperation();
        poll(request);
      } catch (error) {
        if (request !== generation) return;
        if (error.status === 404) return refresh();
        message('build-load-status', `任务状态可能已过期，正在重试：${error.message}`, 'error');
        poll(request, failures + 1);
      }
    },
    Math.min(30000, (document.hidden ? 3000 : 800) * 2 ** failures),
  );
}

async function refresh() {
  const request = ++generation;
  clearTimeout(pollTimer);
  settings = null;
  operation = null;
  renderSettings();
  renderOperation();
  $('build-project').textContent = '';
  message('build-load-status', '正在加载软件配置…', 'info');
  try {
    const reference = savedBody();
    const result = await api('/api/build-deploy/load', reference);
    if (!visible || request !== generation) return;
    if (project?.path !== reference.path) selectedName = result.operation?.details.name;
    if (
      !result.project_key ||
      !result.workspace_keys ||
      !result.sync_methods ||
      !result.deploy_files_supported
    )
      throw new Error('Web 服务版本过旧，请重启 AutoBench Web 服务后再构建。');
    project = reference;
    settings = result;
    operation = result.operation;
    message('build-load-status', '');
    $('build-project').textContent = reference.path;
    renderSettings();
    renderOperation();
    poll(request);
  } catch (error) {
    if (request === generation) message('build-load-status', error.message, 'error');
  }
}

export function setBuildDeployVisible(active) {
  visible = active;
  if (active) void refresh();
  else {
    generation++;
    clearTimeout(pollTimer);
  }
}

function addDeployFile(item) {
  const list = $('deploy-files');
  const row = node('div', 'deploy-file');
  function field(key, title, placeholder) {
    const label = node('label', 'field');
    const input = node('input');
    input.required = true;
    input.spellcheck = false;
    input.maxLength = 4096;
    input.name = key;
    input.value = item?.[key] || '';
    input.placeholder = placeholder;
    input.setAttribute('aria-describedby', 'deploy-files-help');
    label.append(node('span', 'field-label', title), input);
    row.append(label);
    return input;
  }
  const source = field('source', '构建端文件或目录', 'modules/lib/modules');
  field('target_dir', '测试系统目标目录', '/lib');
  const remove = button(
    '移除',
    () => {
      const next = row.nextElementSibling || row.previousElementSibling;
      row.remove();
      (next?.querySelector('input') || $('deploy-file-add')).focus();
    },
    'button secondary',
  );
  remove.setAttribute('aria-label', '移除此传输项');
  row.append(remove);
  list.append(row);
  if (!item) source.focus();
}

function fillSoftwareFields(item) {
  $('build-source').value = item?.source_dir ?? '';
  $('build-script').value = item?.build_command ?? '';
  $('deploy-script').value = item?.deploy_command ?? '';
  $('deploy-files').replaceChildren();
  item?.deploy_files?.forEach(addDeployFile);
  $('build-auto-switch').checked = item?.auto_switch ?? false;
  $('build-location').value = item?.builder || '';
  $('build-sync-method').value = item?.sync_method || 'rsync';
  updateSyncHelp();
  $('build-excludes').value = item?.excludes?.join('\n') || '';
  updateLocation();
  const index = targetIndex(item);
  $('build-target').value = index < 0 ? '' : String(index);
  message('build-editor-error', '');
}

function openEditor(item) {
  editingName = item?.name;
  $('build-editor-title').textContent = item ? '编辑软件' : '添加软件';
  $('build-name').value = item?.name ?? '';
  $('build-remove').hidden = !item;
  $('build-template-field').hidden = Boolean(item) || !settings.software.length;
  if (!item) {
    $('build-template').replaceChildren(
      new Option('不使用模板（空白配置）', ''),
      ...settings.software.map(({ name }) => new Option(name, name)),
    );
  }
  $('build-location').replaceChildren(
    new Option('本机 · AutoBench 主机', ''),
    ...settings.builders.map((b) => new Option(`远程 · ${b.name}（${b.ssh.host}）`, b.name)),
  );
  const placeholder = new Option('暂不选择（仅构建）', '');
  const options = settings.targets.map(
    ({ machine, system }, index) => new Option(`${machine} / ${system}`, index),
  );
  $('build-target').replaceChildren(placeholder, ...options);
  fillSoftwareFields(item);
  $('build-editor').showModal();
}

async function saveSettings(software, builders, name) {
  const result = await api('/api/build-deploy/save', {
    ...project,
    software_revision: settings.revision,
    software,
    builders,
  });
  Object.assign(settings, result);
  selectedName = name;
  renderSettings();
}

async function saveSoftware(software, name) {
  await saveSettings(software, settings.builders, name);
  $('build-editor').close();
  $(selected() ? 'build-software' : 'build-add').focus({ preventScroll: true });
}

function inDialog(id, control, fn) {
  return perform($(control), async () => {
    const dialog = $(id);
    dialog.setAttribute('aria-busy', 'true');
    dialog.querySelectorAll('button').forEach((button) => {
      button.disabled = true;
    });
    const fields = dialog.querySelector('.build-editor-fields');
    if (fields) fields.inert = true;
    message(`${id}-error`, '');
    try {
      await fn();
    } catch (error) {
      message(`${id}-error`, error.message);
    } finally {
      if (fields) fields.inert = false;
      dialog.querySelectorAll('button').forEach((button) => {
        button.disabled = false;
      });
      dialog.removeAttribute('aria-busy');
      if (dialog.open && !dialog.contains(document.activeElement)) $(control).focus();
    }
  });
}

function confirmCancellation() {
  if (operation?.status !== 'running' || operation.details.cancel_requested) return;
  const { name, action, builder, machine, system } = operation.details;
  const target = action === 'build' ? builder || 'AutoBench 主机' : `${machine} / ${system}`;
  requestedAction = { action: 'cancel', operation_id: operation.id };
  $('build-confirm-title').textContent = '取消任务';
  $('build-confirm-description').textContent =
    `要取消「${name}」的${actions[action][1]}任务（${target}）吗？将停止当前操作和后续步骤。已写入的文件和已执行的命令不会回滚。` +
    (action === 'build' ? '' : '已提交的重启无法撤回。');
  $('build-confirm-cancel').textContent = '继续执行';
  $('build-confirm-start').textContent = '确认取消';
  $('build-confirm-start').className = 'button danger';
  message('build-confirm-error', '');
  $('build-confirm').showModal();
}

function confirmAction(action, recovery = false) {
  const item = recovery
    ? settings.software.find((s) => s.name === operation.details.name)
    : selected();
  if (
    recovery &&
    (!item ||
      settings.revision !== operation.details.software_revision ||
      project.revision !== operation.details.revision)
  ) {
    throw new Error('项目或软件配置已更改，无法安全恢复跟踪。');
  }
  if (
    action !== 'build' &&
    item.deploy_command.trim() &&
    settings.deploy_command_host !== 'target'
  ) {
    throw new Error('当前 Web 服务仍在本机执行部署命令，请重启 AutoBench Web 服务后刷新页面。');
  }
  requestedAction = { action, name: item.name };
  if (recovery) requestedAction.operation_id = operation.id;
  $('build-confirm-cancel').textContent = '取消';
  $('build-confirm-start').className = 'button primary';
  $('build-confirm-start').textContent = recovery ? '恢复跟踪' : '开始执行';
  $('build-confirm-title').textContent = actions[action][1];
  let description;
  const transfers = action !== 'build' && item.deploy_files?.length;
  const builder = settings.builders.find((b) => b.name === item.builder);
  if (builder) {
    const remote = `${builder.name}（${builder.ssh.username}@${builder.ssh.host}）的 ${workDir(builder, settings.workspace_keys[item.name])}`;
    description = recovery
      ? `继续跟踪 ${item.name} 在 ${remote} 的构建任务 ${operation.id}。不会重复提交构建。`
      : action === 'deploy'
        ? `使用 ${remote} 中最近成功的构建产物。`
        : `使用 ${syncNames[item.sync_method]} 将 AutoBench 主机的源码目录 ${item.source_dir} 同步到 ${remote}，并在该目录构建 ${item.name}。`;
    if (!recovery && action !== 'deploy' && item.sync_method === 'git') {
      description +=
        '\n\n仅同步当前 HEAD 的已提交内容。之前同步的文件若未包含在本次提交中，将从远程工作目录移除。';
    }
  } else if (action === 'deploy') {
    description = transfers
      ? `从 AutoBench 主机的源码目录 ${item.source_dir} 部署 ${item.name}。`
      : `部署 ${item.name}。`;
  } else {
    description = `${item.name} 的构建命令将在 AutoBench 主机的源码目录 ${item.source_dir} 执行。`;
  }
  if (action !== 'build') {
    const reboot = item.auto_switch
      ? '若不匹配，将重启目标机器，使用目标 EFI 的默认 GRUB 启动项。'
      : '若不匹配，将停止部署。';
    description += `\n\n部署目标为 ${item.machine} / ${item.system}。部署前只核对 EFI 启动项。${reboot}`;
  }
  if (transfers) {
    description += '\n\n按顺序传输以下文件或目录，目标中同名文件可能被覆盖。\n';
    description += item.deploy_files
      .map(({ source, target_dir }, i) => `${i + 1}. ${source} → ${target_dir}`)
      .join('\n');
  }
  if (action !== 'build' && item.deploy_command.trim()) {
    description += `\n\n${transfers ? '全部传输成功后，' : ''}部署命令将在目标测试系统的 SSH 登录用户主目录执行。`;
  }
  $('build-confirm-description').textContent = description;
  message('build-confirm-error', '');
  $('build-confirm').showModal();
}

export function initBuildDeploy() {
  initBuilders(inDialog, (builders) => saveSettings(settings.software, builders, selectedName));
  $('deploy-file-add').prepend(icon('plus'));
  $('deploy-file-add').addEventListener('click', () => addDeployFile());
  $('build-name').addEventListener('input', updateLocation);
  $('build-template').addEventListener('change', (event) => {
    fillSoftwareFields(settings.software.find((item) => item.name === event.target.value));
  });
  $('build-editor').addEventListener('close', () => {
    clearTimeout(previewTimer);
    preview++;
  });
  $('build-sync-method').addEventListener('change', updateSyncHelp);
  $('build-cancel').addEventListener('click', confirmCancellation);
  $('build-location').addEventListener('change', updateLocation);
  $('build-recover').addEventListener('click', () =>
    perform($('build-recover'), () => confirmAction(operation.details.action, true)),
  );
  $('tab-build-deploy').prepend(icon('cube'));
  $('build-add').prepend(icon('plus'));
  $('build-add').addEventListener('click', () => openEditor());
  $('build-edit').addEventListener('click', () => openEditor(selected()));
  const browse = $('build-source-browse');
  browse.addEventListener('click', () =>
    perform(browse, async () => {
      const input = $('build-source');
      const path = await chooseFile(input.value, {
        kind: 'directory',
        title: '选择源码目录',
      });
      if (path) input.value = path;
    }),
  );
  $('build-refresh').addEventListener('click', () => perform($('build-refresh'), refresh));
  $('build-software').addEventListener('change', (event) => {
    selectedName = event.target.value;
    renderSelection();
  });
  for (const id of ['build-editor', 'builder-editor', 'build-confirm']) {
    $(id).addEventListener('cancel', (event) => {
      if ($(id).hasAttribute('aria-busy')) event.preventDefault();
    });
    $(`${id}-cancel`).addEventListener('click', () => $(id).close());
  }
  $('build-editor-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const target = settings.targets[$('build-target').value];
    const item = {
      ...target,
      builder: $('build-location').value || null,
      sync_method: $('build-sync-method').value,
      excludes: $('build-excludes')
        .value.split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      name: $('build-name').value.trim(),
      source_dir: $('build-source').value,
      build_command: $('build-script').value,
      deploy_command: $('deploy-script').value,
      deploy_files: Array.from($('deploy-files').children, (row) => ({
        source: row.querySelector('[name="source"]').value,
        target_dir: row.querySelector('[name="target_dir"]').value,
      })),
      auto_switch: $('build-auto-switch').checked,
    };
    const software =
      editingName === undefined
        ? [...settings.software, item]
        : settings.software.map((entry) => (entry.name === editingName ? item : entry));
    void inDialog('build-editor', 'build-save', () => saveSoftware(software, item.name));
  });
  $('build-remove').addEventListener('click', () => {
    if (!window.confirm(`删除「${editingName}」的软件配置？`)) return;
    void inDialog('build-editor', 'build-remove', () =>
      saveSoftware(
        settings.software.filter((entry) => entry.name !== editingName),
        undefined,
      ),
    );
  });
  for (const [action, [id]] of Object.entries(actions)) {
    $(id).addEventListener('click', () => perform($(id), () => confirmAction(action)));
  }
  $('build-confirm-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void inDialog('build-confirm', 'build-confirm-start', async () => {
      if (requestedAction.action === 'cancel') {
        const request = ++generation;
        clearTimeout(pollTimer);
        try {
          const result = await api('/api/build-deploy/cancel', {
            operation_id: requestedAction.operation_id,
          });
          if (request !== generation) return;
          operation = result;
        } catch (error) {
          if (request === generation) poll(request);
          throw error;
        }
      } else {
        operation = await api(
          requestedAction.operation_id ? '/api/build-deploy/recover' : '/api/build-deploy/run',
          {
            ...project,
            software_revision: settings.revision,
            ...requestedAction,
          },
        );
      }
      $('build-confirm').close();
      message('build-load-status', '');
      renderOperation();
      $('build-operation-status').focus({ preventScroll: true });
      poll(generation);
    });
  });
}
