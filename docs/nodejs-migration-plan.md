# AutoBench Node.js 迁移方案

## 1. 目标与约束

把本地控制端从 Python 迁移到 Node.js + TypeScript，同时保持：

- CLI 命令与参数、退出码；
- HTTP API（URL、方法、字段、状态码、错误信封）；
- YAML 配置文件语义（PyYAML 1.1 标量规则）；
- SQLite 状态库（`state.sqlite3`、`performance/tasks.sqlite3`）与历史记录；
- 结果目录结构、Excel 报告模板与批注；
- 原生 ES Modules 前端（零改造）；
- 远端 Python 执行器（`remote_runner.py`、`build_worker.py`）原样复用。

## 2. 技术栈

| 模块 | 选型 | 说明 |
| --- | --- | --- |
| 运行时 | Node.js ≥ 24.22.3 | `node:sqlite` 稳定、ESM 原生 |
| 语言 | TypeScript strict + `noUncheckedIndexedAccess` | 禁止 `any`/`@ts-ignore` |
| HTTP | Fastify 5 | 与 FastAPI 语义对齐的钩子 |
| 校验 | Zod 4 + 手写 Pydantic 等价校验 | 错误路径兼容 |
| CLI | Commander 15 | 参数形态与 Typer 对齐 |
| SQLite | `node:sqlite` | schema 逐字一致 |
| SSH/SFTP | ssh2 | 替代 AsyncSSH |
| SOCKS5 | socks | ssh2 的 SOCKS 支持 |
| YAML | yaml（failsafe + 自定义解析） | 复刻 PyYAML 1.1 |
| Excel | ExcelJS | 填充原 `.xlsx` 模板 |
| MCP | 官方 `@modelcontextprotocol/sdk` | 17 个工具 |
| Agent | `dsh` stdio JSON-RPC | 官方 CLI + `sdk-preset` |
| 测试 | Vitest + Playwright Test | 单元/集成/E2E |

## 3. 目录结构

```text
src/
├── cli/                # Commander 入口与命令实现
├── shared/             # 错误、无损 JSON、异步、shell、路径
├── core/
│   ├── config/         # 模型、PyYAML 兼容解析、归档检查
│   ├── storage/        # SQLite、跨进程 flock
│   ├── artifacts/      # 产物路径安全
│   ├── history/        # 删除/合并/指纹/恢复
│   └── scheduler/      # 调度器与系统切换
├── ssh/                # 连接、SFTP、远端协议
├── adapters/           # UnixBench
├── build/              # 本地/远程构建、三种同步、部署
├── reports/            # UnixBench 解析/聚合/Excel
├── performance/        # controller、harness、mcp、store、memory…
└── server/             # Fastify 应用、路由、服务、中间件
```

## 4. 关键架构决策

1. **依赖注入而非全局单例**：调度器、控制器、构建层都接收 `Deps`，测试注入假远端；
   生产由 `src/server/routes/*` 组装，避免 `controller → server` 循环依赖。
2. **跨进程锁用 `flock(1)` 子进程**：Node 无 `fcntl`，用 `flock` 命令持有文件描述符，
   与 Python 的 `fcntl.flock` 完全互斥。
3. **无损 JSON**：`st_mtime_ns` 超过 `Number.MAX_SAFE_INTEGER`，用 BigInt 感知的
   解析/序列化，并复刻 Python `json.dumps` 的浮点与键序。
4. **rsync 复用 SSH 连接**：用 unix domain socket 桥接本地 rsync 与已认证的
   `ssh2` 通道，不额外建立 SSH 连接、不降级为全量上传。
5. **Harness 直接走 JSON-RPC**：不依赖不存在的 JS SDK，直接与官方 `dsh` CLI
   的 stdio JSON-RPC 交互（`initialize`/`session/prompt`/`session/resume`/通知）。
6. **远端执行器保持 Python**：被测系统无需 Node.js；控制端用 `python3 -c <source>` 调用。
7. **Excel 语义兼容**：比较单元格值、批注、行/列结构，而非二进制哈希。

## 5. 迁移阶段

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 0 | 基线与依赖验证 | ✅ |
| 1 | 工程基建、配置、错误 | ✅ |
| 2 | 存储、历史、报告 | ✅ |
| 3 | SSH/SFTP 与远端协议 | ✅ |
| 4 | 调度器与系统切换 | ✅ |
| 5 | 构建部署与三种同步 | ✅ |
| 6 | 性能工程、Harness、MCP | ✅ |
| 7 | Web API、CLI、浏览器测试 | ✅ |
| 8 | 验收、移除 Python 控制端、CI | 🚧 |

## 6. 测试策略

- **单元测试**：纯函数与模块契约（Vitest）。
- **集成测试**：临时 SSH 服务器（AsyncSSH fixture）+ 模拟远端 + 真实 Fastify `inject`。
- **差分测试**：同一输入分别运行 Python 与 TypeScript，比较 JSON、指纹、
  SQLite 行、Excel 单元格（本机存在参考仓库时运行，否则跳过）。
- **E2E**：Playwright 驱动真实服务与 Chromium，只访问只读页面。
- **真实环境验收**：单独文档化的手工流程，不在自动化测试中连接真实机器。
