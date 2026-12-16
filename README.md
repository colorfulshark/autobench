# AutoBench

<p align="center">
  <strong>面向多系统环境的自动化、可断点恢复 Linux 性能基准测试编排工具</strong>
</p>

<p align="center">
  <a href="https://github.com/colorfulshark/autobench/actions/workflows/tests.yml"><img src="https://github.com/colorfulshark/autobench/actions/workflows/tests.yml/badge.svg" alt="CI Tests"></a>
  <img src="https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-brightgreen" alt="Node.js ^24.22.3 || >=26.13.1">
  <img src="https://img.shields.io/badge/benchmark-UnixBench-informational" alt="Benchmark: UnixBench">
  <img src="https://img.shields.io/badge/UI-Fastify%20%2B%20ES%20Modules-0b6bcb" alt="Web UI: Fastify + ES Modules">
</p>

AutoBench 通过 SSH/SFTP 在多台物理机或虚拟机上自动调度性能测试，支持**在同一台机器的多个 UEFI 操作系统或共享 GRUB 启动项之间自动切换、构建、预热、多轮执行并安全回收原始结果**。内置零前端构建依赖的中文 **Web 测试工作台** 与 **UnixBench 多组对比报告（网页 + Excel）**，即使本地控制端断网、退出或重启，远端由 `systemd` 托管的测试任务仍会继续执行，并可通过 `resume` 无缝接管。

---

## 目录

- [核心特性](#核心特性)
- [工作原理](#工作原理)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [CLI 命令参考](#cli-命令参考)
- [配置说明](#配置说明)
- [Web 管理台与对比报告](#web-管理台与对比报告)
- [性能工程](#性能工程)
- [结果归档结构](#结果归档结构)
- [可靠性与故障恢复](#可靠性与故障恢复)
- [测试与开发](#测试与开发)

---

## 核心特性

- **多系统 UEFI / GRUB 自动切换**
  - 基于 `efibootmgr` 写入一次性 `BootNext` 切换独立 UEFI 启动项；支持共享同一 UEFI 入口的多系统 **GRUB 菜单**（支持传统 `grub.cfg` 与 BLS，通过 `grub-editenv` / `grubby` 设置一次性 `next_entry`）。
  - 重启后通过内核 `boot_id`、UEFI `BootCurrent` 及实际启动内核映像进行多重核验，避免误操作或错误启动项继续推进。
- **断线不中断、状态可恢复**
  - 远端编译与测试以独立 `systemd-run` 临时服务（`autobench-<JOB_ID>.service`）托管运行；控制端 Ctrl-C、退出或 SSH 断线不会终止远端任务。
  - 本地使用 SQLite（目录权限 `0700`，库文件 `0600`）冻结运行配置与任务状态，支持断线指数退避重连、任务恢复（`resume`）、只读状态查看（`status`）、仅回收产物（`fetch`）以及持久化取消（`cancel`）。
- **严谨的构建隔离与预热机制**
  - 本地源码压缩包按 SHA-256 校验并防止路径越界、符号链接或重复条目；同一次运行中同一「机器 / 系统 / 测试配置」仅编译一次，正式轮次与预热共用构建产物并在独立工作目录运行。
  - 默认开启预热轮次（可配置关闭），预热结果单独清理且不计入 `repetitions` 统计；支持每轮前配置稳定等待时间（`settle_seconds`）。
- **灵活的 SSH 认证与 SOCKS5 代理**
  - 支持私钥、SSH Agent 与密码认证，支持机器级默认配置与系统级细粒度覆盖；支持按机器或系统开关主机密钥校验（`verify_host_key`），适配同 IP 多系统共享场景。
  - 原生支持通过已有 SOCKS5 服务（含可选用户名/密码认证）执行 SSH、SFTP 与重连。
- **开箱即用的 Web 工作台与 Excel 对比报告**
  - 通过 `autobench web` 启动内置中文测试工作台（基于 Fastify 与原生 ES Modules，无需前端构建）。
  - 提供五步引导配置、YAML 源码双向编辑、一键连接/环境/UEFI/GRUB 探测、多历史记录合并对比，以及按并发度拆分的 **UnixBench 得分报告与标准化 `.xlsx` 导出**。

---

## 工作原理

```mermaid
flowchart LR
    C["控制端 (CLI / Web UI)<br/>SQLite 状态冻结 · 调度器"] -->|SSH / SFTP<br/>可选 SOCKS5 代理| E
    subgraph Target["目标主机（多 UEFI / GRUB 系统）"]
        direction TB
        E["环境自检<br/>efibootmgr / GRUB / 工具链"] --> B["单次编译构建<br/>systemd-run 托管"]
        B --> W["稳定等待 → 预热测试<br/>（结果不归档）"]
        W --> R["稳定等待 → 正式轮次 1..N<br/>独立工作目录与环境记录"]
        R --> S["SFTP 断点续传 + SHA-256 校验<br/>原子提交至本地结果目录"]
        S -->|BootNext / GRUB next_entry| N["重启并校验新系统"]
    end
```

---

## 环境要求

| 角色                   | 必需环境                                                     | 说明                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **控制端（本地）**     | Linux、Node.js **24.22.3 至 24.x 最新版，或 ≥ 26.13.1**、npm | 运行 `autobench` CLI 或 Web 服务（npm 包）；控制端不再依赖本地 Python                                                                         |
| **被测端（远端系统）** | Python **≥ 3.8**、systemd **≥ 240**、SSH/SFTP、`efibootmgr`  | 每个待测操作系统均需满足                                                                                                                      |
| **UnixBench 构建依赖** | `make`、GCC（或通过 `make_args` 指定的编译器）、Perl         | 以及所选 UnixBench 源码版本要求的其他工具                                                                                                     |
| **远端权限**           | `root` 登录，或具备**非交互免密 `sudo`** 权限的测试用户      | 管理命令包括 `systemd-run`、`systemctl`、`efibootmgr` 及 GRUB 工具（`grub-probe`/`grub-editenv`/`grubby`）；测试进程仍以 SSH 登录用户身份执行 |

> **说明**：多系统可各自拥有独立的 UEFI 启动项，也可以共享同一 UEFI 启动项下的 GRUB 菜单；各系统之间的本地测试目录无需共享。

---

## 快速开始

### 1. 安装

```bash
git clone https://github.com/colorfulshark/autobench.git
cd autobench

# 安装依赖并构建
npm ci
npm run build

# 全局链接后即可直接使用 autobench 命令
npm link
autobench --help
```

也可以不链接，直接用 `node dist/cli/entry.js` 或 `npx autobench` 运行。开发时可用 `npm run dev -- --help` 从 TypeScript 源码直接运行。

### 2. 准备配置文件与源码包

1. 将固定版本的 UnixBench `tar` / `tar.gz` 源码包放到本地目录（例如 `sources/unixbench.tar.gz`）。
   - 支持上游完整仓库包或仅含 `UnixBench` 子目录的压缩包；AutoBench 会自动查找唯一同时包含 `Run` 与 `Makefile` 的目录，也可通过 `source_subdir` 显式指定。
2. 复制示例配置：

```bash
cp examples/autobench.yaml my-bench.yaml
```

### 3. 方式 A：通过 Web 工作台配置与运行（推荐）

```bash
autobench web --config my-bench.yaml --open-browser
```

打开浏览器后即可通过五步向导填写机器连接、**连接测试**、**自动识别 UEFI / GRUB 启动项**、勾选 UnixBench 测试项并启动测试。默认仅监听 `127.0.0.1:8765`；如需局域网访问：

```bash
autobench web --host 0.0.0.0 --port 8765
```

### 4. 方式 B：通过 CLI 发现、校验并运行

```bash
# 1) 探测目标机器当前系统的 UEFI/GRUB 启动项（只读，不重启）
autobench discover my-bench.yaml --machine server01

# 2) 根据 discover 输出填好 boot_entry / grub_entry 后，校验配置与源码包
autobench validate my-bench.yaml

# 3) 检查各机器当前系统前置条件与合并后的环境变量
autobench doctor my-bench.yaml

# 4) 冻结配置并启动测试矩阵
autobench run my-bench.yaml
```

`run` 启动时会打印 `Run ID`（如 `2026-11-03_14-30-25`）和本地状态目录。若控制端意外中断，可随时恢复：

```bash
autobench status 2026-11-03_14-30-25
autobench resume 2026-11-03_14-30-25
```

---

## CLI 命令参考

| 命令                          | 用途                                                | 常用选项                                                                                           |
| ----------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `autobench web`               | 启动内置中文 Web 测试工作台                         | `--config`、`--state-dir`、`--host`（默认 `127.0.0.1`）、`--port`（默认 `8765`）、`--open-browser` |
| `autobench discover <config>` | 只读读取远端当前 UEFI/GRUB 条目及基础环境（不重启） | `--machine <id>`                                                                                   |
| `autobench doctor <config>`   | 校验当前系统依赖并输出各系统的合并环境变量          | `--machine <id>`                                                                                   |
| `autobench validate <config>` | 校验 YAML 语法、源码包安全性/SHA-256 及本地密钥路径 | —                                                                                                  |
| `autobench run <config>`      | 冻结配置、创建 Run 并执行完整测试矩阵               | —                                                                                                  |
| `autobench status <run_id>`   | 读取本地 SQLite 中的运行状态（不连接远端）          | `--state-dir <path>`                                                                               |
| `autobench resume <run_id>`   | 接管未完成任务并按冻结配置继续调度与回收            | `--state-dir <path>`                                                                               |
| `autobench fetch <run_id>`    | 仅收集远端已封存产物，不提交新测试、不切换系统      | `--state-dir <path>`                                                                               |
| `autobench cancel <run_id>`   | 持久化取消请求、终止可达的远端任务树并回收已有产物  | `--state-dir <path>`                                                                               |
| `autobench version`           | 输出当前安装的 AutoBench 版本                       | —                                                                                                  |

> 本地默认状态目录为 `~/.local/state/autobench`。若配置中使用了自定义 `policy.state_dir`，执行 `status` / `resume` / `fetch` / `cancel` 时需传入相同的 `--state-dir`。当存在失败或未完成任务时，命令以非零状态码退出。

---

## 配置说明

完整注释示例见 [examples/autobench.yaml](examples/autobench.yaml)。配置文件中的所有本地相对路径均以 **YAML 文件所在目录** 为基准；`remote_dir` 相对路径以**远端登录用户的 `$HOME`** 为基准。

<details>
<summary><strong>核心配置结构示例与默认调度策略（点击展开）</strong></summary>

```yaml
version: 1
policy:
  plan_name: 'Kernel Comparison'
  state_dir: ~/.local/state/autobench
  output_dir: ./results
  parallel_machines: 4
  poll_interval: 10
  settle_seconds: 60
  reconnect_timeout: 900
  boot_timeout: 600
  connect_timeout: 15

machines:
  - id: server01
    ssh:
      host: 192.0.2.10
      port: 22
      username: bench
      known_hosts: ~/.ssh/known_hosts
      verify_host_key: true
      client_keys: [~/.ssh/id_ed25519]
      agent: true
    remote_dir: .local/state/autobench
    systems:
      - id: ubuntu
        boot_entry: '0001'
        env:
          PATH: /usr/local/bin:/usr/bin:/bin
      - id: debian
        boot_entry: '0001'
        grub_entry: 'gnulinux-debian-advanced>gnulinux-6.1-debian'

benchmarks:
  - id: unixbench-default
    type: unixbench
    source_archive: ./sources/unixbench.tar.gz
    make_args: ['CC=gcc', 'CFLAGS=-O2']
    args: ['-c', '1', '-c', '8']
    tests: []
    repetitions: 3
    warmup: true
    build_timeout: 1800
    timeout: 21600
    env:
      OMP_NUM_THREADS: '8'
```

| 策略字段 (`policy`) | 默认值    | 说明                                                       |
| ------------------- | --------- | ---------------------------------------------------------- |
| `parallel_machines` | `4`       | 同时并发调度的机器数量上限                                 |
| `poll_interval`     | `10` s    | 轮询远端任务状态的间隔                                     |
| `settle_seconds`    | `60` s    | 预热及每轮正式测试前的系统稳定等待时间（首轮先编译再等待） |
| `reconnect_timeout` | `900` s   | SSH 断线指数退避重连的最大容忍时长（最大间隔 30s + 抖动）  |
| `boot_timeout`      | `600` s   | 系统重启与启动核验等待超时                                 |
| `connect_timeout`   | `15` s    | SSH 握手及 SOCKS5 代理建连超时                             |
| `build_timeout`     | `1800` s  | 单次基准编译超时（位于 `benchmarks[]`）                    |
| `timeout`           | `21600` s | 单次预热或正式轮次测试超时（位于 `benchmarks[]`）          |

</details>

### 选择参与测试的系统

在「测试配置 → 选择系统」中关闭某一行的「参与测试」，即可跳过该系统，保留其配置和顺序。保存后，对应的 `machines[].systems[].enabled` 为 `false`，省略此字段时默认参与测试。重新打开开关即可恢复。

没有启用任何系统的机器会跳过。整个计划至少要启用一个系统才能运行。修改只影响新建的测试，恢复已有运行时仍按创建时的计划执行。

### 启动后初始化命令

在「测试配置 → 选择系统」中编辑系统，在「配置选项」下填写「启动后初始化命令」。每个系统可以单独填写多行 Bash 命令。留空或省略 `init_command` 即跳过。在 YAML 中可用 `|` 保留换行。

```yaml
systems:
  - id: ubuntu
    boot_entry: '0001'
    init_command: |
      work="$HOME/bench-data"
      mkdir -p "$work"
      test -w "$work"
```

每次运行核验目标系统后，首个远端任务会在编译、预热和正式测试之前执行初始化。已处于目标系统时也会执行。同一次运行中，同一系统的启动 ID 不变时，切换测试项、开始新一轮或断线恢复都不会重复执行。保存配置、检查环境和单独构建部署不会触发初始化。

整段脚本以 SSH 登录用户身份在其主目录中运行，使用 Bash 的 `-e -o pipefail`，继承系统级 `env`。脚本中的 `cd` 和 `export` 只影响该脚本，测试所需的环境变量请在「环境变量」中填写。初始化单独使用首个测试的 `build_timeout` 时限。脚本非零退出或超时会停止该机器的后续测试，已执行的更改不会自动回滚。

只运行可信命令。项目 YAML、本地运行数据库和远端任务清单会保留脚本，请勿填写凭据。导出的配置快照省略脚本，测试结果不收录脚本的标准输出和错误输出。

### 共享 GRUB 菜单

当同一物理机的多个操作系统共用同一个 UEFI 启动项（`boot_entry`）时，可为每个系统设置不同的 `systems[].grub_entry`：

- 建议使用 GRUB 条目 ID（子菜单以 `>` 分隔，如 `advanced-id>kernel-id`）；若条目无 ID，可使用从 `0` 开始的菜单索引或唯一菜单标题。
- 传统 `grub.cfg` 与 BLS 布局均使用 `grubby --info=ALL` 检索内核，以 `--default-kernel` / `--default-index` 查询默认内核；目标系统需安装 `grubby`，并提供 `grub-probe` / `grub-editenv` 或 `grub2-*` 前缀命令。菜单和 BLS 文件用于核对真实启动标识、参数及一次性启动能力；不把 grubby 的扁平列表索引当作子菜单选择器。
- 从另一 UEFI 入口切换时，先仅设置 `BootNext` 并重启；确认启动 ID 变化、`BootCurrent` 等于目标入口且 `BootNext` 已消费后，才读取该系统的 GRUB。仅检查配置或自动识别不会重启机器，未启动系统的内核校验延后至进入该系统。
- 支持从 `\EFI\BOOT\BOOTX64.EFI` 等 fallback 入口启动后，在该入口对应的已挂载 ESP 中定位 GRUB；菜单归属不唯一时停止，不读取其他 UEFI 入口的菜单作为替代。
- 需要切换内核时，严格先写入并回读确认目标 UEFI `BootNext`，再写入并回读确认目标 GRUB `next_entry`，最后重启。即使当前已在目标 UEFI，也重新设置 `BootNext`，避免按永久 `BootOrder` 进入其他系统；不修改永久默认内核或启动顺序。
- 设置失败或重启被明确拒绝时，回滚本次的一次性选择；重启响应丢失或超时则先对账，恢复时不重复提交。控制端中断后的两阶段切换意图分别保留；回滚失败、进入错误 UEFI 或内核均停止测试。失败运行保留原记录，修复后创建新的 Run 验证。

### SSH 认证、主机密钥校验与 SOCKS5 代理

- **认证覆盖**：系统级 `ssh` 可按需覆盖机器级配置；切换纯密码登录时可显式设置 `client_keys: []`、`agent: false` 并填写 `password`；使用 `password: null` 可清除继承密码。
- **主机密钥校验**：默认启用 `verify_host_key: true`（不自动接受未知密钥，也不读取 `~/.ssh/config`）。同 IP 多系统场景可在机器级关闭 `verify_host_key: false`，或为各系统设置独立的 `host_key_alias` 并在 `known_hosts` 中分别登记指纹。
- **SOCKS5 代理**：在 `ssh.proxy` 配置 `host`、`port`（默认 `1080`）及可选 `username` / `password`（1–255 ASCII 字符）。目标域名由代理解析，系统级设置 `proxy: null` 可绕过机器代理直连。代理不可用时不回退直连。
- **凭据保护**：配置中的 SSH 与代理密码仅保存在本地 `0600` 权限 SQLite 中供 `resume` 使用；归档目录 `config.json` 会将所有密码字段脱敏为 `********`，且不会向远端测试进程传递凭据。

### 环境变量与 UnixBench 测试控制

- **合并优先级**：**systemd 服务基础环境 → 系统 `env` → 测试 `env`**。合并后的环境同时作用于编译阶段（含工具链版本采集）与每轮运行阶段。所有值按字面字符串传递，不进行 Shell 展开。
- **保留变量**：`UB_RESULTDIR`、`UB_BINDIR` 和 `MAKE` 由 AutoBench 内部管理以隔离构建与结果目录，配置文件中禁止声明这三项。如需覆盖 Makefile 编译变量，请通过 `make_args`（如 `["CC=gcc", "CFLAGS=-O2"]`）传入。
- **测试项与预热**：
  - `tests` 支持单项（如 `execl`）、组合名（如 `shell`、`fs`、`system`、`index`），默认追加在 `args` 之后；均未指定时运行完整标准 `index`。
  - 默认 `warmup: true`：每台机器的每个系统在每项测试开始前完整预热一次（`构建 → 等待 → 预热 → 等待 → 正式第 1 轮`），预热输出自动清理且不计入 `repetitions`。

---

## Web 管理台与对比报告

运行 `autobench web` 即可在浏览器中使用完整工作台：

1. **五步配置向导**：`连接机器 → 选择系统 → 设置测试 → 运行设置 → 检查运行`，右侧实时预览任务总数、系统执行顺序与轮次；支持与 **YAML 源码编辑器**无损切换（保留注释、未修改的高级配置、`null` 与空列表语义）。
2. **在线诊断与文件选择**：提供服务器端文件选择器（无需手动记忆路径）、一键**连接测试**（校验 SSH、UEFI、权限与磁盘空间）以及 **UEFI / GRUB 启动项自动识别**。
3. **运行监控与记录管理**：按状态筛选与搜索运行记录，查看实时任务阶段、可展开原始事件流、按分类预览（最大 256 KiB）或打包下载日志与结果；支持删除已封存记录或勾选多条记录**合并生成独立对比快照**。
4. **UnixBench 结果报告与 Excel 导出**
   - 按「机器 / 系统 / 测试配置」和并发数汇总各正式轮次的**系统基准总分与单项 INDEX**。在运行详情的「统计口径」中可切换平均数（默认）和中位数。预热轮次排除在外，无有效分数时显示 `N/A`，不完整范围标注 `[Partial]`。
   - 支持自由切换比较基线并查看相对变化率。导出的 `.xlsx` 对比工作簿采用当前报告的统计口径和基线，保留标准样式与批注。

### 构建部署

构建部署支持本机和局域网访问，默认监听 `127.0.0.1`。Web 服务没有内置登录验证，能访问服务的用户可以执行构建和部署命令。请仅向可信用户开放端口。

保存项目后，在「运行记录」右侧打开「构建部署」。仅构建时无需填写测试系统或基准测试。原有软件配置默认继续在本机构建。

1. 如需远程构建，点击「添加构建服务器」，填写 SSH 连接信息和远程工作根目录（默认 `~/.local/state/autobench/builds`）。「测试连接」会检查 SSH、SFTP、Python 3.8+、Bash、目录写权限和剩余空间，并列出服务器上的同步工具。构建服务器需要安装软件所需的编译工具，无需配置 UEFI、GRUB 或 sudo。
2. 点击「添加软件」，填写新名称。若项目中已有软件，可在「配置模板」中选择一项，复制其源码目录、构建和部署设置。切换模板会替换下方配置，保留新名称。保存后两份软件配置相互独立。也可以从空白配置开始，用「选择目录…」选择 **AutoBench Web 服务所在主机** 的源码目录。手动输入相对路径时以 Web 服务工作目录为基准。选择本机或已保存的构建服务器，填写多行 Bash 命令。多项软件可以共用服务器。
3. 需要部署时，从项目中参与测试的系统里选择目标，添加要传输的文件或目录，也可以填写自定义部署命令。「构建并部署」只在构建成功后进入部署阶段。构建失败或结果未知时不会切换系统或部署。

**部署前的启动项检查** 「仅部署」和「构建并部署」只核对 EFI 启动项。若与目标一致，即使当前内核与测试配置中的 GRUB 启动项不同，也会直接部署。若不一致，启用自动重启时会重启一次，进入目标 EFI 的默认 GRUB 启动项，重新核对 EFI 后再部署。未启用自动重启时会停止部署。

**远程同步** 在软件编辑器中选择远程服务器后，可为该软件单独选择「源码同步方式」。新增软件和未指定方式的旧配置均默认使用 `rsync`。三种方式共用已配置的 SSH 身份验证、主机密钥校验和 SOCKS5 代理。SFTP 用于传输清单、任务脚本和读取日志。

| 方式            | 同步内容                                                                                                                                                     | 依赖                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `rsync`（默认） | 同步本机工作树，包含未提交修改和未跟踪文件（包括 `.config`）。适合内核等文件较多的项目。                                                                     | 本机和构建服务器都需要 `rsync`                       |
| `git`           | 传输本机当前 `HEAD` 中选定目录的 Git 对象。仅包含已提交文件，任务详情显示提交 ID。未提交的修改、未跟踪文件和提交历史不会上传。子模块需排除或改用工作树同步。 | 本机和构建服务器都需要 Git，本机源码目录须有可用提交 |
| `scp`           | 同步与 rsync 相同的本机工作树，逐文件传输，适用于缺少 rsync 的服务器。                                                                                       | 构建服务器需要支持 SCP 协议的 `scp` 命令             |

三种方式均增量同步，直接传输发生变化的文件或 Git 对象。本机仅在 `policy.state_dir` 中临时保存清单等元数据，无需在 `/tmp` 生成源码归档。工具缺失或传输失败时会停止任务，保留所选方式。

默认跳过 `.git`、当前项目和构建配置文件、项目状态目录及配置的 SSH 私钥。其他敏感文件需手动排除。每行一条排除规则，支持 `*`、`?`，含斜杠的规则匹配相对路径，其余规则匹配各级文件名或目录名。仅允许指向源码树内的相对符号链接。同步会移除上一次同步过、本次清单中缺少的路径，保留远端生成的其他产物和编译缓存。例如，从 rsync 切换到 Git 后，之前同步过但未提交的 `.config` 会被移除。工作目录按项目路径和软件名称隔离。重命名软件会使用新目录，删除配置会保留远程文件。

**部署文件和目录** 在「部署配置」中点击「添加传输项」，逐项填写构建端路径和测试系统目标目录。相对源路径以实际构建目录为基准。本机构建使用 AutoBench 主机的源码目录，远程构建使用构建服务器上同步后的源码目录。两端均支持绝对路径、`~/` 和 `$HOME/`，分别按各自登录用户的主目录展开。

| 构建端文件或目录        | 测试系统目标目录 | 传输后的路径    |
| ----------------------- | ---------------- | --------------- |
| `modules/lib/modules`   | `/lib`           | `/lib/modules`  |
| `arch/x86/boot/bzImage` | `/boot`          | `/boot/bzImage` |

AutoBench 按列表顺序执行传输。构建端用 `tar -czf -` 打包，AutoBench 通过已配置的 SSH 连接流式转发，测试系统用 `tar -xzf -` 解压。无需在 AutoBench 主机保存中间归档或配置两台服务器之间的免密登录。两端需要 tar 和 gzip，目标 SSH 用户需要目标目录写权限。程序会创建缺失的目标目录，保留文件或目录原名，可能覆盖同名文件。任一项失败即停止部署，已写入的文件不会自动回滚。可在「文件传输日志」中查看各项路径、压缩字节数及错误。

**命令执行** 部署命令通过已核验的 SSH 连接在目标测试系统上执行，初始目录为 SSH 登录用户的主目录。可用 `cd` 切换到安装目录，或使用目标系统上的绝对路径。配置了传输项时，所有文件和目录传输成功后才执行脚本。也可单独执行部署命令或仅传输文件。构建和部署脚本使用 Bash 的 `-e -o pipefail`，每个脚本和每项传输最长运行 24 小时。远程软件执行「仅部署」时需要当前工作目录中有成功的构建。

**已有配置** 请检查原部署脚本中显式连接目标系统的 `ssh` 命令和依赖本机源码目录的相对路径。需要在目标系统使用的构建产物应先添加到传输列表。下表中的 `AUTOBENCH_BUILD_DIR` 指向构建服务器，测试系统可能无法直接访问该路径。

| 部署脚本环境变量                                                          | 内容                                    |
| ------------------------------------------------------------------------- | --------------------------------------- |
| `AUTOBENCH_TARGET_MACHINE`、`AUTOBENCH_TARGET_SYSTEM`                     | 部署目标的机器和系统 ID                 |
| `AUTOBENCH_TARGET_HOST`、`AUTOBENCH_TARGET_PORT`、`AUTOBENCH_TARGET_USER` | 目标系统的 SSH 地址、端口、用户名       |
| `AUTOBENCH_BUILD_HOST`、`AUTOBENCH_BUILD_PORT`、`AUTOBENCH_BUILD_USER`    | 远程构建服务器的 SSH 地址、端口、用户名 |
| `AUTOBENCH_BUILD_DIR`、`AUTOBENCH_BUILD_ID`                               | 远程源码目录的绝对路径和构建任务 ID     |

AutoBench 不会把配置中的密码或私钥注入部署脚本。服务器和软件配置保存在项目旁的 `<配置文件名>.build-deploy.yaml` 中。密码以明文存入该文件，请限制访问并避免提交到版本库。不要在脚本中输出凭据。

**取消任务** 在「最近一次任务」点击「取消任务」并确认。连接、同步、构建、切换系统、传输文件和执行部署命令期间都可以取消。取消会停止后续步骤，保留已有日志。已提交的重启无法撤回，已写入的文件和命令造成的更改不会自动回滚。请等到页面显示「已取消」后再重新执行。若连接中断导致无法确认远端进程已停止，请先在对应机器上核实任务状态。

**日志与恢复** 在「最近一次任务」查看同步统计、命令输出和退出码，长日志可以分页或下载。本机记录位于 `policy.state_dir/build-deploy/` 下。远端任务提交后由独立进程运行，SSH 中断时自动重连。服务重启或重连超时后，在原项目中点击「恢复跟踪」并确认，按原任务 ID 继续读取结果。项目及软件配置须保持不变。此操作不会重复提交构建，也不会重放已开始的部署。远程任务目录位于工作目录的同级 `jobs/<构建 ID>/`，保留原始输出和状态。

---

## 性能工程

AutoBench 将官方 `@deepseek-ai/dsh` 锁定在 `0.3.0-rc.2`。执行 `npm ci` 或全局安装 AutoBench 时，npm 会一并安装该运行时。使用 Git 同步源码时还需安装 Git。

```bash
autobench web --config my-bench.yaml --open-browser
```

AutoBench 通过 stdio JSON-RPC 启动 `dsh`，使用 [`sdk-preset` Profile](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/bundle/sdk-preset/README.md)。默认从 AutoBench 的安装位置解析依赖，与启动目录无关。仅在依赖不可用时尝试 `PATH` 中的 `dsh`。如需指定其他支持 `sdk-preset` 的可执行文件，可设置 `AUTOBENCH_DSH_BIN`，该设置优先级最高。

保存项目后，在「构建部署」右侧打开「性能工程」。进入「模型设置」，填写 API Key，测试连接并保存。默认模型为 `deepseek-v4-flash`，服务地址使用 [Anthropic Messages 兼容接口](https://api-docs.deepseek.com/guides/anthropic_api/) `https://api.deepseek.com/anthropic`。更换服务地址时需要重新输入密钥。

「推理等级」可选「模型默认」、关闭（`off`）、低（`low`）、高（`high`）或最高（`max`）。已有配置沿用模型默认值。测试连接使用当前选择，不会保存修改。保存后，任务在下次启动或恢复时使用新设置，正在运行的任务保持原有等级。

### 创建任务和评估目标

当前项目已有优化任务时，可在「新建优化任务」的「配置模板」中选择历史任务。切换模板会替换表单配置，保留新任务名称。选择「不使用模板（空白配置）」可恢复默认配置。

模板复用测试系统、优化目标系统、测试方法、关联软件、目标描述和补充资料。初始性能数据沿用原任务的选择，自动采集的任务会重新采集。若有配置项失效，页面会列出缺失项，请核对并修改。新任务需单独授权，独立保存工作记录、记忆和产物。

1. 选择参与比较的机器和系统、一个优化目标系统和一项已保存的 UnixBench 测试。可从运行记录选择初始数据。AutoBench 核对机器、启动项、测试源码、参数、环境、正式样本和指标等信息，缺失或不兼容的组会重新采集。初始数据固定，后续正式验证只复测目标系统。
2. 按需关联在「构建部署」中配置、部署到目标系统的软件。Harness 直接编辑原始源码，AutoBench 不创建工作副本，也不自动生成补丁。需要补丁时可指导 Harness 生成并指定保存位置。未关联的软件可由 Harness 自行修改、构建和部署。
3. 直接用自然语言描述优化目标，可写明比较基准、统计方式和允许的误差。例如「scaleos 单并发综合 Index 均值与 openEuler 持平，允许落后 1%」表示达到 openEuler 初始均值的 99% 或更高即可。可在补充资料中粘贴文档、链接或代码。
4. 核对权限并启动。性能工程使用 `sdk-preset` Profile 和 `danger-full-access` 权限。启动 Patch 选择与同版本 Harness Web UI 一致的默认 `standard` Agent Preset，保留原生 Shell、文件编辑、Web、Skills、Subagent 和插件管理等工具，另接入 AutoBench MCP 和模型重试策略。各任务有独立的 Harness 主目录，不继承其他 Web 实例的自定义配置。模型连接测试使用同一 Profile 下的临时无工具会话。
5. Agent 根据优化目标、最新人工指导和正式复测数据自行判断是否达标。在任务详情的「目标评估」查看判断依据和历次复测记录。目标不明确或数据不可比时，Agent 应说明原因并等待人工指导。可随时发送指导。Agent 能在当前轮通过 `get_task_context` 读取新增要求，未读取的内容会在下一轮注入。

首次启动时，AutoBench 会提供完整的任务上下文，包括目标、授权范围、测试方法、初始基线信息和补充资料。Agent 应先简述目标和分析计划，再直接读取已有基线数据或补采缺失的基线。即使选择了历史运行，也无需在开场时调用 `get_task_context` 或 `read_memory`。

后续通常只发送新增人工指导和必要的状态变化。会话压缩后，如果尚未收到完整上下文，Agent 应先调用 `get_task_context` 恢复任务信息。若压缩后本轮未调用该工具，AutoBench 会在下一轮自动提供完整上下文。需要更早的证据时可用 `read_memory` 查询。

任务不设迭代上限，会持续产生模型和测试资源开销。达标、操作受阻或手动停止时结束本次执行。暂停或停止会阻止后续操作，保留现场，不自动回滚。正式测试会暂停本地调度，已提交的远端测试可能继续执行。已提交且可恢复的远程构建会暂停跟踪。继续优化时按原 ID 接回，避免重复提交。正在部署、切换系统或执行其他无法安全中断的操作时，会等待当前操作结束。关闭浏览器后任务仍由 Web 服务执行。服务中断后请在同一项目中检查任务，确认后手动继续。已有正式运行和可恢复的远程构建按原 ID 跟踪，其他结果未知的操作由 Agent 先核对现场。恢复时需保持项目、关联软件配置和测试源码一致。

### 查看 Agent 进展

任务详情的「Agent 最新进展」显示主会话最近一条公开回复及时间。Agent 会在开始任务、执行耗时操作前和获得关键发现时汇报，持续分析期间尽量每 1～2 分钟更新一次。实际频率取决于模型和工具执行时间。等待正式测试、构建或部署时，页面根据 AutoBench 的操作状态显示执行阶段或最新测试日志。

「工作记录」默认打开「会话」，按时间展示人工指导、Agent 公开回复、问答和操作结果。每次工具调用显示一条摘要，标明已有的操作说明、目标、状态和耗时。展开可查看各阶段的时间、命令和已记录的输出。连续成功的三项及以上操作会合并显示，点击即可逐项查看。失败原因直接显示在对应操作下方。

切换到「执行轨迹」可按类型筛选原始事件，包括操作进度、执行结果、测试日志和 Agent 回复。暂停或受阻后仍可回看。页面不展示模型内部推理。

选择「查询记录」可同时查看成功和被拒绝的查询。性能数据查询会标明系统、数据来源（历史基线、采集基线或正式复测）、运行 ID 和指标数量。分批读取时会分别显示本页数量和总数。展开可查看脱敏参数和结果摘要。旧版未记录的成功查询不会补录。

### 查看注入提示词

打开任务详情，在「工作记录」的「执行轨迹」中筛选「注入提示词」，展开任一条记录即可查看 AutoBench 传给 Harness 的脱敏原文。点击「加载较早记录」可按提示词单独翻页。每条记录标明时间、轮次、阶段和触发原因，包括首次启动、记忆恢复、任务继续、状态变化、人工指导和单独的「继续执行。」。

记录以 AutoBench 调用 Harness 为准，失败后重新发送会单独记录。记录本身不代表模型已接收。Agent 主动查询的 MCP 返回值、Harness 内部消息和模型连接测试不计入任务提示词。旧版本没有保存的提示词无法追溯。

### 源码和构建

任务上下文的 `sources` 提供关联软件的原始目录、构建位置、同步方式和目标系统。请留意其他人在同一目录的改动。本地构建直接在原目录执行。远程构建复用已保存的配置和排除规则。

- 默认的 rsync 和可选的 SCP 同步工作目录，包含未提交的修改。
- 使用 Git 传输时，Agent 须先核对并提交本次修改。同步范围中存在未提交修改、删除或未忽略的新文件时，MCP 会提示 Agent 修正并重试。AutoBench 不代为提交，按检查时确定的 HEAD 传输并记录提交 SHA。独立「构建部署」的 Git 同步仍只读取 HEAD。

已有 `sdk` 任务继续时通过 `sdk-preset` 恢复原会话，未记录预设的会话采用 `standard`。更早的 JSONL 任务首次继续时会建立新会话，通过任务记忆、工作记录和正式数据恢复上下文。旧会话文件和产物仍保留。存在旧源码副本时，Agent 会同时获得 `legacy_copy` 和 `source_dir` 路径，先对比再按需迁移。AutoBench 不会自动用旧副本覆盖原始目录。

### 删除优化任务

在任务列表或详情中点击「删除」，核对任务名称、目标系统和创建时间后确认。运行中的任务请先暂停或停止。删除会永久清除本地任务记录、记忆、会话、旧源码副本和产物，请先下载需要保留的历史补丁和分析产物。原始源码和正式运行记录会保留。删除不会回滚修改、清除外部文件或取消已提交的远端作业。

### Agent 和 AutoBench MCP

采集、分析和验证阶段用于展示进度和提供建议。任务专用的 MCP 工具在各阶段均可用，仍会核对任务关联的系统、软件、运行记录及操作状态。Agent 自行安排工作，无需提交方案、补丁或配置记录才能复测。MCP 调用等待操作完成后直接返回结果，Agent 可在同一轮继续处理。需要操作测试机或改变任务状态的调用按任务内到达顺序排队。执行前会重新检查任务状态、人工指导及系统切换要求。查询测试方法、查询状态、读取正式数据和读写记忆无需排队。

`start_benchmark` 和 `build_deploy` 每次新作业都要提供任务内唯一的 `request_id`，例如 `baseline-1` 或 `kernel-build-2`。MCP 等待上限约为 24.9 天，包含排队时间。测试和构建自身的超时设置仍然生效。

- 等待超时或连接中断时，使用相同的 `request_id` 和原参数重试。已开始的操作会继续执行，重试会等待并复用原结果。即使中间执行了其他操作或重启过服务，也能按请求 ID 查找原记录。更换 ID 表示提交新作业。
- 连接中断时尚在排队的请求会退出队列。可用 `get_task_context` 核对当前操作，用 `get_operation_status` 按 `operation_id` 查看历史结果及日志。
- 性能工程按测试配置的 `reconnect_timeout` 自动重试 SSH 建连、系统探测和执行前获取远端锁时的连接故障。每次获取锁都会核对启动 ID。命令或部署可能已经开始时，AutoBench 不自动重放。
- 普通工具错误返回 `failed`，Agent 可以在当前回合检查原因、退出码和日志并继续处理。正式测试失败会返回运行 ID 和可用的失败原因。已确认失败的作业修复后可使用新的请求 ID 发起新作业。
- 结果不确定时返回 `unknown`。Agent 应先只读核实现状。若同时返回 `resume_required`，说明原测试或构建可能仍在运行，须用原请求恢复跟踪。此时可以查询状态和读取记忆，不能提交冲突操作。系统切换失败、控制器故障或 Agent 明确报告无法继续时，任务仍可能受阻。
- 首次远程诊断、快速测试或配置操作前，若尚未核验当前系统和指定内核，Agent 应先调用 `switch_system(system=...)`。在同一台机器上改查另一系统时也要先完成核验。普通核验不传 `candidate_grub`，已匹配时不会重启。返回值包括实际 EFI 启动项、运行内核和是否重启，发生重启时另附原因。应集中完成当前系统的采集和核验，避免来回切换。连续操作无需重复调用 `switch_system`，AutoBench 仍会在执行前检查启动状态。
- 读取历史基线和查询测试方法不需要切换系统，也不能据此判断当前启动状态。正式测试和构建部署由 AutoBench 按需切换系统。
- 预检失败时，记录会区分 EFI 启动项不匹配、系统根分区参数不匹配、内核不匹配和无法核验 GRUB 条目。若返回 `system_recovery`，原操作尚未执行。按指定系统调用 `switch_system`，成功后按返回的 `retry.tool` 和 `retry.params` 重试。保留原有的 `retry_of`，原来未填就不填。预检或切换的操作 ID 不能用作诊断重试 ID。

| 操作                     | 使用方式                                                                                                                                                                                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 正式测试与评估           | 必须用 `start_benchmark` 采集缺失的基线，基线齐全后每次调用正式复测目标系统。`get_performance_data` 默认使用 `current=false` 读取各系统基线，包括用户指定的历史数据。仅在目标系统完成正式复测后使用 `current=true` 读取最新复测数据，再用 `submit_assessment` 提交运行 ID、结论和依据。达标后结束，未达标则继续优化。 |
| 主动切换或重启测试系统   | Agent 使用 `switch_system`。正式测试和构建部署由 AutoBench 按需切换系统。                                                                                                                                                                                                                                             |
| 构建部署任务已关联的软件 | 直接调用 `build_deploy`。构建成功后，AutoBench 在部署前核对目标 EFI 启动项，不匹配时自动重启切换并重新核验。                                                                                                                                                                                                          |
| 查询测试方法             | `get_benchmark_method()` 默认查询优化目标，传入 `system` 可查询任务中的其他系统。只读取任务配置，测试机离线时也可用。                                                                                                                                                                                                 |
| 准备手动调试环境         | 按需调用 `prepare_benchmark(system=...)`。AutoBench 通过 SSH 上传源码和运行脚本，构建或复用测试工具，创建独立工作目录，不执行测试。                                                                                                                                                                                   |
| 调试和快速验证           | 可以使用原生工具或 `ssh_exec`。直接调用 `run_quick_check` 会自行准备环境并执行一次非正式测试，结果不作为达标依据。                                                                                                                                                                                                    |
| 临时配置对照             | 用 `run_configuration_experiment` 在目标系统验证单个可恢复参数。工具分别测量原值和实验值，最后尝试恢复原值并回读。                                                                                                                                                                                                    |
| 工作记录                 | 可用 `submit_proposal` 记录方案，`apply_configuration` 执行配置变更，以及 `get_operation_status` 查询最近的 MCP 操作。用 `write_memory` 和 `read_memory` 保存或查看关键记录。                                                                                                                                         |

`get_benchmark_method` 返回 AutoBench 主机上的源码包路径、SHA256、构建与测试命令、非敏感环境变量、预热和轮次设置、超时及稳定等待时间，以及正式结果的目录规则、指标含义和解析方式。查询不会连接测试机、切换系统或改变当前操作。

每次调用 `ssh_exec` 都在远端用户的主目录启动普通的非交互式 Bash，按脚本退出码判断成败。默认情况下，中间命令失败后仍会继续执行，管道取最后一个命令的退出码。有依赖关系的命令可用 `&&` 连接，需要严格模式时可在脚本开头写 `set -eo pipefail`。配置变更和部署脚本仍使用严格模式。

如果 `ssh_exec` 返回 0，但保留的输出中出现常见写入报错，工作记录会标为「需核查」。这项提示依赖输出文本，可能误报或漏报。执行配置实验时仍需回读实际值。

**Agent 记忆**

每项任务独立保存记忆。右侧「Agent 记忆」可以按分类筛选、搜索正文和独立加载更早的记忆。「当前记忆」显示最新修订版并合并相同失败摘要，「恢复重点」显示自动带入任务上下文的记忆，「全部历史」保留各次失败和修订前的原文。相同摘要的次数仅表示记录重复，不能推断错误原因相同。

首次启动、上下文压缩后恢复和调用 `get_task_context` 时，系统分别提供目标、补充资料、人工指导、诊断待办和分类记忆。阶段摘要 `memory_summary` 自动摘录最近的进度、发现、剖析证据与实验结论，附带原始序号、轮次、假设状态统计和失败记录数。提交方案、完成正式测试或未达标返回分析阶段时也会返回摘要。摘要由已有记录直接生成，无需额外模型调用。

| 恢复内容           | 选取规则                                                             |
| ------------------ | -------------------------------------------------------------------- |
| 当前进度与待办     | 保留最新进度，诊断待办单独完整传递                                   |
| 环境事实           | 每个系统最近 2 条，未标明系统的记录单独计数                          |
| 分析发现与剖析证据 | 各保留最近 3 条                                                      |
| 假设               | 最近 3 条待验证假设，以及已证实、已证伪各最近 1 条                   |
| 配置实验与实验结论 | 分开保留最近的有效和无效实验，另保留最近 2 条结论                    |
| 失败经验           | 按系统、关联假设与错误摘要合并，保留最近一组和其余组中出现最多的一组 |
| 其他类别           | 各保留最近 1 条                                                      |

`write_memory` 返回稳定的 `memory_id` 和本次写入的 `seq`。记录环境事实时传入 `system`。修订文本时传入最新 `seq` 作为 `supersedes`，使用相同分类和系统，提交完整新内容。旧版本不会覆盖新版本。自动生成的结构化记录保留原样。

例如，Agent 可将“迁移导致吞吐下降”写为「待验证假设」，初始状态为 `pending`。将其 `memory_id` 作为 `hypothesis_id` 传给剖析证据、`run_configuration_experiment` 和实验结论。获得足够证据后，修订该假设，保留原命题并写明依据，状态设为 `confirmed` 或 `refuted`。证据不足时保留 `pending`。状态由 Agent 根据证据判断。

`read_memory` 支持组合使用 `category`、`keyword`、`system`、`status` 和 `hypothesis_id`。关键词按正文做不区分大小写的子串匹配。默认查询各条记忆的最新版本，`include_history=true` 可查修订历史。每页最多 12 条，下一页将 `after` 设为上一页最后的 `seq`。已有任务无需迁移数据库，未记录的系统、假设关联和证据不会自动补写。

**跟踪失败的远程诊断**

`ssh_exec` 执行后返回非零退出码、执行结果未知或出现疑似写入错误时，AutoBench 会在任务详情左侧列出「诊断待办」，保存系统、分析目的、操作 ID、尝试次数和错误摘要。完整命令及保留的输出可从工作记录或 `get_operation_status` 查询。连接前的失败和系统不匹配沿用原有的重连、核验流程。AutoBench 不会自动重放已执行的命令。

1. Agent 先核实现场和失败原因。例如采集调度统计时解析失败，应先检查实际字段格式。查看格式的辅助命令成功后，原采集仍在待办中。
2. 修正后在原系统调用 `ssh_exec`，将 `retry_of` 设为待办最新的 `operation_id`。每次实际重试都会更新待办的操作 ID。命令成功且输出未截断、没有疑似写入错误时，待办变为「待核验」。
3. Agent 检查字段、单位、负载与样本完整性后，用 `resolve_diagnostic(operation_id, outcome, reason)` 记录处理结果。核验通过用 `verified` 并说明依据，延期用 `deferred` 说明补采计划，放弃用 `abandoned` 说明理由及影响。未核验的数据不得用于支持结论。

切离同一机器上的系统或强制重启前，如有未处理诊断，AutoBench 会先返回提醒，暂不执行本次切换。这也适用于需要切换系统的新正式测试或部署作业。Agent 处理待办后可重新发起操作。延期项保留在 `get_task_context` 的 `pending_diagnostics` 中，通过 `switch_system` 回到该系统时会再次提醒。上下文压缩和暂停恢复后仍可查到待办。原生工具及升级前的历史失败记录不自动生成待办。

需要在测试机上手动运行分析工具时，`prepare_benchmark` 返回实际工作目录 `cwd`、执行入口 `executable`、二进制目录 `binary_dir` 和结果目录 `result_dir`。若系统不匹配，Agent 可用 `switch_system` 核验后再准备。正式测试和快速验证均无需先调用此工具。

Harness 提问时，在任务详情中逐项选择或填写回答，点击「提交回答」后继续。也可以随时使用「向 Agent 补充信息」发送指导。工作记录中可查看原生工具名称、命令或文件路径和执行状态，原生工具输出不全文保存到工作记录。

任务恢复后，Agent 应优先跟踪未完成的作业。在直接诊断或应用配置前，先用 `switch_system` 核验所需系统。切换失败、启动超时或重启后无法核验系统身份时，任务会受阻。

**定位根因与验证假设**

Agent 应区分观察到的现象、待验证假设和结论。对比两套系统时要确认运行内核、实际配置、负载、并发数和采样窗口。以任务放置不均为例，绑核后吞吐提高只能说明任务放置值得调查。应先结合调度事件、运行队列和源码，区分任务阻塞、唤醒延迟与迁移开销，再提出可证伪的假设。

`run_configuration_experiment` 适合可读写、可恢复且不含敏感信息的单个参数。Agent 需在 `comparison` 中说明两侧实际配置或无法比较的原因，区分复现已知差异与主动修改参数验证假设。还需提供实测依据、假设、预期指标变化和判断条件。一次调用在同一把机器锁下运行一组非正式 A/B 实验。

1. `inspect_command` 只读并输出一行规范化的实际值。工具确认它等于 `original_value`，执行 `measure_command` 测对照组，再回读确认没有漂移。
2. 工具将 `trial_value` 放入环境变量 `AUTOBENCH_VALUE`，执行 `write_command`。写入命令应从 `"$AUTOBENCH_VALUE"` 取值。回读匹配后，工具执行相同的测量命令，再次核验实验值。
3. 一旦尝试写入，即使写入或测量报错，工具也会尝试用原值执行同一条写入命令并回读。每一步使用独立的严格 Bash。测量命令不得更改配置，应输出简明指标，采样失败时返回非零退出码。

任一步失败、输出截断、测量数据为空或回读不符，整组实验作废。连接丢失或服务中断可能导致恢复未完成，继续前应核实现场，不自动重放。工作记录可展开查看各步结果。`verified=true` 表示实验过程通过核验，仍需重复测量并检查波动和反例。临时实验不计入部署变更或正式成绩。

Agent 用 `write_memory` 区分「剖析证据」「待验证假设」和「实验结论」。工具自动记录配置实验摘要。连续两组实验没有新增剖析证据时，工具会提醒 Agent 在结果不稳定时停止调参、重新采样。

**部署和内核复测** 性能工程复用「构建部署」的执行流程，在任务内始终启用部署前自动切换，不修改软件保存的自动重启选项。单独使用「构建部署」时仍以该选项为准。两种入口都只在部署前核对 EFI 启动项，不要求当前运行的内核与测试配置中的 GRUB 启动项一致。

安装新内核后，机器通常仍在运行旧内核。性能工程调用 `build_deploy(kernel=true)` 时，AutoBench 会列出目标系统可选的 GRUB 启动项，其中可能包含旧内核。Agent 根据部署结果选择要测试的启动项，调用 `switch_system(candidate_grub=...)`。即使启动项 ID 没有变化，AutoBench 也会重启并核验启动项，再允许正式复测。此核验不比对构建产物的二进制哈希。普通软件部署无需此步骤。

若内核部署成功后查询启动项失败，Agent 可调用 `switch_system` 核验目标系统并重新获取启动项。查询时不传 `candidate_grub`，无需重新构建部署。

`apply_configuration` 先执行只读预检 `inspect_command`，再执行应用命令 `command`，最后用 `verify_command` 核验。省略 `verify_command` 时复用预检命令。首次创建配置文件时，预检应记录文件尚不存在，核验则应检查文件内容和实际生效值。恢复说明 `restore` 只记录，不自动执行。

任一步返回非零退出码，工具会停止后续步骤，并把已执行步骤的结果返回给 Agent。可在「执行轨迹」中展开「配置变更」查看各步输出。预检失败时尚未执行应用命令，Agent 可修正预检后重试。应用或核验失败时，配置可能已生效，继续前应先核对目标系统的实际状态。

### 访问与数据保护

**仅在可信环境中授权。** Web 服务没有内置登录。Harness 拥有运行 Web 服务账号的文件、命令执行和网络权限，操作范围不限于任务关联的目录和机器。必须使用 MCP 的约定由提示词传达，无法在开放原生 Shell 的同时强制阻止绕行。只有 AutoBench 采集的正式数据可用于任务评估。建议使用专用账号和测试环境。暂停或停止不会回滚原始源码及系统修改，已启动的外部进程可能继续运行。

API Key 明文保存在 Web 服务状态目录的 `performance/tasks.sqlite3` 中，文件权限为 `0600`。任务数据库、会话、旧版源码副本和任务产物位于项目 `policy.state_dir/performance/` 下。请保护这些目录和备份。补充资料、源码片段和命令输出可能发送给模型服务，请勿输入敏感信息。下载的补丁和 SVG 等文件应先审查再使用。

本地回归可运行 `npx vitest run tests/unit/performance-*.test.ts tests/integration/performance-*.test.ts`。测试使用本地回环假模型端点、脚本化假 dsh 与真实 `dsh` 启动（使用本地模拟端点，不会调用付费模型），无需真实 API Key 或测试机。

---

## 结果归档结构

每次运行以控制端本地时间生成唯一 Run ID（`YYYY-MM-DD_HH-mm-ss`，同秒冲突自动追加 `-02` 等序号），并在 `output_dir` 下按如下结构组织归档：

```text
results/2026-11-03_14-30-25/
├── config.json                     # 脱敏后的冻结配置
├── events.json                     # 调度与状态流转事件记录
└── <machine_id>/<system_id>/<benchmark_id>/
    ├── build.stdout / build.stderr # 单次构建标准输出/错误日志
    ├── build.json                  # 构建标识、命令、耗时与退出状态
    ├── build-environment.json      # 传入构建进程的完整环境变量
    ├── toolchain.json              # 编译器及工具链版本信息
    ├── round-001/
    │   ├── results/                # 本轮 UnixBench 原始报告（txt/log/html）
    │   ├── run.stdout / run.stderr # 本轮测试输出日志
    │   └── run-environment.json    # 传入本轮测试进程的完整环境变量
    └── round-002/
        └── ...
```

> 公共文件与每轮产物均先下载至相邻的 `.partial/` 临时目录，校验文件大小与 SHA-256 一致后再原子提交；产物缺失、篡改或测试期间发生意外重启时将停止该机器推进并保留现场日志。

---

## 可靠性与故障恢复

<details>
<summary><strong>点击查看调度器的一致性与容错设计</strong></summary>

- **先落盘后执行**：启动提交、系统切换意图与取消请求均先在本地 SQLite 持久化，再下发远端操作；响应丢失时通过查询远端 `submitted.json`、`state.json` 及 `systemctl status autobench-<JOB_ID>.service` 对账，绝不盲目重提导致重复执行。
- **不自动重跑失败任务**：远端编译失败、测试超时或意外重启时保留完整日志并暂停该机器后续系统，同时继续执行其他并行机器；需要重试时应创建新的 Run。
- **单向安全推进**：仅当当前系统所有轮次结果通过 SFTP 完整回收并校验后，才写入下一系统的一次性 `BootNext` / GRUB `next_entry`。若已有待生效启动请求或启动超时，则停止推进等待人工介入。
- **机器互斥锁**：同一控制端基于 `machine.id` 加锁，远端同步持有任务占用记录，防止并发运行误切同一台物理机。

</details>

---

## 测试与开发

项目测试套件默认基于本地临时 SSH/SFTP 与模拟远端运行，**不会重启机器或连接真实硬件**。

```bash
# 开发与测试依赖
npm ci
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r tests/python/requirements.txt

# 运行代码规范检查与常规测试套件
npm run typecheck
npm run lint
npm run format:check
npm test
npm run test:python-remote
```

运行 CLI 和 Web 服务无需本地 Python。开发时，`pytest` 用于验证远端执行器，`asyncssh` 用于启动本地 SSH/SFTP 测试服务器。测试服务器依次使用 `AUTOBENCH_TEST_PYTHON` 指定的解释器、项目内的 `.venv/bin/python` 或 `python3`。兼容性测试直接读取 `tests/fixtures/` 中的基准数据，无需其他仓库。

### 浏览器端到端验收（Playwright）

浏览器测试覆盖配置向导、YAML 往返、页面导航、运行控制及移动端布局。

```bash
npm run build
npx playwright install --with-deps chromium
npm run test:e2e
```

测试会启动本地 Web 服务和 Chromium。运行控制用例通过页面启动任务，关闭并重启 Web 服务后恢复控制，检查同一任务只提交一次，并单独验证取消流程。测试使用本机 SSH 连接和模拟的远端任务，不会执行系统重启。

### 真实环境验收（需显式配置）

单元与集成测试使用临时 SSH 服务器和模拟远端，不会连接真实机器。若要在专用测试机上做真实验收，请手工执行以下流程并自行核对结果（AutoBench 不会在测试中自动重启主机）：

```bash
autobench discover my-bench.yaml --machine server01   # 只读探测
autobench validate my-bench.yaml
autobench doctor my-bench.yaml
# 确认 boot_entry / grub_entry 后再运行
autobench run my-bench.yaml
```

涉及 UEFI/GRUB 自动切换的验收会真实重启目标机，请使用专用的 OVMF 双系统虚拟机，并人工确认每一步的启动项切换结果。

### 项目结构概览

```text
autobench-ts/
├── src/
│   ├── cli/                        # Commander CLI 入口
│   ├── core/
│   │   ├── config/                 # 配置模型、校验与 PyYAML 兼容解析
│   │   ├── storage/                # SQLite 冻结配置、状态库与跨进程锁
│   │   ├── artifacts/              # 产物路径安全
│   │   ├── history/                # 历史运行检索、删除与合并快照
│   │   └── scheduler/              # 多机并行调度、系统切换与恢复
│   ├── ssh/                        # SSH/SFTP 传输层与远端协议封装
│   ├── adapters/                   # benchmark 适配器（UnixBench）
│   ├── build/                      # 远程构建、源码同步与部署编排
│   ├── reports/                    # UnixBench INDEX 解析与 Excel 导出
│   ├── performance/                # 性能工程（Harness 客户端、MCP 工具）
│   ├── server/                     # Fastify 后端（原生 ES Modules 前端在 public/）
│   └── shared/                     # 错误、无损 JSON、异步与 shell 工具
├── public/                         # 原生 ES Modules 前端（无需构建）
├── remote/                         # 远端 Python 执行器（remote_runner/build_worker）
├── templates/unixbench.xlsx        # Excel 报告模板
├── tests/                          # 单元、集成、Playwright 浏览器验收与远端 Python 测试
└── examples/autobench.yaml         # 完整示例配置
```
