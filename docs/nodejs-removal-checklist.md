# 移除 Python 控制端检查清单

本文件记录迁移完成后删除本地 Python 控制端时需要的步骤与验证，避免误删远端执行器。

## 必须保留

- `remote/remote_runner.py`（远端 systemd 托管脚本，被测端运行）
- `remote/build_worker.py`（远端构建助手）
- `tests/python/ssh_test_server.py`（集成测试的 AsyncSSH 服务器，仅测试用）
- `tests/python/` 下针对远端两个脚本的 pytest 用例（迁移后放这里）
- `templates/unixbench.xlsx`（Excel 报告模板）
- `public/`（Web 前端，原样复用）
- `examples/autobench.yaml`

## 需要删除

- `src/autobench/`（除 `remote_runner.py`、`build_worker.py` 已复制到 `remote/` 之外的全部模块）
- `tests/test_*.py` 中对应本地控制端的用例（`test_cli.py`、`test_config.py`、`test_history.py`、
  `test_reports.py`、`test_scheduler.py`、`test_ssh.py`、`test_storage.py`、`test_web.py`、
  `test_web_browser.py`、`test_performance.py`、`test_runner.py`）
- `tests/conftest.py`（本地控制端 fixture）
- `pyproject.toml` 中的本地控制端依赖与 `[project.scripts] autobench` 入口；
  只保留远端执行器所需的 `pytest` + `asyncssh` 测试依赖（可用单独的 `tests/python/requirements.txt`）

## 删除前必须完成的验证

1. `npm run build` 成功，`node dist/cli/entry.js --help` 输出全部 9 个命令。
2. `npm run typecheck`、`npm run lint`、`npm run format:check` 全部通过。
3. `npm test` 全部通过（单元 + 集成；含 Python 差分测试，需本机存在参考仓库时才运行）。
4. `npm run test:e2e` 通过（Playwright 11 项，含 SSH 握手超时、启动、服务重启后恢复和取消）。
5. `python3 -m pytest tests/python -q` 通过（远端执行器回归）。
6. 用一份真实配置执行 `autobench validate` / `discover`（只读探测）确认 CLI 行为。
7. 检查 `git grep -n "autobench\."` 不再有 TS 代码依赖 Python 模块。

## 差异说明

- 原 Python 控制端通过 FastAPI + uvicorn 提供 Web 服务；Node 版使用 Fastify，
  HTTP 契约（路由、错误信封、静态资源、CSP）保持一致，前端代码零改动。
- 原 Python 版通过 DeepSeek Harness Python SDK 启动 `dsh`；Node 版直接以 stdio
  JSON-RPC 驱动同一官方 CLI，`sdk-preset` profile 与 MCP 配置逻辑保持一致。
- 本地 SQLite schema、YAML 语义、结果目录布局、Excel 报告结构保持逐字兼容。
