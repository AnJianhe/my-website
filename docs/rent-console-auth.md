# 租赁 Mac 原生控制台：配置鉴权、工具管理、凭据重配与从零重置

> 状态（2026-12-20 晚）：**开发中，尚未合并/部署本轮改动；Swift 尚未编译（本机 Windows 无 swiftc，未使用 GitHub Actions）；未做 macOS 真机验收。**
> 本轮把“完整运维配置”从只有状态/设置推进到：工具状态与真实重装入口、凭据重新配置、独立“从零开始”流程与动作/审计。**从零调用层**：已在独立分支把 GUI 切到 PR #226 定义的固定动作 root daemon 客户端 `/Library/Application Support/RentAgent/bin/factory-adminctl`（`plan/apply/resume/finalize` 固定动作，不传路径/命令/token）；旧的“GUI 直接以租客 Python 跑 factory-reset.py / `root_executor_required`”路径已移除。**当前生产仍未可用**：PR #226 的 installer/daemon/可信 Python 3.9+ 未合并、未安装、未真机验收；即使安装，`plan` 仍返回真实审计 blockers，`canApply=false`，GUI 会如实展示。**工具重装当前也被真实阻塞**：审计加固后的 `factory-reinstall.py` 要求 root-owned 可信助手、root-owned 可信离线包与 root-owned 管理员 helper（且只认 root-owned install record + 签名/Team ID），这些 root 组件尚未安装；GUI 会停在 `helper_untrusted/helper_missing/trusted_admin_helper_required/untrusted_payload` 等真实 blocker，不用 `~/.rent-agent` 用户级脚本自提权、不假成功。常规交付前清理的新助手/正式策略也尚未接入，旧 `reset-macos.sh` 不再由 GUI 调用。

> **管理员授权（2026-12-20 深夜更新，用户硬要求）**：所有需要管理员/root 的 GUI 操作——从零检测/清理/重装、重新安装所选工具、安装/启动 root-owned assistant/daemon——点击后都**先弹 macOS 原生管理员授权框**，不再先显示 `DAEMON_UNAVAILABLE` /“缺 root helper”等死路。新增可复用 `PrivilegedAuthorization.swift`（`/usr/bin/osascript` + `do shell script … with administrator privileges`；只传固定命令 argv；密码只在系统弹窗输入，绝不进 App 字段/日志/命令）。授权成功后在**同一次管理员授权**内按需运行部署包 `rent-agent/install-factory-assistant.command --apply --source <部署包> --allow-user-owned-source`（安装/升级 root-owned assistant、offline-bundle、Python wrapper、LaunchDaemon），再继续原操作（`factory-adminctl plan/apply/finalize` 固定动作，或 root 模式 `factory-reinstall.py`）；若已安装且 daemon 正常则直接执行。只有用户取消（osascript -128）/系统拒绝/真实错误才中止，并显示“已取消管理员授权，未执行”/“系统拒绝管理员授权”/授权后的真实错误；超时也会如实显示。结果类型 `authorized/cancelled/denied/error`；取消/拒绝不虚报成功。当前仍未在真实 Mac 验收。

## 1. 边界与租客可见性

- 未解锁（租客可见）：只显示上报状态（正常/异常）、最近成功上报时间、“进入配置”、“立即检查一次”。不显示指标、任务、工具、订单、凭据、清理/从零流程、动作队列。
- 解锁使用**专用配置密码**，Worker 服务端验证；不复用 `ADMIN_TOKEN`/设备 token；密码不写 Mac/KV/日志/URL。会话只在内存、短 TTL；锁定/关窗/过期/401 都清空解锁界面、动作草稿、工具列表、凭据输入与从零流程敏感状态。
- 配额、清理、交付语义不在这里改变：正常退租/到期仍由既有链路只换 UU 凭据；本次不是整盘抹除，不绕过 TCC/FDA，不自动关闭/注销。

## 2. Worker secrets 与部署

- `RENT_CONFIG_PASSWORD_HASH`：64 位十六进制 SHA-256（专用配置密码 UTF-8 摘要）。
- `RENT_CONFIG_SESSION_SECRET`：≥32 字符随机密钥（HMAC-SHA256 会话）。
- `RENT_CONFIG_SESSION_TTL_SECONDS`：可选 60–3600，默认 900。
- 任一必需项缺失/非法 → `/rent/api/config/*` 503（fail closed）。换密码或会话密钥可让旧会话失效。
- 本轮 Worker 改动未部署、未配置新 secrets、未做线上探测；需要合并后实际验证。`public-paths.js` 已由前序 PR #223 放行配置路由；旧 `.com` 基址归一化为 `https://mycathe.cn`（本轮不修改此逻辑）。

## 3. API 与动作队列（本轮扩展，保留旧动作兼容）

通用规则同前：仅 HTTPS；JSON；8 KiB 流式上限；`cache-control: no-store`；`cf-connecting-ip` 的 SHA-256 桶限速 5 次/15 分钟；会话 `Authorization: Bearer` 绑定 `deviceId`；密码只经请求体；错误限速/KV 非强一致等局限仍成立（见 §6）。

### 3.1 `POST /config/session` / `GET /config/overview` / `POST /config/settings`

- 与 PR #219 一致：登录返回 `token/expiresAt/serverTime/deviceId`；概览只返回代理版本、心跳时间/是否新鲜、是否在租、换码待办、显示名、上报间隔、revision；设置只允许 `displayName`（≤64、禁控制字符）与 `reportIntervalSeconds`（60–3600 整数），`revision` 必填，冲突 409，审计 90 天。
- 重配凭据时 GUI 会再次调用 `/config/session`（当前 `deviceId` + 管理员刚输入的配置密码）做服务端二次验证；**配置密码与设备 token 都不发给任何本机 helper，也不写入审计**。

### 3.2 受控动作 allowlist

| type | 敏感 | 服务端确认口令 | 服务端 TTL | GUI 行为 |
|---|---|---|---|---|
| `refresh_report` | 否 | 无 | 5 分钟 | 自动执行一次 `rent-agent.sh`，回传成功/失败 |
| `cleanup_preview` | 否 | 无 | 5 分钟 | **旧版，仅兼容**：不执行旧 `reset-macos.sh`，自动回 `failed / cleanup_not_wired` |
| `cleanup_user_data` | 是 | `CLEANUP_USER_DATA` | 10 分钟 | **旧版，仅兼容**：不执行；显示为“旧版常规清理（未接入）”，只提供取消按钮 |
| `reinstall_tools` | 是 | `REINSTALL_TOOLS` | 60 分钟 | `pending → 确认 → queued`，本机警告框确认后调用 `factory-reinstall.py apply`（所选工具）；缺 root-owned 助手/离线包/管理员 helper 时在运行前/由助手如实失败 |
| `factory_reset` | 是 | `FACTORY_RESET_FROM_ZERO` | 90 分钟 | `pending → 确认 → queued`；本机配置密码复核 + 确认词 `从零开始` + 警告框；经 `factory-adminctl` 调 root daemon；当前生产 `plan` 仍被真实 blocker 挡住、缺装/daemon 未起显示 `DAEMON_UNAVAILABLE`（见 §4.3） |

- `POST /config/actions`：`{deviceId,type}`；`reinstall_tools` 可带 `selection`：`["dsh"|"codex"|"claude"|"antigravity"]` 的非空子集（去重并按固定顺序返回）；缺省（含旧客户端/旧动作）回显全部 4 个 AI 工具；空/非法/其它类型带 selection → 400；同类活跃动作 409；最多 20 条存储/5 条活跃。`factory_reset` 不接受 selection。
- `POST /config/actions/confirm`：`{deviceId,actionId,confirmation}`；仅 pending 的敏感动作、口令完全匹配才转 queued/更新 TTL；错误口令 400 不改状态；口令**不写入**动作记录或审计。
- `GET /config/actions?deviceId=`：白名单字段 `id,type,status,createdAt,expiresAt,sensitive,selection?,confirmedAt?,finishedAt?,confirmHint?,result?`；pending 才回显 `confirmHint`；不返回密码/token/日志/路径。
- `POST /config/actions/result`：`{deviceId,actionId,status:"succeeded"|"failed",code:"[a-z0-9_]{1,48}",exitCode?,count?}`；仅 queued 可结束；终态重复上报 200 `duplicate:true` 不覆盖；pending 409；结果只记录短代码/退出码/计数，**没有自由文本、路径、helper 输出、token、密码**。TTL 过期只阻止之后被取走/确认；已取走且已执行的结果仍会记录。
- `POST /config/actions/cancel`：pending/queued → cancelled；终态幂等。
- 审计：`cfg:audit:<deviceId>:<ts>-<uuid>`（TTL 90 天）：`action_requested`（含 type/status，reinstall 的 selection 元数据）、`action_confirmed`、`action_finished`（status/code/exitCode）、`action_cancelled`、`settings_saved`。**无口令、无 token、无密码、无路径/输出**。
- 仍为 KV 最终一致：限速计数、revision、并发 confirm/cancel/result 非原子事务；不宣称强一致。

## 4. 原生控制台（解锁后）功能与调用契约

实现位置：`scripts/rent-agent/mac-console/{RentConsoleApp.swift,ConsoleRuntime.swift,ManagementViews.swift}`；`build-app.command` 会编译目录下全部 `*.swift`。部署包同名目录需同步。

### 4.1 工具管理（真实重装入口）

- 解锁后“工具管理”列出 DSH / Codex / Claude / Antigravity 的只读状态/版本：本机检查 `/usr/local/bin|~/.local/bin` 的 `dsh/codex/claude`（读首段判断 `rent-agent-managed-cli`，运行 `--version` 取版本，5 秒超时）、`/Applications/{DeepSeek Harness,ChatGPT,Codex,Claude,Antigravity IDE,Antigravity}.app` 是否存在并用 `Bundle` 读取 `CFBundleShortVersionString`。
- 勾选要安装/重装的工具，点 **“重新安装所选工具…”**：**先弹 macOS 原生管理员授权框**（`PrivilegedAuthorization`）→ 授权成功则在同一授权内按需运行部署包 `install-factory-assistant.command --apply --source <部署包> --allow-user-owned-source`（安装/升级 root-owned assistant、offline-bundle、Python wrapper、daemon）并 `factory-adminctl ping` 确认 root 环境；随后 GUI 创建 `reinstall_tools` 动作（携带 selection）→ 管理员在动作队列输入 `REINSTALL_TOOLS` 批准 → 本机警告框 → 执行时**再次弹系统管理员授权** → 以 **root 模式**运行 root-owned `/Library/Application Support/RentAgent/python/bin/python3 /Library/Application Support/RentAgent/assistant/factory-reinstall.py apply --stage all --home <租客 home> --bundle /Library/Application Support/RentAgent/offline-bundle --select dsh,codex,claude,antigravity --run-id <uuid>`（超时 4200 秒含安装；`factory-reinstall.py` 内以 `user=tenantUid` 降权运行安装器；root 模式不需要 `--admin-helper`）。只解析最后一行 JSON 的 `ok/status/blockers/failures/installed`；取消/拒绝则显示“未执行”，动作保持 queued 可重试；管理员授权成功但安装器/重装真实失败会如实显示（`admin_setup_failed` / `reinstall_blocked` / `reinstall_failed`）。
- **审计后的信任前提（必须如实展示）**：`factory-reinstall.py` 在 root 模式（euid 0，由 osascript 管理员授权启动）直接操作，只接受 root-owned、HOME 外、组/其他不可写的 assistant、root-owned bundle（`offline-bundle`）、root-owned Python 与 root-owned install record（签名/Team ID）；无 record 的 App 不删（需显式 `--adopt-verified-apps`，GUI 不自动加）。`--home` 必须是真实租客 home 目录。非 root 模式才需要 root-owned `--admin-helper`；GUI 不走该路径（不再用 `~/.rent-agent` 用户级副本自提权）。GUI 固定不传 `--select console`。安装器内部各自仍会要求 macOS 管理员授权，root daemon/LaunchDaemon 会话下能否弹框需真机验证。
- 离线包目录：管理员可在界面填写并保存（`UserDefaults` 非敏感路径），或自动探测 `/Library/Application Support/RentAgent/{offline-bundle,bundle}`、`RENT_AGENT_BUNDLE_DIR` 等可信 root-owned 路径；**用户 Downloads 副本只作为候选展示，不能通过可信检查**。必须含 `install-ai-tools.sh`、`payload/manifest.env`、`payload/SHA256SUMS`。
- 成功条件：`exitCode == 0 && ok == true && status ∉ {blocked, failed}` 且无 dependency code；缺部署包/可信 Python/离线 payload/未受管 App/记录/被阻塞/超时均回 `failed` 动作结果，并把真实错误文本（截断/只显示本机解锁管理员视图）展示在工具面板；Worker 只收到短 `code`。不把“未执行/缺部署包/缺 Python”当成功。取消/系统拒绝不记失败、不执行，动作保持 queued；可再次点击执行重试。
- 不包含 console 自身（见 §4.5）；Antigravity 由 `factory-reinstall.py` 包装独立安装器处理，不直接传给 `install-ai-tools.sh`。

### 4.2 重新配置 / 重新分配（本机凭据）

- 解锁面板输入：`RENT_DEVICE_ID`（6–64 位字母数字下划线横线）、设备 token（64 位 hex，`SecureField`，只存内存）、当前配置密码（`SecureField`，仅用于服务端二次验证）。
- 点击“写入本机凭据并验证上报…”先本地校验 → 警告框确认 → 清空密码/token 草稿 → `/config/session`（当前设备 + 配置密码）服务端复核 → 调凭据助手：
  `/usr/bin/python3 <factory-credentials.py> --from-stdin --report-check`
  stdin 仅一段 JSON：`{"schemaVersion":1,"deviceId":"…","deviceToken":"…"}`（**token 不走 argv/env/文件/日志/Worker**；不传配置密码、apiBase）。
- 助手路径优先 root-owned 可信助手目录（PR #226 安装器布局为 `/Library/Application Support/RentAgent/assistant/factory-credentials.py`），否则 `~/.rent-agent/factory-credentials.py`；Python 依次 `RENT_PYTHON`、`/usr/bin/python3`、`/Library/Application Support/RentAgent/python/bin/python3`、`/opt/homebrew/bin/python3`、`/usr/local/bin/python3`；缺失 → 可读失败，不写任何配置。
- 成功门槛：`exitCode==0 && ok && configured && verified && tokenAccepted`；助手自己负责同目录 0600 临时文件 → fsync → `os.replace` → 重读校验 → 运行 `rent-agent.sh` 验证上报；默认旧 env 只在内存用于失败回滚，成功后丢弃（不留持久旧 token 备份）；失败回滚，无旧 env 时删除新 env。GUI 只显示 `stage/reason/exitCode`，不显示 env 原文或助手 stdout。
- 成功后重新读取 env：若设备编号变化 → 锁定并提示用新设备重新验证配置密码；同设备则刷新概览。API 基址规范为 `https://mycathe.cn`（旧 `.com` 归一化沿用）。
- **服务端“改设备归属/重新分配”没有在本机实现**：Worker 现有管理员路由 `/api/admin/rent/device-token`（`reset:true` 重发 token）与 `bind` 等仍须管理员登录后台操作；GUI 只提供“打开后台设备管理（https://mycathe.cn/rent/admin/）”链接并说明本机只安全写凭据，不伪造分配。后台换发 token 会让旧 token 立即失效，再回来填新凭据。

### 4.3 从零开始（独立动作 + 分步流程）

**所有 root 操作先弹系统授权（硬要求）**：① 只读检测、③ 执行从零重建、写入新凭据后的 finalize、重试最终验证、以及“安装/启动管理员组件并继续（系统授权）”按钮，点击后都经 `PrivilegedAuthorization` 调 `/usr/bin/osascript` 弹 macOS 原生管理员授权框（`do shell script … with administrator privileges`）；密码只在系统弹窗输入，绝不经过 App 字段/日志/argv。授权成功后，**同一次授权**内：若 `factory-adminctl ping` 不通，先按需运行部署包 `rent-agent/install-factory-assistant.command --apply --source <部署包> --allow-user-owned-source`（安装/升级 root assistant/offline-bundle/Python/LaunchDaemon；或在 client+plist 已有时 `launchctl bootstrap`），再执行对应固定 `factory-adminctl` 动作；若已装且 daemon 正常则直接执行。取消（osascript -128）→ 显示“已取消管理员授权，未执行”；系统拒绝 → “系统拒绝管理员授权：…；未执行”；授权成功但安装器/Python/命令失败 → 如实显示真实错误（例如 `PYTHON_RUNTIME_MISSING`、payload 错误、daemon 错误），不假成功。授权等待/命令执行有超时并显示“可能未执行或结果未知”。取消/拒绝时服务端已批准动作保持 queued、可再次点击执行重试（密码/确认词需重新输入）；不会自动标记成功或绕过服务端确认。

**部署包（管理员安装源）**：从零面板提供“选择部署包目录…”（`NSOpenPanel`；须含 `rent-agent/install-factory-assistant.command`、`rent-agent/factory-install.py`、`payload/`、`install-ai-tools.sh`）；也可自动探测已保存目录、`RENT_AGENT_SOURCE_DIR`、App bundle Resources（含 `rent-agent/` 布局）、`~/Downloads/Mac一键部署-arm64-权限修复`、`~/Desktop/...`、Downloads 一级目录。找不到源且客户端/daemon 不存在时，会提示选择部署包（无法弹出有意义的安装命令）；找到后点击即弹系统授权。显式“安装/启动管理员组件并继续（系统授权）”即使已安装也会重新授权运行安装器/启动 daemon 并自动重跑 plan。

**调用层（依赖 PR #226，原型未合并/未真机验收）**：GUI 不再以租客 Python 直接运行 `factory-reset.py`，也不再停在旧的 `root_executor_required`。唯一入口是管理员安装的 root-owned 固定动作客户端 `/Library/Application Support/RentAgent/bin/factory-adminctl`（须存在、可执行、root 拥有、组/其他不可写、在 HOME 外；缺失/不可执行/不可信或 daemon 未启动 → `DAEMON_UNAVAILABLE`）。GUI 只传固定动作，**不传任何路径/命令/token**：

- `factory-adminctl plan`（只读；home/bundle/assistant/state/layout 等由 root config 固定，GUI 的离线包输入不传给从零流程）
- `factory-adminctl apply --plan-id <planId> --confirm-from-zero`
- `factory-adminctl resume --run-id <runId> --confirm-from-zero`（runtime 已接入；UI 仍未提供自动/手动 resume 按钮）
- `factory-adminctl finalize --run-id <runId>`（daemon 固定 credential status 路径）

客户端最后一行 JSON 是 `factory-reset` 结果 + `exitCode`；GUI 以 payload `exitCode` 为准。daemon 错误响应 `{ok:false,passed:false,exitCode,error:{code,message},errorCode,blockers,failures}` 会映射成可读阻塞文本并保留原始 code：`DAEMON_UNAVAILABLE`、`UNAUTHORIZED_PEER`、`PLAN_UNKNOWN`、`PLAN_EXPIRED`、`PLAN_ALREADY_USED`、`BUSY(75)`、`TIMEOUT(124)`、`RUN_UNKNOWN`、`WORKER_NO_JSON` 等；`BUSY`/`TIMEOUT` 不自动重试。`plan` 正常返回但 `canApply=false`（`ok=false` + 审计 blocker 字符串）不算 daemon 错误：GUI 显示“检测完成：存在 N 个阻塞项”，并禁用服务端批准/执行按钮。

**当前生产预期**：首次点击“只读检测”或“安装/启动管理员组件并继续”会先弹系统管理员授权，然后在同一授权内运行部署包安装器（PR #226 的 installer/daemon；**PR #229 / cleanup-baseline-dev 的 `feat/factory-admin-authorization-20261220`** 已改为管理员授权即可安装、不再因源包在用户目录而拒绝，并移除硬编码 blockers、实现停进程/TCC/Keychain/shared-tmp 等真实路径）。当前离线包没有 Python：若目标 Mac 无可信 Python 3.9+，安装器会在授权后返回真实错误（`PYTHON_RUNTIME_MISSING` / `TRUSTED_PYTHON_MISSING`，bash 层 exit 78 纯文本会被转为可读错误）；需管理员先准备可信 Python（Xcode CLT 或核对 hash 的官方 pkg）。即使安装成功，剩余真实审计项若失败仍会作为 blockers/真实错误显示，`canApply=false`；若全部通过且 `canApply=true`，仍继续保留服务端确认口令、配置密码复核、本机确认词、警告框与执行前 queued 重查。GUI 不删除、不假称完成。`planId` 为一次性、默认 900s TTL；daemon 重启后旧 plan 表清空 → `PLAN_UNKNOWN`，需重新检测（点击检测会再次弹授权并自动启动 daemon）。

当 `plan` 通过时才继续：

1. 服务端动作 `factory_reset` 需 `FACTORY_RESET_FROM_ZERO` 口令确认；
2. 本机：配置密码再次经 `/config/session` 验证 + 输入确认词 `从零开始` + 警告框 + 执行前重查动作仍 queued；随后 `factory-adminctl apply --plan-id <id> --confirm-from-zero`；
3. 仅当返回 `awaitingConfiguration:true` 且 `runId` 有效时进入“⑤ 重新输入新凭据”：`credentialStatusFile` 取 apply 返回值（契约保持 `~/.rent-agent/factory/credentials-status.json`，为空时用该路径兜底）；输入新设备编号/token → 以租客身份调 `factory-credentials.py --from-stdin --report-check --status-file <credentialStatusFile> --run-id <runId> --discard-old`（token 只走 stdin）→ 成功门槛同 §4.2；旧凭据已被清除，`--discard-old` 失败不保留旧 token；
4. 凭据写入且验证通过后 `factory-adminctl finalize --run-id <runId>`（不再传 state/status 路径）→ **只有 `passed:true` 才显示从零完成**，并把动作结果记为 `succeeded / factory_reset_ok`；随后重读 env；设备编号变化则锁定重新验证。

- 失败/阻塞：阶段表展示 `pending/running/succeeded/failed/blocked/skipped/awaiting-secure-input`，并展示阶段 `errorCode`/blockers 与顶层 `blockers/failures/error.message`（截断；来自调用层/助手 JSON，不显示原始日志或凭据）；任何失败不写成成功。`apply`/`finalize` 失败时 Worker 只收到小写稳定 code（如 `busy`、`timeout`、`plan_expired`、`plan_unknown`、`plan_already_used`、`run_unknown`、`daemon_unavailable`、`factory_apply_failed`）；`awaitingConfiguration` 不是成功。`BUSY`/`TIMEOUT`/失败不自动重试。
- 中断恢复：应用把 `{runId,stateDir,credentialStatusFile,actionId,stages}` 非敏感元数据存 `UserDefaults`；锁定/关窗/过期后重新解锁（必要时用上次设备编号重验配置密码）可继续输入新凭据或“重试最终验证”。**尚未接入 UI 的 `resume` 自动续跑**；`factory-adminctl resume` 契约已在 `ConsoleRuntime.runFactoryResume` 实现，root state 中存在的 run 可恢复；其余需按 blocker 处理后重新检测/申请。`stateDir` 现在只是 root 返回的展示/元数据字段，不再作为 GUI 参数传给 daemon。
- 高影响警告：会真正删除 Safari Cookies、DSH 用户文件/配置、浏览器登录态、Keychain 条目、用户文件等；会卸载/重装受管 AI 工具并重建基线；UU 远程配置会被删，可能中断远程控制，建议现场执行；不会全盘抹除、不绕过 TCC；删不掉项列为 blocker。

### 4.4 旧清理动作（已退役，仅兼容）

- `cleanup_preview`：GUI 自动回 `failed / cleanup_not_wired`，不运行任何清理；旧 `reset-macos.sh` 白名单不再调用，也不再解析旧的 `passed/items`（不会把 `blocked/recreated` 丢掉后报“完成”）。
- `cleanup_user_data`：不自动执行；若旧版本排队的动作仍出现在队列，只显示“旧版常规清理（未接入）”与“取消该动作”按钮，不执行、不显示为完整清理。
- 常规交付前清理的新助手/正式策略与安装路径尚未接入（`tenant-cleanup.py`/旧 `cleanup-policy.json` 仍是未接入原型，`extension-baseline` 布局均未 mac-verified）；本轮明确不混用两套策略、不假装已完成。需要完整清理继续用“从零开始”（先安装 root 调用层并解决真实 blockers）。

### 4.5 其他运维能力（如实列明）

- 已保留：显示名/上报间隔、立即上报、换码待办只读显示（实际换码仍由后台到期/退租流程触发，不提供重复的手动换码按钮）、锁/会话到期/关窗清场、单实例、关闭窗口仍上报、launchd KeepAlive。
- **未实现/不作为可用按钮**：重新部署/重装控制台自身（`factory-reinstall.py` 对 console 默认 blocked：包内无预编译 `CATHE RENTAL.app`，GUI 不能替换正在运行的自身；需外部 orchestrator/预编译 bundle）；服务端 MDM 擦除/整盘重建；独立手动换 UU 码；自动/手动 `resume`（runtime 已接契约）。**root bootstrap/daemon 的安装/启动已接入系统授权按钮**：从零面板“安装/启动管理员组件并继续（系统授权）”、只读检测自动补装、重装前置授权；无需管理员先手动跑终端（但仍需选择含 installers/payload 的部署包）。

## 5. 审计、隐私与信任

- **管理员授权边界**：管理员密码只输入 macOS 系统弹窗；`PrivilegedAuthorization` 不收集/不保存/不记录密码。授权命令只由固定 root-owned 脚本 + 固定参数 + 经校验的部署包路径组成；配置密码、设备 token 永不出现在管理员命令/argv/环境/日志。租客账户也能触发系统授权弹窗（这是租客自己的 Mac），管理员不在场时不要输入密码/批准；批准前确认是预期的 CATHE RENTAL 控制台操作。批准后安装器/脚本来源路径与 SHA256、参数审计写入 root-only 状态（由 installer/factory 负责；见 cleanup-baseline-dev 文档）。本 App 每次需要 root 的操作都会重新调用 `osascript … with administrator privileges` 请求系统授权；macOS 是否在短时间内复用系统级授权缓存由系统决定，未在真机核实。
- 密码/token 只在内存（配置密码输入框提交后清空；设备 token 在确认/取消/失败后即清空；不写 UserDefaults/日志/审计/Worker）。
- GUI 不打印 helper stdout/stderr（凭据助手 stdout 解析后丢弃；其余 helper 输出仅解析最后一行 JSON，不显示原始输出/路径列表）。阻塞/失败只显示短代码与调用层/助手提供的错误信息（例如 `DAEMON_UNAVAILABLE`、`UNAUTHORIZED_PEER`、`PLAN_UNKNOWN`、`PLAN_EXPIRED`、`PLAN_ALREADY_USED`、`BUSY`、`TIMEOUT`、`RUN_UNKNOWN`、`helper_missing`、`bundle_missing`、`token_rejected`、`admin_authorization_failed` 等）。
- 凭据/工具/清理助手自身不得读取或打印配置密码；GUI 不把配置密码传给 helper。`rent-agent.sh` 的既有风险（token 放 curl argv、响应写租客可写日志）**未在本轮修复**，credential wizard 文档已列明；不要声称已消除。
- `factory-reset.py` 与 daemon 的审计/状态必须 root-only（`/Library/Application Support/RentAgent/factory-state`，root 0700；daemon 另有 `audit/factory-admin.jsonl`）；租客可写的 `~/.rent-agent` 副本不被当作可信执行器；GUI 只经固定动作 `factory-adminctl` 访问 daemon，不传路径/命令/token。`credentialStatusFile` 仍在租客 home（`~/.rent-agent/factory/credentials-status.json`），credential helper 也以租客身份运行并调用 `rent-agent.sh`——root 侧尚不能密码学证明 token 被服务端接受，`credential-finalize-root-trust-not-implemented` 仍是真实 blocker；不宣称该环节已被 root 信任。

## 6. 已知局限（必须如实说明）

1. **从零生产仍未验收**：GUI 已改为系统授权流程（先弹 macOS 管理员授权 → 同一次授权内按需安装/启动 root assistant/daemon → 固定 `factory-adminctl` 动作 / root 模式重装）。但 Swift 未编译、未真机；依赖 PR #226、**PR #229（cleanup-baseline-dev：管理员授权安装、去掉硬编码 blockers、真实停进程/TCC/Keychain/shared/tmp 等实现）** 与本 PR，均未合并/未 Mac 验收。离线包缺 Python → 授权后真实报 `PYTHON_RUNTIME_MISSING`；其余真实失败/阻塞如实显示；`plan` 通过前 `canApply=false`，不删除或假成功。**不再把 `DAEMON_UNAVAILABLE` 当终点**：点击 root 操作先弹授权并自动安装/启动，只有没有可用部署包/启动源或真实错误才停并给出可操作提示（“选择部署包目录…”）。
2. **常规交付前清理未接入**：新 `tenant-cleanup.py` 原型缺 root-owned policy/manifest/backup，旧 `reset-macos.sh` 仍是白名单；GUI 不提供常规清理入口，旧动作仅可取消。
3. **实现代码未在 macOS 编译或真机运行**：本机 Windows 无 swiftc；按 lead 要求不使用 GitHub Actions（账户受限）；`factory-reinstall.py`/`factory-credentials.py`/`factory-reset.py`/`factory-adminctl`/`factory-admind`/`factory-install.py` 只有隔离 fixture/stdin 测试（由各助手作者执行），未在真实 Mac/真实服务端验收；**`PrivilegedAuthorization` 的 `/usr/bin/osascript` + AppleScript 原文、取消/拒绝错误码映射、权限弹窗与超时均未真机测试**；真实 AF_UNIX + peer uid、LaunchDaemon、root-owned Python 3.9+、可信 bundle/layout/install record、管理员授权、codesign/Team ID/hdiutil、真实重装/停进程/TCC/FDA/Keychain/凭据回滚均未测。
4. **`factory-reinstall.py` 的离线重装 / `factory-credentials.py` 的真实上报**都依赖真实安装包/真实设备 token；本 GUI 侧只做了契约/静态检查。重装现在由管理员授权同一次安装 root assistant/bundle/python 后以 root 模式执行（无 admin-helper）；仍需部署包、可信 Python、root-owned install record 与签名/Team ID；无 record 的 App 不会删（需显式 `--adopt-verified-apps`，GUI 未自动加）。安装器/重装/凭据真实失败会如实显示；凭据助手自身仍会启动一次 `rent-agent.sh`（可能触发服务端待办），重配前需知道这一点。
5. **Worker 未部署/未线上探测**；合并前需在测试 Worker 配 secrets 验证。KV 非强一致、无服务端会话即时吊销、确认口令不是密码、本地 UI 不是租客安全边界等局限仍成立。
6. **旧动作兼容**：`cleanup_*` 保留在 Worker allowlist 只为旧队列可读/可取消；新 GUI 不再暴露；请勿理解为“完整清理已可用”。
7. **不触碰** `xianyu/`、清理/基线脚本、旧交付 zip；清理/root 调用层/管理员授权安装脚本由 cleanup-baseline-dev 等负责（PR #226 已合并 + PR #229），本轮只在 Swift 调用契约层对接；本 PR 不含这些脚本文件。缺部署包/源时无法发起有意义的管理员安装命令，会提示选择部署包目录（可操作的真实前置，不是静默停止）。

## 7. 验证与下一步

- 本轮验证以仓库 PR 与 `Mac一键部署-arm64-权限修复/TESTS.md` 记录为准：Swift 仅静态/人工审查（本轮无 Worker 逻辑改动，既有 Worker 44/44 通过）、`bash -n`、plist XML；**无 Swift 编译/无 macOS CI**。
- 下一步（需负责人/管理员）：① 合并 PR #229（cleanup-baseline-dev：管理员授权安装、真实 blockers 实现）与本 PR；在一次性测试 Mac 上真机验收：点击 root 操作弹原生系统授权 → 取消/拒绝 → 授权后安装/启动 → plan → 真实清理/重装/凭据/finalize，以及缺 Python/缺部署包的真实错误；② 验证 `PrivilegedAuthorization` 的 AppleScript、取消/拒绝错误码、超时与管理员授权缓存行为；③ 剩余真实失败/审计项通过后才允许 `canApply=true`；④ 决定并接入常规清理；⑤ 在 Mac 上用 Xcode CLT 重新编译控制台（`bash build-app.command`，需全部 4 个 `.swift` + Info.plist）并做真机验收；⑥ 配置测试 Worker secrets，部署验证动作；⑦ 合并后实际探测线上，不能仅凭合并宣称上线。
