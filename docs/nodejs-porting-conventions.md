# Node.js 迁移编码约定（供实现者参考）

本文件是 TypeScript 迁移的工程约定。Python 控制端已在迁移完成后移除；行为规范来自
迁移期间的对照实现与已迁移的 Vitest / pytest 用例（`tests/unit`、`tests/integration`、
`tests/e2e`）。`remote/` 下的两个 Python 脚本保持原样，只在必要时改动。

## 基本约定

- ESM + TypeScript strict（`noUncheckedIndexedAccess` 开启）。相对导入必须写
  `.js` 后缀（如 `import { Store } from '../core/storage/store.js'`）。
- 禁止 `any`、`@ts-ignore`、空实现、`TODO` 占位。不得删除功能或用测试放宽掩盖问题。
- 所有类/函数必须有明确返回类型；导出类型放同目录 `types.ts` 或模块内 `export interface`。
- 注释用中文或英文均可，但关键可靠性逻辑（状态机、幂等、锁、超时）必须注释。
- 使用 `shared/errors.ts` 的错误层级：
  `AutoBenchError`、`ConfigurationFieldError`、`ConnectionLost`、`AuthenticationFailed`、
  `RemoteError`、`TargetMismatch`、`UncertainSubmission`、`Paused`、`ChecksumError`、
  `HistoryConflict`、`UnsafeArtifactPath`、`Cancelled`。
- 异步取消统一用 `AbortSignal`；`shared/async.ts` 提供 `sleep`、`withTimeout`、
  `retryWithBackoff`、`cancellable`。
- 数值/JSON 兼容见 `shared/json.ts`：涉及远端清单、`st_mtime_ns`、指纹时必须用
  `parseJsonLossless` / `stringifyJsonLossless` / `pyJsonDumps`。

## 已实现并可直接使用的 API

### 配置（`src/core/config/types.ts`、`src/core/config/index.ts`）

- 类型：`Config`、`MachineConfig`、`SystemConfig`、`BenchmarkConfig`、`PolicyConfig`、
  `SSHConfig`、`SSHOverride`、`SOCKS5Proxy`（字段名与 Python 一致，snake_case）。
- `connectionFor(machine, system)`：合并系统级 SSH 覆盖。
- `mergedEnv(base, system, benchmark)`：环境变量优先级。
- `loadConfig(path, {checkSources})`、`loadConfigText(text, path, options)`、
  `validateConfig(value)`、`forRun(config)`、`inspectArchive(benchmark)`。
- `resolveLocal(value, baseDir)`、`fileSha256(path)`、`sha256Hex(text)`。

### 存储（`src/core/storage/store.ts`）

- `new Store(stateDir)`，`store.close()`。
- `create(config)` → runId；`run(runId)`；`config(runId)`；`runs()`；`jobs(runId, machine?)`；
  `job(id)`；`update(jobId, status?, details?)`；`event(runId, jobId, message)`；
  `events(runId, after, limit, {withSource})`；`initialized(...)`；`requestCancel(runId)`；
  `setRunStatus`；`summarize`；`machineLock(name)` / `runLock(runId)`（返回
  `{ release(): Promise<void> }` 的跨进程 flock）；`snapshot(runId, root)`；
  `resultDirectory(runId)`；`requireExecutable(runId)`；`renameRun`；`mergeSources`。
- `TERMINAL`、`HISTORY_TERMINAL`、`RUN_ID_PATTERN`。
- 跨进程锁：`withFileLock(path, fn)`（`src/core/storage/locks.ts`）。

### SSH（`src/ssh/client.ts`、`src/ssh/known_hosts.ts`）

- `new RemoteClient({ machine, system, policy }, remoteRunnerSource)`：
  - `connection()` → `SshConnection`
  - `call(action, payload, {timeoutMs, signal})` → 远端 JSON `value`
  - `probe(requirements, {grub, grubBootEntry})` → `RemoteProbe`
  - `root(probe)` → 远端状态根目录
  - `ssh` 为合并后的 `SSHConfig`，`label` 为机器 id。
- `SshConnection`：`exec(command, {timeoutMs, input, signal})`、`openChannel(command, {env, signal})`、
  `sftp()`、`close()`。
- 错误分类：认证/主机密钥 → `AuthenticationFailed`；传输 → `ConnectionLost`；
  远端返回 `{"ok": false}` → `RemoteError`；reboot 回执缺失 → `UncertainSubmission`。

### 远端执行器协议（`remote/remote_runner.py`、`remote/build_worker.py`）

- `python3 -c <runner 源码> <action> <json>`；`stage` 动作的 JSON 走 stdin。
- 返回 `{"ok": true, "value": ...}` / `{"ok": false, "error": "..."}`。
- worker 动作：`worker`、`check-build`、`deployment-script`、`deployment-lock`、`diagnostic`。

## 测试约定

- 单元测试放 `tests/unit/<module>.test.ts`；集成测试放 `tests/integration/`。
- 运行：`npx vitest run tests/unit/<file>.test.ts`。
- 必须运行 `npx tsc --noEmit`、`npx eslint <改动的文件>`、`npx prettier --write <改动文件>`。
- 真实 SSH 用 `tests/helpers/ssh-fixture.ts`（启动 `tests/python/ssh_test_server.py`），
  需要装有 `asyncssh` 的 Python 解释器；可用 `AUTOBENCH_TEST_PYTHON` 指定。
- 远端执行器测试在 `tests/python/`（独立 pytest 套件，只加载 `remote/` 下的脚本），
  运行 `python3 -m pytest tests/python -q`。
- 禁止测试真实机器、真实凭据或付费模型。

## 模块边界

- 各模块通过 `Deps` 注入协作对象，避免 `performance`/`build` 反向依赖 `server`。
- 跨进程状态一律落 SQLite + `flock(1)`，不要用进程内 Mutex 替代。
