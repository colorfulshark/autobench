# AutoBench 迁移进度

最后更新：全部 8 个阶段完成（2026-12-16）。重构总结见
[`docs/nodejs-migration-summary.md`](nodejs-migration-summary.md)。

## 状态总览

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 0 | 项目分析、基线测试、依赖验证 | ✅ 完成 |
| 1 | Node/TS 工程、核心模型、配置系统、错误类型 | ✅ 完成 |
| 2 | SQLite 存储、历史记录、报告 | ✅ 完成 |
| 3 | SSH/SFTP、远端执行器接入 | ✅ 完成 |
| 4 | 调度器、系统切换、恢复 | ✅ 完成（等待构建部署联调） |
| 5 | 构建部署、三种源码同步 | ✅ 完成 |
| 6 | 性能工程、DeepSeek Harness、MCP | ✅ 完成 |
| 7 | Web API、CLI、浏览器测试 | ✅ 完成 |
| 8 | 验收、移除 Python 控制端、CI | ✅ 完成 |

## 阶段 0 记录

- 在原始仓库（`/home/rwang/upstream/autobench`，分支 master）运行
  `pytest -q --ignore=tests/test_web_browser.py`：**672 passed, 2 skipped**（100.79s）。
  该基线作为迁移回归基准。
- 统计：Python 控制端约 9,000 行源码、13 个测试文件（约 17,000 行）、
  Web 前端 24 个 JS 文件 + 1 个 HTML + CSS（约 13,000 行）。
- 统计出 33 个 HTTP 路由、9 个 CLI 命令、17 个 MCP 工具。
- 关键依赖验证：
  - `node:sqlite`（Node 26.13.1）支持 WAL、外键、JSON1、BIGINT；
  - `flock(1)` 可用且与 fcntl 语义兼容；
  - npm 可安装 fastify/ssh2/exceljs/@modelcontextprotocol/sdk/vitest/playwright；
  - DeepSeek Harness：Python SDK 0.2.3a3 依赖的运行时为 `dsh 0.3.0-rc.2`
    （venv 中通过 npm 安装到 `share/autobench`），`sdk-preset` profile 存在；
    JS 侧通过 `dsh` CLI 的 stdio JSON-RPC 协议接入（`initialize`、`session/prompt`、
    `session/resume`、notification 订阅）。

## 阶段 1 记录

已完成：

- `package.json`（ESM、npm scripts：dev/build/start/typecheck/lint/test/test:e2e）、
  `tsconfig.json`（strict + noUncheckedIndexedAccess）、ESLint/Prettier/Vitest/Playwright 配置。
- `src/shared/errors.ts`：与 Python `errors.py` 一一对应的错误层级。
- `src/shared/json.ts`：无损 JSON（BigInt 保真）与 Python 兼容的 `json.dumps` 实现。
- `src/shared/async.ts`：超时、退避重试、AbortSignal 取消、进程内互斥。
- `src/shared/shell.ts`、`src/shared/paths.ts`：POSIX 引用/拆分与路径工具。
- `src/core/config/types.ts`：配置数据模型（含稀疏 SSH override）。
- `src/core/config/yaml.ts`：PyYAML 1.1 标量语义 + 重复键检测 + 块标量渲染。
- `src/core/config/index.ts`：完整配置校验与加载、源码归档安全检查（tar/gz）。
- `src/core/storage/locks.ts`：基于 `flock(1)` 的跨进程文件锁。
- `src/core/storage/store.ts`：`state.sqlite3` 兼容存储（schema 与 Python 逐字一致）。
- `src/core/artifacts/index.ts`：产物路径安全。
- `src/adapters/`：benchmark 适配器注册表与 UnixBench 适配器。
- 单元测试 `tests/unit/config.test.ts`：71 项通过（覆盖 init_command、plan_name、
  warmup、环境变量、归档安全、YAML 标量、SSH/代理校验、boot_entry 重复检测）。

## 阶段 2 记录

已完成：

- `src/core/storage/store.ts`：runs/jobs/events/run_merges/merged_event_sources/
  run_file_changes/retired_run_ids 表、索引、WAL、BEGIN IMMEDIATE、快照脱敏。
- `src/core/history/`：`recover`、`deleteRun`、`merge`、`groupFingerprints`
  （与 Python `json.dumps(sort_keys=True)` 指纹逐字一致，含差分测试）、
  `publicSources`、`allowed`、只读快照复制与符号链接拒绝。
- 测试：`tests/unit/history.test.ts`（21 项）、`tests/integration/history-fingerprint.test.ts`
  （Python 差分，指纹逐字相等）。

进行中：

- `src/reports/`：UnixBench final-table 解析、`mergeProfiles` 冲突检测、
  `readRound` 文本优先/stdout 回退、`buildReport` 聚合（mean 用精确求和、
  median 溢出安全）、`formatCell`、Excel 模板填充。

## 阶段 3 记录

已完成：

- `src/ssh/known_hosts.ts`：plain/hashed/wildcard/`@cert-authority`/`@revoked` 解析与校验。
- `src/ssh/client.ts`：`SshConnection`（ssh2、keepalive、known_hosts 校验、SOCKS5）、
  `SftpSession`（含断点续传 `downloadRange`）、`RemoteClient`（`python3 -c` 远端协议）、
  `parseRemoteReply` 的错误分类（banner→RemoteError、无退出码→ConnectionLost、
  reboot 回执缺失→UncertainSubmission）。
- `src/ssh/remote.ts`：原子上传、`stageJob`/`startJob`/`jobStatus`/`cancelJob`/
  `acknowledgeJob`、`submitSwitch`、`withDeploymentLock`、`runDeploymentScript`、
  断点+校验+原子改名的 `downloadArtifacts`。
- 测试基建：`tests/python/ssh_test_server.py`（AsyncSSH 真实 SSH/SFTP 服务器，
  支持密码/公钥、SFTP 断点读与注入断线、exec 桥接到本地 shell）、
  `tests/helpers/ssh-fixture.ts`；`tests/integration/ssh.test.ts` 7 项通过。

## 阶段 4 记录

已完成：

- `src/core/scheduler/switcher.ts`：`SystemSwitcher`（`findCurrent` 多 profile 探测、
  `probeSystem`、`isTarget`、`grubTarget`、`switchedTarget`、`prepareSwitch`、
  `submitSwitch` 不重放、`waitBoot` 超时即 Paused）。
- `src/core/scheduler/index.ts`：`Scheduler.drive/machine/execute`（机器互斥、
  提交意图持久化、`uncertain` 禁止重放、产物校验后再 ack、取消/暂停、
  `fetch_only` 只收不发）、`inspectMachine`（只读 discover/doctor）、
  `checkProbe`、`requirementsFor`、`resolveGrubEntry`。
- `tests/python/ssh_test_server.py` 同时用于调度器与构建层集成测试。

## 阶段 5 记录

已完成：

- `src/build/models.ts`：Builder/DeployFile/Software/SoftwareList 校验（Pydantic 等价）、
  `shellPath`、`softwareCommands`、`softwareTarget`。
- `src/build/source_sync.ts`：worktree/git 清单（纳秒 mtime、无损 JSON）、
  rsync（复用已认证 SSH 通道，二进制桥接）、git（pack-objects/unpack-objects）、
  scp（SCP sink 协议）、取消终止进程组。
- 测试：`tests/unit/source-sync.test.ts`（25 项）、
  `tests/integration/source-sync-ssh.test.ts`（15 项，含真实 rsync 增量与删除语义）。

进行中：

- `src/build/remote_build.ts`、`deploy_files.ts`、`build_deploy.ts`。

## 阶段 6 记录

已完成：

- `src/performance/store.ts`：settings/tasks/records schema 与 Python 逐字一致、
  `scrub`、`sensitiveEnv`、`Journal`（幂等 save、CAS、operation 查询、delete）。
- `src/performance/memory.ts`：7 类记忆、修订/假设状态、grouped/focus/summary/recovery。
- `src/performance/goals.ts`/`diagnostics.ts`/`experiment.ts`/`tool-policy.ts`/`actions.ts`。
- `src/performance/harness/`：DSH stdio JSON-RPC 客户端、profile 生成、session 封装、
  错误映射（中文文案与 `harness.py` 一致）。
- `src/performance/mcp/`：17 个 MCP 工具（名称/描述/schema 与 `mcp.py` 逐字一致）。
- 测试：`tests/unit/performance-{store,memory,actions,harness}.test.ts`、
  `tests/integration/performance-{harness,mcp}.test.ts`（真实 dsh 启动、假模型端点，
  未产生费用）。

进行中：

- `src/performance/controller.ts` 与性能 HTTP 路由。

## 阶段 7 记录

已完成：

- `src/server/`：Fastify 应用（Host/Origin/Content-Type 校验、CSP、
  `{"detail","errors"}` 错误信封、静态资源 `no-store`）、
  配置编辑/解析/渲染/保存（原子写 + revision CAS）、目录浏览、
  连接探测、UEFI/GRUB 探测、运行列表/详情/事件/改名/删除/合并/控制、
  产物列举/预览/下载/打包、报告路由（报告模块就绪后自动启用）。
- `src/cli/`：Commander CLI（version/validate/discover/doctor/run/resume/fetch/
  cancel/status/web），参数与退出码与 Typer 一致；`web` 拒绝非 IP 监听地址。
- 测试：`tests/integration/web-api.test.ts`（13 项）、`tests/unit/cli.test.ts`（9 项）。

进行中：

- 性能 API 路由接线、Playwright E2E。

## 下一步

1. 完成 `src/reports/`（含 Excel 差分测试）并与报告路由联调。
2. 完成 `src/build/remote_build.ts`、`deploy_files.ts`、`build_deploy.ts` 并联调。
3. 完成性能控制器与 `/api/performance/*` 路由，接入 Web 前端。
4. 迁移 Playwright E2E 关键用例（配置向导、运行控制、报告预览、移动端布局）。
5. 更新 CI（Node job + 远端 Python executor job）、README 安装说明。
6. 移除本地 Python 控制端源码与 pyproject 依赖，保留远端两个脚本及其测试。

## 阶段 8 记录（进行中）

已完成：

- 报告系统：`src/reports/index.ts`（解析/聚合/基线/警告）+
  `src/reports/workbook.ts`（ExcelJS 填充模板，16 项结构测试 + 6 组 Python 差分，
  值/批注/样式/行列坐标/列宽/冻结窗格/自动筛选全部一致）；
  `tests/integration/reports-diff.test.ts` 对 `buildReport` 做 Python 逐字段差分。
- 性能工程：`src/performance/controller.ts`（1996 行，1209 行 Python 的逐段迁移）、
  `/api/performance/*` 全部路由、`tests/unit/performance-controller.test.ts`（51 项）、
  `tests/integration/performance-api.test.ts`（31 项）。
- 构建部署 Web 层：`src/server/services/build-log.ts`（构建检查点/实时日志）、
  `/api/build-deploy/*` 8 条路由；`tests/unit/build-log.test.ts`（29 项）、
  `tests/integration/build-api.test.ts`（28 项）。
- 构建部署核心：`remote_build.ts`/`deploy_files.ts`/`build_deploy.ts`
  （`tests/unit/build-deploy.test.ts` 36 项、`tests/integration/remote-build.test.ts` 17 项）。
  部署脚本执行统一走 `ssh/remote.ts` 的 `runDeploymentScript`（stdin 保持打开）。
- 浏览器验收：`tests/e2e/workbench.test.ts` 8 项（真实服务 + Chromium，只读页面）。
- CLI 验收：`tests/unit/cli.test.ts` 9 项（帮助/版本/校验/状态/web 参数拒绝）。
- 打包验收：`npm pack` 后在干净目录安装，`autobench version`/`--help` 可用，
  `remote/`、`templates/`、`public/`、`tests/python/` 均随包发布。
- 文档：`docs/nodejs-migration-plan.md`、`docs/nodejs-compatibility.md`、
  `docs/nodejs-removal-checklist.md`、README 安装/测试/结构章节全部更新。
- CI：`.github/workflows/tests.yml` 改为 Node 控制端 job（typecheck/lint/format/test/build）、
  远端 Python 执行器 job、Playwright job。

进行中：

- 把 `tests/test_runner.py` 改写为不依赖 `src/autobench/` 的独立远端执行器测试套件
  （`tests/python/`），之后删除本地 Python 控制端源码与 pyproject 依赖。

全量测试现状：`npx vitest run` → 22 文件 / 557 passed, 1 skipped；
`npx tsc --noEmit` 与 `npm run typecheck`（含 e2e tsconfig）通过；eslint 通过；
`npx playwright test` → 8 passed。

## 阶段 8 完成记录

- 远端执行器独立测试：`tests/python/`（9 个测试文件，**227 passed**），只在
  `importlib` 层加载 `remote/remote_runner.py` 与 `remote/build_worker.py`，
  不依赖已删除的 Python 控制端；`tests/python/pytest.ini` 隔离仓库级 pytest 配置。
- 删除本地 Python 控制端：`src/autobench/`（58 个文件）与 13 个控制端 pytest 测试文件、
  `tests/conftest.py`；`pyproject.toml` 缩减为只发布/测试远端执行器的
  `linux-autobench-remote`（仅依赖标准库，测试依赖 pytest）。
- `remote/remote_runner.py`、`remote/build_worker.py` 与迁移前逐字节一致（已 diff 验证）。
- CI：`.github/workflows/tests.yml` 三个 job —— Node 控制端（含 AsyncSSH fixture 依赖）、
  远端 Python 执行器（pytest）、Playwright 浏览器验收。
- 文档：迁移方案、兼容性说明、进度记录、移除清单、重构总结全部更新；
  README 的安装、快速开始、测试、项目结构章节改为 Node.js 版本。
- 最终门禁：`npm run typecheck`、`npm run lint`、`npm run format:check`、`npm test`
  （23 文件 / 573 passed, 1 skipped）、`npm run build`、`npx playwright test`（8 passed）、
  `python3 -m pytest tests/python -q`（227 passed）、`npm pack` + 干净目录安装验证。
