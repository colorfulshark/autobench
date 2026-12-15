import { api } from './state.js';
import { $, icon, perform } from './ui.js';
import { chooseFile } from './files.js';
import { applyAuth, authMode } from './model.js';

const field = (name) => $('builder-' + name);
const value = (name) => field(name).value.trim();
let editing, settings, reference;

export function renderBuilders(data, project) {
  settings = data;
  reference = project;
  const list = field('list');
  const selected = list.value;
  list.replaceChildren(
    ...data.builders.map(
      ({ name, ssh }) => new Option(`${name} · ${ssh.username}@${ssh.host}:${ssh.port}`, name),
    ),
  );
  if (data.builders.some((b) => b.name === selected)) list.value = selected;
  field('picker').hidden = !data.builders.length;
  field('empty').hidden = Boolean(data.builders.length);
}

function updateFields() {
  const proxy = field('proxy').checked;
  const verify = field('verify').checked;
  const mode = value('auth');
  for (const [name, show, required = show] of [
    ['keys', mode === 'key'],
    ['password', mode === 'password'],
    ['known', verify],
    ['alias', verify, false],
    ['proxy-host', proxy],
    ['proxy-port', proxy],
    ['proxy-user', proxy, false],
    ['proxy-password', proxy, false],
  ]) {
    field(name).closest('.field').hidden = !show;
    field(name).disabled = !show;
    field(name).required = required;
  }
  field('warning').hidden = verify;
  field('probe-status').hidden = true;
  field('editor-error').hidden = true;
}

function open(builder) {
  editing = builder;
  field('form').reset();
  field('editor-title').textContent = builder ? '编辑构建服务器' : '添加构建服务器';
  field('name').readOnly = Boolean(builder);
  field('remove').hidden = !builder;
  const ssh = builder?.ssh;
  const proxy = ssh?.proxy;
  field('verify').checked = ssh?.verify_host_key ?? true;
  field('proxy').checked = Boolean(proxy);
  const values = {
    name: builder?.name,
    root: builder?.root ?? settings.default_root,
    host: ssh?.host,
    user: ssh?.username,
    port: ssh?.port,
    auth: ssh ? authMode(ssh) : 'agent',
    keys: ssh?.client_keys.join('\n'),
    password: ssh?.password,
    known: ssh?.known_hosts,
    alias: ssh?.host_key_alias,
    'proxy-host': proxy?.host,
    'proxy-port': proxy?.port,
    'proxy-user': proxy?.username,
    'proxy-password': proxy?.password,
  };
  for (const [name, text] of Object.entries(values)) {
    if (text != null) field(name).value = text;
  }
  updateFields();
  field('editor').showModal();
}

function readBuilder() {
  const ssh = {
    ...editing?.ssh,
    host: value('host'),
    username: value('user'),
    port: Number(value('port')),
    verify_host_key: field('verify').checked,
    known_hosts: value('known') || '~/.ssh/known_hosts',
    host_key_alias: value('alias') || null,
    proxy: field('proxy').checked
      ? {
          host: value('proxy-host'),
          port: Number(value('proxy-port')),
          username: value('proxy-user') || null,
          password: field('proxy-password').value || null,
        }
      : null,
  };
  const keys = value('keys')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (value('auth') === 'key' && !keys.length) throw new Error('请选择 SSH 私钥文件。');
  applyAuth(ssh, value('auth'), { password: field('password').value, client_keys: keys });
  return { name: value('name'), root: value('root'), ssh };
}

export function initBuilders(inDialog, save) {
  const dialog = field('editor');
  const run = (id, fn) => inDialog(dialog.id, field(id).id, fn);
  field('add').prepend(icon('plus'));
  field('add').addEventListener('click', () => open());
  field('edit').addEventListener('click', () =>
    open(settings.builders.find((b) => b.name === value('list'))),
  );
  field('form').addEventListener('input', updateFields);
  dialog.addEventListener('close', () => {
    field('password').value = '';
    field('proxy-password').value = '';
  });
  for (const [id, name] of [
    ['key-browse', 'keys'],
    ['known-browse', 'known'],
  ]) {
    field(id).addEventListener('click', () =>
      perform(field(id), async () => {
        const path = await chooseFile(value(name).split('\n')[0]);
        if (path) {
          field(name).value = path;
          updateFields();
        }
      }),
    );
  }
  field('probe').addEventListener('click', () => {
    if (!field('form').reportValidity()) return;
    void run('probe', async () => {
      const status = field('probe-status');
      status.hidden = false;
      status.textContent = '正在检查 SSH、SFTP 和构建环境…';
      try {
        const result = await api('/api/build-deploy/probe', {
          ...reference,
          software_revision: settings.revision,
          builder: readBuilder(),
        });
        status.textContent = `SSH 和 SFTP 正常，Python ${result.python}，Bash ${result.bash}。工作目录 ${result.root} 可写，可用空间 ${(result.free / 2 ** 30).toFixed(2)} GiB。`;
        if (result.tools) {
          const names = result.tools.join('、') || '无';
          status.textContent += ` 服务器已安装的同步工具为 ${names}。`;
        }
      } catch (error) {
        status.hidden = true;
        throw error;
      }
    });
  });
  field('form').addEventListener('submit', (event) => {
    event.preventDefault();
    void run('save', async () => {
      const builder = readBuilder();
      await save(
        editing
          ? settings.builders.map((b) => (b === editing ? builder : b))
          : [...settings.builders, builder],
      );
      field('list').value = builder.name;
      dialog.close();
    });
  });
  field('remove').addEventListener('click', () => {
    const used = settings.software.filter((s) => s.builder === editing.name);
    if (used.length) {
      field('editor-error').textContent =
        `请先修改引用此服务器的软件：${used.map((s) => s.name).join('、')}。`;
      field('editor-error').hidden = false;
      return;
    }
    if (!window.confirm(`删除构建服务器「${editing.name}」的配置？远程文件将保留。`)) return;
    void run('remove', async () => {
      await save(settings.builders.filter((b) => b !== editing));
      dialog.close();
      if (!settings.builders.length) field('add').focus();
    });
  });
}
