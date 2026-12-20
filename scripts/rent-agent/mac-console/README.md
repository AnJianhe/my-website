# CATHE RENTAL 原生 Mac 控制台（开发中，未编译/未真机验收）

SwiftUI 原生窗口，替代终端黑窗；**锁定态只给租客看上报状态与最近成功时间**，解锁后是完整运维配置入口：工具管理/重装、凭据重配、从零开始（工厂级重建）、动作队列。本目录在仓库 `scripts/rent-agent/mac-console/`，部署包同名目录需同步。

> 当前真实状态（2026-12-20 晚）：本轮改动尚未合并/部署；**Swift 尚未编译**（本机 Windows 无 swiftc，未用 GitHub Actions）；**从零生产流程被真实阻塞**——`factory-reset.py` 要求 root/管理员可信执行器与 root-owned assistant/state/bundle/layout，目前没有交付 root helper/认证 IPC；GUI 以租客身份运行会在检测阶段显示 `root_executor_required`，不会自提权、不删除数据、不假称完成。详见仓库 `docs/rent-console-auth.md`。

## 文件

| 文件 | 作用 |
|---|---|
| `RentConsoleApp.swift` | App/窗口/视图模型：最小状态页、内存会话、定时上报、动作队列、工具/重配/从零状态机 |
| `ConsoleRuntime.swift` | 本机 helper 调用桥：工具只读探测、离线包/可信助手解析、`factory-reinstall.py`、`factory-credentials.py`、`factory-reset.py` 调用与 JSON 解析 |
| `ManagementViews.swift` | 解锁后的管理面板：动作队列、工具管理、重新配置、从零开始分步界面 |
| `build-app.command` | 在 macOS 用 `swiftc` 编译全部 `*.swift` 成 `CATHE RENTAL.app` 并 ad-hoc 签名；失败不残留半成品 |
| `install-console.command` | 管理员授权安装到 `/Applications`；停旧脚本任务与新 GUI 交接；失败尝试恢复旧任务 |
| `Info.plist` / `com.cathe.rentagent.console.plist` | App 元数据（macOS 13+）与 LaunchAgent 模板（KeepAlive、Aqua、PATH、日志） |

## 已接入的功能（代码/契约层面）

- **锁定态**：只显示上报运行中/异常、最近成功上报时间、“进入配置”、“立即检查一次”；解锁后的一切管理内容不渲染。锁定/关窗/会话到期/401 都清空管理状态、凭据输入、动作草稿与工具列表；关窗不停止上报。
- **定时上报**：启动即调 `~/.rent-agent/rent-agent.sh`，按间隔循环（服务端间隔会应用到本机）；子进程输出全 `/dev/null`；PATH 补 `/opt/homebrew/bin:/usr/local/bin`；`flock` 单实例；`KeepAlive=true` 崩溃拉起，管理员 `launchctl bootout` 正常停用。
- **工具管理**：只读列出 DSH/Codex/Claude/Antigravity 的 CLI/桌面状态与版本；可勾选工具并点“重新安装所选工具…”→ 服务端口令 `REINSTALL_TOOLS` → 本机警告框 → 调用审计加固后的 `factory-reinstall.py apply --stage all ... --select ... --admin-helper ...`。它要求 **root-owned 可信助手 + root-owned 可信离线包 + root-owned 管理员 helper + root-owned install record（签名/Team ID）**；当前这些 root 组件尚未安装，流程会停在 `helper_untrusted/helper_missing/trusted_admin_helper_required/untrusted_payload` 等真实 blocker，不假成功、不用 `~/.rent-agent` 用户级脚本自提权；不把 console 自身纳入重装。
- **重新配置/重新分配本机凭据**：`SecureField` 输入设备编号/64 位 token/当前配置密码 → 服务端 `/config/session` 二次验证 → 凭据助手经 **stdin** 接收 token → 原子写 0600 `~/.rent-agent/rent-agent.env`、保留安全的非敏感配置、立即 `rent-agent.sh` 验证上报；失败/被拒由助手回滚或清空新 env。token/密码不写日志、UserDefaults、审计或 Worker。GUI 只做本机接入；**服务端改设备归属/换发 token 仍需管理员在后台 `/rent/admin/` 操作**（提供打开后台链接，不伪造分配）。
- **从零开始（独立动作 `factory_reset`）**：分步界面（检测 → 服务端 `FACTORY_RESET_FROM_ZERO` 确认 → 配置密码复核 + 本机确认词 `从零开始` + 高影响警告 → 清理/卸载/重装/验证/基线 → 新凭据 stdin 写入 → `finalize` 通过才算完成）。**当前因无 root 可信执行器/安装包而 fail-closed**：检测直接显示 `root_executor_required` blocker，`canApply=false`，不请求服务端批准、不执行；未来接入 root helper/认证 IPC 后按同一契约消费只读摘要。失败/阻塞会显示阶段 `errorCode`/blockers，不把 `awaitingConfiguration` 当成功。
- **旧清理动作退役**：GUI 不再调用旧 `reset-macos.sh` 白名单，也不再解析旧的 `passed/count` 并报“完成”；`cleanup_preview` 自动回 `cleanup_not_wired`，`cleanup_user_data` 仅显示“旧版常规清理（未接入）”并可取消。常规交付前清理新助手/正式策略接入前不提供假清理入口。
- **不提供/未实现**：控制台自身重装（无预编译 App，GUI 不能替换自身；需外部 orchestrator）、重新部署、服务端 MDM 擦除、手动换 UU 码（仍由后台到期/退租流程触发）、自动 `resume`。

## 助手依赖与路径

| 功能 | 助手/路径 | 当前状态 |
|---|---|---|
| 重装工具 | 仅 root-owned `/Library/Application Support/RentAgent/assistant/factory-reinstall.py`；root-owned 离线包含 `install-ai-tools.sh`、`payload/manifest.env`、`payload/SHA256SUMS`（+ Antigravity DMG）；root-owned `--admin-helper`（如 `/Library/Application Support/RentAgent/bin/rent-admin-helper`，可选 `RENT_ADMIN_HELPER_SHA256`）；install record | 助手源文件在部署包，root 安装包/管理员 helper/可信离线包/install record 尚未交付；当前重装 blocked |
| 重配凭据 | `~/.rent-agent/factory-credentials.py` 或可信 assistant 目录；Python 3 | 助手已交付（隔离测试 36 通过/6 POSIX-only skip），未真机验收 |
| 从零 | root-owned `/Library/Application Support/RentAgent/assistant/factory-reset.py` + `factory-state` root 0700 + `offline-bundle` + `layout/policy` + root executor/IPC | **root executor/安装包尚未交付，生产阻塞** |

`factory-reinstall.py` 与 `factory-reset.py` 都要求 root-owned 助手/可信上下文；`factory-reinstall.py` 不再走 `~/.rent-agent` 用户级脚本自提权，`factory-credentials.py` 仍可由 `~/.rent-agent/factory-credentials.py` 运行（只写租客自己的 env，不需要 root）。当前缺 root helper/安装包时重装与从零都会如实阻塞。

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
- 管理员离开前请锁定；租客拥有该账户，原生 GUI 不是租客安全边界。**从零开始会删除 UU 远程配置，可能中断远程控制，建议现场执行**；真正完整清理/重建需等 root 可信执行器安装完成并验收。
- 不要把配置密码、设备 token 或完整日志贴进对话/工单。
