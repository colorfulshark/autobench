# AutoBench Node.js 迁移兼容性说明

记录旧 Python 实现与新 TypeScript 实现在行为、数据格式和接口层面的对应关系与差异。

## 配置文件（YAML）

| 项目 | Python（PyYAML safe_load） | TypeScript（`yaml` failsafe + 解析层） | 状态 |
| --- | --- | --- | --- |
| 布尔字面量 | `yes/no/on/off/true/false` | 同左 | ✅ |
| 前导零整数 | `0001` → `1` | 同左（`boot_entry` 需加引号，否则校验报错） | ✅ |
| 下划线数字 | `1_000` → `1000` | 同左 | ✅ |
| 十六/二进制 | `0x1f`→31，`0b101`→5 | 同左 | ✅ |
| 八进制旧写法 | `012`→10，`0o17`→字符串 | 同左 | ✅ |
| 六十进制 | `1:30`→90 | 同左 | ✅ |
| 浮点 | `.inf`、`.nan`、`1e3` | 同左 | ✅ |
| 重复键 | 后者覆盖 | 后者覆盖（`uniqueKeys:false`） | ✅ |
| 时间戳 | `2020-01-01`→`datetime.date` | 保留字符串，校验层按字段类型处理 | ⚠️ 配置中未使用 |
| 块标量 | `|` 保留换行 | 同左 | ✅ |

明确的差异：PyYAML 对未加引号的日期返回 `datetime.date` 对象，而配置层从不接受
该类型（`StrictStr` 校验失败）。TypeScript 侧返回字符串，因此同一份含未加引号
日期的文档在两边都会失败，只是错误码不同（Python: `string_type`；
TypeScript: 字段类型错误）。配置的使用场景不受影响。

## 配置校验

- 全部 Pydantic 模型（`Config`、`Machine`、`System`、`Benchmark`、`Policy`、
  `SSHConfig`、`SSHOverride`、`SOCKS5Proxy`）逐字段迁移。
- 错误路径（`ConfigurationFieldError.path`）与 Web 表单字段定位一致。
- `SSHOverride` 保持稀疏：省略字段与显式 `null` 语义不同，冻结配置往返一致。
- `boot_entry` 统一转大写；`grub_entry` 拒绝空段与控制字符。
- 源码归档：拒绝路径穿越、符号链接、硬链接、重复条目，自动识别唯一
  `Run` + `Makefile` 目录并冻结 SHA-256。

## SQLite（state.sqlite3）

| 项目 | 说明 | 状态 |
| --- | --- | --- |
| 表结构 | `runs`、`run_plan_names`、`jobs`、`events`、`run_merges`、`merged_event_sources`、`run_file_changes`、`retired_run_ids` 完全一致 | ✅ |
| 索引 | `jobs_run_id`、`events_run_sequence` 一致 | ✅ |
| PRAGMA | `journal_mode=WAL`、`foreign_keys=ON` | ✅ |
| 权限 | 目录 0700、库文件 0600 | ✅ |
| 事务 | `BEGIN IMMEDIATE` 显式复刻 | ✅ |
| 冻结配置 | `runs.config` 为 JSON，字段结构一致 | ✅ |
| 跨进程锁 | `flock(1)` 与 Python `fcntl.flock` 同一系统调用 | ✅ |
| 运行 ID 格式 | `YYYY-MM-DD_HH-MM-SS[-NN]`，本地时间 | ✅ |

## 结果目录与产物

- 目录结构：`<output_dir>/<run_id>/<machine>/<system>/<benchmark>/round-NNN/`
- 合并记录：`<state_dir>/merged-results/<run_id>/`
- `config.json`、`events.json` 快照字段一致，密码脱敏为 `********`，文件权限 0600。

## HTTP API

路由、方法、请求字段、响应字段、状态码与错误体
（`{"detail": "...", "errors": [{"path": [...], "code": "...", "message": "..."}]}`）保持一致。
详见阶段 7 的接口清单。

## 远端执行器

`remote/remote_runner.py`、`remote/build_worker.py` 原样复用，协议不变：

- `python3 -c <source> <action> <json>`；
- `stage` 动作从 stdin 读取 JSON；
- 返回 `{"ok": true, "value": ...}` / `{"ok": false, "error": "..."}`。

## 已知差异与风险

1. `node:sqlite` 对超出 `Number.MAX_SAFE_INTEGER` 的整数默认抛错。所有涉及
   `st_mtime_ns` 的读取必须使用无损 JSON 或 `setReadBigInts`，已在
   `shared/json.ts` 与同步模块中处理。
2. rsync 复用 SSH 连接通过 `ssh2` 通道桥接，而非文件描述符注入。语义一致
   （同一认证连接、代理、主机密钥校验），但错误路径的 stderr 文本可能不同。
3. DeepSeek Harness 从 Python SDK 改为直接使用 `dsh` JSON-RPC 协议；事件与
   工具名保持一致，但 SDK 特定的辅助方法（如 `RunResult`）在 Node 侧重新实现。
4. 浏览器端到端测试从 pytest-playwright 迁移到 Playwright Test，选择器沿用
   DOM id 与文案。

## CLI

| 命令 | 参数 | 退出码 | 状态 |
| --- | --- | --- | --- |
| `version` | — | 0 | ✅ |
| `validate <config>` | — | 0 / 1 | ✅ |
| `discover <config>` | `--machine` | 0 / 1 | ✅ |
| `doctor <config>` | `--machine` | 0 / 1 | ✅ |
| `run <config>` | — | 0 / 1 / 130 | ✅ |
| `resume <run_id>` | `--state-dir` | 同上 | ✅ |
| `fetch <run_id>` | `--state-dir` | 同上 | ✅ |
| `cancel <run_id>` | `--state-dir` | 同上 | ✅ |
| `status <run_id>` | `--state-dir` | 0 / 1 | ✅ |
| `web` | `--config`、`--state-dir`、`--host`、`--port`、`--open-browser` | 0 / 1 | ✅ |

`web --host` 只接受字面 IPv4/IPv6 地址（与 Python `ip_address()` 校验一致）。

## HTTP API

共 46 条路由，与 Python 一一对应：

- 基础：`GET /`、`GET /favicon.ico`、`GET /api/info`、`GET /api/files`
- 配置：`POST /api/config/{load,parse,render,save,validate}`
- 探测：`POST /api/connections/probe`、`POST /api/systems/boot-entries`、`POST /api/inspections`
- 操作：`GET /api/operations`、`GET /api/operations/{id}`
- 运行：`GET /api/runs`、`GET /api/runs/{id}`、`GET /api/runs/{id}/{events,artifacts,artifact,archive,report,report.xlsx}`、
  `POST /api/runs`、`POST /api/runs/merge`、`POST /api/runs/{id}/{rename,delete,start,resume,pause,stop}`
- 构建部署：`GET /api/build-deploy`、`POST /api/build-deploy/{load,save,probe,run,recover,cancel,workspace-key}`、
  `GET /api/build-deploy/log/{operation_id}/{phase}`
- 性能工程：`/api/performance/*`（settings、project、tasks、records、artifacts、report、messages、answers、action）

## 性能工程

| 项目 | Python | TypeScript | 状态 |
| --- | --- | --- | --- |
| 运行时接入 | `deepseek-harness-sdk`（`dsh_bin`） | 直接驱动 `dsh` stdio JSON-RPC | ✅ |
| Profile | `sdk-preset` + patch YAML | 同左 | ✅ |
| 权限 | `danger-full-access` | 同左 | ✅ |
| Agent Preset | `standard` | 同左 | ✅ |
| MCP 工具 | 17 个 FastMCP 工具 | 同一会话提供 20 个工具，按阶段限制调用。达标评估新增 `change_summary`，新增 `read_task_history`、`submit_final_report` 和 `continue_optimization` 支持报告与后续反馈 | ✅ |
| 任务库 | `performance/tasks.sqlite3` | schema 逐字一致 | ✅ |
| 记忆/诊断/实验/目标 | 各自模块 | 逐项迁移 | ✅ |
| request_id 幂等 | `operation.origin IS NULL` 去重 | 同左 | ✅ |
| resume_required | 持久 ID + 可恢复性判定 | 同左 | ✅ |

## 安装与打包

- `npm ci && npm run build && npm link`（或 `npx autobench`）。
- `npm pack` 打包内容：`dist/`、`public/`、`remote/`、`templates/`、`binaries/`、`examples/`、
  兼容性说明、Web 界面设计与 `README.md`。测试代码和基准数据仅保留在源码仓库。
- 已验证在干净目录 `npm install <tarball>` 后 `autobench version` 与 `--help` 正常，
  远端执行器与 Excel 模板可通过包内相对路径解析（与 cwd 无关）。
