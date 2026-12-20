# CATHE RENTAL 原生 Mac 控制台（开发中，未编译/未真机验收）

SwiftUI 原生窗口，替代终端黑窗；**锁定态只给租客看上报状态与最近成功时间**，解锁后是完整运维配置入口：工具管理/重装、凭据重配、从零开始（工厂级重建）、动作队列。本目录在仓库 `scripts/rent-agent/mac-console/`，部署包同名目录需同步。

> 当前真实状态（2026-12-20 晚）：本轮改动尚未合并/部署；**Swift 尚未编译**（本机 Windows 无 swiftc，未用 GitHub Actions）；未做 macOS 真机验收。**本轮改为“需要 root → 先弹 macOS 原生管理员授权框”流程**：新增 `PrivilegedAuthorization`（`osascript … with administrator privileges`），用于从零 plan / apply / resume / finalize、安装/启动 root assistant/daemon、以及重装所选工具。授权成功后在**同一次管理员授权内**按需运行部署包 `rent-agent/install-factory-assistant.command --apply --source <部署包> --allow-user-owned-source`（安装/升级 root-owned assistant、bundle、LaunchDaemon），再继续执行原操作；已装且 daemon 正常时直接经固定 `factory-adminctl` 执行。**用户取消/系统拒绝才中止并显示“未执行”**；缺部署包/可信 Python 等真实错误在授权后如实显示。**当前仍未真正确认可用**：PR #226 installer/daemon 原型缺真实 Mac 验收；离线包缺 Python 时安装器会返回 `PYTHON_RUNTIME_MISSING`；即使安装，`plan` 仍返回真实审计 blockers（停进程/FDA/Keychain/shared/tmp/账户重建/credential root trust/layout 未 mac-verified 等），`canApply=false`，不删除、不假称完成。详见仓库 `docs/rent-console-auth.md`。

## 文件

| 文件 | 作用 |
|---|---|
| `RentConsoleApp.swift` | App/窗口/视图模型：最小状态页、内存会话、定时上报、动作队列、工具/重配/从零状态机 |
| `ConsoleRuntime.swift` | 本机 helper 调用桥：工具只读探测、离线包/可信助手解析、`factory-reinstall.py`、`factory-credentials.py`、固定 `factory-adminctl` 调用与 JSON/错误解析 |
| `PrivilegedAuthorization.swift` | 可复用系统授权桥：`osascript … with administrator privileges` → `authorized/cancelled/denied/error`；只跑固定命令、密码只在系统弹窗、支持超时；不接收 token/密码/用户路径 |
| `ManagementViews.swift` | 解锁后的管理面板：动作队列、工具管理、重新配置、从零开始分步界面 |
| `build-app.command` | 在 macOS 用 `swiftc` 编译全部 `*.swift` 成 `CATHE RENTAL.app` 并 ad-hoc 签名；失败不残留半成品 |
| `install-console.command` | 管理员授权安装到 `/Applications`；停旧脚本任务与新 GUI 交接；失败尝试恢复旧任务 |
| `Info.plist` / `com.cathe.rentagent.console.plist` | App 元数据（macOS 13+）与 LaunchAgent 模板（KeepAlive、Aqua、PATH、日志） |

## 已接入的功能（代码/契约层面）

- **锁定态**：只显示上报运行中/异常、最近成功上报时间、“进入配置”、“立即检查一次”；解锁后的一切管理内容不渲染。锁定/关窗/会话到期/401 都清空管理状态、凭据输入、动作草稿与工具列表；关窗不停止上报。
- **定时上报**：启动即调 `~/.rent-agent/rent-agent.sh`，按间隔循环（服务端间隔会应用到本机）；子进程输出全 `/dev/null`；PATH 补 `/opt/homebrew/bin:/usr/local/bin`；`flock` 单实例；`KeepAlive=true` 崩溃拉起，管理员 `launchctl bootout` 正常停用。
- **工具管理**：只读列出 DSH/Codex/Claude/Antigravity 的 CLI/桌面状态与版本；勾选后点“重新安装所选工具…”**先弹 macOS 系统管理员授权**：授权成功则在同一授权内按需安装/启动 root-owned assistant、可信离线包、root Python，并 ping daemon；随后创建 `reinstall_tools` 请求 → 服务端 `REINSTALL_TOOLS` 确认 → 本机警告框 → 执行时再次弹系统授权 → 以 root 模式运行 root-owned `factory-reinstall.py apply --stage all --home <租客 home> --bundle /Library/Application Support/RentAgent/offline-bundle --select <所选工具> --run-id <uuid>`（安装器降权租客；root 模式无需 admin-helper；只卸载有 root-owned install record + 签名/Team ID 的受管工具，无 record 的 App 不删）。取消/拒绝显示“未执行”，真实错误（缺部署包、Python、离线 payload 等）如实显示；不把 console 自身纳入重装。
- **重新配置/重新分配本机凭据**：`SecureField` 输入设备编号/64 位 token/当前配置密码 → 服务端 `/config/session` 二次验证 → 凭据助手经 **stdin** 接收 token → 原子写 0600 `~/.rent-agent/rent-agent.env`、保留安全的非敏感配置、立即 `rent-agent.sh` 验证上报；失败/被拒由助手回滚或清空新 env。token/密码不写日志、UserDefaults、审计或 Worker。GUI 只做本机接入；**服务端改设备归属/换发 token 仍需管理员在后台 `/rent/admin/` 操作**（提供打开后台链接，不伪造分配）。
- **从零开始（独立动作 `factory_reset`）**：分步界面（检测 → 服务端 `FACTORY_RESET_FROM_ZERO` 确认 → 配置密码复核 + 本机确认词 `从零开始` + 高影响警告 → 清理/卸载/重装/验证/基线 → 新凭据 stdin 写入 → `finalize` 通过才算完成）。**每个需要 root 的按钮都先弹 macOS 管理员授权**：① 只读检测、③ 执行从零重建、写入新凭据后的 finalize、重试最终验证、以及“安装/启动管理员组件并继续（系统授权）”；授权成功会按需在同一授权内安装/启动 root-owned assistant/daemon（`factory-adminctl plan/apply/finalize` 固定动作，不传路径/命令/token），再用 daemon 继续。面板可“选择部署包目录…”（需含 rent-agent/install-factory-assistant.command 等）；自动探测 Downloads/Desktop/App Resources/`RENT_AGENT_SOURCE_DIR`。取消/系统拒绝显示“已取消管理员授权，未执行”；安装器失败显示真实错误（如 `PYTHON_RUNTIME_MISSING`）。“检测完成 blocked” 与 daemon 错误分开显示：`plan` 被真实 blockers 挡住时显示阻塞项、`canApply=false`，禁用服务端批准/执行；`awaitingConfiguration` 不是完成，只有 `finalize passed:true` 才报完成。
- **旧清理动作退役**：GUI 不再调用旧 `reset-macos.sh` 白名单，也不再解析旧的 `passed/count` 并报“完成”；`cleanup_preview` 自动回 `cleanup_not_wired`，`cleanup_user_data` 仅显示“旧版常规清理（未接入）”并可取消。常规交付前清理新助手/正式策略接入前不提供假清理入口。
- **不提供/未实现**：控制台自身重装（无预编译 App，GUI 不能替换自身；需外部 orchestrator）、重新部署、服务端 MDM 擦除、手动换 UU 码（仍由后台到期/退租流程触发）、自动/手动 `resume` UI。

## 助手依赖与路径

| 功能 | 助手/路径 | 当前状态 |
|---|---|---|
| 重装工具 | 管理员授权后同一次安装 root-owned `/Library/Application Support/RentAgent/assistant/factory-reinstall.py`、root Python、`offline-bundle`（含 install-ai-tools.sh/payload/Antigravity DMG）与 install record；随后以 root 模式运行 helper（无需 admin-helper） | 需部署包作为安装源；未真机验收；真实错误（缺 Python/离线 payload/未受管 App/记录等）如实显示 |
| 重配凭据 | `~/.rent-agent/factory-credentials.py` 或可信 assistant 目录；Python 3 | 助手已交付（隔离测试 36 通过/6 POSIX-only skip），未真机验收 |
| 从零 | 管理员授权后按需安装/启动：root-owned assistant/daemon（`/Library/Application Support/RentAgent`，含可信 Python 3.9+、bundle、layout/policy/state）→ 固定入口 `/Library/Application Support/RentAgent/bin/factory-adminctl` → root daemon；凭据状态 `~/.rent-agent/factory/credentials-status.json` | 需部署包作为安装源；PR #226 原型未真机验收；离线包无 Python 时 `PYTHON_RUNTIME_MISSING`；即使安装也仍有真实 blockers、`canApply=false` |

`PrivilegedAuthorization` 是唯一提权入口：所有需要 root 的 GUI 操作都通过原生 macOS 授权框执行固定命令（密码只在系统弹窗，绝不经过 App 字段/argv/日志）。重装与从零都不再走 `~/.rent-agent` 用户级脚本自提权；`factory-credentials.py` 仍由租客身份运行（只写租客自己的 env，不需要 root）。

## Mac 上重新编译

本机无法编译；需在 macOS（Xcode Command Line Tools）执行：

```sh
cd scripts/rent-agent/mac-console        # 或部署包 rent-agent/mac-console（须包含全部 3 个 .swift 与 Info.plist）
bash build-app.command                   # 生成 CATHE RENTAL.app（ad-hoc 签名）；失败自动清临时目录
bash install-console.command             # 管理员授权安装并接管 launchd（先停旧任务，成功才删旧 plist）
```

**没有在 macOS 编译验证过本轮代码**；首次编译可能需修正 Swift 编译错误。编译前确认目录里有 `RentConsoleApp.swift`、`ConsoleRuntime.swift`、`ManagementViews.swift`；旧包只有单文件版本，请同步。

## 管理员停用 / 回退

```sh
launchctl bootout "gui/$(id -u)/com.cathe.rentagent.console"   # 临时停用；登录后仍会自启
launchctl disable "gui/$(id -u)/com.cathe.rentagent.console"  # 彻底停用再加：
rm -f "$HOME/Library/LaunchAgents/com.cathe.rentagent.console.plist"
```

Cmd+Q 会被 KeepAlive 拉起；用户态进程无法绝对防租客终止。回退旧脚本任务：bootout 新 GUI、删新 plist，再按 `rent-agent/一键部署.command` 重装旧任务（旧 plist 在交接成功时已删除；无专用一键回退脚本）。

## 安全提示

- 配置密码只在登录/二次验证时输入，提交后清空；不保存到 Mac。会话只在内存，TTL 由服务端决定；锁定/关窗/过期立即退回只读。
- 管理员授权：只在本机解锁界面点击需要 root 的按钮后，由 *macOS 系统弹窗*要求管理员输入密码；App 不收集、不保存该密码。**租客也能触发系统授权弹窗（这是租客自己的 Mac 账户）——管理员不在场时不要输入管理员密码/批准来路不明弹窗**；批准前确认是 CATHE RENTAL 控制台发起的预期操作。命令只使用固定 root-owned 脚本/固定参数与经校验的部署包路径，不接收 token/密码，配置密码与设备 token 不会进入管理员命令。
- 管理员离开前请锁定；租客拥有该账户，原生 GUI 不是租客安全边界。**从零开始会删除 UU 远程配置，可能中断远程控制，建议现场执行**；真正完整清理/重建需剩余真实 blockers 解决并真机验收后。
- 不要把配置密码、设备 token 或完整日志贴进对话/工单。
