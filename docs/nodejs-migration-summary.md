# AutoBench Node.js + TypeScript 重构总结

## 1. 结论

本地控制端已迁移到 Node.js 和 TypeScript。CLI、HTTP API、YAML 配置、SQLite 状态库、
结果目录与 Excel 报告已通过下列本地检查。原生 ES Modules 前端和远端 Python 执行器
（`remote/remote_runner.py`、`remote/build_worker.py`）沿用原版。被测系统无需安装 Node.js。
真实系统切换和远端托管任务仍需在专用环境验收。

## 2. 架构变化

| 层 | 迁移前 | 迁移后 |
| --- | --- | --- |
| CLI | Typer（Python） | Commander（TypeScript，`src/cli/`） |
| HTTP | FastAPI + uvicorn | Fastify 5（`src/server/`） |
| 配置 | Pydantic + PyYAML | 手写模型校验 + PyYAML 1.1 兼容解析（`src/core/config/`） |
| 存储 | sqlite3 + fcntl.flock | `node:sqlite` + `flock(1)` 子进程（`src/core/storage/`） |
| SSH/SFTP | AsyncSSH + python-socks | ssh2 + socks（`src/ssh/`） |
| 调度 | asyncio | Promise + AbortController + 状态机（`src/core/scheduler/`） |
| 构建部署 | subprocess + tarfile | `child_process` + `tar` 流 + ssh2 通道（`src/build/`） |
| 报告 | openpyxl | ExcelJS（`src/reports/`） |
| 性能工程 | deepseek-harness-sdk | 直接驱动官方 `dsh` stdio JSON-RPC（`src/performance/`） |
| MCP | FastMCP（Python） | 官方 `@modelcontextprotocol/sdk` |
| 前端 | 原生 ES Modules | 原样复用（`public/`，零改动） |
| 远端执行器 | Python | Python（原样复用，`remote/`） |

## 3. 数据与协议兼容性

- **YAML**：复刻 PyYAML 1.1 标量语义（`yes/on/0001/1:30`、下划线数字、六十进制、
  `.inf/.nan`、块标量、重复键），含 `boot_entry` 前导零与引号往返测试。
- **SQLite**：`state.sqlite3` 与 `performance/tasks.sqlite3` 的表结构、索引、PRAGMA、
  权限、事务顺序逐字一致；跨进程锁与 Python `fcntl.flock` 互斥（真 Python 差分测试）。
- **事件顺序与合并指纹**：`run_merges.sources` 编码、事件排序键、`group_fingerprints`
  与 Python 逐字节一致（差分测试）。
- **无损 JSON**：`st_mtime_ns` 等超过 2^53 的整数用 BigInt 保真，含 Python 读回验证。
- **rsync**：通过 unix socket 桥接本地 rsync 与已认证的 ssh2 通道，不新增 SSH 连接，
  保留增量与删除语义；git 与 scp 方式同样复用已认证连接。
- **Excel**：值、批注、语义样式、行列坐标、列宽、冻结窗格、自动筛选与 Python
  openpyxl 输出逐项相等（6 组输入差分）。

## 4. 测试结果

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| 单元 + 集成（Vitest） | `npm test` | 25 文件 / **620 passed, 1 skipped** |
| 浏览器验收（Playwright） | `npm run test:e2e` | **11 passed** |
| 远端执行器（pytest） | `python3 -m pytest tests/python -q` | umask 002、022 下各 **227 passed** |
| 类型检查 | `npm run typecheck` | 通过（含 e2e DOM tsconfig） |
| Lint | `npm run lint` | 通过 |
| 格式 | `npm run format:check` | 通过 |
| 构建 | `npm run build` | 通过 |
| 打包安装 | `npm pack` + 干净目录 `npm install` | `autobench version`/`--help` 正常 |

本次复测使用 Node.js 26.13.1、Python 3.13、原 Python 仓库和本地 DSH 运行时。
唯一跳过的用例仅在缺少参考仓库时运行。报告差分测试已实际执行。
差分测试覆盖配置指纹、SQLite 共享读写、
`scrub`/`sensitive_env`/`base_url`、报告 JSON、Excel 单元格、Python 读回无损 JSON。

### 2026-12-16 审查后复测

- 独立 CLI 进程验证 UnixBench 注册、退出码、暂停、取消和监听地址校验。
- 35 项调度测试覆盖机器锁冲突、停止、启动回执丢失、历史配置、分阶段上传、
  产物确认和共享 GRUB 菜单。已保存提交意图但缺少远端证据时，控制器保持暂停，禁止自动重放。
- Chromium 通过实际 Web 服务启动任务、在服务重启后恢复控制，并验证远端只启动一次。
  另有独立的取消用例。SSH/SFTP 使用本机 AsyncSSH 服务，任务状态由模拟程序维护。
- 验证主机别名、否定规则、端口、哈希、吊销条目和多把私钥。传输中途断线时，
  未完成的 SFTP 读写和后续请求会报告连接丢失。
- 使用接受 TCP 连接但不回复 SSH 握手的本地服务复现 Web 崩溃。修复后由 `ssh2`
  统一控制握手超时，连接检查会显示“SSH 握手超时”，同一 Web 进程可继续响应请求。
- 文件预览最多读取 256 KiB 加一个字节。源码包和结果 ZIP 采用流式处理。
  已在 V8 老生代上限为 64 MiB 的进程中验证 128 MiB 测试文件，Python `zipfile`
  能独立读取中文路径并通过 CRC 检查。源码包保留 `tar` 默认的 1000 倍解压比例上限。

## 5. 需要真实环境验证的项目

自动化测试不连接真实机器、不重启主机、不修改 UEFI/GRUB、不调用付费模型。以下项目
需要在专用测试环境中人工验收（流程见 README「真实环境验收」）：

1. 多系统 UEFI BootNext / GRUB `next_entry` 真实切换与回滚。
2. 真实 SSH 目标机的 systemd 任务托管、断线后远端继续执行、`resume` 接管。
3. 真实 rsync/git/scp 大仓库增量同步与中断恢复。
4. 真实远端构建与部署命令（含 EFI 启动项检查）。
5. 真实 DSH 模型服务的长对话、上下文压缩后恢复、MCP 全链路操作。
6. 真实历史数据库的只读兼容性抽查（迁移测试只用临时数据库）。

## 6. 剩余风险

1. **取消语义**：Python 的 `asyncio.Task.cancel` 可在任意 `await` 点中断；Node 侧用
   `AbortSignal` + 协作式检查，取消后动作可能运行到下一个检查点才结束。所有可恢复
   操作都有持久 ID，恢复时先核对已有任务。
2. **Excel 表示层差异**：exceljs 的批注作者固定为 `Author`、字符串走 `sharedStrings`、
   不为每个明细页写 `_xlnm._FilterDatabase` 定义名。可见内容与语义样式已逐项验证一致。
3. **SFTP 读取窗口**：为兼容 AsyncSSH fixture 与 ssh2，输出读取用 128 KiB 分片
   （Python 用 256 KiB），只影响往返次数。
4. **dsh 协议**：依赖官方 `dsh 0.3.0-rc.2` 的 `sdk-preset` 与 stdio JSON-RPC 行为；
   升级运行时需要重新验证（`tests/integration/performance-harness.test.ts` 会实际启动 dsh）。
5. **跨平台**：控制端按 Linux 设计（`flock(1)`、`systemd`、UEFI 工具），未在 macOS/Windows 验证。

## 7. 后续可选工作

- 增加「真实 dsh + 假模型端点 + MCP socket」的控制器全链路冒烟测试。
- 为性能工程补充长时间运行的 soak 测试。
- 若官方提供稳定的 JavaScript Harness SDK，可替换当前的直接 JSON-RPC 实现。
