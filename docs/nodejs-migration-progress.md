# AutoBench 迁移进度

最后更新：阶段 1（工程基建与核心配置）进行中。

## 状态总览

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 0 | 项目分析、基线测试、依赖验证 | ✅ 完成 |
| 1 | Node/TS 工程、核心模型、配置系统、错误类型 | 🚧 进行中 |
| 2 | SQLite 存储、历史记录、报告 | 🚧 进行中 |
| 3 | SSH/SFTP、远端执行器接入 | ⬜ 未开始 |
| 4 | 调度器、系统切换、恢复 | ⬜ 未开始 |
| 5 | 构建部署、三种源码同步 | ⬜ 未开始 |
| 6 | 性能工程、DeepSeek Harness、MCP | ⬜ 未开始 |
| 7 | Web API、CLI、浏览器测试 | ⬜ 未开始 |
| 8 | 验收、移除 Python 控制端、CI | ⬜ 未开始 |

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
- `src/core/config/types.ts`：配置数据模型（含稀疏 SSH override）。
- `src/core/config/yaml.ts`：PyYAML 1.1 标量语义 + 重复键检测 + 块标量渲染。
- `src/core/config/index.ts`：完整配置校验与加载、源码归档安全检查（tar/gz）。
- `src/core/storage/locks.ts`：基于 `flock(1)` 的跨进程文件锁。
- `src/core/storage/store.ts`：`state.sqlite3` 兼容存储。
- `src/core/artifacts/index.ts`：产物路径安全。
- 单元测试 `tests/unit/config.test.ts`：71 项通过（覆盖 init_command、plan_name、
  warmup、环境变量、归档安全、YAML 标量、SSH/代理校验、boot_entry 重复检测）。

下一步：

- `tests/unit/storage.test.ts`（run 创建、冻结配置、事件、取消、快照脱敏、跨进程锁互斥）。
- 报告系统（UnixBench 解析与 Excel 导出）与差分测试。
