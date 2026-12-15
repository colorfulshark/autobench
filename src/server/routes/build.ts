/**
 * Build/deploy configuration and execution routes (`/api/build-deploy/*`).
 *
 * Ported from the build-related half of `src/autobench/web/app.py`. The rules
 * that matter:
 *
 *  - `build_project` accepts a configuration without a benchmark plan and (for
 *    a build-only action) silently drops machines that cannot be resolved to a
 *    single target, so a source build never depends on a finished test plan.
 *  - `.build-deploy.yaml` is a separate file next to the project with its own
 *    content revision; every write is a compare-and-swap.
 *  - Passwords travel to the browser as `********`; a save that keeps the
 *    placeholder only restores it when host/port/user are unchanged.
 *  - A running build owns a checkpoint record and a `controller.lock`; a second
 *    request for the same project or source directory is rejected with 409.
 *  - `recover` reattaches to a remote job without resubmitting it, but only when
 *    the operation id and all execution-relevant settings still match.
 */

import { closeSync, lstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  connectionFor,
  expandHome,
  resolveSshPaths,
  validateMachine,
  validatePolicy,
  validateSSHConfig,
  type Config,
  type MachineConfig,
  type PolicyConfig,
  type SSHConfig,
} from '../../core/config/index.js';
import { AutoBenchError, ConfigFileConflict, ConfigurationFieldError } from '../../shared/errors.js';
import { posixDirname } from '../../shared/paths.js';
import {
  DEFAULT_ROOT,
  SYNC_METHODS,
  softwareCommands,
  softwareTarget,
  validateBuilder,
  validateSoftwareList,
  type Builder,
  type BuildAction,
  type Software,
  type SoftwareList,
} from '../../build/models.js';
import {
  RemoteBuild,
  key as workspaceKey,
  probeBuilder,
  type ProgressUpdate,
  type SyncTransfer,
  type SyncTransferArgs,
} from '../../build/remote_build.js';
import type { ExecuteOptions } from '../../build/build_deploy.js';
import type { OperationRecord } from '../services/operations.js';
import type { AppContext } from '../app.js';
import { HttpError, RequestValidationError } from '../middleware/errors.js';
import {
  LIMIT,
  Journal,
  latest,
  type JournalDetails,
  type JournalRecord,
} from '../services/build-log.js';
import { parseBody, parseQuery, revisionSchema, sendJson } from './helpers.js';
import YAML from 'yaml';

/** `build_deploy.execute`, loaded lazily so the server boots during the port. */
interface BuildDeployModule {
  execute: (
    config: Config,
    software: Software,
    source: string,
    action: BuildAction,
    progress: (update: ProgressUpdate) => void,
    options: ExecuteOptions,
  ) => Promise<void>;
}

interface SourceSyncModule {
  syncTransfer: (args: SyncTransferArgs) => Promise<void>;
}

/**
 * The build modules are imported dynamically: a partially migrated checkout
 * must still serve every other route, and a missing module becomes a clean 503
 * instead of a startup crash (the same policy as the report routes).
 */
async function loadBuildDeploy(): Promise<BuildDeployModule | null> {
  try {
    return (await import('../../build/build_deploy.js')) as BuildDeployModule;
  } catch {
    return null;
  }
}

async function loadSourceSync(): Promise<SourceSyncModule | null> {
  try {
    return (await import('../../build/source_sync.js')) as SourceSyncModule;
  } catch {
    return null;
  }
}

const BUILD_MODULE_MISSING = '构建模块尚未就绪';
const SYNC_MODULE_MISSING = '源码同步模块尚未就绪';

/* ----------------------------------------------------------------- schemas */

const savedBuildBody = z.object({ path: z.string().min(1), revision: revisionSchema }).strict();

const nullableRevision = revisionSchema.nullable();

const saveSoftwareBody = savedBuildBody
  .extend({
    software_revision: nullableRevision,
    software: z.array(z.unknown()),
    builders: z.array(z.unknown()).optional(),
  })
  .strict();

const probeBuilderBody = savedBuildBody
  .extend({ software_revision: nullableRevision, builder: z.unknown() })
  .strict();

const runSoftwareBody = savedBuildBody
  .extend({
    software_revision: revisionSchema,
    name: z.string().min(1).max(128),
    action: z.enum(['build', 'deploy', 'build_and_deploy']),
    operation_id: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .nullable()
      .optional(),
  })
  .strict();

const cancelSoftwareBody = z.object({ operation_id: z.string().regex(/^[a-f0-9]{32}$/) }).strict();

const workspaceNameBody = z.object({ name: z.string().min(1).max(128) }).strict();

/** FastAPI's boolean query parsing (`true`/`1`/`yes`/`on`). */
const booleanQuery = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value) => {
    if (value === undefined) return false;
    if (typeof value === 'boolean') return value;
    return ['1', 'true', 'yes', 'on', 't', 'y'].includes(value.toLowerCase());
  });

const logQuery = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  download: booleanQuery,
});

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const LOG_PHASES = ['building', 'transferring', 'deploying'] as const;
type LogPhase = (typeof LOG_PHASES)[number];

function isLogPhase(value: string): value is LogPhase {
  return (LOG_PHASES as readonly string[]).includes(value);
}

/* ------------------------------------------------------------- projections */

function sshJson(ssh: SSHConfig): Record<string, unknown> {
  return {
    host: ssh.host,
    port: ssh.port,
    username: ssh.username,
    password: ssh.password,
    client_keys: [...ssh.client_keys],
    agent: ssh.agent,
    verify_host_key: ssh.verify_host_key,
    known_hosts: ssh.known_hosts,
    host_key_alias: ssh.host_key_alias,
    proxy:
      ssh.proxy === null
        ? null
        : {
            host: ssh.proxy.host,
            port: ssh.proxy.port,
            username: ssh.proxy.username,
            password: ssh.proxy.password,
          },
  };
}

function builderJson(builder: Builder): Record<string, unknown> {
  return { name: builder.name, ssh: sshJson(builder.ssh), root: builder.root };
}

/** `Software.model_dump(mode="json")`, in declaration order. */
function softwareJson(software: Software): Record<string, unknown> {
  return {
    name: software.name,
    source_dir: software.source_dir,
    machine: software.machine,
    system: software.system,
    builder: software.builder,
    sync_method: software.sync_method,
    excludes: [...software.excludes],
    build_command: software.build_command,
    deploy_files: software.deploy_files.map((file) => ({
      source: file.source,
      target_dir: file.target_dir,
    })),
    deploy_command: software.deploy_command,
    auto_switch: software.auto_switch,
  };
}

/**
 * The browser-facing view of `.build-deploy.yaml`: passwords become
 * `********`, an unset builder drops `builder`/`sync_method`, and empty
 * optional lists are omitted.
 */
function publicSettings(settings: SoftwareList): Record<string, unknown> {
  const software = settings.software.map(softwareJson);
  const builders = settings.builders.map(builderJson);
  const workspaceKeys: Record<string, string> = {};
  for (const item of settings.software) {
    // Python uses a truthiness test, so an empty builder name is not keyed.
    if (item.builder) workspaceKeys[item.name] = workspaceKey(item.name);
  }
  for (const builder of builders) {
    const ssh = builder['ssh'] as Record<string, unknown>;
    if (ssh['password']) ssh['password'] = '********';
    const proxy = ssh['proxy'] as Record<string, unknown> | null;
    if (proxy !== null && proxy['password']) proxy['password'] = '********';
  }
  for (const item of software) {
    if (item['builder'] === null) {
      delete item['builder'];
      if (item['sync_method'] === 'rsync') delete item['sync_method'];
    }
    if (Array.isArray(item['deploy_files']) && item['deploy_files'].length === 0) {
      delete item['deploy_files'];
    }
    if (Array.isArray(item['excludes']) && item['excludes'].length === 0) delete item['excludes'];
  }
  return { software, builders, workspace_keys: workspaceKeys };
}

function softwareFile(project: string): string {
  return path.join(path.dirname(project), `${path.basename(project)}.build-deploy.yaml`);
}

/**
 * `build/models.ts` takes the SSH validator as a callback receiving a relative
 * field path; re-root its errors so response paths stay absolute.
 */
function validateSshAt(value: unknown, position: Array<string | number>): SSHConfig {
  try {
    return validateSSHConfig(value);
  } catch (error) {
    throw prefixPath(error, ...position);
  }
}

/** Re-root a located field error under a body/document prefix. */
function prefixPath(error: unknown, ...prefix: Array<string | number>): unknown {
  if (error instanceof ConfigurationFieldError && error.path.length > 0) {
    return new ConfigurationFieldError(error.message, [...prefix, ...error.path], error.code);
  }
  return error;
}

/** One machine plus the config-level identifier rules that apply to it. */
function projectMachine(raw: unknown, position: Array<string | number>): MachineConfig {
  let machine: MachineConfig;
  try {
    machine = validateMachine(raw);
  } catch (error) {
    throw prefixPath(error, ...position);
  }
  for (const candidate of [machine, ...machine.systems]) {
    if (!IDENTIFIER.test(candidate.id)) {
      // The Python validator raises a model-level error, i.e. with no field path.
      throw new ConfigurationFieldError(
        'IDs must be 1–64 letters, digits, underscores or hyphens',
        [],
        'value_error',
      );
    }
  }
  return machine;
}

/**
 * Validate a project document into the subset needed for build/deploy.
 *
 * A build-only action tolerates machines that cannot be resolved to exactly one
 * target (they are skipped, and a duplicate id is ambiguous); deployment
 * validates every machine and reports the located error.
 */
function buildProjectFromDocument(
  document: { path: string; document: Record<string, unknown> },
  options: { deploy: boolean },
  remember: (value: unknown) => void,
): Config {
  const data = document.document;
  const project = document.path;
  remember(data);
  const rawMachines: unknown = data['machines'] ? data['machines'] : [];
  let machines: MachineConfig[];
  if (options.deploy) {
    if (!Array.isArray(rawMachines)) {
      throw new ConfigurationFieldError('Input should be a valid list', ['machines'], 'list_type');
    }
    machines = rawMachines.map((raw, index) => projectMachine(raw, ['machines', index]));
    // `Config` rejects duplicate identifiers within a collection.
    if (new Set(machines.map((machine) => machine.id)).size !== machines.length) {
      throw new ConfigurationFieldError(
        'IDs must be unique within their collection',
        ['machines'],
        'value_error',
      );
    }
  } else {
    // Source builds tolerate an unusable machine list: no build target is
    // offered, but a build-only action still runs.
    const valid = new Map<string, MachineConfig | null>();
    for (const raw of Array.isArray(rawMachines) ? rawMachines : []) {
      let machine: MachineConfig;
      try {
        machine = projectMachine(raw, ['machines']);
      } catch {
        // An unusable machine is simply not offered as a build target.
        continue;
      }
      // Ambiguous targets cannot be offered for deployment.
      valid.set(machine.id, valid.has(machine.id) ? null : machine);
    }
    machines = [...valid.values()].filter((item): item is MachineConfig => item !== null);
  }
  const rawPolicy = data['policy'] ? data['policy'] : {};
  let policy: PolicyConfig;
  try {
    policy = validatePolicy(rawPolicy);
  } catch (error) {
    throw prefixPath(error, 'policy');
  }
  // The state directory is relative to the project file, not the server cwd.
  policy.state_dir = path.resolve(path.dirname(project), expandHome(policy.state_dir));
  for (const machine of machines) {
    resolveSshPaths(machine.ssh, path.dirname(project));
    for (const system of machine.systems) resolveSshPaths(system.ssh, path.dirname(project));
  }
  return { version: 1, machines, benchmarks: [], policy };
}

async function buildProject(
  context: AppContext,
  body: { path: string; revision?: string | null },
  options: { deploy: boolean },
  remember: (value: unknown) => void,
): Promise<Config> {
  const document = await context.files.load(body.path, body.revision ?? null);
  if (document.parse_error !== null) throw new Error(document.parse_error);
  if (document.document === null) throw new Error('配置结构错误，请在 YAML 源码中修正');
  return buildProjectFromDocument(
    { path: document.path, document: document.document },
    options,
    remember,
  );
}

async function loadSoftware(
  context: AppContext,
  project: string,
  revision: string | null | undefined,
  remember: (value: unknown) => void,
): Promise<{ settings: SoftwareList; revision: string | null }> {
  let document;
  try {
    document = await context.files.load(softwareFile(project), revision ?? null);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (revision !== null && revision !== undefined) {
        throw new ConfigFileConflict('软件配置已被删除，请重新加载');
      }
      return { settings: { software: [], builders: [] }, revision: null };
    }
    throw error;
  }
  if (document.parse_error !== null) {
    throw new Error('软件配置文件格式错误，请修正后重新加载');
  }
  if (document.document === null) throw new Error('软件配置文件格式错误，请修正后重新加载');
  remember(document.document);
  return {
    settings: validateSoftwareList(document.document, [], validateSshAt),
    revision: document.revision,
  };
}

/** The connection fields shared by an SSH config and a SOCKS5 proxy. */
interface AuthTarget {
  host: string;
  port: number;
  username: string | null;
  password: string | null;
}

/**
 * Restore a masked builder password from the previous document.
 *
 * The placeholder is only accepted when host, port and user still match, so a
 * changed connection target always requires re-entering the password.
 */
function restorePasswords(
  builder: Builder,
  previous: SoftwareList,
  remember: (value: unknown) => void,
): void {
  const saved = previous.builders.find((item) => item.name === builder.name) ?? null;
  const pairs: Array<[AuthTarget | null, AuthTarget | null]> = [
    [builder.ssh, saved === null ? null : saved.ssh],
    [builder.ssh.proxy, saved === null ? null : saved.ssh.proxy],
  ];
  for (const [auth, savedAuth] of pairs) {
    if (auth === null || auth.password !== '********') continue;
    if (
      savedAuth === null ||
      auth.host !== savedAuth.host ||
      auth.port !== savedAuth.port ||
      auth.username !== savedAuth.username
    ) {
      // Python raises a bare ValueError here, so the error carries no field path.
      throw new AutoBenchError('连接地址或用户已更改，请重新输入密码');
    }
    auth.password = savedAuth.password;
  }
  remember(builderJson(builder));
}

function buildDirectory(config: Config, project: string): string {
  return path.join(config.policy.state_dir, 'build-deploy', workspaceKey(project));
}

/**
 * Serialise `.build-deploy.yaml` like `yaml.safe_dump(..., sort_keys=False)`.
 *
 * The YAML 1.1 schema is required for output too: under the default 1.2 schema
 * a string such as `yes`, `on`, `0001` or `1:30` would be emitted unquoted and
 * then read back by the PyYAML-compatible loader as a boolean or a number,
 * silently changing a saved build command.
 */
function dumpSoftware(settings: SoftwareList): string {
  return YAML.stringify(
    {
      software: settings.software.map(softwareJson),
      builders: settings.builders.map(builderJson),
    },
    { schema: 'yaml-1.1', sortMapEntries: false, lineWidth: 0 },
  );
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function providedFields(request: FastifyRequest): Set<string> {
  const body: unknown = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return new Set();
  return new Set(Object.keys(body));
}

/** Strict UTF-8 decode that only tolerates a truncated trailing character. */
function decodeLogChunk(chunk: Buffer): string {
  const strict = (value: Buffer): string =>
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
  try {
    return strict(chunk);
  } catch {
    // The only tolerated failure is the chunk ending inside one character.
  }
  const start = trailingCharacterStart(chunk);
  if (start === null) throw new Error('请从完整字符的起始位置读取日志');
  try {
    return strict(chunk.subarray(0, start));
  } catch {
    // An invalid byte earlier in the chunk is a caller error, not a truncation.
    throw new Error('请从完整字符的起始位置读取日志');
  }
}

/**
 * Index where an incomplete trailing UTF-8 character starts, or `null` when the
 * chunk ends on a character boundary.
 */
function trailingCharacterStart(chunk: Buffer): number | null {
  let index = chunk.length - 1;
  let continuation = 0;
  while (index >= 0 && continuation < 3 && ((chunk[index] ?? 0) & 0xc0) === 0x80) {
    index -= 1;
    continuation += 1;
  }
  if (index < 0) return null;
  const lead = chunk[index] ?? 0;
  let expected: number;
  let secondLow = 0x80;
  let secondHigh = 0xbf;
  if (lead >= 0xc2 && lead <= 0xdf) {
    expected = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    expected = 3;
    if (lead === 0xe0) secondLow = 0xa0;
    if (lead === 0xed) secondHigh = 0x9f;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    expected = 4;
    if (lead === 0xf0) secondLow = 0x90;
    if (lead === 0xf4) secondHigh = 0x8f;
  } else {
    return null;
  }
  if (chunk.length - index >= expected) return null;
  const second = chunk[index + 1];
  if (second !== undefined && (second < secondLow || second > secondHigh)) return null;
  return index;
}

/** Raise the same located 422 FastAPI produces for a bad literal path segment. */
function invalidPhase(): never {
  throw new RequestValidationError([
    {
      path: ['path', 'phase'],
      code: 'literal_error',
      message: "Input should be 'building', 'transferring' or 'deploying'",
    },
  ]);
}

/* ------------------------------------------------------------------ routes */

export function registerBuildRoutes(server: FastifyInstance, context: AppContext): void {
  const journals = new Map<string, Journal>();
  const logDirectories = new Map<string, string>();

  /**
   * Remember a document and feed the build-journal secret list.
   *
   * `context.remember` covers the error/label scrubber; the journal snapshot
   * needs the same passwords so a command that echoes one is redacted.
   */
  const remember = (value: unknown): void => {
    context.remember(value);
    const visit = (item: unknown): void => {
      if (Array.isArray(item)) {
        for (const entry of item) visit(entry);
        return;
      }
      if (typeof item !== 'object' || item === null) return;
      for (const [key, entry] of Object.entries(item)) {
        if (key === 'password' && typeof entry === 'string' && entry) context.secrets.add(entry);
        else visit(entry);
      }
    };
    visit(value);
  };

  /** Prefer the live operation record; fall back to the on-disk checkpoint. */
  const latestBuild = (config: Config, project: string): OperationRecord | JournalRecord | null => {
    const directory = buildDirectory(config, project);
    const record = latest(directory);
    if (record === null) return null;
    logDirectories.set(record.id, path.join(directory, record.id));
    return context.operations.get(record.id) ?? record;
  };

  /** Source synchronisation must reuse the builder's authenticated connection. */
  const transfer: SyncTransfer = async (args) => {
    const module = await loadSourceSync();
    if (module === null) throw new HttpError(503, SYNC_MODULE_MISSING);
    await module.syncTransfer({
      connection: args.connection,
      sftp: args.sftp,
      source: args.source,
      job: args.job,
      directory: args.directory,
      software: args.software,
      protected: args.protected,
      info: args.info,
      progress: args.progress as unknown as (update: Record<string, unknown>) => void,
      requireCleanGit: args.requireCleanGit,
    });
  };

  server.get('/api/build-deploy', async (request, reply) => {
    // The Python app exposes the newest checkpoint through POST /load; this
    // read-only variant lets a client poll it without resubmitting the document.
    const query = request.query as { path?: string };
    if (query.path === undefined || query.path === '') {
      await sendJson(reply, { operation: null });
      return;
    }
    const document = await context.files.load(query.path);
    if (document.parse_error !== null) throw new Error(document.parse_error);
    if (document.document === null) throw new Error('配置结构错误，请在 YAML 源码中修正');
    const parsed = buildProjectFromDocument(
      { path: document.path, document: document.document },
      { deploy: false },
      remember,
    );
    await sendJson(reply, { operation: latestBuild(parsed, document.path) });
  });

  server.post('/api/build-deploy/workspace-key', async (request, reply) => {
    const body = parseBody(workspaceNameBody, request);
    await sendJson(reply, { key: workspaceKey(body.name) });
  });

  server.post('/api/build-deploy/load', async (request, reply) => {
    const body = parseBody(savedBuildBody, request);
    const parsed = await buildProject(context, body, { deploy: false }, remember);
    const project = context.files.path(body.path);
    const loaded = await loadSoftware(context, project, null, remember);
    const targets: Array<{ machine: string; system: string }> = [];
    for (const machine of parsed.machines) {
      for (const system of machine.systems) {
        targets.push({ machine: machine.id, system: system.id });
      }
    }
    await sendJson(reply, {
      ...publicSettings(loaded.settings),
      revision: loaded.revision,
      project_key: workspaceKey(project),
      default_root: DEFAULT_ROOT,
      sync_methods: [...SYNC_METHODS],
      deploy_files_supported: true,
      deploy_command_host: 'target',
      targets,
      operation: latestBuild(parsed, project),
    });
  });

  server.post('/api/build-deploy/save', async (request, reply) => {
    // FastAPI validates the body model before the handler runs; the software
    // list is therefore checked even before the project document is loaded.
    const provided = providedFields(request);
    const raw = parseBody(saveSoftwareBody, request);
    const draft = validateSoftwareList(
      { software: raw.software, builders: raw.builders ?? [] },
      [],
      validateSshAt,
    );
    const parsed = await buildProject(context, raw, { deploy: false }, remember);
    const project = context.files.path(raw.path);
    const previous = await loadSoftware(context, project, raw.software_revision, remember);
    if (previous.settings.builders.length > 0 && !provided.has('builders')) {
      throw new ConfigFileConflict('请刷新页面后再修改远程构建配置');
    }
    const existingTargets = new Set(
      previous.settings.software.map(
        (item) => `${item.name}\u0000${item.machine}\u0000${item.system}`,
      ),
    );
    for (const item of draft.software) {
      const signature = `${item.name}\u0000${item.machine}\u0000${item.system}`;
      if (item.machine && !existingTargets.has(signature)) softwareTarget(item, parsed);
    }
    for (const builder of draft.builders) restorePasswords(builder, previous.settings, remember);
    const settings = validateSoftwareList(
      { software: draft.software, builders: draft.builders },
      [],
      validateSshAt,
    );
    const saved = await context.files.save(
      softwareFile(project),
      dumpSoftware(settings),
      raw.software_revision,
    );
    await sendJson(reply, { revision: saved.revision, ...publicSettings(settings) });
  });

  server.post('/api/build-deploy/probe', async (request, reply) => {
    const body = parseBody(probeBuilderBody, request);
    const builder = validateBuilder(body.builder, ['builder'], validateSshAt);
    const parsed = await buildProject(context, body, { deploy: false }, remember);
    const project = context.files.path(body.path);
    const previous = await loadSoftware(context, project, body.software_revision, remember);
    restorePasswords(builder, previous.settings, remember);
    resolveSshPaths(builder.ssh, path.dirname(project));
    await sendJson(reply, await probeBuilder(builder, parsed.policy));
  });

  const runSoftware = async (request: FastifyRequest): Promise<OperationRecord> => {
    const body = parseBody(runSoftwareBody, request);
    const deploy = body.action !== 'build';
    const parsed = await buildProject(context, body, { deploy }, remember);
    const project = context.files.path(body.path);
    const loaded = await loadSoftware(context, project, body.software_revision, remember);
    const software = loaded.settings.software.find((item) => item.name === body.name);
    if (software === undefined) throw new HttpError(404, '找不到已保存的软件');
    if (deploy) softwareTarget(software, parsed);
    softwareCommands(software, body.action);
    const source = context.files.path(software.source_dir);
    if (!isDirectory(source)) throw new HttpError(422, 'AutoBench 主机上不存在此源码目录');
    const builder = loaded.settings.builders.find((item) => item.name === software.builder) ?? null;
    const module = await loadBuildDeploy();
    if (module === null) throw new HttpError(503, BUILD_MODULE_MISSING);
    if (builder !== null && (await loadSourceSync()) === null) {
      throw new HttpError(503, SYNC_MODULE_MISSING);
    }

    const directory = buildDirectory(parsed, project);
    const key = `${parsed.policy.state_dir}:software-source:${source}`;
    const previous = latestBuild(parsed, project);
    if (
      context.operations.hasActiveKey(key) ||
      (previous !== null && previous.status === 'running')
    ) {
      throw new HttpError(409, '此项目或源码目录已有正在执行的构建部署任务');
    }
    const resume = (request.url.split('?')[0] ?? '').endsWith('/recover');
    let runId = randomUUID().replace(/-/g, '');
    let details: JournalDetails = {
      project,
      source,
      name: software.name,
      machine: software.machine,
      system: software.system,
      action: body.action,
      phase: body.action === 'deploy' ? 'checking' : 'building',
      outputs: {},
      revision: body.revision,
      software_revision: body.software_revision,
    };
    if (resume) {
      const prior = previous === null ? {} : (previous.details ?? {});
      if (
        previous === null ||
        builder === null ||
        prior['recoverable'] !== true ||
        previous.id !== body.operation_id ||
        !['revision', 'software_revision', 'name', 'action', 'source'].every(
          (field) => details[field] === prior[field],
        )
      ) {
        throw new ConfigFileConflict('任务状态或配置已更改，无法安全恢复');
      }
      details = { ...(prior as JournalDetails), phase: 'reconnecting' };
      delete details.finished;
      delete details.error_stage;
      runId = previous.id;
    } else if (body.operation_id !== null && body.operation_id !== undefined) {
      throw new Error('新任务不能指定任务编号');
    }
    const created = resume && previous !== null ? previous.created : Date.now() / 1000;

    let remote: RemoteBuild | null = null;
    const protectedPaths = new Set<string>([
      project,
      softwareFile(project),
      parsed.policy.state_dir,
    ]);
    for (const entry of loaded.settings.builders) {
      resolveSshPaths(entry.ssh, path.dirname(project));
      for (const clientKey of entry.ssh.client_keys) protectedPaths.add(clientKey);
    }
    for (const machine of parsed.machines) {
      for (const clientKey of machine.ssh.client_keys) protectedPaths.add(clientKey);
      for (const system of machine.systems) {
        for (const clientKey of connectionFor(machine, system).client_keys) {
          protectedPaths.add(clientKey);
        }
      }
    }
    if (builder !== null) {
      remote = new RemoteBuild(
        builder,
        parsed.policy,
        project,
        software,
        runId,
        (update) => journal.progress(update),
        { transfer },
      );
      details['builder'] = builder.name;
      details['host'] = builder.ssh.host;
      if (body.action !== 'deploy') {
        details['build_id'] = runId;
        details['sync_method'] = software.sync_method;
      }
      if (!resume) details.phase = 'connecting';
      if (resume) {
        const workDir = details['work_dir'];
        if (typeof workDir !== 'string') {
          throw new ConfigFileConflict('任务状态或配置已更改，无法安全恢复');
        }
        remote.root = posixDirname(workDir);
      }
    }

    const journal = new Journal(directory, context.secrets);
    await journal.acquire();
    journal.replay = resume;
    try {
      journal.attach({
        id: runId,
        kind: 'build_deploy',
        // The Python build operation never records a run id.
        run_id: null,
        status: 'running',
        created,
        result: null,
        error: null,
        details,
      });
    } catch (error) {
      await journal.close();
      throw error;
    }
    logDirectories.set(runId, path.join(directory, runId));
    journals.set(runId, journal);

    const execute = async (signal: AbortSignal): Promise<unknown> => {
      const { Cancelled, RemoteError } = await import('../../shared/errors.js');
      const abort = new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(new Cancelled());
          return;
        }
        signal.addEventListener('abort', () => reject(new Cancelled()), { once: true });
      });
      abort.catch(() => undefined);
      const running = module.execute(
        parsed,
        software,
        source,
        body.action,
        (update) => journal.progress(update),
        { remote, protected: protectedPaths, resume, signal },
      );
      // If cancellation wins the race the abandoned promise must not surface as
      // an unhandled rejection; the signal already stopped the local process.
      running.catch(() => undefined);
      try {
        if (journal.current['cancel_requested'] === true) throw new Cancelled();
        await Promise.race([running, abort]);
        if (signal.aborted) throw new Cancelled();
        // Python's execute returns None, which serialises as `"result": null`.
        return null;
      } catch (error) {
        if (error instanceof Cancelled || signal.aborted) {
          // A cancellation must also stop an explicitly cancelled remote job,
          // including a recovered submission. A service shutdown only detaches.
          if (
            remote !== null &&
            journal.current['cancel_requested'] === true &&
            journal.current['submitted'] === true &&
            journal.current['remote_ended'] === undefined
          ) {
            const code = await remote.cancel();
            if (code !== null) {
              // Completion can win the race with the stop request. Keep the
              // actual build result, but never proceed to deployment.
              journal.progress({ exit_code: code });
              if (code !== 0) throw new RemoteError(`构建命令失败，退出码 ${code}`);
              if (body.action === 'build') return null;
            }
          }
          throw new Cancelled();
        }
        throw error;
      }
    };

    let operation: OperationRecord;
    try {
      operation = context.operations.start({
        kind: 'build_deploy',
        key,
        details,
        operationId: runId,
        created,
        factory: execute,
        onFinish: async () => {
          journals.delete(runId);
          const live = context.operations.get(runId);
          let status = live?.status ?? 'failed';
          if (status === 'cancelled' && journal.current['cancel_requested'] !== true) {
            // A service shutdown detaches the watcher; Python records `stopped`.
            status = 'stopped';
            if (live !== undefined) live.status = 'stopped';
          }
          await journal.finish(status, {
            result: live?.result ?? null,
            error: live?.error ?? null,
          });
        },
      });
    } catch (error) {
      journals.delete(runId);
      await journal.close();
      throw error;
    }
    return operation;
  };

  server.post('/api/build-deploy/run', async (request, reply) => {
    await sendJson(reply, await runSoftware(request), 202);
  });

  server.post('/api/build-deploy/recover', async (request, reply) => {
    await sendJson(reply, await runSoftware(request), 202);
  });

  server.post('/api/build-deploy/cancel', async (request, reply) => {
    const body = parseBody(cancelSoftwareBody, request);
    const record = context.operations.get(body.operation_id);
    if (record === undefined || record.kind !== 'build_deploy') {
      throw new HttpError(404, '找不到构建部署任务');
    }
    if (record.status === 'cancelled') {
      await sendJson(reply, record, 202);
      return;
    }
    const journal = journals.get(body.operation_id);
    if (journal === undefined || context.operations.isStopping) {
      throw new HttpError(409, '任务已结束或服务正在退出，请刷新核实状态');
    }
    const details = record.details ?? {};
    if (details['cancel_requested'] !== true) {
      journal.progress({
        cancel_requested: true,
        cancel_stage: String(details['phase']),
        recoverable: false,
      });
    }
    context.operations.cancel(body.operation_id);
    await sendJson(reply, record, 202);
  });

  server.get('/api/build-deploy/log/:operationId/:phase', async (request, reply) => {
    const { operationId, phase } = request.params as { operationId: string; phase: string };
    if (!isLogPhase(phase)) invalidPhase();
    const query = parseQuery(logQuery, request);
    const directory = logDirectories.get(operationId);
    if (directory === undefined) throw new HttpError(404, '未找到任务日志');
    const file = path.join(directory, `${phase}.log`);
    let regular = false;
    try {
      const info = lstatSync(file);
      regular = !info.isSymbolicLink() && info.isFile();
    } catch {
      regular = false;
    }
    if (!regular) throw new HttpError(404, '此阶段没有可用日志');
    if (query.download) {
      await reply
        .header('content-type', 'text/plain; charset=utf-8')
        .header('content-disposition', `attachment; filename="${operationId}-${phase}.log"`)
        .send(readFileSync(file));
      return;
    }
    const size = statSync(file).size;
    const fd = openSync(file, 'r');
    let chunk: Buffer;
    try {
      const length = Math.max(0, Math.min(LIMIT, size - query.offset));
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, query.offset);
      chunk = buffer.subarray(0, read);
    } finally {
      closeSync(fd);
    }
    const text = decodeLogChunk(chunk);
    await sendJson(reply, {
      text,
      offset: query.offset + Buffer.byteLength(text, 'utf8'),
      size,
    });
  });
}
