# AutoBench Node.js + TypeScript 迁移方案

本文件记录重构的技术架构、迁移方案与关键决策。进度见
[`nodejs-migration-progress.md`](./nodejs-migration-progress.md)，兼容性说明见
[`nodejs-compatibility.md`](./nodejs-compatibility.md)。

## 目标

把本地控制端从 Python（FastAPI + AsyncSSH + Pydantic + Typer）迁移到
Node.js + TypeScript，同时保持：

- CLI 命令与参数兼容；
- 全部 HTTP API 的 URL、字段、状态码与错误格式兼容；
- YAML 配置、SQLite 状态库、结果目录与 Excel 报告格式兼容；
- 远端 Python 执行器（`remote_runner.py`、`build_worker.py`）原样复用，被测机不需要 Node.js；
- Web 前端（HTML/CSS/原生 ES Modules）原样复用。

## 技术栈

| 领域 | 选型 | 说明 |
| --- | --- | --- |
| 运行时 | Node.js ≥ 24.22.3 | 与 DeepSeek Harness 官方运行时要求一致（`^24.22.3 \|\| >=26.13.1`） |
| 语言 | TypeScript 5.9，`strict` + `noUncheckedIndexedAccess` | ESM，`module: NodeNext` |
| HTTP | Fastify 5 | 替代 FastAPI + uvicorn |
| 校验 | 手写校验层 + Zod（仅用于请求体） | 配置校验与 Pydantic 错误路径必须逐字段兼容，故显式实现 |
| CLI | Commander.js | 替代 Typer |
| SQLite | `node:sqlite`（Node 内置） | 无原生编译依赖；API 与 better-sqlite3 类似 |
| SSH/SFTP | `ssh2` | 替代 AsyncSSH |
| SOCKS5 | `socks` | 替代 python-socks |
| YAML | `yaml`（failsafe schema + PyYAML 1.1 标量解析） | 见下文兼容性说明 |
| Excel | `exceljs` | 填充既有 `unixbench.xlsx` 模板 |
| MCP | `@modelcontextprotocol/sdk` | 替代 Python `mcp` |
| Agent | DeepSeek Harness 官方 `dsh` CLI（JSON-RPC over stdio） | 替代 `deepseek-harness-sdk` Python 包 |
| 测试 | Vitest + Playwright Test | 替代 pytest / pytest-playwright |
| 质量 | ESLint（typescript-eslint）+ Prettier | |

## 目录结构

```
src/
├── cli/             Commander 命令入口
├── server/          Fastify 应用
│   ├── routes/      HTTP 路由（按领域拆分）
│   ├── middleware/  Host/Origin/CSP/限制
│   └── services/    后台操作、构建部署、性能工程桥接
├── core/
│   ├── config/      Pydantic 配置模型的 TypeScript 迁移
│   ├── storage/     state.sqlite3 与跨进程文件锁
│   ├── history/     历史记录删除/合并/快照
│   ├── scheduler/   任务状态机与系统切换
│   └── artifacts/   产物路径安全
├── ssh/             ssh2 连接、SFTP、SOCKS5、远端 RPC
├── build/           本地/远程构建、三种源码同步、部署
├── performance/     性能工程（controller/harness/mcp/memory/...）
├── reports/         UnixBench 解析、聚合、Excel
├── adapters/        测试框架适配器（unixbench）
└── shared/          错误、JSON、异步工具
remote/             远端 Python 执行器（原样复用）
public/             前端静态资源（原样复用）
templates/          Excel 模板
tests/unit|integration|e2e|python
```

## 关键决策

### 1. 配置校验显式实现，而不是套用 Zod 模型

Pydantic 的错误定位（`machines[0].systems[1].ssh.password`）被 Web 表单直接消费，
且 Pydantic 的宽松类型转换（`"22"`→22、`true`→1、`22.0`→22 但拒绝 `22.5`、
`StrictStr` 只接受字符串、`StrictBool` 拒绝 `0/1`）必须逐条复刻。
Zod 的默认语义不同，错误文案也无法逐字段对齐，因此 `core/config/index.ts`
用显式校验函数实现，并在单元测试中逐条覆盖原 pytest 用例。

### 2. YAML 使用 failsafe 解析 + PyYAML 标量解析

原实现用 `PyYAML.safe_load`（YAML 1.1）。要点：

- `yes/no/on/off` 是布尔；`0001` 是整数 1（`boot_entry` 必须加引号，校验层再报错）；
- `1_000`、`0x1f`、`0b101`、`1:30` 是数字；`0o17` 是字符串；
- 重复键后者覆盖前者；
- `2020-01-01` 在 PyYAML 中解析为 `datetime.date`，但配置层不接受该类型，
  这里保留为字符串并在校验层拒绝或接受字符串形态。

`yaml` 包默认 YAML 1.2 语义，因此用 `schema: 'failsafe'` 关闭其标量解析，
再按 PyYAML 规则自行解析 plain scalar（`core/config/yaml.ts`）。

### 3. 跨进程锁使用 `flock(1)` 子进程

Python 用 `fcntl.flock`。Node 无内置 flock，原生模块（fs-ext）需要 node-gyp 编译，
不适合"npm 安装即可用"的目标。实现用 `flock -n <file> sh -c 'echo LOCKED; exec cat'`
子进程持有锁，与 Python 的 `flock` 完全互斥（同一 `flock(2)` 系统调用语义）。
子进程在进程退出时随管道关闭而释放。

### 4. SQLite 使用 `node:sqlite`

Node ≥ 22.5 内置 `node:sqlite`（本项目要求 ≥ 24.22.3，稳定）。与 Python 的差异：

- `PRAGMA journal_mode=WAL`、`foreign_keys=ON` 完全一致；
- 事务用显式 `BEGIN IMMEDIATE`/`COMMIT` 复刻 Python 的 `with self.db:` 语义；
- 超出 `Number.MAX_SAFE_INTEGER` 的整数需要 `StatementSync.setReadBigInts(true)`，
  不能依赖默认转换（见下条）。

### 5. 纳秒时间戳必须无损

源码同步清单包含 `st_mtime_ns`（如 `1750000000123456789`），超过 JS 安全整数。
`shared/json.ts` 提供 `parseJsonLossless`/`stringifyJsonLossless`：超出安全范围的
整数以 `BigInt` 承载，序列化时写回整数字面量。清单、远端状态文件和指纹计算
一律走这两个函数。

### 6. DeepSeek Harness 通过官方 `dsh` CLI 的 JSON-RPC 协议接入

原实现用 `deepseek-harness-sdk`（Python）。官方 JavaScript 侧没有等价的
"SDK 包"，但运行时 `@deepseek-ai/dsh` 暴露同一套 stdio JSON-RPC 协议
（`initialize`、`session/prompt`、`session/resume`、`session/query`、
notification 流）。`performance/harness.ts` 直接实现该协议：

- 启动 `dsh --profile sdk-preset --patch <profile.yml>`，`DSH_HOME` 指向任务私有目录；
- `initialize` 传入 provider/model/reasoning effort/base URL/API key（经环境变量）；
- 通过 `--patch` 声明 AutoBench MCP（`node dist/performance/mcp/main.js <socket>`）
  与模型重试策略，保持 `sdk-preset` Profile 的原生工具；
- 会话事件解析 `assistant/message`、`tool/call`、`tool/result`、`compaction/end`；
- 用户问答走 JSON-RPC `request` → `user_question`。

运行时定位顺序：`AUTOBENCH_DSH_BIN` → Python venv 中已安装的
`share/autobench/node_modules/.bin/dsh` → `node_modules/.bin/dsh`（npm 安装时作为
可选依赖）→ `dsh`（PATH）。缺少 `sdk-preset` 时不做降级。

### 7. rsync / git / scp 增量同步复用已认证 SSH 连接

原实现通过 `socket.send_fds` 把 rsync 的远端管道交回 AsyncSSH 的 `conn.run`，
使 rsync 复用同一 SSH 连接（含代理、主机密钥校验）。
Node 侧实现相同语义：用 `net.Socket` 的 `socketpair`-like 方式创建 unix socket
对，本地 `rsync -e "node rsh-helper.js <fd>"` 的远端 stdin/stdout 通过辅助进程转化为
Unix socket 上的一对文件描述符传给主进程，主进程把这两个流桥接到 `ssh2`
的 `exec` 通道（`stream.pipe` 双向）。rsync 的 remote-shell 参数原样传递给远端
`rsync --server`，不做静默降级。

### 8. 前端与协议字段保持 snake_case

所有 JSON 字段、SQLite 列名、结果目录结构保持原样（`run_id`、`plan_name`、
`cancel_requested`、`boot_entry` 等），避免前端与历史数据的双重适配。
TypeScript 内部用同名属性，不做 camelCase 转换。

### 9. 取消语义

Python 用 `asyncio.CancelledError` 与 `asyncio.timeout`。Node 侧统一：

- 所有长操作接受 `AbortSignal`；
- 取消后只做"已提交操作的状态核对"，绝不盲目重放（与 Python 的
  `UncertainSubmission` 语义一致）；
- 进程退出时 `SIGINT`/`SIGTERM` 只停止本地循环，远端 systemd 任务继续运行。

### 10. 远端执行器原样复用

`remote/remote_runner.py` 与 `remote/build_worker.py` 从原项目逐字节复制，
保持 Python 3.8+ 与标准库依赖。Node 控制端通过
`python3 -c <source> <action> <json>`（多行脚本不进入进程参数）调用，
`stage` 动作把 JSON 从 stdin 传入。

## 迁移阶段

0. 基线与分析（完成）
1. 工程基建 + 核心数据模型/配置/错误（进行中）
2. SQLite、历史记录、报告
3. SSH/SFTP 与远端协议
4. 调度器与系统切换
5. 构建部署与三种源码同步
6. 性能工程（Harness、MCP、Agent 控制器）
7. Web 与 CLI
8. 验收、清理 Python 控制端、更新 CI/文档
