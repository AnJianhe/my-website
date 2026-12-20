# FACTORY-REINSTALL — 受管软件检测 / 卸载 / 重装 / 验证

状态：**原型；Windows 隔离 fixture 通过，未在真实 Mac 执行过任何卸载/安装/授权。**
更新：2026-12-20。版本：`factory-reinstall-0.1-prototype`。
文件：

- `factory-reinstall.py` — 本模块（Python 3 标准库；CLI + 可 import）。
- `factory-reinstall.test.py` — 29 个隔离测试（FakeSystem / 临时 fixture，不碰真实 Mac/用户目录/凭据）。
- `FACTORY-REINSTALL.md` — 本文件。

它只负责「受管软件」这一段：给 `factory-reset.py`（清理/基线/凭据由它负责）和 GUI 提供可集成的
inspect / plan / uninstall / reinstall / verify。**不删除 `.rent-agent`、不读不写任何 token/凭据、
不恢复旧扩展基线、不清用户数据。** 按审计 `.tmp/factory-reset-audit.md` 的要求，它现在：

1. 只把 **root 拥有且租客不可写** 的 bundle 当作可信离线包（同时做全量 SHA-256 与 Antigravity
   DMG 固定哈希校验），否则 `untrusted_payload` blocked，不执行任何脚本；
2. **非 root** 模式下用 **root 拥有的 `--admin-helper`** 执行自己的 root 操作（`rm -rf` 受管路径、写
   install record），不再从租客可写脚本里 `osascript ... with administrator privileges` 自提权；缺可信
   helper 时 `trusted_admin_helper_required` blocked。**root 协调器（euid 0，root-owned coordinator +
   root-owned bundle）直接调用时进入 root-executor 模式**：root 只做显式 admin 操作，所有安装器
   通过 `run_as` 降权为租客 uid/gid 执行（见 §2.1）；仍然要求 root-owned bundle + install record + 签名；
3. 桌面 App 只认 **root-owned install record + 签名/Team ID**（CLI 仍认 `# rent-agent-managed-cli`
   wrapper marker）；没有 record 的官方签名 App 是 `unknown`，**不删**；首次迁移需显式
   `--adopt-verified-apps`；
4. 重装成功后写 root-owned install record（通过 helper `/usr/bin/install -m 600 -o root -g wheel`）；
   uninstall 会从 record 中移除已卸载条目，避免旧路径上租客自装的 App 以后被误判受管；
5. 安装器 `AI_TOOLS_STATE_DIR` 改用 **HOME 外的新临时目录**（成功后删、失败保留于
   `installerScratchDir`），避免在刚清空的 HOME 里又建 `~/.rent-agent`；默认状态/报告写到
   helper（assistant）目录下的 `factory-reinstall-state.json` / `factory-reinstall-report.json`。

---

## 1. 受管清单（全部以部署包实际内容为准）

| family | 受管产物 | 识别证据 | 离线来源 / 预期 |
|---|---|---|---|
| `dsh` | `/usr/local/bin/dsh` → `/usr/local/lib/rent-agent-ai-tools/bin/dsh`；`/Applications/DeepSeek Harness.app` | CLI wrapper `# rent-agent-managed-cli` + 指向受管 root；App = install record + codesign + Team `NAN929V4UM` | `payload/manifest.env` `DSH_VERSION=0.3.0-rc.2`；`payload/desktop/DSH-arm64.dmg`（`HAS_DSH_DESKTOP=1`） |
| `codex` | `/usr/local/bin/codex` → root；`/Applications/ChatGPT.app` 或 `Codex.app` | 同上；Team `2DC432GLL2` | `CODEX_CLI_VERSION=0.177.4`；`payload/desktop/Codex-arm64.dmg` |
| `claude` | `/usr/local/bin/claude` → root；`/Applications/Claude.app` | 同上；Team `Q6L2SF6YDW` | `CLAUDE_CLI_VERSION=2.1.347`；`payload/desktop/Claude-Desktop.dmg` |
| `antigravity` | `/Applications/Antigravity IDE.app`、`/Applications/Antigravity.app` | install record + codesign + Team `EQHXZ8M8AV` | `install-antigravity.command` + `antigravity/*.dmg`；hash 固定为 `567d70…832` / `b09381…f58`（与现有脚本一致，测试校验） |
| `console` | `/Applications/CATHE RENTAL.app`；`~/Library/LaunchAgents/com.cathe.rentagent.console.plist`；label `com.cathe.rentagent.console` | install record + bundle id `com.cathe.rentagent.console` + 本地签名 + `launchctl print` + `pgrep` | **包内没有预编译 `CATHE RENTAL.app`，只有 Swift 源码**；需要 `swiftc`（Xcode CLT）或调用方放入预编译 App；`install-console.command` 会停旧 GUI |

受管 CLI 树是共享的：只要选中 dsh/codex/claude 中任一个且存在受管 wrapper，uninstall 会移除受管
root + **所有已确认受管的 CLI wrapper**，reinstall 时一起重装（`--select` 传给安装器的 CLI 集合会
自动补全），不会留下断掉的受管 CLI。未选中的桌面 App 不动。

**受管 App 识别（更新后）**：
`present` 若为真，必须是 `/Applications` 受管路径 + `codesign --verify --deep --strict` 通过 + 预期
Team ID + bundle 可执行文件存在 + 在 root-owned install record 中有同路径（且 bundleId/teamId 匹配）
条目，才算 `managed`。签名合法但无 record → `managedState:"unknown"`、`health:"unknown"`、
blocker `app_without_managed_install_record`，**不会删除**。`--adopt-verified-apps` 仅作为首次迁移的
显式管理员开关：把「受管路径 + 预期签名/Team」的既有 App 接纳为受管（结果里 `adopted:true`），
重装成功后写入 record。console 的残留风险：record + bundle id + ad-hoc 签名是当前可得的最强证据，
仍无法像 Developer ID 那样证明来源；不把「record 匹配」说成绝对可信。

**install record**：默认 `/Library/Application Support/RentAgent/managed-software.json`
（`--install-record` 可改），root:wheel、0600、非租客可写；读取时同样校验属主/权限与 schema。

```json
{
  "schemaVersion": 1, "kind": "rent-agent-managed-software", "updatedAt": "…", "runId": "…",
  "bundleId": "arm64-24.24.0-…", "bundlePath": "/Library/Application Support/RentAgent/…",
  "artifacts": {
    "dsh-desktop": {"path": "/Applications/DeepSeek Harness.app", "family": "dsh", "bundleId": "…", "teamId": "NAN929V4UM", "version": "…"},
    "antigravity-ide": {"…": "…"}, "console": {"…": "…"}
  },
  "clis": {"dsh": {"wrapper": "/usr/local/bin/dsh", "target": "/usr/local/lib/rent-agent-ai-tools/bin/dsh"}}
}
```

---

## 2. 信任模型与授权（审计对齐）

- **可信 bundle**：`RealSystem.enforce_trust=True` 时检查 bundle 路径的每一级祖先与 bundle 内每个
  文件/目录：非 symlink、root(uid 0) 所有、group/other 不可写（`mode & 0o022 == 0`），且不能在租客
  HOME 内/下。默认包在 `~/.rent-agent`、下载目录或任何 home 内 → **untrusted**。必须由管理员把
  整个部署包放到 root 控制的位置（如 `/Library/Application Support/RentAgent/factory/bundle`）。
  任一不满足 → `untrusted_payload`，无任何 admin/安装器命令。bundle 可信后，apply 仍会对
  `payload/SHA256SUMS` 全量校验（安装器内部也校验一次）+ Antigravity 固定 hash；另把实际执行的
  `install-ai-tools.sh` / `install-antigravity.command` / `build-app.command` / `install-console.command`
  的 SHA-256 记入 `bundle.scriptSha256`。**没有独立签名的脚本 hash 清单；root 属主 + 不可写是当前
  信任锚**（进一步应做 root 侧 manifest 签名，未实现）。
- **admin helper（非 root 模式）**：`--admin-helper PATH`，契约 `PATH <argv...>`（rc=0 表示成功）；必须
  root 所有、不可被租客写、可执行、祖先链 root 控制；`--admin-helper-sha256 <hex>` 可选固定 hash。
  我的 `rm -rf -- <仅受管路径>` 与 install record 写入都经 helper。**不再使用 `osascript` 自提权**；
  helper 契约不接收/不保存密码。**root 模式下 `--admin-helper` 可选/被忽略**（root 自身即可信 admin
  上下文），不会把 helper 用于 root 操作。
- **root executor（euid 0）**：见 §2.1。只接受 root-owned coordinator + root-owned bundle；要求目标
  `--home` 是真实非 root 租客拥有的目录、Python>=3.9；root 只直接执行 `rm -rf -- <已确认受管路径>` 与
  install record 写入，**所有安装器步骤以目标租客 uid/gid 降权运行**（`run_as`），永不 root 跑安装器、
  不执行租客可写脚本。仍存在的真机风险：降权后的现有安装器内部仍会调用自己的 `osascript` 管理员框；
  root LaunchDaemon/无 GUI 会话下这些弹框可能失败（会以失败返回、可重试，不会假成功），未在 Mac 验证。
- **不打印敏感值**：只读检测不读 `rent-agent.env`/keychain/凭据文件；子进程 env 用白名单
  （`PATH/HOME/TMPDIR/LANG/LC_ALL` + `AI_TOOLS_*`），显式不带入 `RENT_*`、`RESET_*`、`*_API_KEY`；
  安装器输出经脱敏（token/password/Bearer/URL userinfo/sk-… 等）并截断后才进入 `commands[]`；
  report/state 只含结果与脱敏尾行。`--report` 默认 0600。
- **旧 `.rent-agent` / 旧 token / UU 登录态 / 扩展基线**：不在本模块范围。`factory-reset.py` 的
  wipe 会清 `.rent-agent`、旧 plist、UU 等；credential 助手负责重输新 token；verify 阶段由主流程
  archive 旧基线并重新 record。重装本身不恢复旧任何东西。本模块只往自己的 state/report 文件写
  幂等记录（默认在 assistant 目录，不在 HOME）。

### 2.1 两种受信执行模式

| 模式 | 触发 | root 操作（rm / install record） | 安装器执行 | 信任前提 |
|---|---|---|---|---|
| 非 root 租客 + root helper | `euid != 0`，传 `--admin-helper` | 经 root-owned helper（`PATH <argv...>`） | 以当前租客用户运行现有离线安装器 | root-owned bundle + hash + 可信 helper（+sha256 pin）+ root-owned install record |
| **root-executor（降权安装器）** | `euid == 0`（root-owned coordinator 调本脚本） | root 直接执行（`admin_run` 无 helper 时直接跑 argv） | **`run_as={"uid": tenantUid, "gid": tenantGid}`**：`install-ai-tools.sh` / `install-antigravity.command` / `install-console.command` 以目标租客身份运行；`HOME`=租客 home；`TMPDIR`=`AI_TOOLS_STATE_DIR`=root 创建后 chown 给租客的 HOME 外临时目录 | root-owned coordinator（调用方）+ root-owned bundle + hash + `--home` 为真实非 root 租客目录 + root-owned install record + 签名 App |

root 模式校验（`get_root_context`）：
- `euid==0` 自动进入（无需 `--root-executor` flag）；目标 `--home` 必须 `lstat` 为真实目录（非 symlink）、
  uid != 0（`root_executor_context_invalid` blocked；不猜 `$HOME`、不 chown HOME）；
- 仍走 bundle trust + 全量 payload hash + Antigravity 固定 hash + install record/签名检查；
  不因 root 放宽任何 `untrusted_payload`/`app_without_managed_install_record`/`payload_integrity_failed`；
- `Python >= 3.9`（使用 `subprocess.run(user=, group=, extra_groups=[])` 降权）；低于 3.9 →
  `root_executor_context_invalid`；
- root 模式用于租客安装器的 scratch 目录放在 `/private/tmp`（macOS `/tmp`；root daemon 的 TMPDIR 可能
  是租客不可遍历的 root-only 路径），root 创建后 `chown` 给租客并 `chmod 700`；成功后删除、失败保留于
  `installerScratchDir`。安装器 env 的 `TMPDIR`/`AI_TOOLS_STATE_DIR` 都指向该目录，HOME=租客 home。
- root 直接执行的命令只有 `uninstall-managed-artifacts`（及 reinstall-only 时的
  `reinstall-antigravity-pre-remove`）的 `rm -rf -- <仅已确认受管路径>`；`admin_run` 在 euid 0 且无 helper
  时直接 `subprocess.run(argv)`。安装器步骤一律带 `runAs="tenant", runAsUid=<uid>`；真实执行时
  `system.run(..., run_as={"uid": uid, "gid": gid})`。FakeSystem 用 `exec-as-tenant` 事件可断言
  **不存在以 root 运行的 installer `exec` 事件**。
- root 模式下 console 若包内无预编译 `CATHE RENTAL.app` → `console_build_not_supported_in_root_mode`
  blocked（bundle 源码目录 root-owned，租客不能写 build 输出）。`--select`（主流程不含 console）不受影响。
- 根协调器 fixture 可验证：测试用 `FakeSystem(euid=0, tenant_owner=(501,20), enforce_trust=True)` 验证
  root plan（无需 helper；remove 步 `admin:"root-executor"`；installer 步 `runAs:"tenant"`/`runAsUid`）、
  root apply 命令顺序（`admin` → `exec-as-tenant` × 3）、split uninstall/reinstall、untrusted bundle /
  root-owned HOME 仍 blocked、console build root-mode blocked。**真实 Mac 降权执行/授权未验证**。

---

## 3. CLI 契约（`factory-reset.py` / GUI 直接可用）

```
python3 factory-reinstall.py inspect --home H --bundle B [其他选项]
python3 factory-reinstall.py plan    --home H --bundle B [--select …] [--run-id R] […]
python3 factory-reinstall.py apply   --home H --bundle B --stage uninstall|reinstall|verify|all \
        --run-id R [--select …] [--admin-helper PATH [--admin-helper-sha256 HEX]] \
        [--adopt-verified-apps] [--console-external] [--report PATH]
python3 factory-reinstall.py plan --apply …            # 等价 apply --stage all
python3 factory-reinstall.py uninstall|reinstall|verify …   # apply --stage X 的别名
```

- **默认只读**：无子命令 / `plan`、`inspect` 从不执行 admin/安装器、不建目录、不写 state/report
  （显式 `--report` 时只写该报告）。`apply`（或 `--apply`）才执行。
- **stdout 只有一行 JSON**（人读进度全部 stderr，`--quiet` 关闭）；`json.loads(stdout.splitlines()[-1])`。
- 退出码：`0` = ok（inspect 成功 / planned / success / noop）；`2` = blocked 或 failed（`ok:false`）；
  `3` = 用法/环境错误（仍输出 JSON，`error.code:"usage_error"`）；`130` = 中断。
- 通用选项：`--bundle`（默认脚本父目录）、`--home`（默认 `$HOME`）、`--apps-dir`（`/Applications`）、
  `--system-root`（`/usr/local/lib/rent-agent-ai-tools`）、`--system-bin`（`/usr/local/bin`）、
  `--install-record`、`--state-file`（默认 `<helper 目录>/factory-reinstall-state.json`）、
  `--report`（apply 默认 `<helper 目录>/factory-reinstall-report.json`）、`--select`（默认全部：
  `dsh,codex,claude,antigravity,console`；`--select all` 同）、`--run-id`、`--admin-helper`、
  `--admin-helper-sha256`、`--adopt-verified-apps`、`--console-external`、`--installer-timeout`（默认 1800s）。
  **`--admin-helper` 仅在非 root 模式必需；euid==0 时自动进入 root-executor 模式并忽略 helper**（见 §2.1）。
- 测试专用：`--test-fixture` + `--simulate-root DIR` + `--fixture-probe FILE`：只读仿真
  inspect/plan（`FixtureSystem` 读 `fixture-probe.json` 的 apps/versions/launchctl/processes/swiftc；
  路径映射 `DIR/Applications`、`DIR/usr/local/...`、`DIR/Users/rent`、`DIR/Library/Application Support/RentAgent/…`）；
  **`--test-fixture` 下 apply 一律 `test_fixture_apply_unsupported`**，不会执行脚本。

### 3.1 `inspect` 返回（兼容旧期望字段 + 新增）

`ok, mode:"inspect", status:"success|blocked", installed(bool: 选中组件产物齐全), healthy(bool),
managed(bool: 已存在产物全部确认受管), missing:[组件id], blockers:[{code,component,components,scope,message}],
warnings, bundle, bundleTrust, installRecord:{path,present,trusted,artifactCount,updatedAt,errors},
platform, payloadIntegrity, tools:[{id:"dsh|codex|claude",label,present,managed,managedState,version,
expectedVersion,path,wrapperPath,targetPath,health,evidence}], apps:[{id:"dsh-desktop|codex-desktop|
claude-desktop|antigravity-ide|antigravity-desktop|console",family,label,path,present,managed,
managedState,recorded,adopted,version,bundleId,teamId,expectedTeamId,health,evidence,candidates,
service(console)}], components:[{id,label,selected,present,managed,managedState,health,version,
expectedVersion,artifacts,blockers,action}], cliTree, consoleService, summary, stateFile`

`managedState ∈ managed|unmanaged|unknown|absent`；`health ∈ ok|degraded|unmanaged|unknown|missing`。
**注意**：`blockers` 在 inspect 里包含「会阻止安全重装」的检测冲突（未受管 App/CLI、root 状态未知、
不可信 bundle 等），此时 `ok:false`、退出码 2；单纯「缺失」不是 blocker。

### 3.2 `plan` 返回

在 inspect 字段基础上：`mode:"dry-run", dryRun:true, changed:false, status:"planned|noop|blocked",
ok, steps:[{id,stage:"uninstall|reinstall|verify",component,components,action:"remove|install|build|
deferred|verify",description,argv?,envSummary?,paths?,requiresAdmin,admin:"caller-helper|installer-osascript|none",
runnable}], commands(计划命令), managedApps(受管 App 路径), pending, completedFromState, noop,
adminRequired, adminTransport, adminHelper, cliPlan, desktopPlan, antigravityPlan, consolePlan,
payloadIntegrity, bundleTrust, helperTrust, installRecord, adoptVerifiedApps, stateFile`。

计划步骤（有对应产物/可重装时）：
`uninstall-managed-artifacts`（一次 admin `rm -rf --`，仅已确认受管路径）→
`reinstall-ai-cli`（`install-ai-tools.sh --offline --bundle payload --apply --reinstall --cli-only --select …`）→
`reinstall-ai-desktop`（同脚本 `--desktop-only --select …`）→（reinstall-only 且 Antigravity 已存在时为
`reinstall-antigravity-pre-remove`，因为现有安装器不替换已有合法 App）→ `reinstall-antigravity` →
（console：`reinstall-console-build`（无预编译且 `swiftc` 可用时）→ `reinstall-console`）→
`verify-managed-software`（只读）。`uninstall` 阶段对 console 只有 `deferred`（不单独删，由安装器原子替换）。

### 3.3 `apply` 返回

`mode:"apply", stage, status:"success|noop|failed|blocked", ok, exitCode, runId, resumeModel,
select, changed, bundle, bundleTrust, helperTrust, installRecord, adoptVerifiedApps, platform,
payloadIntegrity, components, tools, apps, managedApps, missing, blockers, warnings, failures:[{code,
component,components,stage,stepId,message,rc?,exception?}], commands:[{stage,stepId,argv,rc,ok,
durationMs,stdoutTail?,stderrTail?}], removed:[路径], installed:[本次结束后 verify 健康且受管组件id],
newlyReinstalled:[…], adminRequired, adminTransport, adminHelper, stages:[{name,status,startedAt,
endedAt,commandCount,commands:[stepId],blockers,failures}], verify:{ok,healthyComponents,
unhealthyComponents,components:[…]}, installerScratchDir, stateFile, reportPath`。

- `removed` = 成功执行的 remove 步骤实际删除的路径（即使随后 reinstall 重建同路径也会列出）。
- `installed` = verify 后健康且受管的选中组件（不代表本次一定重装过；本次重装的见 `newlyReinstalled`）。
- 失败/blocker 均不吞：步骤异常写 `command_exception`（含异常类型/脱敏消息）并停止后续步骤；
  顶层未捕获异常仍输出 `error.code:"internal_error"` JSON（退出 2）。
- 命令输出脱敏后只保留 tail；`scriptSha256` 在 `bundle` 里可追溯。

### 3.4 阶段语义

- `apply --stage uninstall`：只移除**已确认受管**且**对应离线重装可行**的产物；缺包/缺 helper/未受管
  冲突的组件不删、报 blocker。成功返回 `status:"success"`（即使 `verify.ok:false`，因为它预期是
  missing）；无操作可做时 `status:"noop"`。成功后从 record 移除已卸载条目，并清掉该 `runId` 的
  完成记录。
- `apply --stage reinstall`：按当前产物/record 重新安装；可单独跑（不要求先前跑过 uninstall）。
  DSH/Codex/Claude 的 App/CLI 由现有安装器 `--reinstall` 原子替换；Antigravity 先移除已受管 app
  再调安装器；console 需 `--console-external` 且预编译 app 或 `swiftc` 可用，并且
  `~/.rent-agent/rent-agent.sh` + `rent-agent.env` 存在（**若 wipe 已删 `.rent-agent`，console 安装会
  `console_agent_config_missing` blocked**；GUI 自替换也要求此 flag）。
- `apply --stage verify`：只读复检，不改 state；`ok` 取 `verify.ok`；不健康时 `failures` 标
  `verification_failed`；返回 blockers 只含检测冲突/全局，不含“console 需要 external”这类计划期 blocker。
- `apply --stage all`（默认）：按 `uninstall → reinstall → verify` 顺序执行；任何一步失败即停，
  仍做一次只读复检并在结果中呈现；有 blocker 的组件不触碰，其它组件可继续（`status:"blocked"`、
  `ok:false`，`installed` 里能看到已完成项；`partial` 可用 `newlyReinstalled` 判断）。
- **幂等/重试**：`--run-id` 表示一次“从零”尝试。state 记录 `<runId, bundleId, completed[]>`：
  - 同一 run 重复 apply：上次 verify 健康且受管的组件跳过（不删、不重装、不弹 admin）；全部完成则
    `status:"noop", ok:true, commands:[]`。若上次仅部分完成（如 console 一直 blocked），重试只处理
    未完成/不健康组件，不会重复动已成功组件（`state.completed` 明确排除有 blocker 的组件）。
  - 新 run-id 或未给 run-id：视为新的 from-zero，重新完整重装（旧的 `runId` 状态不匹配即忽略）。
  - uninstall 会清掉该 runId 的完成记录，因此 `uninstall → reinstall` 用同一 runId 可顺序执行。
  - 找不到/损坏/不匹配 bundleId 的 state 仅 warning + 当作空（重做重装，不会恢复任何旧数据/基线）。
  - 幂等只保证“不重复动已完成的受管软件”，**不会**回滚/覆盖用户重配置的新凭据、扩展基线或 HOME；
    重装过程也从不读写它们。

### 3.5 `factory-reset.py` 对接

现状（只读核对 `factory-reset.py::helper_call`）：它已经按
`python3 factory-reinstall.py <inspect|plan|apply> --home H --bundle B --select dsh,codex,claude,antigravity`
调用，apply 追加 `--stage uninstall|reinstall --run-id R`。字段 `ok/status/steps/commands/blockers/
failures/removed/installed/missing/managedApps` 均兼容；`blocker_texts()` 能处理带 `code` 的对象。

**与 root coordinator/daemon 的对接（按当前 `helper_call` 支持 `--reinstall-admin-helper` → `--admin-helper`）**：
1. **root-executor 路径（推荐，已实现）**：root-owned daemon 直接以 root 调用本脚本（`euid==0`）即可，
   **不需要** `--reinstall-admin-helper`；若传了会被忽略。要求：root-owned assistant/helper 脚本、root-owned
   bundle（不在 HOME）、目标 `--home` 是真实非 root 租客目录、root-owned install record（首次迁移用
   `--adopt-verified-apps`）、Python>=3.9。root 做 admin rm/record，安装器降权到租客 uid/gid 运行。
   `--state-file`/`--report` 默认落在 assistant 目录；root 可写。fixture 继续用 stub；实机验收前保留
   `trusted-root-executor-and-authenticated-ipc-not-installed` 等 audit blocker。
2. **非 root 租客 + root helper 路径（也保留）**：非 root 进程执行时需传 `--admin-helper <root-owned helper>`
   （`plan` 与 `apply` 都要；可加 `--admin-helper-sha256`）；否则 `trusted_admin_helper_required`。
   root 模式不需要此 helper，`reinstall-admin-helper-not-configured` 不应在 root 模式下作为 blocker。
3. **仍需真机确认**：降权后的现有安装器内部仍调用自己的 `osascript ... with administrator privileges`；
   若 root daemon 运行在无 GUI 会话的 LaunchDaemon 上下文，租客子进程的 osascript 可能失败 → 安装器
   返回非 0 → 我返回 failed/可重试（不会假成功）。daemon 可考虑在租客 GUI 会话中启动重装（如
   `launchctl asuser <uid>`）或后续由受信 helper 直接执行 privileged 拷贝；**我没有替换安装器内部的
   osascript 授权**，该点未在 Mac 验证。
4. `--state-file` / `--report` 默认在 helper/assistant 目录；root 可写；非 root 模式若该目录 root-owned
   不可写，会只 warning（幂等/报告不落盘），请显式指到可写且受保护的位置。
5. fixture 测试继续用 `stub_reinstall.py`：`--test-fixture` 下我拒绝 apply（无真实安装器可执行）。
6. 首次迁移若机器上已有受管 App 但尚无 install record：默认 `app_without_managed_install_record`
   blocked（不删）；管理员确认后可加 `--adopt-verified-apps` 执行一次，成功后 record 建立。

---

## 4. Blockers / failures 代码速查

`unsupported_platform`、`unsupported_arch`、`bundle_invalid`、`untrusted_payload`、
`trusted_admin_helper_required`、`admin_helper_untrusted`、`admin_helper_missing`、
`payload_integrity_failed`、`offline_payload_missing`、`unmanaged_app_at_managed_path`、
`app_without_managed_install_record`、`unmanaged_console_app`、`console_without_managed_install_record`、
`console_management_unknown`、`install_record_untrusted`、`unmanaged_cli_wrapper`、
`cli_root_dependency_unverified`、`managed_cli_root_state_unknown`、
`console_self_replacement_requires_external_orchestrator`、`console_build_toolchain_missing`、
`console_build_dir_not_writable`、`console_prebuilt_invalid`、`console_agent_config_missing`、
`console_build_not_supported_in_root_mode`、`unsafe_remove_path`、`root_executor_context_invalid`。

failures：`admin_authorization_failed`、`admin_command_failed`、`ai_tools_install_failed`、
`installer_locked`(rc75)、`installer_environment_error`(rc3)、`antigravity_install_failed`、
`console_build_failed`、`console_install_failed`、`install_record_write_failed`、
`installer_scratch_dir_failed`、`command_exception`、`verification_failed`、`command_failed`。

---

## 5. 与主流程的顺序（建议，已核对 factory-reset 现状）

1. 检测（fresh，不信任任何旧日志；本模块 inspect 总是重新探测）→ 2. wipe HOME（含旧 `.rent-agent`、
   旧 plist、旧 token、UU 登录态、扩展基线；由 factory-reset/credential 负责）→ 3. `apply --stage
   uninstall` → 4. `apply --stage reinstall --run-id R` → 5. `apply --stage verify`（或 `inspect`）→
   6. 主流程 archive 旧基线 + 重新 record 基线 → 7. 重新输入新 token/登录 → 8. 新检测记录/验收。
   - 本模块在 wipe 之后运行仍可工作：它不依赖旧 `.rent-agent`；installer state 在 HOME 外临时目录；
     console 重装除外（需要 `.rent-agent/rent-agent.sh|env`，wipe 后默认 blocked，属预期——它本来也
     不能从运行中的自己内部重装）。
   - 不恢复旧基线；不在重装中写任何扩展目录（`~/.codex` 等由安装器自己初始化）。
   - 若把 `.rent-agent` 的 state 一起清掉：重试会重新做重装（不会恢复旧凭据/旧基线），可接受；
     要保留幂等请把 `--state-file` 指到受保护的 assistant/state 目录。

---

## 6. 测试证据（Windows，隔离）

命令（后台运行）：`python factory-reinstall.test.py -v`（使用 bundled Python 3；标准库 `unittest`）。
最近结果：**34 tests, OK**（15.5–24.2s，含 root-executor 5 项），`py_compile` 通过。Windows 真实子进程 `inspect --bundle <真实包> --home <tmp>`
输出单行 JSON、退出 2，blockers=`unsupported_platform,unsupported_arch,untrusted_payload`（未在 Mac 上跑过真实路径/授权）。
覆盖：

- inspect 空机只读/全受管；dry-run plan 不改任何文件、不执行命令、不建目录；apply 全流程**命令顺序**
  （admin rm → `install-ai-tools.sh --cli-only` → `--desktop-only` → `install-antigravity.command`）与
  `removed`/`installed`/verify/state/report；同 run-id 幂等 noop、新 run-id 真重装、哨兵配置/基线文件
  字节不变；`uninstall → reinstall → verify` 分阶段。
- 未受管 App 不删（EVILTEAM 签名）、未受管 CLI 引用受管 root 时阻止共享 CLI 树重建、无 install record
  的官方签名 App 先 unknown/blocked（不删），显式 adopt 后才重装并写 record；uninstall 清对应 record。
- 缺 DMG/缺 payload → plan 不对应卸载、apply 全量 hash 失败且零命令；篡改 payload 在 apply 前被拦；
  admin 授权失败（rc -128）→ `admin_authorization_failed` 且可重试；安装器失败（Antigravity）→ 部分
  完成落 state，同 run-id 重试只补 Antigravity；命令抛异常被记录为 `command_exception`（不吞、不再
  执行后续）；顶层内部异常仍输出 JSON。
- console：默认/未 external blocked 且不删旧健康 console；预编译 app 或（`swiftc` + build-app）路径；
  console 缺 toolchain/缺 agent 配置 blocked。
- trust：无 `--admin-helper`、bundle 不可信、helper 不可信 → 分别 `trusted_admin_helper_required` /
  `untrusted_payload` / `admin_helper_untrusted`，零命令；可信 bundle+helper 时 admin 走 helper；
  install record 不可信 → blocked。
- **root-executor**（FakeSystem `euid=0, tenant_owner=(501,20), enforce_trust=True`）：plan 无需 helper，
  remove 步 `admin:"root-executor"`、installer 步 `runAs:"tenant"`/`runAsUid:501`；apply 命令顺序
  `admin`（root rm）→ `exec-as-tenant` × 3（无任何 root `exec` 安装器事件），events 里每个 installer 的
  `run_as={uid:501,gid:20}`、`HOME`=租客 home、`TMPDIR`=HOME 外 scratch（成功后删除）、env 无 `RENT_*`；
  split `uninstall`（仅 root admin）→ `reinstall`（3 个 tenant exec）→ verify ok；root 模式下
  untrusted bundle → `untrusted_payload` 零命令、root-owned HOME → `root_executor_context_invalid` 零命令；
  console 无预编译 → `console_build_not_supported_in_root_mode` 且不生成 build 步。
- 秘密：环境注入 `RENT_DEVICE_TOKEN`/`RESET_TARGET_PASSWORD`/`CLAUDE_API_KEY`，安装器输出打印它们；
  stdout/stderr/report 均无明文、出现 `REDACTED`；安装器 env 白名单不含 `RENT_*`；admin env 为 None；
  installer scratch 在 HOME 外且成功后删除。
- CLI：`--help`/`--version`；坏 `--select`/`--simulate-root` 无 `--test-fixture`/`inspect --apply` → JSON
  退出 3；Windows 真实子进程 inspect 真实 bundle → `unsupported_platform` blocked 且不建目录；
  `--test-fixture --simulate-root` 的 inspect/plan（读 fixture-probe、记录/受管 App 识别）。
- 对真实部署包只读一致性：Team ID、Antigravity 固定 hash 与现有脚本一致；真实 manifest 解析
  0.3.0-rc.2 / 0.177.4 / 2.1.347 / 24.24.0；bundle 无缺失文件；quick hash 通过；包内确无预编译
  console App（测试据此期望 console 默认 blocked）。真实 payload 全量 SHA256 已另行用 PowerShell
  核对全部 OK（2.4GB；未在单测里重复跑全量）。

**未覆盖/未验证**：真实 Mac 上 `osascript` 授权弹窗（安装器内部）、`codesign`/Team ID 实测、`hdiutil`
挂载、`swiftc` 编译 console、`launchctl bootstrap/pgrep`、真实 npm 离线安装、真实 install record 的
root 写入与 `/usr/bin/install` 调用、root helper 的实际实现、TCC/权限、安装耗时/超时/中断后的真实
恢复。**没有在 Mac 真机执行过任何卸载/重装**，不能当作已上线。

---

## 7. 已知限制 / 未实现（如实上报）

1. **生产前置信干**：root-owned bootstrap/daemon/Unix socket、可信 assistant/bundle 安装仍是主流程侧
   正在落地的部分（本模块已支持被 root 协调器调用：root-executor 降权安装器；非 root + root helper
   路径也保留）。**Mac 真机未验证**：降权 `subprocess.run(user=, group=, extra_groups=[])` 实际行为、
   降权安装器内部 osascript 弹框在 root LaunchDaemon/无 GUI 会话下是否可用、tenant 图形会话/launchctl
   交互。若 daemon 在无 GUI 会话下无法让安装器弹框，需在租客 GUI 会话中启动重装或改由受信 helper 直接
   执行 privileged 拷贝（未实现）。fixture 不会也不能替代这些真机验收。
2. bundle 信任 = root 属主/不可写 + 现有 `payload/SHA256SUMS` + Antigravity 固定 hash；**没有独立
   签名的整体 manifest**；脚本自身 hash 只记录不对外固定（root 属主是信任锚）。
3. 现有安装器内部仍走 `osascript with administrator privileges`（每次操作弹框），不是单一 helper
   授权；这是包的既有实现，未改安装器（只读复用）。非 root 模式下 `--admin-helper` 只覆盖我自己的 rm
   与 record 写；root-executor 模式下 rm/record 由 root 直接执行，安装器降权到租客后仍会弹它自己的
   osascript（见上）。**没有把安装器 privileged 拷贝改成 root 原生实现**。
4. console：包内无预编译 App；`--console-external` 只是调用方声明「我在 GUI 外/已 detach」；GUI
   内部自调用不能安全替换自身。`install-console.command` 依赖 `.rent-agent/rent-agent.sh|env` 与图形
   会话；`swiftc` 是否可用、编译是否成功未真机验证。
5. `--adopt-verified-apps` 的迁移路径带残余风险（受管路径 + 官方签名 + 管理员显式确认）；仅用于
   已有受管安装但记录缺失的机器，默认关闭。
6. `removed` 依据成功的 `rm` 步骤（rc=0）记录；若系统在 rm 后复生文件，由后续 verify 反映；不保证
   不可恢复（APFS 快照/备份不在范围）。
7. 超时：install-ai-tools.sh 单次默认 1800s（`--installer-timeout` 可调）；超时返回 rc 124 并记为
   `ai_tools_install_failed`/`command_failed`，杀的是子进程而非整棵新会话树；中断后 `installerScratchDir`
   保留用于排查；重试按 state/record 恢复。真实 kill/timeout 行为未在 Mac 验证。
8. 安装器失败时若 rc 非 0 只给尾部脱敏输出；完整诊断在 installer 的 scratch 目录（失败时保留于
   `installerScratchDir`，含 `ai-tools-last-failure.log` 等；不自动上传，不含本模块读取的凭据）。
9. 幂等 state 不含凭据；放在 assistant 目录或 `--state-file` 指定处；若被 wipe/删除，重试会重装但
   不会恢复旧数据/旧基线。
10. 受管 CLI 共享树：选中任一 AI CLI 会把所有已受管 CLI 一起重装；这是由安装器/树结构决定的，已在
    `cliPlan.installFamilies` 返回。
