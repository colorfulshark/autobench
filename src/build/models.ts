/**
 * Build/deploy data models: Builder, DeployFile, Software and SoftwareList.
 *
 * The validators mirror `src/autobench/remote_build.py`, `deploy_files.py` and
 * `build_deploy.py` so saved `.build-deploy.yaml` files keep working and Web
 * form errors keep their exact field paths.
 */

import { ConfigurationFieldError } from '../shared/errors.js';
import { purePosixJoin } from '../shared/paths.js';
import type { Config, MachineConfig, SystemConfig } from '../core/config/types.js';

export type SyncMethod = 'rsync' | 'git' | 'scp';
export const SYNC_METHODS: SyncMethod[] = ['rsync', 'git', 'scp'];
export type BuildAction = 'build' | 'deploy' | 'build_and_deploy';
export const DEFAULT_ROOT = '~/.local/state/autobench/builds';
export const COMMAND_TIMEOUT = 86400;

const HOME_PREFIXES = new Set(['~', '$HOME', '${HOME}']);

type Path = Array<string | number>;

function fail(message: string, path: Path, code = 'value_error'): never {
  throw new ConfigurationFieldError(message, path, code);
}

function asMapping(value: unknown, path: Path): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('Input should be a valid dictionary or instance', path, 'model_type');
  }
  return value as Record<string, unknown>;
}

function rejectExtra(object: Record<string, unknown>, allowed: Set<string>, path: Path): void {
  const extra = Object.keys(object).filter((key) => !allowed.has(key));
  if (extra.length > 0) {
    fail(`Extra inputs are not permitted: ${extra.join(', ')}`, path, 'extra_forbidden');
  }
}

function text(value: unknown, path: Path): string {
  if (typeof value !== 'string') fail('Input should be a valid string', path, 'string_type');
  return value;
}

function optionalText(value: unknown, path: Path): string | null {
  if (value === null || value === undefined) return null;
  return text(value, path);
}

function bool(value: unknown, path: Path): boolean {
  if (typeof value !== 'boolean') fail('Input should be a valid boolean', path, 'bool_type');
  return value;
}

function maxLength(value: string, limit: number, path: Path): string {
  if (value.length > limit) {
    fail(`String should have at most ${limit} characters`, path, 'string_too_long');
  }
  return value;
}

export interface Builder {
  name: string;
  ssh: import('../core/config/types.js').SSHConfig;
  root: string;
}

const BUILDER_KEYS = new Set(['name', 'ssh', 'root']);

export function validateBuilder(
  value: unknown,
  path: Path = [],
  validateSsh: (value: unknown, path: Path) => import('../core/config/types.js').SSHConfig,
): Builder {
  const object = asMapping(value, path);
  rejectExtra(object, BUILDER_KEYS, path);
  if (object.name === undefined) fail('Field required', [...path, 'name'], 'missing');
  if (object.ssh === undefined) fail('Field required', [...path, 'ssh'], 'missing');
  const rawName = text(object.name, [...path, 'name']);
  if (rawName.length < 1)
    fail('String should have at least 1 character', [...path, 'name'], 'string_too_short');
  maxLength(rawName, 128, [...path, 'name']);
  if (rawName.includes('\0') || rawName.includes('\r') || rawName.includes('\n')) {
    fail('String should match pattern', [...path, 'name'], 'string_pattern_mismatch');
  }
  const name = rawName.trim();
  if (!name) fail('请填写构建服务器名称', [...path, 'name']);
  const rawRoot =
    object.root === undefined
      ? DEFAULT_ROOT
      : maxLength(text(object.root, [...path, 'root']), 4096, [...path, 'root']);
  if (!rawRoot.startsWith('/') && !rawRoot.startsWith('~/')) {
    fail('工作根目录须为绝对路径或以 ~/ 开头', [...path, 'root']);
  }
  if (/[\r\n\0]/.test(rawRoot)) fail('工作根目录须为绝对路径或以 ~/ 开头', [...path, 'root']);
  return {
    name,
    ssh: validateSsh(object.ssh, [...path, 'ssh']),
    root: purePosixJoin(rawRoot),
  };
}

export interface DeployFile {
  source: string;
  target_dir: string;
}

const DEPLOY_KEYS = new Set(['source', 'target_dir']);

export function validateDeployFile(value: unknown, path: Path = []): DeployFile {
  const object = asMapping(value, path);
  rejectExtra(object, DEPLOY_KEYS, path);
  if (object.source === undefined) fail('Field required', [...path, 'source'], 'missing');
  if (object.target_dir === undefined) fail('Field required', [...path, 'target_dir'], 'missing');
  const source = text(object.source, [...path, 'source']);
  const targetDir = text(object.target_dir, [...path, 'target_dir']);
  for (const [field, raw] of [
    ['source', source],
    ['target_dir', targetDir],
  ] as const) {
    if (!raw.trim() || /[\0\r\n]/.test(raw)) {
      fail('请填写非空的单行路径', [...path, field]);
    }
    if (raw.length < 1)
      fail('String should have at least 1 character', [...path, field], 'string_too_short');
    maxLength(raw, 4096, [...path, field]);
    if (raw.split('/').includes('..')) {
      fail('部署路径不能包含 ..，请使用绝对路径', [...path, field]);
    }
  }
  const sourcePath = purePosixJoin(source);
  const parts: string[] = sourcePath.split('/').filter((part: string) => part !== '');
  const name = parts[parts.length - 1] ?? '';
  if (!name || HOME_PREFIXES.has(sourcePath)) {
    fail('请指定要传输的文件或目录名称', [...path, 'source']);
  }
  if (!targetDir.startsWith('/')) {
    const first = targetDir.split('/')[0] ?? '';
    if (!HOME_PREFIXES.has(first)) {
      fail('目标目录须为绝对路径或以 ~/、$HOME/ 开头', [...path, 'target_dir']);
    }
  }
  return { source, target_dir: targetDir };
}

/** Expand only the leading home marker; every other character stays literal. */
export function shellPath(value: string): string {
  const parsed = purePosixJoin(value);
  const parts: string[] = parsed.split('/').filter((part: string) => part !== '');
  const first = parts[0] ?? '';
  if (HOME_PREFIXES.has(first)) {
    const rest = parts.slice(1).join('/');
    return `"$HOME"/${shellQuote(rest)}`;
  }
  return shellQuote(parsed.startsWith('/') ? '/' + parts.join('/') : parsed);
}

export function shellQuote(value: string): string {
  if (value === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface Software {
  name: string;
  source_dir: string;
  machine: string;
  system: string;
  builder: string | null;
  sync_method: SyncMethod;
  excludes: string[];
  build_command: string;
  deploy_files: DeployFile[];
  deploy_command: string;
  auto_switch: boolean;
}

const SOFTWARE_KEYS = new Set([
  'name',
  'source_dir',
  'machine',
  'system',
  'builder',
  'sync_method',
  'excludes',
  'build_command',
  'deploy_files',
  'deploy_command',
  'auto_switch',
]);

export function validateSoftware(value: unknown, path: Path = []): Software {
  const object = asMapping(value, path);
  rejectExtra(object, SOFTWARE_KEYS, path);
  if (object.name === undefined) fail('Field required', [...path, 'name'], 'missing');
  if (object.source_dir === undefined) fail('Field required', [...path, 'source_dir'], 'missing');
  const rawName = maxLength(text(object.name, [...path, 'name']), 128, [...path, 'name']);
  const rawSource = maxLength(text(object.source_dir, [...path, 'source_dir']), 4096, [
    ...path,
    'source_dir',
  ]);
  if (rawName.includes('\0')) fail('不能包含空字符', [...path, 'name']);
  if (!rawName.trim() || /[\r\n]/.test(rawName)) fail('请填写单行文本', [...path, 'name']);
  if (rawSource.includes('\0')) fail('不能包含空字符', [...path, 'source_dir']);
  if (!rawSource.trim() || /[\r\n]/.test(rawSource))
    fail('请填写单行文本', [...path, 'source_dir']);
  const buildRaw =
    object.build_command === undefined
      ? ''
      : maxLength(text(object.build_command, [...path, 'build_command']), 65536, [
          ...path,
          'build_command',
        ]);
  const deployRaw =
    object.deploy_command === undefined
      ? ''
      : maxLength(text(object.deploy_command, [...path, 'deploy_command']), 65536, [
          ...path,
          'deploy_command',
        ]);
  for (const [field, raw] of [
    ['build_command', buildRaw],
    ['deploy_command', deployRaw],
  ] as const) {
    if (raw.includes('\0')) fail('不能包含空字符', [...path, field]);
  }
  let excludes: string[] = [];
  if (object.excludes !== undefined) {
    if (!Array.isArray(object.excludes))
      fail('Input should be a valid list', [...path, 'excludes'], 'list_type');
    if (object.excludes.length > 256)
      fail('List should have at most 256 items', [...path, 'excludes'], 'too_long');
    excludes = object.excludes.map((item, index) => text(item, [...path, 'excludes', index]));
  }
  let deployFiles: DeployFile[] = [];
  if (object.deploy_files !== undefined) {
    const raw = object.deploy_files;
    if (!Array.isArray(raw))
      fail('Input should be a valid list', [...path, 'deploy_files'], 'list_type');
    if (raw.length > 256)
      fail('List should have at most 256 items', [...path, 'deploy_files'], 'too_long');
    deployFiles = raw.map((item, index) =>
      validateDeployFile(item, [...path, 'deploy_files', index]),
    );
  }
  const syncMethod = object.sync_method === undefined ? 'rsync' : object.sync_method;
  if (typeof syncMethod !== 'string' || !SYNC_METHODS.includes(syncMethod as SyncMethod)) {
    fail("Input should be 'rsync', 'git' or 'scp'", [...path, 'sync_method'], 'literal_error');
  }
  const software: Software = {
    name: rawName.trim(),
    source_dir: rawSource,
    machine: object.machine === undefined ? '' : text(object.machine, [...path, 'machine']),
    system: object.system === undefined ? '' : text(object.system, [...path, 'system']),
    builder:
      object.builder === undefined ? null : optionalText(object.builder, [...path, 'builder']),
    sync_method: syncMethod as SyncMethod,
    excludes,
    build_command: buildRaw.replace(/\r\n/g, '\n'),
    deploy_files: deployFiles,
    deploy_command: deployRaw.replace(/\r\n/g, '\n'),
    auto_switch:
      object.auto_switch === undefined ? false : bool(object.auto_switch, [...path, 'auto_switch']),
  };
  if (software.machine.length > 64)
    fail('String should have at most 64 characters', [...path, 'machine'], 'string_too_long');
  if (software.system.length > 64)
    fail('String should have at most 64 characters', [...path, 'system'], 'string_too_long');
  if (Boolean(software.machine) !== Boolean(software.system)) {
    fail('请同时选择目标机器和系统', path);
  }
  if (
    !software.build_command.trim() &&
    !software.deploy_command.trim() &&
    software.deploy_files.length === 0
  ) {
    fail('请至少配置构建命令、部署文件或部署命令中的一项', path);
  }
  return software;
}

/** Validate the commands required for one action, before anything is executed. */
export function softwareCommands(software: Software, action: BuildAction): Array<[string, string]> {
  const commands: Array<[string, string]> = [];
  if (action === 'build' || action === 'build_and_deploy') {
    if (!software.build_command.trim()) fail('请先填写并保存构建命令', ['build_command']);
    commands.push(['building', software.build_command]);
  }
  if (action === 'deploy' || action === 'build_and_deploy') {
    if (software.deploy_files.length === 0 && !software.deploy_command.trim()) {
      fail('请先配置部署文件或部署命令', ['deploy_command']);
    }
    commands.push(['deploying', software.deploy_command]);
  }
  return commands;
}

export interface SoftwareList {
  software: Software[];
  builders: Builder[];
}

const LIST_KEYS = new Set(['software', 'builders']);

export function validateSoftwareList(
  value: unknown,
  path: Path = [],
  validateSsh: (value: unknown, path: Path) => import('../core/config/types.js').SSHConfig,
): SoftwareList {
  const object = asMapping(value, path);
  rejectExtra(object, LIST_KEYS, path);
  const rawSoftware = object.software === undefined ? [] : object.software;
  if (!Array.isArray(rawSoftware))
    fail('Input should be a valid list', [...path, 'software'], 'list_type');
  if (rawSoftware.length > 100)
    fail('List should have at most 100 items', [...path, 'software'], 'too_long');
  const software = rawSoftware.map((item, index) =>
    validateSoftware(item, [...path, 'software', index]),
  );
  const rawBuilders = object.builders === undefined ? [] : object.builders;
  if (!Array.isArray(rawBuilders))
    fail('Input should be a valid list', [...path, 'builders'], 'list_type');
  if (rawBuilders.length > 100)
    fail('List should have at most 100 items', [...path, 'builders'], 'too_long');
  const builders = rawBuilders.map((item, index) =>
    validateBuilder(item, [...path, 'builders', index], validateSsh),
  );
  const names = new Set(builders.map((builder) => builder.name));
  if (names.size !== builders.length) fail('构建服务器名称不能重复', path);
  if (software.some((item) => item.builder !== null && !names.has(item.builder))) {
    fail('软件引用的构建服务器不存在，请先更改软件配置', path);
  }
  if (new Set(software.map((item) => item.name)).size !== software.length) {
    fail('软件名称不能重复', [...path, 'software']);
  }
  return { software, builders };
}

/** Resolve a software's target machine/system inside a run configuration. */
export function softwareTarget(
  software: Software,
  config: Config,
): { machine: MachineConfig; system: SystemConfig } {
  for (const machine of config.machines) {
    if (machine.id === software.machine) {
      for (const system of machine.systems) {
        if (system.id === software.system) return { machine, system };
      }
    }
  }
  fail('目标系统已不在当前配置的参与测试系统中，请重新选择', ['machine']);
}
