/**
 * Configuration validation and loading.
 *
 * This module is the single source of truth for the YAML document contract.
 * It ports the previous Pydantic validators one-to-one, including lax scalar
 * coercion for numeric/bool/path fields and `strict` behavior for strings.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ConfigurationFieldError } from '../../shared/errors.js';
import {
  BENCHMARK_TYPES,
  DEFAULT_KNOWN_HOSTS,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_REMOTE_DIR,
  DEFAULT_STATE_DIR,
  RESERVED_ENV,
  connectionFor,
  makePolicy,
  type BenchmarkConfig,
  type Config,
  type MachineConfig,
  type PolicyConfig,
  type SOCKS5Proxy,
  type SSHConfig,
  type SSHOverride,
  type SystemConfig,
} from './types.js';
import { isYamlMapping, parseYaml, resolvePlainScalar, type YamlValue } from './yaml.js';

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const BOOT_ENTRY = /^[0-9a-fA-F]{4}$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;

type FieldPath = Array<string | number>;

class ValidationContext {
  constructor(readonly path: FieldPath = []) {}

  child(segment: string | number): ValidationContext {
    return new ValidationContext([...this.path, segment]);
  }
}

/**
 * Raise a located validation failure. Declared as a free function (not a method)
 * so TypeScript narrows the arguments that follow a failed check.
 */
function failAt(ctx: ValidationContext, message: string, code = 'value_error'): never {
  throw new ConfigurationFieldError(message, ctx.path, code);
}

/* ------------------------------------------------------------------ scalars */

/**
 * Pydantic's lax integer coercion: strings that parse as integers, booleans and
 * integral floats are accepted; fractional floats and other types are rejected.
 */
function coerceInt(value: unknown, ctx: ValidationContext, min?: number, max?: number): number {
  let result: number;
  if (typeof value === 'boolean') result = value ? 1 : 0;
  else if (typeof value === 'number') {
    if (!Number.isFinite(value)) failAt(ctx, 'Input should be a valid integer');
    if (!Number.isInteger(value)) {
      failAt(
        ctx,
        'Input should be a valid integer, got a number with a fractional part',
        'int_from_float',
      );
    }
    result = value;
  } else if (typeof value === 'string') {
    if (!/^[-+]?\d+$/.test(value.trim())) {
      failAt(
        ctx,
        'Input should be a valid integer, unable to parse string as an integer',
        'int_parsing',
      );
    }
    result = Number(value.trim());
  } else {
    failAt(ctx, 'Input should be a valid integer', 'int_type');
  }
  if (min !== undefined && result < min)
    failAt(ctx, `Input should be greater than or equal to ${min}`, 'greater_than_equal');
  if (max !== undefined && result > max)
    failAt(ctx, `Input should be less than or equal to ${max}`, 'less_than_equal');
  return result;
}

/** Pydantic's lax float coercion (accepts booleans, integers and numeric strings). */
function coerceFloat(
  value: unknown,
  ctx: ValidationContext,
  options: { gt?: number; ge?: number } = {},
): number {
  let result: number;
  if (typeof value === 'boolean') result = value ? 1 : 0;
  else if (typeof value === 'number') result = value;
  else if (typeof value === 'string') {
    if (value.trim() === '' || !Number.isFinite(Number(value))) {
      failAt(
        ctx,
        'Input should be a valid number, unable to parse string as a number',
        'float_parsing',
      );
    }
    result = Number(value);
  } else failAt(ctx, 'Input should be a valid number', 'float_type');
  if (!Number.isFinite(result)) failAt(ctx, 'Input should be a finite number', 'finite_number');
  if (options.gt !== undefined && !(result > options.gt)) {
    failAt(ctx, `Input should be greater than ${options.gt}`, 'greater_than');
  }
  if (options.ge !== undefined && !(result >= options.ge)) {
    failAt(ctx, `Input should be greater than or equal to ${options.ge}`, 'greater_than_equal');
  }
  return result;
}

function coerceBool(value: unknown, ctx: ValidationContext): boolean {
  if (typeof value === 'boolean') return value;
  failAt(ctx, 'Input should be a valid boolean', 'bool_type');
}

/** `StrictStr`: only real strings are accepted, never numbers or booleans. */
function strictString(value: unknown, ctx: ValidationContext): string {
  if (typeof value === 'string') return value;
  failAt(ctx, 'Input should be a valid string', 'string_type');
}

function optionalString(value: unknown, ctx: ValidationContext): string | null {
  if (value === null) return null;
  return strictString(value, ctx);
}

function stringList(value: unknown, ctx: ValidationContext): string[] {
  if (!Array.isArray(value)) failAt(ctx, 'Input should be a valid list', 'list_type');
  return value.map((item, index) => strictString(item, ctx.child(index)));
}

function pathValue(value: unknown, ctx: ValidationContext): string {
  if (typeof value === 'string') return value;
  failAt(ctx, "Input is not a valid path for <class 'pathlib._local.Path'>", 'path_type');
}

function pathList(value: unknown, ctx: ValidationContext): string[] {
  if (!Array.isArray(value)) failAt(ctx, 'Input should be a valid list', 'list_type');
  return value.map((item, index) => pathValue(item, ctx.child(index)));
}

function mapping(value: unknown, ctx: ValidationContext): Record<string, unknown> {
  if (!isYamlMapping(value as YamlValue))
    failAt(ctx, 'Input should be a valid dictionary or instance', 'model_type');
  return value as Record<string, unknown>;
}

function sequence(value: unknown, ctx: ValidationContext): unknown[] {
  if (!Array.isArray(value)) failAt(ctx, 'Input should be a valid list', 'list_type');
  return value;
}

function rejectExtra(
  object: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  ctx: ValidationContext,
): void {
  const extra = Object.keys(object).filter((key) => !allowed.has(key));
  if (extra.length > 0) {
    failAt(ctx, `Extra inputs are not permitted: ${extra.join(', ')}`, 'extra_forbidden');
  }
}

/* ---------------------------------------------------------------- env rules */

function validateEnv(value: unknown, ctx: ValidationContext): Record<string, string> {
  const object = mapping(value, ctx);
  const out: Record<string, string> = {};
  for (const [name, item] of Object.entries(object)) {
    if (!ENV_NAME.test(name) || (typeof item === 'string' && item.includes('\x00'))) {
      failAt(ctx.child(name), `invalid environment entry: '${name}'`);
    }
    if (RESERVED_ENV.has(name)) {
      failAt(ctx.child(name), `${name} is reserved for AutoBench build and result isolation`);
    }
    out[name] = strictString(item, ctx.child(name));
  }
  return out;
}

/* -------------------------------------------------------------- sub-models */

const PROXY_KEYS = new Set(['host', 'port', 'username', 'password']);

export function validateProxy(value: unknown, ctx = new ValidationContext()): SOCKS5Proxy {
  const object = mapping(value, ctx);
  rejectExtra(object, PROXY_KEYS, ctx);
  const host = strictString(object.host, ctx.child('host'));
  const port =
    object.port === undefined ? 1080 : coerceInt(object.port, ctx.child('port'), 1, 65535);
  const username =
    object.username === undefined ? null : optionalString(object.username, ctx.child('username'));
  const password =
    object.password === undefined ? null : optionalString(object.password, ctx.child('password'));
  if (!host.trim() || host.includes('\x00')) {
    failAt(ctx, 'SOCKS5 proxy host cannot be empty or contain NUL');
  }
  if ((username === null) !== (password === null)) {
    failAt(ctx, 'SOCKS5 proxy requires both username and password');
  }
  if (username !== null && (!isAscii(username) || username.length < 1 || username.length > 255)) {
    failAt(ctx, 'SOCKS5 proxy username must contain 1–255 ASCII characters');
  }
  if (password !== null && (!isAscii(password) || password.length < 1 || password.length > 255)) {
    failAt(ctx, 'SOCKS5 proxy password must contain 1–255 ASCII characters');
  }
  return { host, port, username, password };
}

function isAscii(value: string): boolean {
  for (const char of value) {
    if (char.codePointAt(0)! > 0x7f) return false;
  }
  return true;
}

const SSH_KEYS = new Set([
  'host',
  'port',
  'username',
  'password',
  'client_keys',
  'agent',
  'verify_host_key',
  'known_hosts',
  'host_key_alias',
  'proxy',
]);

export function validateSSHConfig(value: unknown, ctx = new ValidationContext()): SSHConfig {
  const object = mapping(value, ctx);
  rejectExtra(object, SSH_KEYS, ctx);
  if (object.host === undefined) failAt(ctx.child('host'), 'Field required', 'missing');
  if (object.username === undefined) failAt(ctx.child('username'), 'Field required', 'missing');
  const host = strictString(object.host, ctx.child('host'));
  const username = strictString(object.username, ctx.child('username'));
  const config: SSHConfig = {
    host,
    port: object.port === undefined ? 22 : coerceInt(object.port, ctx.child('port'), 1, 65535),
    username,
    password:
      object.password === undefined ? null : optionalString(object.password, ctx.child('password')),
    client_keys:
      object.client_keys === undefined
        ? []
        : pathList(object.client_keys, ctx.child('client_keys')),
    agent: object.agent === undefined ? true : coerceBool(object.agent, ctx.child('agent')),
    verify_host_key:
      object.verify_host_key === undefined
        ? true
        : coerceBool(object.verify_host_key, ctx.child('verify_host_key')),
    known_hosts:
      object.known_hosts === undefined
        ? DEFAULT_KNOWN_HOSTS
        : pathValue(object.known_hosts, ctx.child('known_hosts')),
    host_key_alias:
      object.host_key_alias === undefined
        ? null
        : optionalString(object.host_key_alias, ctx.child('host_key_alias')),
    proxy:
      object.proxy === undefined || object.proxy === null
        ? null
        : validateProxy(object.proxy, ctx.child('proxy')),
  };
  if (!host || !username) failAt(ctx, 'SSH host and username cannot be empty');
  return config;
}

/** Sparse override: round-trips only the fields present in the document. */
export function validateSSHOverride(value: unknown, ctx = new ValidationContext()): SSHOverride {
  const object = mapping(value, ctx);
  rejectExtra(object, SSH_KEYS, ctx);
  const override: SSHOverride = {};
  const nonNullable = new Set([
    'host',
    'port',
    'username',
    'client_keys',
    'agent',
    'verify_host_key',
    'known_hosts',
  ]);
  for (const key of Object.keys(object)) {
    const fieldCtx = ctx.child(key);
    const raw = object[key];
    if (raw === null && nonNullable.has(key)) {
      failAt(fieldCtx, `SSH override ${key} cannot be null`);
    }
    switch (key) {
      case 'host':
        override.host = strictString(raw, fieldCtx);
        break;
      case 'port':
        override.port = coerceInt(raw, fieldCtx, 1, 65535);
        break;
      case 'username':
        override.username = strictString(raw, fieldCtx);
        break;
      case 'password':
        override.password = optionalString(raw, fieldCtx);
        break;
      case 'client_keys':
        override.client_keys = pathList(raw, fieldCtx);
        break;
      case 'agent':
        override.agent = coerceBool(raw, fieldCtx);
        break;
      case 'verify_host_key':
        override.verify_host_key = coerceBool(raw, fieldCtx);
        break;
      case 'known_hosts':
        override.known_hosts = pathValue(raw, fieldCtx);
        break;
      case 'host_key_alias':
        override.host_key_alias = optionalString(raw, fieldCtx);
        break;
      case 'proxy':
        override.proxy = raw === null ? null : validateProxy(raw, fieldCtx);
        break;
      default:
        failAt(fieldCtx, `Extra inputs are not permitted: ${key}`, 'extra_forbidden');
    }
  }
  return override;
}

const SYSTEM_KEYS = new Set([
  'id',
  'enabled',
  'boot_entry',
  'grub_entry',
  'init_command',
  'ssh',
  'env',
]);

export function validateSystem(value: unknown, ctx = new ValidationContext()): SystemConfig {
  const object = mapping(value, ctx);
  rejectExtra(object, SYSTEM_KEYS, ctx);
  if (object.id === undefined) failAt(ctx.child('id'), 'Field required', 'missing');
  if (object.boot_entry === undefined) failAt(ctx.child('boot_entry'), 'Field required', 'missing');
  const id = strictString(object.id, ctx.child('id'));
  const rawBoot = strictString(object.boot_entry, ctx.child('boot_entry'));
  if (!BOOT_ENTRY.test(rawBoot)) {
    failAt(
      ctx.child('boot_entry'),
      'boot_entry must be a quoted four-digit hexadecimal string, e.g. "0001"',
    );
  }
  let initCommand =
    object.init_command === undefined
      ? ''
      : strictString(object.init_command, ctx.child('init_command'));
  if (initCommand.length > 65536)
    failAt(
      ctx.child('init_command'),
      'String should have at most 65536 characters',
      'string_too_long',
    );
  if (initCommand.includes('\x00')) failAt(ctx.child('init_command'), '初始化命令不能包含空字符');
  initCommand = initCommand.replace(/\r\n/g, '\n');
  const grubEntry: string | null =
    object.grub_entry === undefined
      ? null
      : optionalString(object.grub_entry, ctx.child('grub_entry'));
  if (grubEntry !== null) {
    const parts = grubEntry.split('>');
    if (
      parts.some((part) => !part.trim()) ||
      [...grubEntry].some((char) => char.codePointAt(0)! < 32 || char.codePointAt(0) === 127)
    ) {
      failAt(ctx.child('grub_entry'), 'GRUB entry must be a nonempty menu selector');
    }
  }
  return {
    id,
    enabled: object.enabled === undefined ? true : coerceBool(object.enabled, ctx.child('enabled')),
    boot_entry: rawBoot.toUpperCase(),
    grub_entry: grubEntry,
    init_command: initCommand,
    ssh: object.ssh === undefined ? {} : validateSSHOverride(object.ssh, ctx.child('ssh')),
    env: object.env === undefined ? {} : validateEnv(object.env, ctx.child('env')),
  };
}

const MACHINE_KEYS = new Set(['id', 'ssh', 'systems', 'remote_dir']);

export function validateMachine(value: unknown, ctx = new ValidationContext()): MachineConfig {
  const object = mapping(value, ctx);
  rejectExtra(object, MACHINE_KEYS, ctx);
  if (object.id === undefined) failAt(ctx.child('id'), 'Field required', 'missing');
  if (object.ssh === undefined) failAt(ctx.child('ssh'), 'Field required', 'missing');
  if (object.systems === undefined) failAt(ctx.child('systems'), 'Field required', 'missing');
  const id = strictString(object.id, ctx.child('id'));
  const ssh = validateSSHConfig(object.ssh, ctx.child('ssh'));
  const rawSystems = sequence(object.systems, ctx.child('systems'));
  if (rawSystems.length < 1)
    failAt(ctx.child('systems'), 'List should have at least 1 item', 'too_short');
  const systems = rawSystems.map((item, index) =>
    validateSystem(item, ctx.child('systems').child(index)),
  );
  const remoteDir =
    object.remote_dir === undefined
      ? DEFAULT_REMOTE_DIR
      : strictString(object.remote_dir, ctx.child('remote_dir'));
  const systemIds = new Set(systems.map((system) => system.id));
  if (systemIds.size !== systems.length) failAt(ctx, `duplicate system id in machine ${id}`);
  const entries = new Map<string, Set<string | null>>();
  for (const system of systems) {
    const selectors = entries.get(system.boot_entry) ?? new Set<string | null>();
    if (
      selectors.size > 0 &&
      (system.grub_entry === null || selectors.has(null) || selectors.has(system.grub_entry))
    ) {
      failAt(
        ctx,
        `duplicate system boot_entry in machine ${id}: systems sharing a UEFI entry require distinct GRUB entries`,
      );
    }
    selectors.add(system.grub_entry);
    entries.set(system.boot_entry, selectors);
  }
  if (!remoteDir || remoteDir.includes('\x00')) {
    failAt(ctx.child('remote_dir'), 'remote_dir cannot be empty or contain NUL');
  }
  const machine: MachineConfig = { id, ssh, systems, remote_dir: remoteDir };
  // Validate every merged authentication configuration exactly like Pydantic.
  for (let index = 0; index < systems.length; index += 1) {
    validateMergedConnection(
      machine,
      systems[index]!,
      ctx.child('systems').child(index).child('ssh'),
    );
  }
  return machine;
}

function validateMergedConnection(
  machine: MachineConfig,
  system: SystemConfig,
  ctx: ValidationContext,
): SSHConfig {
  // The override was already validated; merging cannot add unknown fields.
  void ctx;
  return connectionFor(machine, system);
}

const BENCHMARK_KEYS = new Set([
  'id',
  'type',
  'source_archive',
  'source_subdir',
  'source_sha256',
  'make_args',
  'args',
  'tests',
  'env',
  'repetitions',
  'warmup',
  'build_timeout',
  'timeout',
]);

export function validateBenchmark(value: unknown, ctx = new ValidationContext()): BenchmarkConfig {
  const object = mapping(value, ctx);
  rejectExtra(object, BENCHMARK_KEYS, ctx);
  if (object.id === undefined) failAt(ctx.child('id'), 'Field required', 'missing');
  if (object.source_archive === undefined)
    failAt(ctx.child('source_archive'), 'Field required', 'missing');
  const id = strictString(object.id, ctx.child('id'));
  let type: BenchmarkConfig['type'] = 'unixbench';
  if (object.type !== undefined) {
    const raw = object.type;
    if (typeof raw !== 'string' || !(BENCHMARK_TYPES as readonly string[]).includes(raw)) {
      failAt(ctx.child('type'), "Input should be 'unixbench'", 'literal_error');
    }
    type = raw as BenchmarkConfig['type'];
  }
  const makeArgs =
    object.make_args === undefined ? [] : stringList(object.make_args, ctx.child('make_args'));
  const args = object.args === undefined ? [] : stringList(object.args, ctx.child('args'));
  const tests = object.tests === undefined ? [] : stringList(object.tests, ctx.child('tests'));
  for (const [index, name] of tests.entries()) {
    if (!name || name.startsWith('-') || name.includes('\x00') || /\s/.test(name)) {
      failAt(
        ctx.child('tests').child(index),
        "test names cannot be empty, contain whitespace or NUL, or start with '-'",
      );
    }
  }
  for (const [index, item] of [...makeArgs, ...args].entries()) {
    if (item.includes('\x00')) {
      failAt(ctx, 'command arguments cannot contain NUL');
    }
    void index;
  }
  let sourceSha256: string | null =
    object.source_sha256 === undefined
      ? null
      : optionalString(object.source_sha256, ctx.child('source_sha256'));
  if (sourceSha256 !== null) {
    if (!SHA256.test(sourceSha256)) {
      failAt(ctx.child('source_sha256'), 'source_sha256 must be a SHA-256 hexadecimal digest');
    }
    sourceSha256 = sourceSha256 ? sourceSha256.toLowerCase() : sourceSha256;
  }
  return {
    id,
    type,
    source_archive: pathValue(object.source_archive, ctx.child('source_archive')),
    source_subdir:
      object.source_subdir === undefined
        ? null
        : optionalString(object.source_subdir, ctx.child('source_subdir')),
    source_sha256: sourceSha256,
    make_args: makeArgs,
    args,
    tests,
    env: object.env === undefined ? {} : validateEnv(object.env, ctx.child('env')),
    repetitions:
      object.repetitions === undefined
        ? 1
        : coerceInt(object.repetitions, ctx.child('repetitions'), 1),
    warmup: object.warmup === undefined ? true : coerceBool(object.warmup, ctx.child('warmup')),
    build_timeout:
      object.build_timeout === undefined
        ? 1800
        : coerceFloat(object.build_timeout, ctx.child('build_timeout'), { gt: 0 }),
    timeout:
      object.timeout === undefined
        ? 21600
        : coerceFloat(object.timeout, ctx.child('timeout'), { gt: 0 }),
  };
}

const POLICY_KEYS = new Set([
  'plan_name',
  'parallel_machines',
  'poll_interval',
  'settle_seconds',
  'reconnect_timeout',
  'boot_timeout',
  'connect_timeout',
  'state_dir',
  'output_dir',
]);

export function normalizePlanName(value: string | null): string | null {
  if (value === null) return null;
  const name = value.trim();
  if (name.split('\n').length > 1) throw new Error('test plan name must be a single line');
  return name || null;
}

export function validatePolicy(value: unknown, ctx = new ValidationContext()): PolicyConfig {
  const object = mapping(value, ctx);
  rejectExtra(object, POLICY_KEYS, ctx);
  let planName: string | null = null;
  const rawPlanName = object.plan_name;
  if (rawPlanName !== undefined && rawPlanName !== null) {
    if (typeof rawPlanName !== 'string') {
      failAt(ctx.child('plan_name'), 'Input should be a valid string', 'string_type');
    }
    try {
      planName = normalizePlanName(rawPlanName);
    } catch (error) {
      failAt(ctx.child('plan_name'), (error as Error).message);
    }
  }
  return makePolicy({
    plan_name: planName,
    parallel_machines:
      object.parallel_machines === undefined
        ? 4
        : coerceInt(object.parallel_machines, ctx.child('parallel_machines'), 1),
    poll_interval:
      object.poll_interval === undefined
        ? 10
        : coerceFloat(object.poll_interval, ctx.child('poll_interval'), { gt: 0 }),
    settle_seconds:
      object.settle_seconds === undefined
        ? 60
        : coerceFloat(object.settle_seconds, ctx.child('settle_seconds'), { ge: 0 }),
    reconnect_timeout:
      object.reconnect_timeout === undefined
        ? 900
        : coerceFloat(object.reconnect_timeout, ctx.child('reconnect_timeout'), { gt: 0 }),
    boot_timeout:
      object.boot_timeout === undefined
        ? 600
        : coerceFloat(object.boot_timeout, ctx.child('boot_timeout'), { gt: 0 }),
    connect_timeout:
      object.connect_timeout === undefined
        ? 15
        : coerceFloat(object.connect_timeout, ctx.child('connect_timeout'), { gt: 0 }),
    state_dir:
      object.state_dir === undefined
        ? DEFAULT_STATE_DIR
        : pathValue(object.state_dir, ctx.child('state_dir')),
    output_dir:
      object.output_dir === undefined
        ? DEFAULT_OUTPUT_DIR
        : pathValue(object.output_dir, ctx.child('output_dir')),
  });
}

const CONFIG_KEYS = new Set(['version', 'machines', 'benchmarks', 'policy']);

export function validateConfig(value: unknown, ctx = new ValidationContext()): Config {
  const object = mapping(value, ctx);
  rejectExtra(object, CONFIG_KEYS, ctx);
  if (object.version !== undefined && object.version !== 1) {
    failAt(ctx.child('version'), 'Input should be 1', 'literal_error');
  }
  const version = 1 as const;
  if (object.machines === undefined) failAt(ctx.child('machines'), 'Field required', 'missing');
  if (object.benchmarks === undefined) failAt(ctx.child('benchmarks'), 'Field required', 'missing');
  const rawMachines = sequence(object.machines, ctx.child('machines'));
  if (rawMachines.length < 1)
    failAt(ctx.child('machines'), 'List should have at least 1 item', 'too_short');
  const machines = rawMachines.map((item, index) =>
    validateMachine(item, ctx.child('machines').child(index)),
  );
  const rawBenchmarks = sequence(object.benchmarks, ctx.child('benchmarks'));
  if (rawBenchmarks.length < 1) {
    failAt(ctx.child('benchmarks'), 'List should have at least 1 item', 'too_short');
  }
  const benchmarks = rawBenchmarks.map((item, index) =>
    validateBenchmark(item, ctx.child('benchmarks').child(index)),
  );
  const policy =
    object.policy === undefined ? makePolicy() : validatePolicy(object.policy, ctx.child('policy'));
  const config: Config = { version, machines, benchmarks, policy };
  validateIdentifiers(config, ctx);
  return config;
}

function validateIdentifiers(config: Config, ctx: ValidationContext): void {
  const collections: Array<[FieldPath, string[]]> = [
    [['machines'], config.machines.map((item) => item.id)],
    [['benchmarks'], config.benchmarks.map((item) => item.id)],
  ];
  for (const [machineIndex, machine] of config.machines.entries()) {
    collections.push([
      ['machines', machineIndex, 'systems'],
      machine.systems.map((item) => item.id),
    ]);
  }
  for (const [field, names] of collections) {
    for (const [index, name] of names.entries()) {
      if (!IDENTIFIER.test(name)) {
        throw new ConfigurationFieldError(
          'IDs must be 1–64 letters, digits, underscores or hyphens',
          [...field, index, 'id'],
          'string_pattern_mismatch',
        );
      }
    }
    if (new Set(names).size !== names.length) {
      throw new ConfigurationFieldError(
        'IDs must be unique within their collection',
        field,
        'value_error',
      );
    }
  }
  void ctx;
}

/* --------------------------------------------------------------- archives */

export async function fileSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

interface TarMember {
  name: string;
  type: 'file' | 'dir' | 'link' | 'hardlink' | 'other';
  linkname: string;
}

/**
 * Minimal tar reader for the safety checks the controller performs before a
 * source archive may be staged: no traversal, no links, no duplicate files.
 * Supports uncompressed, gzip and bzip2/xz-free archives (tar/gz), matching the
 * formats the CLI accepts and refusing anything it cannot inspect.
 */
export function readTarMembers(buffer: Buffer): TarMember[] {
  const members: TarMember[] = [];
  let offset = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readString(header, 0, 100);
    const mode = readString(header, 100, 8);
    const sizeField = readString(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const linkname = readString(header, 157, 100);
    const prefix = readString(header, 345, 155);
    const size = Number.parseInt(sizeField.trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('invalid tar member size');
    if (mode.trim() && !/^[0-7]+$/.test(mode.trim())) throw new Error('invalid tar member mode');
    const fullName = longName ?? (prefix ? `${prefix}/${name}` : name);
    const fullLink = longLink ?? linkname;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.length) throw new Error('truncated tar archive');
    if (typeflag === 'L') {
      longName = readString(buffer, dataStart, size).replace(/\0+$/, '');
    } else if (typeflag === 'K') {
      longLink = readString(buffer, dataStart, size).replace(/\0+$/, '');
    } else if (typeflag === 'x' || typeflag === 'g') {
      // PAX headers are metadata only; the following entry carries the payload.
    } else {
      const type: TarMember['type'] =
        typeflag === '0' || typeflag === '\0' || typeflag === '7'
          ? 'file'
          : typeflag === '5'
            ? 'dir'
            : typeflag === '2'
              ? 'link'
              : typeflag === '1'
                ? 'hardlink'
                : 'other';
      members.push({ name: fullName, type, linkname: fullLink });
      longName = null;
      longLink = null;
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return members;
}

function readString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function isGzip(buffer: Buffer): boolean {
  return buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

/**
 * Freeze the digest and resolve one unambiguous UnixBench source directory.
 * Mutates the benchmark in place, like the previous Python helper.
 */
export async function inspectArchive(benchmark: BenchmarkConfig): Promise<void> {
  const digest = await fileSha256(benchmark.source_archive);
  if (benchmark.source_sha256 && benchmark.source_sha256 !== digest) {
    throw new Error(`source checksum mismatch: ${benchmark.id}`);
  }
  const raw = await readFile(benchmark.source_archive);
  const buffer = isGzip(raw) ? gunzipSync(raw) : raw;
  const members = readTarMembers(buffer);
  const names = new Set<string>();
  for (const member of members) {
    const normalized = normalizePosix(member.name);
    if (normalized === null) throw new Error(`unsafe archive member: ${member.name}`);
    if (member.type !== 'file' && member.type !== 'dir') {
      throw new Error(`unsafe archive member: ${member.name}`);
    }
    if (member.type === 'file') {
      if (names.has(normalized)) throw new Error(`duplicate archive member: ${member.name}`);
      names.add(normalized);
    }
  }
  const candidates = [...names]
    .filter((name) => path.posix.basename(name) === 'Run')
    .map((name) => path.posix.dirname(name))
    .filter((dir) => names.has(`${dir}/Makefile`))
    .sort();
  let subdir: string | undefined;
  if (benchmark.source_subdir !== null) {
    subdir = normalizePosix(benchmark.source_subdir) ?? undefined;
    if (!subdir || !candidates.includes(subdir)) {
      throw new Error(`source_subdir must contain Run and Makefile: ${benchmark.id}`);
    }
  } else if (candidates.length === 1) {
    subdir = candidates[0];
  } else {
    throw new Error(`set source_subdir to a unique UnixBench directory: ${benchmark.id}`);
  }
  benchmark.source_subdir = subdir ?? null;
  benchmark.source_sha256 = digest;
}

function normalizePosix(name: string): string | null {
  if (!name) return null;
  if (name.startsWith('/') || name.includes('\x00') || name.includes('\\')) return null;
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.some((part) => part === '..')) return null;
  return parts.join('/');
}

/* ------------------------------------------------------------------ paths */

export function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2));
  return value;
}

export function resolveLocal(value: string, baseDir: string): string {
  const expanded = expandHome(value);
  return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(baseDir, expanded));
}

/** Resolve connection file paths without filling omitted system overrides. */
export function resolveSshPaths(ssh: SSHConfig | SSHOverride, baseDir: string): void {
  if (ssh.known_hosts !== undefined && ssh.known_hosts !== null) {
    ssh.known_hosts = resolveLocal(ssh.known_hosts, baseDir);
  }
  if (ssh.client_keys !== undefined && ssh.client_keys !== null) {
    ssh.client_keys = ssh.client_keys.map((value) => resolveLocal(value, baseDir));
  }
}

export interface LoadConfigOptions {
  checkSources?: boolean;
}

export async function loadConfigText(
  text: string,
  filePath: string,
  options: LoadConfigOptions = {},
): Promise<Config> {
  const resolved = path.resolve(expandHome(filePath));
  const baseDir = path.dirname(resolved);
  const { document } = parseYaml(text);
  const config = validateConfig(document);
  config.policy.state_dir = resolveLocal(config.policy.state_dir, baseDir);
  config.policy.output_dir = resolveLocal(config.policy.output_dir, baseDir);
  for (const machine of config.machines) {
    resolveSshPaths(machine.ssh, baseDir);
    for (const system of machine.systems) resolveSshPaths(system.ssh, baseDir);
  }
  for (const benchmark of config.benchmarks) {
    benchmark.source_archive = resolveLocal(benchmark.source_archive, baseDir);
    if (options.checkSources !== false) await inspectArchive(benchmark);
  }
  return config;
}

export async function loadConfig(
  filePath: string,
  options: LoadConfigOptions = {},
): Promise<Config> {
  const resolved = path.resolve(expandHome(filePath));
  const text = await readFile(resolved, 'utf8');
  return loadConfigText(text, resolved, options);
}

/** Select test targets without modifying the editable project. */
export function forRun(config: Config): Config {
  const machines: MachineConfig[] = [];
  for (const machine of config.machines) {
    const systems = machine.systems.filter((system) => system.enabled);
    if (systems.length > 0) machines.push({ ...machine, systems });
  }
  if (machines.length === 0) {
    throw new ConfigurationFieldError('请至少启用一个系统参与测试。', [], 'no_enabled_system');
  }
  return { ...config, machines };
}

/** Re-validate a frozen configuration loaded from SQLite. */
export function configFromFrozen(value: unknown): Config {
  return validateConfig(value);
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    const info = await stat(target);
    return info.isFile();
  } catch {
    return false;
  }
}

/** Read only the first bytes of a file, used for magic-number checks. */
export async function readPrefix(file: string, length: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    return buffer;
  } finally {
    await handle.close();
  }
}

export { resolvePlainScalar };

export type {
  BenchmarkConfig,
  Config,
  MachineConfig,
  PolicyConfig,
  SOCKS5Proxy,
  SSHConfig,
  SSHOverride,
  SystemConfig,
} from './types.js';

export { connectionFor, mergedEnv, makePolicy } from './types.js';
