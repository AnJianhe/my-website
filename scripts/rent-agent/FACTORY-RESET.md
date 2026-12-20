# From zero（从零开始）编排、检测日志与重新配置契约

更新：2026-12-20。**这是原型 + 审计后 fail-closed 设计，不是已上线/已真机验收功能。** 真实 Mac 上生产模式当前会被明确 blockers 挡住（见 §2），不会假装成功；隔离 fixture 主流程和检测日志已测试。

相关文件（均在 `rent-agent/`）：

- `factory-reset.py`：from-zero 主流程（`plan/apply/resume/finalize/status`）；独立于旧 `reset-macos.sh` 与普通 `tenant-cleanup.py`。
- `provision-detect.py`：正式检测 / provision 记录（`detection/provision.json`）。
- `factory-reset-policy.json`：from-zero 保留集（bootstrap / 离线包 / state / 基线根）+ 必须复核的 Safari/DSH 敏感路径。
- `factory-reinstall.py`（factory-reinstall-dev 负责）：受管软件检测/卸载/重装/验证；主流程通过 CLI 调用，不自己实现。
- `factory-credentials.py`（credential-wizard-dev 负责）：安全新凭据输入、写 env、触发一次上报、写无秘密状态；主流程只在 `finalize` 校验状态。
- `extension-baseline.py`、`extension-layouts.catalog.json`：重装后重新记录扩展基线；目录表仍全部 `docs-only`/`unverified`，生产需 Mac 实机验证。
- 测试：`.tmp/factory-reset-tests/`（`run_tests.py`、`stub_reinstall.py`、`test_credentials_integration.py`）。

## 1. 审计后确定的 from-zero 语义（与普通清理严格分离）

- **独立模式**：from-zero 不调用旧 `reset-macos.sh`，也不调用 `tenant-cleanup.py`；不改变 `cleanup_user_data` 的旧语义。普通清理是否上线另行决定。
- **每次都是完整 from-zero**：`fullReprovision` 恒为 `true`（`whyFull` 仍给出检测日志是否有效/缺失/损坏/过期）。**不 restore/复用旧 baseline**；旧 baseline 归档弃用，清理/重装完成后重新 `record` 新基线。用户“缺检测日志→全部重跑”满足，且有效日志/AI 工具已安装时仍真实清 Safari/DSH/工具配置并卸载重装，不会只退登录态。
- **清理范围（HOME 内）**：除保留集外，当前租户 HOME 内容全删，包括：
  - 整个 `.dsh`（实际默认；`DSH_HOME` 覆盖需 Mac 核实）、`.codex`、`.claude`、`.claude.json`、`.gemini`、`.agents`；不再保护 `.codex/config.toml`、`.claude/settings.json`、`.dsh/AGENTS.md`、`.claude.json`、shell rc、UU 配置。
  - `Library` 下除受保护 LaunchAgent plist 以外的全部直接子项：`Cookies`、`Containers`（含 `com.apple.Safari` 默认/命名 profile Cookie 容器）、`Safari`、`WebKit`、`Caches`、`Logs`、`HTTPStorages`、`Saved Application State`、`Preferences`、`Application Support`（含 UURemote/各桌面工具数据）、`Group Containers` 等；`Library/Keychains` 保留目录本身但删除其中全部条目。
  - 普通文件/隐藏目录：`Documents/Downloads/Desktop/Movies/Music/Pictures/Applications`、`.ssh`、`.aws`、`.config`、`.local`、`.cache`、`.Trash`、`Projects`、shell history、`~/Applications` 等。
  - `.rent-agent` 内只保留明确 bootstrap 文件（`rent-agent.sh`、`reset-macos.sh`、`install-ai-tools.sh`、`extension-baseline.py`、catalog、`provision-detect.py`、`factory-reset.py`、`factory-reinstall.py`、`factory-credentials.py`、`factory-reset-policy.json`、`FACTORY-RESET.md`、`factory-reinstall-state.json`/`factory-reinstall-report.json`、`tools/jq-macos-{arm64,amd64}`）；`rent-agent.env`（旧设备 token）、`rent-agent.log`、`ai-tools-cache` 等不在保留集 → 删除。
  - 旧租客 LaunchAgent：仅保留 `com.cathe.rentagent.plist` / `.console.plist` / `.tools.plist` 三个从零助手引导；其他租客 LaunchAgent 删除。
- **无自愈放行 / 无 `--allow-blocked`**：不存在 `recreated` 放行；Safari 容器/Cookie 任何残留、DSH 旧用户路径残留、Keychain 条目残留都使 `passed:false`。`Library/Keychains` 只有在“目录存在且为空”时才通过。Cookie 删除后全量扫描 HOME 内 `Cookies.binarycookies`，任何命中都失败；不依赖单一猜测路径。
- **不跟随链接**：`tenant-cleanup.py` 的 POSIX fd+`O_NOFOLLOW` / Windows 回退删除函数被复用；链接只删链接本身；待删路径父级被链接替换时失败、不越界。Windows 回退额外识别 junction/reparse point。
- **保留集是明确清单**：`.rent-agent` 中未列入 bootstrap 的项删除（不是“保守保护”）；`fresh official` 扩展只在重装后由安装器生成并成为新基线。真实扩展目录需 Mac 验证，见 `EXTENSION-BASELINE.md`。
- **旧 token 视为已泄露**：旧 `rent-agent.env`/备份/日志/缓存随 wipe 删除；from-zero 不读取、不迁移、不预填旧 token。新设备 token/UU 验证码必须重新输入或后台重签。**旧 token 在服务端是否已 401 不由本脚本验证**，需后台轮换/独立受控测试。

## 2. 生产信任与审计 blockers（当前不能真机执行的原因）

审计（`.tmp/factory-reset-audit.md`）指出：租客可写的 home 脚本不能自提权为 root；检测日志/policy/manifest 必须 root-owned；必须先停应用/浏览器、确认 FDA、按支持方式清 Keychain，并优先整账户重建。当前原型据此：

1. **生产必须由 root 可信执行器运行**（`euid==0`）；租客 GUI 直接调用会得到错误/blockers，不会执行。脚本不能从租客可写目录自提权；`resume`/`finalize` 也拒绝生产非 root 调用。`--test-fixture` 仅隔离测试例外。
2. **root-owned 校验**（生产）：assistant 脚本目录、`factory-reset.py`/`provision-detect.py`/`extension-baseline.py`、`factory-reset-policy.json`、`layout`、`reinstall-helper`、`credentials-helper`、可信离线包及关键条目均须 root 拥有、组/其他不可写；baseline store root-owned；state/audit dir 须 root `0700`（默认 `/Library/Application Support/RentAgent/factory-state`），位于 HOME 之外。当前部署包没有安装这些到 `/Library/...`，所以生产无法通过。
3. **显式 blocker（生产恒存在，直到实机实现/验证）**：
   - `trusted-root-executor-and-authenticated-ipc-not-installed`
   - `process-quiescence-stop-apps-browsers-tenants-not-implemented`
   - `full-disk-access-and-tcc-not-verified`
   - `keychain-service-logout-not-implemented`
   - `shared-temp-trash-and-external-volume-cleanup-not-implemented`
   - `in-place-home-wipe-not-equivalent-to-account-rebuild`
   - `credential-finalize-root-trust-not-implemented`
   - 以及 layout 未全部 `mac-verified`、bundle 不可信/不完整、helper 缺失等动态 blocker。
   这些使生产 `plan.canApply=false`，`apply` 拒绝且不删除任何东西。**不要用 GUI 的 osascript 绕过**；需要后续安装 root helper/LaunchDaemon（root-owned、签名/FDA 明确）+ 认证 IPC，并由管理员先确认停进程/备选远程通道/账户重建方案。
4. **本机测试只能证明隔离逻辑**：`--test-fixture` 使用临时 HOME + `--system-prefix` 沙盒；不触碰真实 Mac/真实用户数据。生产 trust 分支无法在 Windows 验证，明确列为未验证。

**拟议生产布局（尚未安装）**：

- root-owned assistant：`/Library/Application Support/RentAgent/assistant/`（含 `factory-reset.py` 及 sibling helpers/policy/layout）。
- root-only state/audit：`/Library/Application Support/RentAgent/factory-state/`（`0700 root:wheel`；`detection/provision.json`、`audit/factory-reset.jsonl`、`runs/<runId>/run.json`、`plans/<planId>.json`）。
- root-owned baseline store：`/Library/Application Support/RentAgent/factory-baseline/`（`0755`；manifest `0644`、backup 目录 `0755`/文件 `0644`，租客侧只读供后续 reconcile；from-zero 不复用旧 baseline）。
- root-owned 可信离线包：`/Library/Application Support/RentAgent/offline-bundle/`（与 `payload/manifest.env` 版本一致；由安装器/管理员放置，不要用租客 Downloads 内副本）。
- 运行中的 GUI `/Applications/CATHE RENTAL.app` 及 root helper 留在清理区之外；旧 `~/.rent-agent` 仅按 §1 bootstrap 清单保留最小脚本，生产最终架构应把它整体移出 HOME（审计建议），当前原型只是过渡。

## 3. CLI / GUI 调用契约

所有命令 stdout **最后一行是单行 JSON**，不输出 token/password/文件内容；人类可读计划可放前面。审计追加到 `<stateDir>/audit/factory-reset.jsonl`（0600）；检测记录在 `<stateDir>/detection/provision.json`（0600）。

### `plan`

```sh
python3 factory-reset.py plan --home <TARGET_HOME> --bundle <TRUSTED_BUNDLE> \
  [--layout <root-owned layout>] [--baseline-store <root-owned store>] \
  [--assistant-dir <root-owned assistant>] [--state-dir <root-owned state>] \
  [--policy <root-owned factory-reset-policy.json>] \
  [--reinstall-helper <root-owned factory-reinstall.py>] \
  [--credentials-helper <root-owned factory-credentials.py>] \
  [--credential-status <status file>] [--account rent] [--reinstall-admin-helper <root-owned helper>]
```

- 只读探测（写 state 下检测/计划/审计，不改 HOME/应用）；生产需 root + root-owned 文件；`--test-fixture --system-prefix <temp> --fixture-probe <json>` 仅测试。
- 返回：`{ok, command:"plan", dryRun:true, planId, canApply, blockers:[string], fullReprovision:true, whyFull:[...], provision:{previousValidation:{valid,reasons},freshResult,recordHash,...}, stages:{detection,wipe,uninstall,reinstall,verify,configure,report}, deleteTargets:[{path,kind,reason}], protected:[{path,kind,reason}], sensitiveChecks, baseline:{store,valid,manifestSha256,drift,roots,rootPaths}, protectedBaselineRoots:[], managedPlan:{ok,status,steps,commands,blockers,...}, detection, context}`。
- `canApply=false` 时 `apply` 只返回拒绝 JSON（exit 1），不做任何删除/重装。

### `apply`

```sh
python3 factory-reset.py apply --plan-id <planId> --confirm-from-zero <same context args>
```

- `--confirm-from-zero` 只能由 GUI 在原生二次确认后传入（非秘密；不传则 exit 2，不执行）。`planId` 对应最后一次 plan；apply 会重算当前状态/清理目标并校验 plan 完整性，**过期计划直接拒绝且不删任何东西**（如 plan 后新增顶层项）。
- 阶段固定顺序：`detection → wipe → uninstall → reinstall → verify → configure → report`；每阶段 `{status,errorCode,startedAt,finishedAt,counts,blockers}`，状态值 `pending/running/succeeded/failed/blocked/skipped/awaiting-secure-input`。
- 自动阶段成功且等待凭据时：exit **0**，`ok:true`，`passed:false`，`awaitingConfiguration:true`，`status:"awaiting-configuration"`，`runId`，`credentialStatusFile`；`configure` 为 `awaiting-secure-input / AWAITING_SECURE_INPUT`。**这不是完成**。
- 失败时 exit 1，`passed:false/ok:false/status:"failed"`，`failures/blockers` 说明；后续阶段 `blocked`，不会自动当成功。参数/上下文错误 exit 2。
- 无 `--allow-blocked` / 无 `--skip-*`。

### `finalize`

```sh
python3 factory-reset.py finalize --state-dir <stateDir> --run-id <runId> \
  [--credential-status <stateDir>/credentials-status.json]
```

- 生产 root-only（`--test-fixture` 仅测试）。只校验 `factory-credentials.py --report-check --discard-old --run-id <runId> --status-file ...` 写的无秘密状态：`schemaVersion==1 && ok && configured && verified && tokenAccepted`、`runId` 匹配、`timestamp >= configure.startedAt-2s`；并检查 `~/.rent-agent/rent-agent.env` 为普通文件、POSIX 权限无 group/other 位。不读取/不打印 token。
- 成功才把 configure 标 `succeeded`、`passed:true`、`status:"passed"`、exit 0；否则 configure failed/`CONFIGURE_NOT_VERIFIED`，run failed，exit 1。旧 run 的状态（runId 不匹配）、缺失状态、旧时间都会被拒。
- **生产缺口**：状态文件目前来自凭据 helper（GUI 以租客身份运行）的写入路径；root-only state 下租客 helper 写不了。生产最终应由 root helper/IPC 整合凭据输入与状态校验；当前列 blocker `credential-finalize-root-trust-not-implemented`，fixture 用 `<home>/.rent-agent/factory/credentials-status.json`。

### `resume` / `status`

```sh
python3 factory-reset.py resume --run-id <runId> --state-dir <stateDir> --confirm-from-zero [--test-fixture]
python3 factory-reset.py status --state-dir <stateDir> [--run-id <runId>]
```

- `resume` 使用持久化 `runs/<runId>/run.json` 的 plan/wipe/roots；跳过已 `succeeded`/`skipped` 阶段，只重试失败/阻塞阶段；wipe 幂等（已完成项不存在即跳过），不会重复 uninstall；`resume` 生产同样要求 root。如果 configure 已成功只需 `finalize`。
- 中断/失败后：run 状态保留 failed + 阶段 blockers；不会自动重跑；`resume` 是显式动作。单实例锁 `<stateDir>/run.lock`（stale dead pid 自动清理；同机活跃则拒绝）。
- `status` 只读返回最新/指定 run 与检测摘要。

### GUI 顺序（已与 mac-console-dev 对齐的契约）

1. GUI 启动运行在租客账户；当前**没有** root helper/IPC，因此生产 from-zero 不能由 GUI 直接执行。GUI 必须展示“需要管理员安装 root-owned assistant/executor，当前未安装”的真实阻塞，不调用旧 reset、不假称完成。`plan` 也要求可信 root 上下文。
2. 未来 root helper 可用后：GUI 通过认证 IPC 请求 `plan` → 展示 delete/protected/blockers → 原生二次确认 → 请求 `apply --plan-id ... --confirm-from-zero`（root 端执行）→ 返回 `runId/awaitingConfiguration/credentialStatusFile`。
3. GUI 收集 deviceId + deviceToken（只走 stdin，绝不 argv/env/日志）→ 调用 credential helper（生产由 root helper 协调）：`factory-credentials.py --from-stdin --report-check --discard-old --run-id <runId> --status-file <...>`；输入 JSON `{"schemaVersion":1,"deviceId":"...","deviceToken":"<64 hex>","runId":"<runId>"}`；apiBase 固定 `https://mycathe.cn`；不收 password/其他凭据。
4. 调 `finalize`（root 端）→ 仅 `passed:true` 显示“从零完成”；awaiting/failed/blocked 明确显示未完成；错误显示 code/paths 类别，不显示 token。
5. 失败可按 `resume` 重试；不重复删已完成项；所有步骤无秘密审计。

## 4. 检测 / provision 记录

`provision-detect.py` 每次 plan/apply/verify 写 `<stateDir>/detection/provision.json`（0600，state 0700）。字段：

- `kind:"rent-agent-provision-record"`, `schemaVersion:1`, `detectorVersion:"provision-detect-1"`, `recordId` 不需要、`createdAt/expiresAt/ttlHours`（默认 168h）、`recordHash`（除自身外 canonical JSON 的 SHA-256）。
- `home`, `host`, `platform:{system,release,machine,macosVersion}`。
- `layout:{path,sha256,ready,missingTools,baselineRoots}`（来自 catalog/`probe`；全部 mac-verified 才 ready）。
- `bundle:{path,fingerprint,manifest,filesChecked,missing}`（manifest/SHA256SUMS/脚本哈希 + 文件大小指纹）。
- `tools:{helperOk,allPresent,installed,managed,items,apps,missing,blockers}`（来自 `factory-reinstall.py inspect`：CLI/桌面版本、受管状态、路径）。
- `extensions`：`extension-baseline.py probe` 只读结果（计数/topLevel，不含文件内容）。
- `baseline:{store,manifest,backup,valid,manifestSha256,drift,errors}`。
- `sensitive`：Safari/DSH/Library 候选路径存在性与计数（不读内容）。
- `missing`, `blockers`, `result:"passed"|"failed"`, `secretsIncluded:false`。不包含 token/password/Cookie/文件内容。

**可信性判定**：下一次检测前读取旧记录并校验：
缺文件 → `missing`；JSON/schema/kind/detectorVersion 错误；`recordHash` 不符；`result!=passed` 或 missing/blockers 非空；`createdAt/expiresAt` 无效/过期/未来时间；`home`、`platform`、`layout.sha256`、`layout.baselineRoots`、`bundle.fingerprint`、baseline manifest 哈希/有效性任一变化 → `valid:false`，`fullReprovision:true`，原因写入 `provision.previousValidation.reasons`。即使旧记录有效，from-zero 仍强制完整重装（见 §1）。哈希只保证损坏检测；防恶意伪造需 root-owned 0700/0600 状态 + root 执行，当前生产状态/执行均未安装 → blocked。

`provision-detect.py` 生产 CLI 同样要求 Darwin + root + root-owned state/layout/bundle/helper；`--test-fixture` 例外。

## 5. 重装与凭据依赖模块（非本代理实现）

- **factory-reinstall.py**（factory-reinstall-dev）：主流程调用 `inspect/plan/apply --stage uninstall|reinstall|verify --run-id ... --select dsh,codex,claude,antigravity`。它要求受管 app 的 root-owned install record + 签名（首次迁移需 `--adopt-verified-apps` 或既有可信记录）、root-owned 可信离线包、`--admin-helper`（root-owned 非租客可写 helper，可 pin hash `--admin-helper-sha256`）；`plan` 在 enforce 模式下缺少 helper 也会 blocked（有意 fail-closed）；console 默认 blocker/不替换正在运行的 GUI；仅从 `install-ai-tools.sh --offline`、`install-antigravity.command`、`install-console.command` 重装。主流程 adapter 已支持传 `--reinstall-admin-helper`（转成 `--admin-helper`）、`--select` 排除 console、`--run-id`、fixture `--simulate-root/--fixture-probe`；但**只用契约 stub 验证了主流程**。
  - **关键架构冲突（未解决，已列生产 blocker）**：本主流程按审计要求由 root 可信执行器运行；而 `factory-reinstall.py` 当前 `apply` **拒绝 root 执行**（`root_executor_reinstall_not_supported`，因为现有安装器拒绝 root），它期望“非 root 租客进程 + root-owned `--admin-helper` + root-owned bundle”。两个信任模型尚未合并：需要 root helper 内部安全降权到租客执行安装，或由受认证的非 root 执行者调用 root-owned helper；在实现并 Mac 验收前生产 blocked，不能把两者拼起来假称可用。另其默认 state/report 写到 helper/assistant 目录（root-owned 时非 root 写不了，只 warning；可靠幂等需 `--state-file`/`--report` 到可写受保护路径），也需在 root helper 设计中明确。
  - 采样时（21:0x）该模块自测一度出现 10 failures / 11 errors；开发方更新 trust/install-record 改造后，本代理在本机重新运行 `factory-reinstall.test.py`：**29 tests OK（14.1s）**。该自测是模块级 fixture，不等于主流程已与真实重装器端到端集成/真机验证；**本流程的 7/7 仍只用契约 stub，真实重装器未接入 apply 验收**。
- **factory-credentials.py**（credential-wizard-dev）：已做真实隔离接口测试：`--from-stdin --report-check --discard-old --run-id ... --env-file <tmp>/rent-agent.env --script <tmp>/rent-agent.sh --status-file ...`，使用 fake report script exit 0，返回 `ok:true/configured:true/verified:true/tokenAccepted:true`、runId 匹配、status 字段与 finalize 契约一致，token 不出现在 stdout/stderr/status/argv；其自测 42 项（36 pass + 6 POSIX-only skip）通过。真实报告请求仍需 `rent-agent.sh` + 网络验证；旧 token 401 需后台轮换。
- **已知未修复遗留**：`rent-agent.sh` 现有 5 处 `curl -H "Authorization: Bearer ${RENT_DEVICE_TOKEN}"` 仍把 token 放 argv，`上报结果` 会写响应到日志；审计已列；credential-wizard-dev 负责范围不含旧脚本，本代理不越权改（且旧测试断言 token 在 curl args）。需要 lead 指派修复（stdin/`--config` + 日志只记固定事件）后才能说“新凭据验证链路无 argv 泄漏”。from-zero 自身调用参数/审计/检测/状态已验证不含 token。

## 6. 本机隔离测试（Windows 临时 fixture；不碰真实数据）

运行：`.tmp/factory-reset-tests/run_tests.py`（7/7 PASS）与 `test_credentials_integration.py`（PASS）；日志见 `.tmp/factory-reset-tests/results-factory.txt`。

覆盖：
1. **缺检测日志 → 全流程**：plan 有 managed steps/deleteTargets；未确认拒绝；apply 清 Safari Cookie（legacy + 容器）、整个 `.dsh` 旧数据、`.codex/.claude/.gemini/.agents`、Library 配置/Keychain；bootstrap/state/plist/可信 bundle 保留；受管 app 卸载重装、无关 app 保留；旧 baseline 归档，新 baseline 记录；检测 record 变 passed；未 finalize `passed:false`；凭据缺失/旧 runId 状态被拒；正确状态后 `passed:true`；再次 finalize/resume 不重复操作；state 中无旧/新 token。
2. **检测记录**：有效记录 `previousValidation.valid:true` 但仍全量重装；hash 篡改、过期（重算 hash 排除假阳性）、上次 failed、layout 变化、bundle 变化分别触发全量重检；plan 不改用户数据。
3. **有效日志+已安装**：仍清 Safari/DSH/旧配置、弃旧基线并重装重录新基线（不再 restore 旧 baseline）。
4. **中断恢复**：注入 reinstall 失败 → wipe/uninstall succeeded、reinstall failed、后续 blocked；resume 跳过 wipe/uninstall（卸载调用仍 1 次、reinstall 2 次），成功后 finalize 通过。
5. **权限失败**：Windows 文件锁导致 Documents 残留 → wipe failed/WIPE_INCOMPLETE，不调用卸载/重装、不报 passed；解锁 resume 后完成。注意部分已成功删除项不回滚，残留明确列出。
6. **门禁**：未确认、plan 过期（新增顶层项）、非 macOS 生产、未验证 layout、不完整 bundle、未受管 app（stub 报 managed marker 缺失）均拒绝且不删除；未受管 app 保留。
7. **链接安全**：HOME 内 junction/链接只删链接本身；外部目标完好；bundle 在 HOME 内（Downloads）时其被保护、其他 Downloads 清理。
8. **真实凭据 helper 接口**：见 §5。

未验证/阻塞（不要当已通过）：
- **无 Mac 真机**：Darwin/root/账户数据库/owner/权限、真实 LaunchAgent/进程停用、FDA/TCC、Safari 运行中写回、Keychain 服务/登出、iCloud Keychain、APFS/Time Machine 快照、账户删除重建、真实 TCC 失败均未验证。
- **POSIX fd 删除后端未运行**（本机 Windows 无 symlink 权限、Docker 未运行）；Windows 回退用 junction 覆盖链接语义，不等于 Mac fd 分支通过。
- **真实重装器未集成验证**：其自测当前失败（§5）；console 重装、真实 admin helper、root-owned install record、真实 DMG 校验、安装后版本验证均未验收。
- 策略/目录表仍是原型；`extension-layouts.catalog.json` 无 `mac-verified` 条目；重装后 `record` 在真实 Mac 上会因未 verified/未 root-owned 被阻塞（正确 fail-closed）。
- 生产 root helper/IPC、root-owned assistant/bundle/policy/state 安装未提供；生产 `plan` 会显示 blockers，`apply` 不执行。
- UU 远程配置不在保留集，会随 Library 清理删除；远程操作可能中断；需现场/备用管理通道与 Mac 验收。`/Users/Shared`、`/private/tmp`、`/var/folders` 临时、外接卷 `.Trashes` 未纳入本原型（生产 blocker 已列）。
- `rent-agent.sh` token argv/响应日志遗留（§5）。
- 旧 `reset-macos.sh` 清理逻辑本轮未改；旧 zip 未覆盖；Swift/Worker/mac-console 未改。

## 7. 真机验收步骤（必须用一次性测试 Mac/临时租客）

1. 管理员安装 root-owned assistant/bundle/policy/layout（全部 root:wheel，租客不可写）；确认 `factory-reinstall.py`/`factory-credentials.py` 自测通过。准备备用管理通道（本地管理员会话或第二管理员远程工具），并先确认是否采用整账户重建；当前 in-place 模式仍被 blocker 禁止。
2. 在临时租客 `rentA` 布种：本地测试站点 Safari Cookie/历史（含命名 profile 与运行中状态）、DSH 全量 userData（profiles/sessions/storages/attachments/.env/.credentials*）、Codex/Claude/Antigravity 配置与插件、Keychain 测试条目、Documents/.Trash/symlink 哨兵、/Users/Shared 与临时目录哨兵。
3. 用无 FDA/租客权限尝试 → 必须 blocked、`passed:false`、无成功提示；再按选定 root helper+FDA/账户重建方案执行。
4. 阶段验收：前置(root-owned/哈希/账户/home/停进程/备用通道) → 清理后合成 Cookie/DSH/Keychain/文件不存在（先验证残留后才重装）→ 重装版本/manifest 一致 → 新 baseline 记录且 layout 真 Mac `mac-verified` → token 重输且新上报成功、旧 token 401 → 新租客/下次普通交付不串数据。
5. 故障注入：各阶段 kill/断电/超时/双开/symlink 父级替换/篡改日志/过期日志/旧 runId 状态/重复 apply；均不假成功、可 resume、不重复删已完成项。
6. 只有通过全部验收并把 root helper/IPC、停进程、FDA、Keychain 登出、shared/tmp/Trash、账户重建路径等实现并复审后，才能把生产 blockers 移除并宣称上线。
