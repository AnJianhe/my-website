# CATHE RENTAL 原生 Mac 控制台（开发中，未真机验收）

这是 SwiftUI 原生窗口源码，目标是替代“终端黑窗”成为租客可见界面，同时接管每周期调用 `rent-agent.sh` 的上报工作。**本目录尚未并入上一版交付 zip；不要当作已上线或已真机验收。**

源码在仓库的同一份位于 `scripts/rent-agent/mac-console/`（由 PR 引入）；本目录是随部署包同步的副本。两者内容应保持一致，修改时请同步。

> **Swift 尚未编译验证**：本机是 Windows，没有 `swiftc`；仓库的 GitHub Actions 当前被禁用（`workflow_dispatch` 返回 422「Actions has been disabled for this repository.」），PR 不会产生 macOS CI 运行。当前只做了源码审查、`bash -n`、plist 校验和 Worker 单元测试，**不能声称 Swift 已编译通过**。仓库已加入 `Rent Console Build` 工作流（`macos-14`、强制 arm64、产物仅 artifact 留档、不部署）；启用 Actions 后需重新运行并修复编译问题。

## 文件

| 文件 | 作用 |
|---|---|
| `RentConsoleApp.swift` | 原生 GUI：最小状态页、内存会话登录、定时上报、基础设置、受控动作队列与本地确认闸门 |
| `build-app.command` | 在 macOS 用 Xcode Command Line Tools 的 `swiftc` 编译 `CATHE RENTAL.app` 并 ad-hoc 签名；失败不残留半个 App |
| `install-console.command` | 管理员授权安装到 `/Applications`；停旧脚本任务与新 GUI 交接；失败尝试恢复旧任务 |
| `Info.plist` | App bundle 元数据（`com.cathe.rentagent.console`，最低 macOS 13） |
| `com.cathe.rentagent.console.plist` | LaunchAgent 模板（`KeepAlive=true`、Aqua、PATH、日志路径） |

服务端接口/安全边界/局限详见仓库 `docs/rent-console-auth.md`；验证记录见部署包 `TESTS.md` 与仓库 PR 的 CI 日志。

## 当前做到哪一步

### 已写入（Worker 单测通过；Swift 未编译）

- **最小状态页**（未解锁）：上报运行中/异常、最近成功上报时间、“进入配置”、“立即检查一次”；不显示指标、任务内容、订单、凭据、清理路径。解锁后才显示概览与受控动作。
- **定时上报**：启动立即调用 `~/.rent-agent/rent-agent.sh`，之后按间隔循环；同一时刻只允许一个子进程；stdout/stderr/stdin 全部接到 `/dev/null`，GUI 不读取/显示/落盘输出；PATH 补齐 `/opt/homebrew/bin:/usr/local/bin`（与旧脚本任务一致）；释放由 App 持有，**关闭窗口不停止上报**；关闭窗口/锁定只清配置会话。
- **launchd**：`KeepAlive=true`，崩溃、被杀或 Cmd+Q 退出会被拉起；管理员 `launchctl bootout` 正常停用。`flock` 单实例锁 `~/.rent-agent/console.lock`，第二个 GUI 直接退出。
- **专用配置密码**：`SecureField` 输入，提交后立即清空；HTTPS `POST /rent/api/config/session` 由 Worker 验证；密码不写 Mac/日志/KV；token 只在内存。按服务端 `serverTime`/`expiresAt` 计算本地到期并自动锁定；401 也锁定。关闭窗口触发锁定。
- **基础设置**：解锁后读取白名单概览；应用服务端 `reportIntervalSeconds` 到本机调度；保存 `displayName` / `reportIntervalSeconds` 带 revision，409 提示刷新；仅非敏感间隔写 `UserDefaults` 供重启沿用（设备名不落盘）。
- **受控动作队列**（Worker 端 allowlist + GUI 5 秒轮询，仅解锁时）：
  - `refresh_report`：自动调用一次 `rent-agent.sh`，回传成功/失败；
  - `cleanup_preview`：自动 `reset-macos.sh --dry-run --wipe-user-data`，只回传计数，不删除、不显示路径；
  - `cleanup_user_data`：**不自动执行**。服务端 `pending` → 手动输入 `CLEANUP_USER_DATA` 批准 → `queued` → 本机点“执行本地清理…”→ 警告弹窗点“确认清理（不可撤销）”→ 执行前重新 GET 确认仍为 queued → 运行 `reset-macos.sh --apply --wipe-user-data`（240 秒超时）→ 只回传退出码/计数；结果上报失败会持久化重试，已处理 ID 不重复执行；
  - `reinstall_tools`：**未接入本地受管重装助手**。GUI 不提供重装按钮；即使通过 API 排入并批准，也不运行命令、不弹管理员授权，只回传 `failed / not_implemented`。
- **安装/接管顺序**：`install-console.command` 先校验并管理员授权安装新 App → 校验签名 → 生成并校验新 plist → 停掉残留旧 GUI → bootout 旧 `com.cathe.rentagent` 并等待在途 `rent-agent.sh` 结束 → bootstrap 新 GUI 并确认服务与 `RentConsole` 进程在跑 → **成功后才删除旧 plist**。新任务启动失败会尝试恢复旧任务；若旧脚本 45 秒内仍未结束，本次不启用新 GUI、保留旧 plist，提示稍后重试。
- 工作流 `.github/workflows/rent-console.yml`（仓库 `master`，PR #218 合入）：设计为在 `macos-14` 上做 `bash -n`、`plutil -lint`、`swiftc` 强制 `arm64-apple-macos13.0` 编译与 ad-hoc 签名校验，并把未签名构建产物作为 Actions artifact 留存 7 天（不发布、不部署、不读写 secrets）。**由于仓库 Actions 被禁用，该工作流尚未实际运行。**

### 尚未验证 / 尚未完成（不要当成已上线）

- **Swift 未编译、未在真实 Mac 上运行验证**：`swiftc` 编译（GitHub Actions 被禁用，见上）、登录/弹窗、锁屏与关闭窗口、会话到期、单实例 `flock`、定时上报、`launchd` KeepAlive/重启、`osascript` 管理员授权、`install-console.command` 的 bootout/恢复路径、实际调用 `reset-macos.sh` 都还没有结果；目前只有源码审查、静态/脚本语法校验与 Worker 单元测试。
- **未部署 Worker、未配置生产 secrets、未探测线上 `/rent/api/config/*`**；旧交付 zip 不包含本轮任何 GUI/配置/动作能力。
- **`cleanup_user_data` 仅在当前登录账户为 `rent`（`reset-macos.sh` 默认 `RESET_TARGET_USER`）且其安全检查通过时才生效**；只清当前租客账户可枚举的用户级数据（`--wipe-user-data` 包括文稿/下载/桌面/影片/音乐/图片与登录态等），不关闭应用、不注销/重启、不清理系统级目录、不整盘擦除、不保证 keychain/登录态彻底清除。执行前请先在可丢弃的测试租客账户上确认。
- **`reinstall_tools` 未实现执行**；完整运维动作（换码、重新部署、受管重装、服务端 MDM 擦除）尚未实现。需要 root/管理员保护且租客不可篡改的受管助手，不能直接以用户目录脚本提权。
- **会话无服务端即时吊销**：锁定只清本地内存，token 在 TTL 内仍有效（默认 900 秒、上限 3600 秒）；轮换密码/会话密钥可让全部失效。
- **KV 非强一致**：失败限速、revision、动作取消/执行结果均非原子事务（详见 `docs/rent-console-auth.md` 第 7 节）。单设备单人低风险，需严格一致性时应迁 D1 并另验证。
- **本地临时签名、未 Apple 公证**；首次打开可能需右键打开。`Info.plist` 版本 `0.2.0` 仅表示开发迭代，不是已发布版本。
- 旧 `com.cathe.rentagent` 的日志 `~/.rent-agent/rent-agent.log` 不迁移也不删除；新 GUI 不写上报内容日志，排障时旧日志可能停更。

## Mac 上编译与安装

前提：已用 `rent-agent/一键部署.command` 完成代理安装（`~/.rent-agent/rent-agent.sh`、`reset-macos.sh`、`rent-agent.env` 存在）；Worker 已配置专用 `RENT_CONFIG_PASSWORD_HASH` / `RENT_CONFIG_SESSION_SECRET` 并部署（当前**尚未**完成）。

```sh
cd "Mac一键部署-arm64-权限修复/rent-agent/mac-console"
bash build-app.command        # 需要 Xcode Command Line Tools；失败不会留下半个 App
bash install-console.command  # 会弹 macOS 管理员授权安装到 /Applications
```

`build-app.command` 默认按本机架构编译；可用 `RENT_CONSOLE_ARCH=arm64` 强制 Apple Silicon 目标（CI 即如此编译验证）。编译目标 macOS 13，Swift 5 语言模式。

安装脚本只用于实际运行租赁代理的普通账户（建议 `rent`）且必须在图形登录会话中运行；不要 `sudo` 运行。

## 管理员停用

```sh
# 临时停用：bootout 后 KeepAlive 不会拉起；但 plist 还在，下次登录/重启仍会自启
launchctl bootout "gui/$(id -u)/com.cathe.rentagent.console"

# 彻底停用：先 bootout，再 disable 并移除 plist
launchctl bootout "gui/$(id -u)/com.cathe.rentagent.console" 2>/dev/null || true
launchctl disable "gui/$(id -u)/com.cathe.rentagent.console"
rm -f "$HOME/Library/LaunchAgents/com.cathe.rentagent.console.plist"
```

Cmd+Q 退出会被 `KeepAlive` 自动拉起；租客也可直接 `kill` 进程或 `launchctl bootout`，用户态进程无法绝对防终止。不要用“退出 App”当作停用上报。

## 回退到旧脚本定时任务

若安装后想回退：先 `launchctl bootout "gui/$(id -u)/com.cathe.rentagent.console"`，移除 `~/Library/LaunchAgents/com.cathe.rentagent.console.plist`，然后重新运行 `rent-agent/一键部署.command`（旧安装器检测到已有配置会询问是否删除重装；按提示操作，token 可能需要重新下发）。旧 plist 在交接成功时已被移除；失败时安装器会尽量恢复。当前没有一键“回退旧任务”脚本，这是未完成项。

## 动作确认口令与安全说明

- 服务端确认口令 `CLEANUP_USER_DATA`、`REINSTALL_TOOLS` 是防止误触的确认文字，不是密码；真正的执行闸门是本机解锁界面上的再次确认与警告框。
- `refresh_report`、`cleanup_preview` 为低风险动作，会自动执行；`cleanup_user_data` 永不自动执行；`reinstall_tools` 永不执行（当前未接入）。
- 不要在对话、日志或截图里贴出配置密码或会话 token；密码只在登录弹窗输入，提交后清空，不落盘。
- 这个原生窗口不是防租客的安全边界：租客拥有该账户和 GUI 界面，能看到未锁定的内容。请管理员离开前锁定；会话到期会自动锁定。

## 验证入口

- 单元测试与验证记录：仓库 `docs/rent-console-auth.md`、部署包 `TESTS.md`。
- Swift 编译验证（待 Actions 恢复）：GitHub Actions `Rent Console Build`（PR 与 master 的 `scripts/rent-agent/mac-console/**` 变更触发，或 `workflow_dispatch`），启用后日志中应出现 `SHELL_PLIST_OK` 与 `COMPILE_OK`；构建产物仅作 artifact 留档。当前因仓库 Actions 被禁用而未运行。
