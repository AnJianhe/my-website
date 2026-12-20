# FACTORY-CREDENTIALS：安全凭据重配置助手（调用契约与安全说明）

状态：**本机隔离测试通过（Windows 10/11 + Python 3.7.8 + Git Bash 假 runner）；尚未在真实 macOS、真实 `rent-agent.sh` 或真实服务端上执行**。详见 §7、§8。
版本：`factory-credentials.py` 1.0.0（`schemaVersion: 1`）。日期：2026-12-20。
作者：credential-wizard-dev（仅负责本模块；**未修改** Swift、Worker、mac-console、xianyu、`rent-agent.sh`、`factory-reset.py`、`factory-reinstall.py` 或任何旧脚本）。

相关文件（均在 `rent-agent/`）：

| 文件 | 作用 |
|---|---|
| `factory-credentials.py` | 本机凭据配置助手，纯 Python 3.7+ 标准库，单文件，无第三方依赖 |
| `factory-credentials-test.py` | 隔离 HOME 测试套件（42 项；假 `rent-agent.sh`，不联网、不碰真实 `~/.rent-agent`） |
| `FACTORY-CREDENTIALS.md` | 本文档（CLI / JSON / 状态字段 / 回滚与安全契约） |

部署位置：`~/.rent-agent/factory-credentials.py`（由安装器/factory-reset 的打包步骤复制；GUI 用 `python3` 显式调用，不依赖可执行位）。**当前未由我改动安装器**，`factory-reset.py`/`README` 的落盘复制需要集成方确认。

---

## 0. 给集成方的一页速览

**GUI「重新配置/重新分配」调用（默认生产路径）：**

```text
/usr/bin/python3 ~/.rent-agent/factory-credentials.py --from-stdin --report-check \
    --status-file <可选；factory 流程传 <state-dir>/credentials-status.json>
```

- `stdin` 写一段 UTF-8 JSON 后关闭 stdin（**token 只在内存/stdin，绝不进 argv、env、日志或临时文件**）：
  `{"schemaVersion":1,"deviceId":"<设备编号>","deviceToken":"<64位hex>"}`
- 可选加 `runId`（工厂流程从 `factory-reset.py apply` 的输出/`run.json` 读取），并同时传 `--run-id <同一值>`；两处都有时必须一致。
- 不允许 `apiBase`、`password`、`configPassword` 或任何其它字段：一律 `unexpected_field` 拒绝。`RENT_API_BASE` 固定写 `https://mycathe.cn`。**助手不接收、不保存任何管理员/配置解锁密码。**
- 成功条件是服务端真的接受了新设备 token 且上报成功：助手写 env → 重读校验 → **只调用一次 `rent-agent.sh`** → 只读 exit code。`0` 成功，`2` 设备认证失败，其他失败。脚本的 stdout/stderr 全部接 `/dev/null`，不读取、不记录、不回显。
- 失败自动回滚（旧 env 只保存在助手内存中，失败时原子恢复并重新校验；无旧 env 时删除新 env）。脚本 `exit 1`/超时/中断同样回滚。
- `--discard-old`（**从零/重装最后一步**）：不保留旧值用于回滚、不写持久备份；失败/中断则**删除新 env 并清空助手管理的旧备份**，**不会恢复旧 env**。成功后同样清理旧备份/陈旧临时文件。
- 默认**不写任何持久备份**（旧 token 不会多一份落盘副本）；可选 `--backup` 才写 `<env-dir>/backups/`（0600，目录 0700），并按 `--backup-keep`（默认 2，最大 10）轮转。`--discard-old` 与 `--backup` 互斥。
- 成功门槛（GUI 显示“已恢复上报/已接受”、factory finalize 通过都必须同时满足）：
  **`ok === true && configured === true && verified === true && tokenAccepted === true && exitCode === 0`**。
- `--validate-only` 只校验 stdin 字段/选项**格式**：不读盘、不写盘、不检查运行环境、不联网、不写状态文件；结果 `ok:true, stage:"validated", configured:false, verified:false, tokenAccepted:null, statusWritten:false`。**绝不可把它显示成已配置/已接受。**
- 助手进程退出码：`0` 操作成功；`2` 设备 token 被拒且已成功回滚/清空；`1` 其他失败（含用法错误、busy、回滚失败、状态写入失败）。
- 助手写字段、状态文件、最终结果都**不含 token、旧 token、env 原文、脚本输出、密码**。

**factory-reset 流程对接（已对齐 `cleanup-baseline-dev`，并与当前 `factory-reset.py` 的 `_finalize_run` 兼容）：**

1. `factory-reset.py apply` 在 configure 阶段停在 `awaiting-secure-input`，state 里有 `runId`（`run.json`/apply 输出）；`configure.startedAt` 已写入。
2. GUI 从管理员输入收集设备编号 + 新 token，调用助手：`--from-stdin --report-check --discard-old --run-id <runId> --status-file <state-dir>/credentials-status.json`；stdin JSON 里也带 `"runId":"<runId>"`。
3. 助手在报告检查前先写一次 `stage:"in_progress"` 状态（防硬杀后残留旧 success）；结束后写最终结果（成功为 `stage:"configured"`）。**只读 `--validate-only` 和不改任何东西的 busy 不写状态文件。**
4. `factory-reset.py finalize --run-id <runId>` 读取 `<state-dir>/credentials-status.json`，要求 `schemaVersion==1`、`ok && configured && verified && tokenAccepted`、`runId == 当前 runId`、`timestamp >= configure.startedAt`（当前实现用 `PD.parse_iso(timestamp)` 且允许 2 秒误差），并检查 `rent-agent.env` 存在/非符号链接/权限不过宽。助手同时提供 `timestampEpochMs`（整数毫秒）便于数值比较。
5. 未通过就保持 blocked/failed，**不得**把 `ok:true` 的 validate-only、`in_progress`、`status_failed`、`cleanup_failed`、`rolled_back` 或 busy 当作已配置。
6. 生产 GUI 的普通“重新配置”（已有旧 token）用默认（不加 `--discard-old`，可不传 `--status-file`；输出仍在 stdout）。从零流程由 GUI 或调用方按上表传 `--discard-old` + 状态文件。

**未验证的边界（先看）**：本助手只保证“助手自己”不通过 argv/env/日志/JSON 暴露 token，并安全替换 `rent-agent.env`、触发一次真实上报。**它不能消除现有 `rent-agent.sh` 的遗留风险**：脚本仍把 `RENT_DEVICE_TOKEN` 拼进 `curl -H "Authorization: Bearer …"` 的 argv（同用户 `ps` 可见），仍把心跳响应原文写日志；`rent-agent.env` 仍是租客账户可读（600，属主租客）。from-zero 必须**在服务端轮换/吊销旧 token**（本助手不发送旧 token、不验证旧 token 的 401；需独立管理员/后台或隔离环境验证），并考虑把运行助手移出租客可写 home（见 §8、`.tmp/factory-reset-audit.md`）。本助手**不是** root 信任根，也不替代 from-zero 的清理/重装/审计。

> 2026-12-20 后续进展：lead 已正式指派本模块修复 `rent-agent.sh` 的 token argv/响应日志问题；已提交 **PR #225**（`https://github.com/AnJianhe/my-website/pull/225`，分支 `fix/rent-agent-token-argv`，基于 `origin/master` 969c872，代理版本 5.2）：设备 token 改经 0600 `-K` 临时配置，心跳响应只记固定事件。**截至本文档更新：PR 尚未合并、未部署、未在真实 Mac 验证；工作区 Mac 包里的旧 `rent-agent.sh` 也尚未同步**，因此下文旧风险仍按“存在”处理；合并/发布并升级 Mac 后才以 v5.2 脚本为准（且旧 token 仍应后台轮换）。

---

## 1. 为什么选 stdin JSON（协议取舍）

| 方式 | 问题/优点 | 本模块结论 |
|---|---|---|
| 命令行参数 `--device-token` / `--token` | 同机任意进程可在 `ps`/审计日志里看到；shell history 可能记录；容易误传 | **不提供任何 token/ID 参数**；未知参数一律拒绝且**不回显参数值**（即使误传 `--device-token=ABC` 也不会被打印） |
| 环境变量 | 子进程环境可被同用户/调试器读取，易被日志/崩溃转储；也易继承污染 | 不接受；调用 report 子进程时还会清掉 `RENT_*`/危险变量（只读 env 文件） |
| 临时 0600 文件 | 需要跨进程约定、清理；若崩溃/日志/备份可能残留 token；但 GUI 实现简单 | 不采用（不需要；减少落盘 secret） |
| 本机 Unix socket / XPC | 需额外协议、权限/ACL、服务生命周期；复杂 | 不采用（超出单文件 stdlib 助手范围） |
| **stdin JSON（本实现）** | Swift `Pipe` → 子进程 stdin，只进内存；不进 argv/env/文件；实现简单；无需额外依赖 | **采用**。要求 `--from-stdin`，16 KiB 上限；缺省/终端 stdin 直接拒绝不阻塞 |

取舍与要求：

- Swift `Process` 通过 `Pipe` 写 JSON 后关闭 stdin；**不要在 GUI 日志/审计/崩溃报告/命令历史里记录该 JSON**。助手自身从不回显请求；stdout 只返回固定摘要字段。
- 不接受明文“password”字段；即使调用方误传也不会写入，且会 `unexpected_field` 拒绝。
- 助手没有 `--runner` 之类生产 bypass 开关；测试通过在隔离目录放**同名的假 `rent-agent.sh`** 注入行为（生产调用同一代码路径），单元测试用模块级 patch。`--bash` 仅用于测试/特殊环境，GUI 必须不传（默认 `/bin/bash`）。
- 若未来改为 root-owned helper/socket，可保持本 JSON 输出/状态字段作为稳定契约，仅替换传输层。

---

## 2. CLI 契约

```text
python3 factory-credentials.py --from-stdin [--report-check | --validate-only]
      [--env-file PATH] [--script PATH] [--status-file PATH]
      [--discard-old | --backup [--backup-keep N]]
      [--report-timeout SECONDS] [--lock-timeout SECONDS]
      [--run-id ID] [--bash PATH]
python3 factory-credentials.py --help
python3 factory-credentials.py --version
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `--from-stdin` | 必填（除 `--help/--version`） | 从 stdin 读一段 JSON；不读任何 secret argv |
| `--report-check` | 默认模式 | 真正写入 + 重读 + 跑一次 `rent-agent.sh`；GUI 实际重配置用这个 |
| `--validate-only` | 与 `--report-check` 互斥 | 仅校验字段/选项格式；不读写磁盘、不联网、不查运行环境、不写 status |
| `--env-file PATH` | `$HOME/.rent-agent/rent-agent.env` | 文件名必须 `rent-agent.env`（原因见 §2.1）；自定义时默认 script 自动取同目录 |
| `--script PATH` | `<env-dir>/rent-agent.sh` | 必须与 env 真实路径同目录、文件名 `rent-agent.sh`；`report-check` 前预检 |
| `--status-file PATH` | `$HOME/.rent-agent/factory-credentials-status.json` | 仅 `--report-check` 写；原子写、0600、无秘密；不得等于 env/script/lock；父目录须安全（非 symlink、属主本人、非 group/world-writable） |
| `--discard-old` | 关 | 从零语义：不恢复旧 env、不写备份、清理助手管理的旧备份/临时文件；失败/中断删除新 env。与 `--backup`、`--validate-only` 互斥 |
| `--backup` | 关 | 可选持久备份旧 env（仅当内容将改变）；0600、目录 0700、轮转有上限。默认**不**备份 |
| `--backup-keep N` | `2` | `0..10`；`--backup` 时至少 1；成功写后把助手管理的备份删到最多 N 个；`--discard-old` 会清空全部 |
| `--report-timeout S` | `600` | `1..3600` 秒；超时杀 report 进程组并回滚/清空 |
| `--lock-timeout S` | `15` | `0..120` 秒；等待 per-env 锁；超时返回 `busy`（不改 env、不写 status） |
| `--run-id ID` | 无 | `[A-Za-z0-9._:-]{1,128}`；与 stdin `runId` 同时给必须一致；回显到 stdout/status |
| `--bash PATH` | `/bin/bash` 或 PATH 中 bash | **仅高级/测试**；GUI 不传。本机 Windows 测试显式传 Git Bash |
| `--help` / `--version` | — | 文本输出，不读 stdin，不写状态 |

未知参数/多余位置参数 → `unknown_option` / `unexpected_argument`；**不打印该参数原文**。冲突选项 → `conflicting_options`；非法值 → `invalid_option_value` 等。

### 2.1 为什么强制 basename 与同目录

`rent-agent.sh` 第 54–63 行写死：

```bash
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${SCRIPT_DIR}/rent-agent.env"
if [[ -f "$ENV_FILE" ]]; then source "$ENV_FILE"; fi
```

它只 source **脚本同目录的 `rent-agent.env`**。如果助手写到别处/别的文件名，再调用脚本验证的其实是另一份配置，会“假成功”。因此 `report-check` 要求：

- env basename 必须是 `rent-agent.env`；
- script basename 必须是 `rent-agent.sh`，且 `os.path.realpath(env 目录) == os.path.realpath(script 目录)`；
- `--env-file` 自定义时，**测试 fixture 也必须叫 `.../rent-agent.env`**，同目录放 fake/真实 `rent-agent.sh`。

不满足 → `invalid_env_file` / `invalid_script_path` / `script_not_sibling_to_env`，不写任何东西。

---

## 3. stdin 请求字段与校验

上限 16 KiB。UTF-8 JSON 对象（拒绝数组/`null`/重复键/`NaN`/尾部垃圾）。允许键仅：

| 字段 | 必填 | 规则 |
|---|---|---|
| `schemaVersion` | 可选 | 省略视为 1；若给必须是整数 `1`（布尔/浮点/其他值拒绝） |
| `deviceId` | 是 | 字符串，`^[A-Za-z0-9_-]{6,64}$`（源：`一键部署.command` 第 103 行；与服务端既有约束一致） |
| `deviceToken` | 是 | 字符串，`^[A-Fa-f0-9]{64}$`（源：`一键部署.command` 第 107 行；64 位十六进制，大小写均接受并原样保存，**不是**配置解锁密码） |
| `runId` | 可选 | 字符串，`^[A-Za-z0-9._:-]{1,128}$`；与 `--run-id` 同时给必须相同 |

- 其它任何键（`password`、`configPassword`、`apiBase`、`token` 等）→ `unexpected_field`，**不会**被写入/回显。
- 不对输入做 `strip()`/替换/截断：前后空白、换行、`\r`、全角字符、`$()`、引号等都直接不匹配正则 → 拒绝。
- 不提供 `apiBase` 覆盖：`RENT_API_BASE` 固定 `https://mycathe.cn`（需求指定；旧 `.com` 归一化到 `.cn`）。

失败原因（均为固定码，不包含输入值）：`request_too_large`、`invalid_json`、`invalid_request`、`unexpected_field`、`invalid_schema_version`、`missing_device_id`、`invalid_device_id`、`missing_device_token`、`invalid_device_token`、`invalid_run_id`、`run_id_mismatch`；以及 CLI 侧 `unknown_option`、`unexpected_argument`、`missing_option_value`、`invalid_option_value`、`invalid_option`、`conflicting_options`、`missing_from_stdin`、`home_unavailable`、`stdin_unavailable`、`stdin_is_terminal`、`stdin_read_failed`。

---

## 4. stdout JSON 与状态文件

stdout **恰好一行 JSON**（无其它输出；正常路径 stderr 为空；失败同样输出 JSON）。状态文件内容为**同一个 JSON**（含 `statusWritten:true`），另加换行；写 stdout 失败不影响已写状态。`timestamp`/`timestampEpochMs` 在写状态前生成。

| 字段 | 类型 | 含义 |
|---|---|---|
| `schemaVersion` | int | `1` |
| `helperVersion` | str | `"1.0.0"` |
| `ok` | bool | 本次请求的操作是否成功（`report-check` 成功必须同时满足下方成功门槛） |
| `stage` | str | 终态/阶段码，见 §4.1 |
| `configured` | bool | **最终** env 是否已提交为新的、校验过的配置（失败/回滚后为 false；`validate-only` 为 false） |
| `verified` | bool | 是否由真实 `rent-agent.sh` 退出码 `0` 证明上报成功（`validate-only` 为 false） |
| `deviceId` | str/null | 通过校验的设备编号（可显示）；验证失败/缺省为 null |
| `tokenAccepted` | bool/null | `true`=令牌被服务端接受且上报成功（exit 0）；`false`=脚本 exit 2 且已回滚；`null`=未运行/非 token 失败/validate-only |
| `exitCode` | int/null | **`rent-agent.sh` 的退出码**（不是助手进程退出码）；未运行/超时/中断为 null；被信号杀死时通常为 null |
| `reportRan` | bool | 是否实际启动过 report 子进程（超时/中断也算 true） |
| `mode` | str | `"reconfigure"` 或 `"discard_old"` |
| `verification` | str | `"report_check"` 或 `"format_only"` |
| `rollback` | object | `{"performed": bool, "action": "none"\|"restored"\|"removed"\|"failed"}`；见 §5 |
| `reason` | str | 固定原因码，见 §4.2；成功为 `"ok"` |
| `runId` | str/null | 回显有效 runId；`run_id_mismatch` 时为 null |
| `envFile` | str | env 绝对路径（非秘密；早期 `home_unavailable` 时可能为 null） |
| `preservedKeys` | [str] | 从旧 env 保留的非敏感设置键名（仅名字，不含值） |
| `droppedKeys` | [str] | 旧 env 中被丢弃的设置键名（仅名字；不含受控的 `RENT_DEVICE_ID/TOKEN/API_BASE`） |
| `timestamp` | str | UTC ISO-8601 带微秒，例如 `2026-12-20T13:00:00.123456Z` |
| `timestampEpochMs` | int | 同一时刻的 Unix 毫秒（便于 `>=` 比较） |
| `statusWritten` | bool | 本次是否成功写了状态文件（validate-only/busy/写失败为 false） |

**绝不出现**：设备 token、旧 token、`rent-agent.env` 原文、`rent-agent.sh` 的 stdout/stderr、任何密码、收到的完整请求 JSON。`preservedKeys/droppedKeys` 仅键名。

### 4.1 `stage` 取值

| stage | 含义 | 典型 `ok` |
|---|---|---|
| `validated` | `--validate-only` 格式校验通过 | true（仅表示格式；**不是已配置/已接受**） |
| `in_progress` | **仅状态文件**：已拿到锁、即将改 env 前写的崩溃安全标记；进程被 SIGKILL/断电后可能看到它 | false |
| `configured` | 写入 + 重读校验 + 上报 exit 0 + 最终重读通过 + 收尾成功 | true |
| `rejected` | 输入/预检/加锁前失败；**未改 env**（`--discard-old` 预检失败也不清旧） | false |
| `busy` | `--lock-timeout` 内没拿到 per-env 锁；未改 env、**不写状态文件** | false |
| `write_failed` | 写 env 之前/替换之前失败（含备份失败）；旧 env 未被替换（默认模式）；`--discard-old` 会按 §5 清旧 | false |
| `rolled_back` | 写入/验证/上报失败或中断；已恢复旧 env 或删除新/旧 env | false |
| `rollback_failed` | 需要回滚但恢复/删除失败；`rollback.action="failed"`，**状态可能不确定，必须人工检查** | false |
| `interrupted` | 中断发生在任何 env 修改之前（无回滚动作） | false |
| `cleanup_failed` | 新配置已验证成功，但提交后的备份轮转/清理失败（`reason=backup_cleanup_failed`）；`configured/verified/tokenAccepted` 可能为 true，但 `ok=false`，finalize 必须拒绝 | false |
| `status_failed` | 新配置已验证成功，但最终状态文件写入失败；`ok=false`，状态文件保持 `in_progress`；finalize 必须拒绝 | false |

> finalize/GUI 成功判定必须同时检查 `ok === true && stage === "configured"`（及 `configured/verified/tokenAccepted === true`、`exitCode === 0`），不要只看 `tokenAccepted` 或 `configured`。

### 4.2 `reason` 原因码（固定集合）

- 成功：`ok`；崩溃标记：`in_progress`。
- 输入/用法：见 §3。
- 预检：`runtime_dir_missing`、`unsafe_env_dir`、`env_dir_not_writable`、`script_missing`、`unsafe_script`、`script_unreadable`、`invalid_env_file`、`invalid_script_path`、`script_not_sibling_to_env`、`unsafe_env_path`、`env_too_large`、`bash_missing`、`home_unavailable`、`invalid_status_path`、`unsafe_status_path`。
- 锁/读取：`lock_failed`、`unsafe_lock_file`、`lock_timeout`（stage=`busy`）、`env_read_failed`。
- 写入/备份：`backup_failed`、`unsafe_backup_dir`、`write_failed`、`verify_failed`、`old_credential_retained`。
- 上报：`token_rejected`（exit 2）、`report_failed`（exit 其他非零）、`report_timeout`、`interrupted`、`report_spawn_failed`。
- 其他：`internal_error`、`status_write_failed`、`backup_cleanup_failed`。

未知失败不会带原始异常文本；异常值若可能含 token 也不会输出（`internal_error` 兜底）。正常失败路径返回固定码。

### 4.3 助手进程退出码

| 退出码 | 条件 |
|---|---|
| `0` | `ok === true`（`report-check` 已配置且验证通过；或 `--validate-only` 格式通过） |
| `2` | `reason === "token_rejected"` 且 `stage === "rolled_back"`（token 被拒且已成功恢复/清空；`rollback_failed` 时为 1） |
| `1` | 其他一切失败（含用法错误、busy、timeout、回滚失败、状态写入失败、cleanup_failed） |

请以 JSON 为主、退出码为辅；不要把 `--validate-only` 的 0 当作配置成功。

### 4.4 状态文件 / runId / finalize 规则

- 仅 `--report-check` 写状态文件。`--validate-only` 绝不写；`busy` 不写（不会覆盖正在运行或之前的结果）；`home_unavailable` 等无法确定路径时不写。
- 状态文件只含上表字段；原子写（同目录 0600 临时文件 → fsync → `os.replace` → 目录 fsync），写入前验证目标不是 symlink/目录/与 env/script/lock 冲突，父目录安全（属主本人、非 group/world-writable；缺失时以 0700 补建；若最近已存在祖先不安全则拒绝）。status 写失败不会改 env（成功路径时）但 `ok=false/stage=status_failed`，状态文件保持 `in_progress`。
- **崩溃安全**：拿到锁后、改 env 前，先写一次 `stage:"in_progress"`（`ok:false`）；正常结束由最终结果覆盖。若助手在写 env 之后被 SIGKILL/断电，磁盘可能留下未验证的新 env，但状态文件是 `in_progress`（或缺失）→ finalize 不通过；重跑同一请求（幂等，会重新上报）可恢复完成。
- **建议 finalize 校验**（与当前 `factory-reset.py::_finalize_run` 一致并略严格）：
  ```
  status.schemaVersion == 1
  status.ok is True and status.stage == "configured"
  status.configured is True and status.verified is True and status.tokenAccepted is True
  status.exitCode == 0
  status.runId == 当前 runId
  status.timestampEpochMs >= configure.startedAtMs   （或解析 timestamp 且允许误差）
  status.deviceId == 目标设备编号（若你有期望值）
  status.preservedKeys/droppedKeys 仅作审计，不用于放行
  ```
  任何缺失/解析失败/`in_progress`/`status_failed`/`cleanup_failed`/`rejected`/`rolled_back`/`rollback_failed`/`busy`/`validate-only` → **不得通过**，保持 blocked/failed。
- `runId` 来源：`factory-reset.py apply` 输出或 `<state-dir>/runs/<runId>/run.json`；GUI 传给助手 `--run-id` + stdin `runId`；两处不一致 → `run_id_mismatch`（不写 env；失败状态 runId=null 不归属任一次运行，finalize 也不会通过）。旧的无 runId 结果无法满足 runId 校验。

---

## 5. 环境文件语义

### 5.1 新 env 的规范形式

```sh
# Managed by factory-credentials.py (CATHE rent-agent). RENT_* credentials are
# rewritten by the credential helper; reconfiguration replaces them atomically.
RENT_DEVICE_ID=<校验后的编号>
RENT_DEVICE_TOKEN=<校验后的64位hex>
RENT_API_BASE=https://mycathe.cn
# Preserved non-sensitive settings (literal values only):
<按 key 字母序；safe literal 值用 shlex.quote；保留 export 前缀>
```

- `RENT_DEVICE_ID`/`RENT_DEVICE_TOKEN`/`RENT_API_BASE` 总在文件首部，值只含正则允许字符/固定 URL，无引号、无空格、无换行。
- 旧 env 的 **所有 `RENT_*`** 行（含 `RENT_API_BASE=.com`、未知 `RENT_LEGACY_*` 凭据）被移除/替换；`RENT_API_BASE` 强制归一化为 `https://mycathe.cn`。
- 旧注释一律不保留（重新生成头注释）——避免旧 token 藏在注释里。
- 旧 env 中非 `RENT_*` 的**简单字面量赋值**保留（重新以 shell-safe 形式写出），键名/值规则见 §5.2。当前已知合法的安全配置示例：`RESET_WIPE_USER_DATA`、`RESET_HANDOVER`、`RESET_HANDOVER_NO_REBOOT`、`RESET_ALLOW_BLOCKED`、`RESET_TARGET_USER`、`UUYC_CLI`、`RESET_SCRIPT`、`HANDOVER_SCRIPT`、`RESET_SCRIPT`、普通自定义设置等。
- 值里的旧凭据：若保留候选的行/值包含旧 `RENT_DEVICE_TOKEN`（或旧 `RENT_*` 敏感键的 ≥8 字符值），该键被丢弃并在 `droppedKeys` 记录名字。
- 新 env 是 UTF-8、LF 结尾；旧 CRLF 可读。

### 5.2 保留 / 丢弃规则（精确）

**不保留（丢弃）**：

1. 所有 `RENT_*`（旧的受控三项被替换，其余进入 `droppedKeys`；旧 `RENT_*` 值不会进入新 env）。
2. 敏感键名（不区分大小写，出现在任意位置）：`TOKEN`、`SECRET`、`PASSWORD`、`PASSWD`、`CREDENTIAL`、`PRIVATE_KEY`/`PRIVATEKEY`、`API_KEY`/`APIKEY`、`ACCESS_KEY`/`ACCESSKEY`、`AUTH`、`COOKIE`、`_PASS`/`PASS_`/结尾 `PASS`（以及 `AUTHOR…` 等含 `AUTH` 的名字也会被保守丢弃）。**因此旧 `RESET_TARGET_PASSWORD`、`RESET_TARGET_TOKEN` 等即使存在也会被丢弃**——本助手不持久化任何密码；若 handover 仍依赖 `RESET_TARGET_PASSWORD`，需要另行确认它的安全存储/配置方式（当前包中 `handover-macos.sh` 是可选文件，本模块不负责）。
3. 危险/运行时键：`PATH`、`HOME`、`IFS`、`BASH_ENV`、`ENV`、`SHELLOPTS`、`BASHOPTS`、`CDPATH`、`GLOBIGNORE`、`PROMPT_COMMAND`、`PS4`、`TMPDIR`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`DYLD_*`、`PYTHON*`、`PERL*`、`RUBY*`、`NODE_*`、`ELECTRON_*`。
4. 不能安全当字面量的值：含 `$`、反引号、`~`、控制字符（含换行/`\r`/制表符/NUL）、长度超限（RHS > 8 KiB 或值 > 4 KiB）、`shlex` 解析后不是恰好一个词（如未加引号的空格多词）、解析失败。**这样旧 env 里的 `$(...)`/反引号/变量展开不会被执行或保留为可执行内容。**
5. 旧注释、空行、格式错误行、未知复杂语法、重复键的旧值（重复键保留**最后一次**的值，`export` 标记按“出现过即保留”）。
6. 含旧 token 线索的候选（见 §5.1）。

**保留**：

- 键名 `[A-Za-z_][A-Za-z0-9_]*`，且不属于上述分类；
- 值经 `shlex.split`（不执行、不展开）解析为单个字面量；写回时用 `shlex.quote`（必要时单引号包裹/转义），因此即使原值是 `a=b=c`、`foo#bar`、带空格的路径、`a;rm`，在新 env 中都只是字面量，不会被 shell 解释。`export KEY=…` 保留 `export ` 前缀（否则去掉 `export` 仍为普通赋值；Swift 只读 RENT，无影响）。
- `preservedKeys`/`droppedKeys` 仅返回名字。

> 说明：这比“逐行原样保留”更保守——旧 env 中依赖变量展开/命令替换的复杂设置会被丢弃，需要人工重新配置为字面量。这是为了避免把注入片段/旧秘密带进新文件。测试覆盖：`$(touch marker)` 不产生文件、不进新 env；旧 token 在注释/设置值/额外 `RENT_*` 中均不残留。

### 5.3 “换新值”幂等

- 相同 `deviceId`/`deviceToken`/旧安全设置 → 生成的规范 env 字节完全相同；若当前 env 已是这组字节，**不重写文件**（mtime/inode 不变，仅确保权限 0600），但仍执行一次 report-check；结果成功、状态时间更新。重复调用不会产生备份、不会重复旧 token。
- 若旧 env 只是空格/引号不同但语义相同 → 首次重写为规范形式，之后幂等。

---

## 6. 写入、校验与回滚规则

### 6.1 事务步骤（`--report-check`）

1. 解析/校验 stdin 请求与 CLI；`report-check` 预检（见下）。
2. 取 `<env-dir>/.rent-agent.env.lock` 排他锁（`flock` POSIX / `msvcrt.locking` Windows；超时 `busy`）。
3. 清理陈旧助手临时文件（仅 `.<env-name>.<16hex>.tmp` 精确匹配；持锁期间，安全）；设置 `_INTERRUPTED=false`、安装协作信号处理。
4. **写 `in_progress` 状态**（见 §4.4）；失败则中止，env 不动。
5. 读旧 env（`lstat` 非 symlink/普通文件/属主本人/≤256 KiB；`O_NOFOLLOW` 读）；解析保留设置与旧凭据提示。
6. 计算新 env 字节；确认旧凭据没有进入新字节（否则 `old_credential_retained`，不写）。
7. 若 `--backup` 且旧 env 存在且内容将变：写备份（见 §6.3）并轮转；失败 → `backup_failed`（旧 env 未动）。
8. 写新 env：同目录 `.<env>.tmp`（`os.open(..., O_EXCL|O_NOFOLLOW, 0600)`）→ 写全 → `fsync` → `fchmod 0600` → close → `os.replace` → 目录 `fsync`。若内容相同则仅必要时 `chmod 0600`。失败（替换前）→ `write_failed`。
9. **重读验证**：`lstat` 必须是普通文件、非 symlink、0600、属主本人（POSIX）；读回字节必须与预期规范字节完全一致；重新解析 `RENT_*` 三个字段等于新值；旧 token 不在；否则 `verify_failed` → 回滚。
10. 若中断标记已置位 → 回滚，`interrupted`。
11. **调用 `rent-agent.sh` 一次**（见 §7）；只读退出码。
12. 成功（exit 0）后再做一次**最终重读验证**（防运行期间被外部篡改）；失败则回滚 `verify_failed`。
13. 成功提交：`stage:"configured"`，`ok:true`；提交后清理：`--discard-old` 清空全部助手管理的备份/旧临时文件；否则把管理备份裁到 `--backup-keep`；失败 → `cleanup_failed`（不自动回滚已验证的新配置，但 `ok=false` 阻止 finalize）。
14. 写最终状态文件（成功/失败都写；写失败按 §4.4 处理）；释放锁；输出 stdout；退出码按 §4.3。

### 6.2 失败/回滚规则表

| 情况 | 默认（reconfigure） | `--discard-old` |
|---|---|---|
| 输入/用法/预检失败（`rejected`；如非法字段、script 缺失、env dir 不安全、status 路径无效） | 不改 env、不跑脚本；写失败状态（除 status 路径本身无效等）；旧 env 保留 | 同左：**预检失败不清理旧 env/备份**（安全、不因一次输入错误误删；from-zero 的 wipe 应已删除旧 `.rent-agent` 并轮换旧 token） |
| 锁等待超时（`busy`） | 不改 env、不写状态、不跑脚本 | 同左 |
| 备份失败（`backup_failed`，stage `write_failed`） | 旧 env 未动；清理本次已建备份；状态失败 | 不会发生（与 `--backup` 互斥） |
| 替换前写失败（`write_failed`；含模拟 `os.replace` 失败/中断） | 旧 env 完整保留；删除本次备份/临时文件；`rollback.action="none"` | 已持锁并读取旧 env → 删除旧 env、清空管理备份/临时文件；`action="removed"`，`stage="rolled_back"`（旧凭据不恢复） |
| 写后验证失败（`verify_failed`） | 从内存恢复旧字节（0600）并校验；删除本次备份；`action="restored"` | 删除新 env、清空管理备份；`action="removed"` |
| report exit 2（`token_rejected`） | 恢复旧 env；`tokenAccepted=false`，助手退出码 2 | 删除新 env + 清空管理备份（**不恢复旧**）；`tokenAccepted=false`，退出码 2 |
| report exit 其他（`report_failed`）、超时（`report_timeout`）、被信号/中断（`interrupted`） | 恢复旧 env；`tokenAccepted=null`；助手退出码 1 | 删除新 env + 清空管理备份；`tokenAccepted=null`；退出码 1 |
| 回滚/恢复失败（`rollback_failed`） | `rollback.action="failed"`, `performed=false`；`stage="rollback_failed"`；`reason` 保留原失败码；状态写失败状态；**必须人工检查** | 同左（可能仍有新/旧 env 残留） |
| 最终状态写失败（`status_failed`） | 新 env 已验证保留；`ok=false`，`configured/verified/tokenAccepted=true`；状态文件为 `in_progress`；退出码 1 | 同左（新 env 保留，状态 `in_progress`） |
| 收尾清理失败（`cleanup_failed`） | 新 env 保留；`ok=false`，`reason="backup_cleanup_failed"`；退出码 1 | 同左（旧备份可能未清干净，重试 `--discard-old`） |
| SIGKILL/断电 | 状态可能停在 `in_progress`，env 可能已为新值但未验证/未回滚；finalize 拒绝；重跑同一请求可恢复（幂等重验） | 同左；可能在 `backups/` 留一份旧值备份（若用了 `--backup` 且硬杀），重跑 `--discard-old` 成功会清掉 |

**默认模式的“内存回滚”**：旧 env 字节只在当前助手进程内存中（不写临时备份文件）；成功后即丢弃。`--backup` 是唯一会额外落盘旧 token 的选项，必须由管理员显式开启并受轮转上限约束。失败且未发生替换时不会改动旧 env。

**`--discard-old` 的准确边界**：

- 只有在请求有效、预检通过并拿到锁之后才会读取旧 env 并进入“删旧”语义；**输入错误/预检失败/busy 不会删旧 env**。
- 进入事务后的任何失败/中断 → 最终 `rent-agent.env` 不存在、助手管理的 `backups/rent-agent.env.bak-*` 清空（`action="removed"`，`stage="rolled_back"`，除非回滚失败）。旧 env **不会**被恢复。
- 为保留非敏感设置，助手需要短暂读取旧 env 全文（旧 token 会短暂存在于 Python 内存），但不会写入备份/新 env/日志/状态/JSON；`restore_bytes` 在 `--discard-old` 下被丢弃。
- 助手不删除 `rent-agent.sh`、`rent-agent.log`、lock 文件、launchd plist，也不做服务端 token 失效。**from-zero 的 wipe 必须删除整个 `~/.rent-agent`（含旧日志）、旧 LaunchAgents，并在后端轮换/吊销旧 token**；`--discard-old` 是最后一步的纵深防御，不是完整 from-zero 清理。

### 6.3 备份与轮转（`--backup`）

- 仅当旧 env 存在且内容将改变时创建；位置 `<env-dir>/backups/rent-agent.env.bak-<YYYYmmddTHHMMSSffffffZ>-<8hex>`；目录创建 `0700`（已有目录须属主本人、非 group/world-writable，否则 `backup_failed`）；文件 `0600`；原子写。
- 每次备份后/成功写后按名称时间序保留最新 `--backup-keep`（默认 2，0..10）个，删除更早的**仅匹配本助手命名模式**的文件；不触碰 `backups/` 下其它文件。
- `--backup` 失败不会改变 env（旧 env 保留）。report 失败/回滚时，本次新建的备份被删除（避免多留一份），之前已有备份不动（最多保持 keep 个）。
- 从零用 `--discard-old`（禁止 `--backup`）：成功/失败回滚都会清空助手管理的全部备份和陈旧 backup 临时文件；若 `backups/` 为空则删除目录。
- 备份包含旧 token，**是敏感文件**；默认关闭。不要无限增大 `--backup-keep`；`--discard-old` 后不应再有旧备份。

---

## 7. 上报验证（`report-check`）的精确行为

### 7.1 调用方式

- 通过 `bash + script` 启动：默认 `/bin/bash`，否则 PATH 中 bash；`--bash` 可覆盖（测试/特殊环境）。不要求脚本可执行位（`/bin/bash script`）；要求可读、普通文件、非 symlink、属主本人、非 group/world-writable（POSIX 预检）。
- `cwd = env 目录`；`stdin=DEVNULL`、`stdout=DEVNULL`、`stderr=DEVNULL`；**不创建管道、不读取输出**。助手只得到退出码（超时/中断时 `exitCode=null`）。
- 子进程环境是最小 allowlist：`HOME`（助手解析的 `$HOME`）、固定安全 `PATH`（`/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`，与 GUI/旧任务一致）、`USER/LOGNAME/SHELL/LANG/LC_ALL/LC_CTYPE/TMPDIR/TERM`（若存在）；Windows 测试额外保留系统必需变量。**不会**把父进程的 `RENT_DEVICE_ID`/`RENT_DEVICE_TOKEN`/`RENT_API_BASE`/`BASH_ENV`/`LD_PRELOAD` 等传给 report；脚本只从 env 文件 source。测试覆盖父环境带 `RENT_*` 时脚本看到的仍是新 env 文件值。
- POSIX 使用新会话/进程组（`start_new_session=True`）；超时先 `SIGTERM` 进程组，2 秒后 `SIGKILL`；Windows 用 `terminate` → `taskkill /F /T /PID`（杀进程树）。中断（SIGTERM/SIGINT/SIGHUP）走同一终止路径。
- `--report-timeout` 默认 600 秒（1..3600）。注意 report 可能处理待办交付/换码；若在交付进行中超时/被杀，可能中断这类副作用。重配置/从零流程应在明确需要恢复上报时调用，并给足超时（或接受默认 600）。

### 7.2 退出码映射

已读 `rent-agent.sh`（源文件版本 5.1；第 551–606 行）：

| `rent-agent.sh` 退出码 | 脚本含义 | 助手结果 |
|---|---|---|
| `0` | 心跳响应含 `"ok":true`（第 575–600 行；成功上报；可能随后处理交付/换码） | `tokenAccepted=true`, `exitCode=0`, `verified=true` → 最终重读通过 → 成功 |
| `2` | 响应含 `设备认证失败`（第 601–603 行） | `tokenAccepted=false`, `exitCode=2`, `reason="token_rejected"` → 回滚/清空，助手退出码 2 |
| 其他非零 | 网络/依赖/响应异常（第 604–605 行 `exit 1`；`die` 等也可能 1） | `tokenAccepted=null`, `exitCode=<rc>`, `reason="report_failed"` → 回滚/清空，助手退出码 1 |
| 超时 | 助手主动杀进程组 | `tokenAccepted=null`, `exitCode=null`, `reason="report_timeout"` → 回滚/清空 |
| 中断 | 信号/写后中断 | `tokenAccepted=null`, `exitCode=null`/已得值, `reason="interrupted"` → 回滚/清空 |
| 脚本缺失/不可读/路径不符 | 预检直接拒绝（**不写 env、不跑**） | `stage="rejected"`, `reason=script_missing`/`unsafe_script`/…，`exitCode=null` |

说明：

- 这是“脚本自己的退出码”映射，**不是**助手独立向服务器查询 token 状态；脚本 exit 0 才证明它收到 `"ok":true`（已上报且被接受）；exit 2 仅当响应含“设备认证失败”。如果服务端 401 返回了别的文案，脚本可能 exit 1 → 助手按 `report_failed` 回滚而不会标 `tokenAccepted=false`（安全侧：不当作已接受）。
- 当前 `rent-agent.sh` 只检查 `RENT_DEVICE_ID`/`RENT_DEVICE_TOKEN` 非空（第 83–84 行），**格式正则实际在安装器 `一键部署.command` 第 103/107 行**；本助手按安装器正则校验（并与 lead 给出的服务端约束一致）。旧安装器还写死了 `RENT_API_BASE=https://mycathe.com`（第 116 行），本助手强制 `.cn`。
- `--validate-only` 不执行上述任何一步。

### 7.3 测试模式如何“注入 runner”（不联网）

- 生产 CLI **没有** `--runner`/`--test-runner` 之类的旁路开关，避免被用来伪造成功。
- 集成测试在隔离临时 HOME 中放置一个**假 `rent-agent.sh`**（与真实脚本同名同路径规则，读取 sibling `rent-agent.env`，把观察结果只写长度/ID/API/是否匹配，不写 token；故意把 token 打到 stdout/stderr 以证明助手不读取/不回显；通过控制文件决定 exit 0/2/1/sleep）。助手走的是与生产完全相同的“预检→锁→写→重读→跑脚本→映射退出码→回滚”的代码路径。
- 单元测试用模块内 patch 故障注入：`os.replace` 失败、`verify_written_env` 抛异常或 `KeyboardInterrupt`、`_write_status` 失败、设置 `_INTERRUPTED` 等。所有 fixture token 都是假的 64 位 hex（`deadbeef…`/`a1b2c3d4…` 等）；从未读取真实 `rent-agent.env` 或真实 token。

---

## 8. 安全注意、遗留风险、未验证项

### 8.1 本助手解决/保证的

- token 不经 argv/env/命令行参数/持久临时文件；请求只经 stdin 内存；未知参数不回显。
- 不接收/不保存管理员配置密码或任何 password 字段；旧 env 中 `*PASSWORD*` 等敏感设置不保留；不把密码写入状态/日志。
- 输出/状态不含 token、旧 token、env 原文、脚本输出；助手不写日志；成功/失败只回固定摘要字段与键名。
- 原子替换（同目录 0600 临时+fsync+replace+目录 fsync）、写后重读+权限校验；失败/异常/信号恢复旧 env 或清空；默认不额外持久化旧 token。
- 并发：per-env 排他锁覆盖“读取旧 env → 写 → 上报 → 回滚 → 写状态”；第二个写者等待/超时 busy，不会交错损坏；锁文件不 unlink 避免经典锁竞态。
- 中断/崩溃：SIGTERM/SIGINT/SIGHUP 协作回滚/清空；SIGKILL/断电由 `in_progress` 状态阻止 finalize 误通过；下次幂等重跑可恢复。
- `--discard-old`：不保留旧凭据用于回滚/备份，失败时也不恢复；清理助手管理的旧备份与陈旧临时文件。
- 旧 env 注入面：保留项必须是可安全重写的字面量，旧注入片段不会执行/不会保留。

### 8.2 既有脚本/架构的遗留风险（**截至当前部署仍存在；修复见 PR #225，未合并/未上线**）

独立审计 `.tmp/factory-reset-audit.md` §1.4/§4.1 已确认：

1. **`rent-agent.sh` 把设备 token 放进 curl argv**：旧版（v5.1 及更早，含当前工作区 Mac 包副本/线上已装脚本）第 360、427、515、529、567 行 `-H "Authorization: Bearer ${RENT_DEVICE_TOKEN}"`；同机同用户/可 `ps` 的进程可见，与脚本注释“只经 stdin”不符。**本助手不修复它**；只要 `report-check` 或 launchd 调用旧脚本，这个暴露仍然存在。**已提交 PR #225**：5 处 curl 改 `-K` 0600 临时配置 + trap 清理，并加测试/README/public 同步；**未合并、未部署、未真机验证**，合并发布并升级 Mac 前仍按遗留风险处理。
2. **`rent-agent.sh` 第 572 行把心跳响应原文写日志**：旧版把 `$resp` 原文写 `rent-agent.log`（租客可写，可能含交付/响应中的敏感信息）。助手调用时把 stdout/stderr 全部接 `/dev/null`，不会经助手落日志；但 launchd/旧任务仍会写 `rent-agent.log`。**PR #225** 已改为只记固定结果事件（`上报结果：成功/设备认证失败/失败`）并加测试；同样待合并/发布/真机验证。
3. **`rent-agent.env` 在租客 home、租客属主可读（600 只挡其他用户，不挡租客本人）**；`rent-agent.sh` 以租客/租客 GUI 身份运行，租客可读 token、甚至伪造 `/device/reset` 上报。这不是本机 helper 能解决的信任边界问题：真正的 from-zero 需要**服务端轮换/吊销旧 token**，并把运行助手/重装源移出租客可写 home（root-owned helper/LaunchDaemon + 已认证 IPC）。本助手及 `~/.rent-agent` 仍是租客可写域，只能防“助手自身”新增泄露，不能作为可信 root 边界。
4. **旧 token 服务端失效**：本助手**不发送旧 token、不验证旧 token 是否 401**（发送旧 token 本身会重新暴露，且助手不直接联网）。from-zero 必须在后台重新下发/轮换设备 token（使旧 token 返回 401），并由独立管理员/服务端测试验证；本机隔离测试只证明旧 token 从 env/备份/临时文件中消失（`--discard-old`），**不证明旧 token 已在服务器失效**。“若可测试”部分在本机 Windows 环境没有真实服务端/凭据，未测。
5. **`rent-agent.env` 的 `.com` 历史**：本助手强制写 `.cn`；旧安装器/旧脚本里可能仍有 `.com` 文案或默认值（不改它们）。`rent-agent.sh` 的默认 API_BASE 已是 `.cn`（第 64 行）。
6. **`--backup` 会多留旧 token 副本**：显式 opt-in；默认不备份；最多默认 2 份；from-zero 禁用并清空。不要在任何日志/工单里附备份文件。
7. **`--discard-old` 的预检失败/busy 不删旧 env**（见 §6.2）；from-zero 不要把它当唯一清理手段——先由 factory-reset/reinstall 删除旧 `.rent-agent` 并轮换 token。
8. **旧 env 中不安全的/复杂的非敏感设置会被丢弃**（如依赖 `$HOME` 展开、带多词的复杂赋值）；需重新配置为字面量。**`RESET_TARGET_PASSWORD` 等密码类设置会被丢弃**（见 §5.2），依赖自动登录 handover 的部署需单独确认。
9. **`--bash` 参数**可让调用者指定其它 bash（测试用）；GUI 不要传入。**`--env-file`/`--script` 自定义**仅用于隔离测试/特殊部署，GUI 用默认即可。

### 8.3 真实 Mac / 真实服务端未验证项（诚实汇报）

- **未在真实 macOS 上运行**：本机是 Windows 10/11 + Python 3.7.8；POSIX 分支（0600 权限断言、symlink 拒绝、`flock`、真实 SIGTERM 端到端、目录权限收紧、`/bin/bash` 调用真实脚本）在测试中已写用例并在 Windows 上 **skipped**（共 6 项）；需在目标 Mac 上用 `python3 factory-credentials-test.py -v` 复跑。代码按 POSIX 语义实现，但未在此机执行，不能声称 Mac 已验证。
- **未运行真实 `rent-agent.sh`**：只做了 `bash -n rent-agent.sh` 语法检查（Git Bash，退出 0）与源码审查；`report-check` 仅用假 runner 验证。真实执行会向生产 `https://mycathe.cn` 发心跳并可能触发交付/换码，且需要真实 token；本次禁止/未做。真实脚本在新 env 下的实际行为（jq/curl/UU/reset 等）未验证。
- **未验证真实 token 的接受/拒绝、旧 token 的服务端 401**：没有使用任何真实凭据，也未联网探测；`tokenAccepted` 的真实语义来自脚本退出码契约，仍需受控测试 Mac + 测试设备完成端到端验收。
- **未验证 Swift GUI 实际接入**、未编译 App、未改 `RentConsoleApp.swift`；`mac-console-dev` 按本文档契约接入，需其自行验证 Pipe/stdin/超时/UI 状态。
- **未验证与 `factory-reset.py` 的真实联调**：已读 `_finalize_run` 并确认字段/`runId`/timestamp 兼容；`cleanup-baseline-dev` 负责集成测试（本模块不修改其文件）。
- **未验证 Python 在目标 Mac 的存在**：macOS 可能没有 `/usr/bin/python3`（需 Xcode Command Line Tools 或另装/bundled Python）；本助手是纯 stdlib Python 3.7+，但调用方必须探测 python3 可用性，缺失时 fail-closed（不要退回 shell/argv 传 token）。这是上线前必须确认的运行前提。
- **未验证 `--backup` 在真实文件系统/APFS 的持久化细节**（fsync 目录在部分文件系统可能返回不支持，代码忽略该错误；原子替换本身由同目录 `os.replace` 保证）。
- **未做真实磁盘满/权限变更/并发攻击/法医级内存清理测试**；Python 字符串/内存中的 token/旧 env 不做内存擦除保证（同用户进程可被调试/转储的风险属于更深的威胁模型）。
- **Windows 平台**：`chmod`/owner 断言、symlink 测试、SIGTERM 测试不适用（POSIX 分支 skipped）；Windows 用 `msvcrt.locking` + `taskkill /F /T` 路径测试通过，但这些主要用于本地测试，不是目标运行平台。

---

## 9. 测试证据

测试文件：`rent-agent/factory-credentials-test.py`；隔离：每个测试 `tempfile.mkdtemp` 新建 HOME，`HOME` 传给子进程，`--env-file`/`--script` 指向临时 runtime，**从不解析/读取真实 `~/.rent-agent`**；真实环境中未运行过 helper。Fake runner 不联网。

命令（在 `rent-agent/` 下；Windows 会自动找 Git Bash，找不到相关测试会 skip；macOS 用 `/bin/bash`）：

```sh
PYTHONDONTWRITEBYTECODE=1 python factory-credentials-test.py -v
```

本机结果（2026-12-20，Windows，Python 3.7.8，Git Bash 假 runner）：

```text
Ran 42 tests in 65.398s
OK (skipped=6)
```

- 36 项通过、6 项仅 POSIX 跳过（4 项 `TestPosixHardening`：0600/0700 权限、symlink env/script、world-writable status 目录；`test_world_writable_runtime_dir_rejected_on_posix`；`TestSignalE2EPosix.test_sigterm_during_report_restores_old_env`）。
- 覆盖清单（42 项，按测试类）：
  - `TestValidateOnly`（8）：格式通过且不落盘；大写 hex；非法 ID/token（过短/过长/非法字符/换行/注入/全角/空白）；缺字段/错类型/未知字段（含 password/configPassword/apiBase）；重复键/畸形 JSON/超大请求；未知 CLI 参数不回显 token；缺 `--from-stdin`/冲突选项/非法数值/`runId` 规则；validate-only 不覆盖已有 env/status。
  - `TestReportCheckSuccess`（8）：成功写出 600 env、`.com→.cn`、旧 `RENT_*`/旧 token/旧注释/密码设置/注入行丢弃、安全设置与带空格/引号/重复键值保留；父进程 `RENT_*` 不泄漏到 runner；runner 恰好一次、只看到新 env；stdout/stderr/status 无 token 或假 runner 的“泄漏”输出；幂等重跑不重写（mtime/inode 不变）；第二次重配置替换旧值；默认路径在隔离 HOME 下解析；无旧 env 首次配置；`--discard-old` 无旧 env 成功；注入 payload 在写前拒绝且不运行 runner。
  - `TestReportFailuresAndRollback`（12）：exit 2 精确恢复旧 env 字节、退出码 2、`tokenAccepted=false`、无新 token 残留；exit 1 恢复；无旧 env 时 exit 2 删除新 env；超时杀 runner、恢复旧 env；`--discard-old` 成功清空所有旧 env/备份/陈旧 temp；`--discard-old` exit 2 删除 env、不恢复旧、旧备份清空；`--backup` 轮转（默认 2，keep 1）与 0600/0700；失败报告时本次备份清理；script 缺失不写/不跑；非法 env/script/status 路径拒绝；runtime 目录缺失；POSIX world-writable 目录拒绝（skip on Windows）。
  - `TestConcurrency`（2）：两个重配置并发串行（runner log 顺序 A→B、最终 env=B、无临时残留、无 A/旧 token 残留）；第一个运行中时第二个 `--lock-timeout 0` 得到 `busy`，不改 env、不覆盖已有/进行中状态、不跑 runner。
  - `TestInProcessFailures`（7）：`os.replace` 失败（含 `--backup`）旧 env 保留、临时/备份清理；`--discard-old` 写失败时删除旧 env+旧备份；上报期间置中断标记 → 杀 runner、恢复旧 env；初写状态失败 → 不动 env；终写状态失败 → 新配置保留但 `status_failed` + 状态文件为 `in_progress`；硬杀模拟（写后 `KeyboardInterrupt`）→ 状态停在 `in_progress`、重跑同请求恢复成功；意外异常（含 token 的异常文本）→ `internal_error` 不回显、回滚旧 env 并写失败状态。
  - `TestPosixHardening`（4，POSIX-only）：symlink env 拒绝且目标不动；symlink script 拒绝；world-writable status 目录拒绝；env 644→600、lock 600、backup dir 700/files 600、status 600。
  - `TestSignalE2EPosix`（1，POSIX-only）：真实 SIGTERM 中断 report → 恢复旧 env、`interrupted`、退出 1。
- 只读语法检查：`bash -n rent-agent.sh`（Git Bash）退出 0；未执行该脚本。
- 最终日志副本：`.tmp/credential-wizard-work/test-run-3.log`（临时工作区，非交付必须；含 42 项结果）。
- 与 `factory-reset` 的独立集成测试（cleanup-baseline-dev，`.tmp/factory-reset-tests/test_credentials_integration.py`，日志 `results-credential-interface.txt`）：**PASS** —— 调用 `--from-stdin --report-check --discard-old --run-id <rid> --env-file <tmp>/rent-agent.env --script <tmp>/rent-agent.sh --status-file <tmp>/status.json --bash <git-bash>`（假 report exit 0）；返回 `ok/configured/verified/tokenAccepted:true`、runId 匹配、status 与 finalize 契约一致；token 不在 helper stdout/stderr/status/argv；旧 token 不进新 env/备份。cleanup 明确回复“无字段/行为不一致需改”。
- `rent-agent.sh` 修复（PR #225）测试：`node --test scripts/rent-agent/rent-agent.test.cjs` → 35/35 pass（Windows Node 24 + Git Bash）；`agent-bundle + handover` → 44 pass / 1 fail（唯一失败是 origin/master 既有 `一键部署.command` 过期断言，本 PR 未触碰）；`reset-macos.test.cjs` 通过。另用本机真实 `curl` 做 127.0.0.1 回环检查（`.tmp/credential-wizard-work/curl_config_loopback_check.py`）：`-K` 配置中的 `Bearer TOKEN_SECRET` 被服务端收到（`authorization_received=Bearer TOKEN_SECRET`, `match=True`），未发外网。
- **未在 macOS 上跑**：见 §8.3，需在目标 Mac 上复跑（预计 6 项由 skip 变为实际断言；若失败请优先看 POSIX 权限/信号/路径相关）。

---

## 10. 给调用方的具体建议

### 10.1 `mac-console-dev`（Swift GUI）

- 用 `Process` 启动 `/usr/bin/python3 <helper> --from-stdin --report-check`（factory 流程再加 `--discard-old --run-id <runId> --status-file <state-dir>/credentials-status.json`；普通重配置可只读 stdout）。
- `stdin` 通过 `Pipe` 写 `{"schemaVersion":1,"deviceId":...,"deviceToken":...}` 后 `close()`；不要把请求/响应/状态内容写进 GUI 日志/UserDefaults 审计（token 不在响应里，但请求里有）。
- 读取 stdout 需**只解析一行 JSON**；stderr 预期为空（用于诊断但不要展示原始异常）；退出码只作辅助。**超时**：建议 GUI 给 `--report-timeout` 设略大（例如 660 秒）并给 Process 自身留余量；若 GUI 强杀助手，先发 SIGTERM（助手会回滚），不要直接 SIGKILL。若被强杀，失败状态/in_progress 会阻止 finalize；重新提交即可。
- UI 成功必须校验 `ok && configured && verified && tokenAccepted && exitCode === 0`；`validate-only` 只可显示“格式正确（尚未验证 token）”；`rejected` 按 `reason` 映射中文提示（不要显示原始 secret）；`rolled_back` 提示旧配置已恢复（或 from-zero 已清空）；`rollback_failed` 明确要求人工检查；`busy` 提示稍后重试（不改状态）。
- 管理员输入的“配置解锁密码”与设备 token **完全无关**：不要传给助手；GUI 解锁仍走既有 Worker 会话。设备 token 输入框可用 `SecureField` 或普通输入后立即清内存；不要预填、不要记录。
- 环境缺少 `python3` 或 helper 不存在时 fail-closed，提示管理员/维护者；不要用 shell 拼接 token 兜底。
- factory 流程：`runId` 从 apply 输出/state 读；与 `cleanup-baseline-dev` 约定的状态路径一致；见 §0。

### 10.2 `factory-reset.py` / `cleanup-baseline-dev`

- `apply` 输出/`run.json` 里的 `runId` 给 GUI；finalize 只读 `<state-dir>/credentials-status.json`（review 当前 `_finalize_run` 已覆盖 `ok/configured/verified/tokenAccepted/runId/timestamp/schemaVersion`+env 权限检查，字段完全兼容）。
- 助手在开始时会把状态写为 `in_progress`；finalize 要求 `ok && configured && verified && tokenAccepted`（且建议 `stage==="configured"`）——`in_progress` 会被拒，这正是硬杀场景想要的 fail-closed。
- 旧 token 的服务端失效不由助手验证：请在 from-zero 流程/验收中另行轮换并验证旧 token 401（见 §8.2 第 4 条）；本机测试只验证 `--discard-old` 后旧 token 不在 env/备份/临时文件。
- 若你的集成 fixture 用 `--env-file` 指向自定义文件：文件名必须是 `rent-agent.env` 且同目录有 `rent-agent.sh`（见 §2.1）；不需要在 HOME 下，但请给 helper 子进程设隔离 HOME。
- 状态文件写入失败的语义见 §6.2；`cleanup_failed`/`status_failed` 都 `ok=false`，finalize 必须拒绝。

### 10.3 旧脚本修复方向（只读建议，未编辑）

- 旧 `rent-agent.sh` 的 5 处 `curl -H "Authorization: Bearer …"` 的修复已由 lead 正式指派并提交 **PR #225**（分支 `fix/rent-agent-token-argv`）：新增 `setup_auth_config()`（`mktemp -d` 私有目录 0700 + 0600 `curl-auth.conf` + `-K` + trap 清理），删除 `log "上报结果：$resp"` 改为固定结果事件，心跳请求体也改 stdin，版本升 v5.2，public 的脚本/README 同步，测试补充。**尚未合并/部署/真机验收**；worktree 内改动，未动旧部署包副本。见 `https://github.com/AnJianhe/my-website/pull/225`。
- 若继续让租客账户运行 agent，`rent-agent.env`/`rent-agent.sh` 仍在租客可写域，不是可信边界；真正的 from-zero 应采用 root-owned helper/LaunchDaemon + 服务端 nonce/审计（见审计文档 §3、§4）。本模块可以作为过渡期的本地安全写入/校验工具，但不要把它当作防租客篡改的信任根。

---

## 11. 关键源码依据（只读核对）

| 事实 | 位置（`rent-agent/` 下） |
|---|---|
| 设备编号正则 `^[A-Za-z0-9_-]{6,64}$` | `一键部署.command:103` |
| token 正则 `^[A-Fa-f0-9]{64}$` | `一键部署.command:107` |
| 旧安装器写 `.com` | `一键部署.command:116` |
| `rent-agent.sh` 只校验非空 | `rent-agent.sh:83-84` |
| env 从脚本同目录 `rent-agent.env` source | `rent-agent.sh:54-63` |
| 默认 API base `.cn` | `rent-agent.sh:64` |
| 旧脚本把 token 放 curl argv（遗留风险；PR #225 修复未合并） | 旧 `rent-agent.sh:360, 427, 515, 529, 567` |
| 旧脚本把心跳响应写日志（遗留风险；PR #225 修复未合并） | 旧 `rent-agent.sh:572` |
| token argv/响应日志修复 PR（未合并、未部署） | `https://github.com/AnJianhe/my-website/pull/225`（`fix/rent-agent-token-argv`，v5.2） |
| 成功判定 `"ok":true` → exit 0；`设备认证失败` → exit 2；其他 → exit 1 | `rent-agent.sh:575-605` |
| 旧 env 中 `RESET_TARGET_PASSWORD` 说明（可选自动登录密码） | `rent-agent.sh:35-36`、`reset-macos.sh` 相关注释 |
| 独立审计确认 token argv 泄露 / 租客可读 env / 旧 token 须轮换 | `.tmp/factory-reset-audit.md:60, 177, 221, 243` |
| `factory-reset.py` finalize 读取状态字段 | `factory-reset.py:1402-1440`（仅阅读） |

---

## 12. 变更记录

- 2026-12-20 v1.0.0：首个可用版本；stdin 协议、原子写/重读、report-check 退出码映射、内存回滚、`--discard-old`、可选 `--backup` 轮转、`--validate-only`、per-env 锁、`in_progress` 崩溃标记、状态文件与 `runId` 契约、42 项隔离测试（36 通过/6 POSIX-only 跳过）。
