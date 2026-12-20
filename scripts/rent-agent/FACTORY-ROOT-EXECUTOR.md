# From-zero root-owned bootstrap + 最小认证调用层（原型，未真机验收）

更新：2026-12-20。目标：管理员一次性安装 root-owned assistant 后，租客态 GUI 不再直接以租客身份跑 `factory-reset.py` / 不 osascript 自提权，而是通过固定动作的本地 root daemon 调用；修复“按下无反应/只显示 root_executor_required”。

**状态：代码 + Windows 隔离测试；未在真实 Mac 安装/运行、未加载 LaunchDaemon、未验证 peer creds/FDA/TCC/root 权限/真实安装器。** 生产启用仍需真机验收（§7），未完成的审计项仍由 `factory-reset.py` 的真实 blockers 挡住；本层不伪装成功。

## 1. 新文件（scripts/rent-agent/，与部署包 rent-agent/ 同名）

| 文件 | 作用 |
|---|---|
| `factory-install.py` + `install-factory-assistant.command` | 管理员一次性 bootstrap：校验 payload SHA256SUMS → 复制 root-owned assistant/bundle/policy/layout → Python runtime wrapper → config/state/baseline → daemon + LaunchDaemon plist → client wrapper。`plan` 只读；`--apply` 生产必须 root。 |
| `factory-admind.py` | root LaunchDaemon（AF_UNIX socket）：peer uid 认证、固定动作白名单、一次性 planId/TTL、单实例锁、超时杀进程组、只调用 root-owned `factory-reset.py`、root-only audit。 |
| `factory-adminctl.py` + 安装后的 `bin/factory-adminctl` | 租客可调的客户端：只能传 `ping/plan/apply/resume/finalize/status` + `--plan-id/--run-id/--confirm-from-zero`；无路径/命令/token 参数；输出 daemon 最后一行 JSON，退出码取 `exitCode`。 |
| `FACTORY-RESET.md` / `FACTORY-REINSTALL.md` / `FACTORY-CREDENTIALS.md` | 主流程/重装/凭据契约；本文件补充 root 执行层。 |

同时把 from-zero 运行依赖 `factory-reset.py`、`provision-detect.py`、`extension-baseline.py`、catalog、policy、`factory-reinstall.py`、`factory-credentials.py` 纳入 PR（此前 PR #224 只含 GUI/Worker，不含这些 helper）。**不改 Swift**；GUI 接入契约见 §6，需 mac-console-dev 在单独分支接入。

## 2. 安装布局（生产）

安装 root 默认固定 `/Library/Application Support/RentAgent`（安装器拒绝改到租客 HOME/其他路径）：

```
/Library/Application Support/RentAgent/
  assistant/                  # root-owned（root:wheel，组/其他不可写）全部 helper/docs/policy/catalog；0755 目录，脚本 0755/其他 0644
  bin/factory-adminctl        # 租客可执行客户端（exec root-owned Python + client 脚本；固定动作）
  python/bin/python3          # wrapper → 安装时选定的 root-owned Python 3.9+（在 HOME 外，非租客可写）
  daemon/factory-admind.py   # 实际在 assistant/；plist 直接调 assistant/factory-admind.py
  config/factory-admin.json   # root 0600：target account/uid/gid/home、固定路径、socket、plan TTL、credential status 路径
  extensions/layout.json      # root 0644：默认 catalog（全部未验证，故 from-zero 仍 blocked 直到 Mac 验证）；升级不降级已有 layout
  offline-bundle/             # root-owned 可信离線包（payload SHA 全部校验；含 rent-agent/mac-console 所需文件；DMG 由 reinstall 固定 hash 再验）
  factory-state/              # root 0700：detection/provision.json、plans/、runs/、audit/factory-reset.jsonl、audit/factory-admin.jsonl
  factory-baseline/           # root 0755：重装后新 manifest/backup
  install-manifest.json       # root 0644：所有安装文件 sha256/mode、payload SHA256SUMS hash、config hash、python path
/Library/LaunchDaemons/com.cathe.rentagent.factory-admin.plist   # root:wheel 0644
/var/run/com.cathe.rentagent.factory-admin.sock                  # root-owned 0666（可连接但 daemon 校验 peer uid）
/Library/Logs/RentAgent/factory-admin.{out,err}.log              # root:wheel，仅 daemon 固定事件；无 token
```

- 安装器先在同文件系统 staging 复制、校验、chown root:wheel、设严格权限，再原子切换；失败恢复旧 root。升级保留 `factory-state`、`factory-baseline`、`managed-software.json`，以及已有 `extensions/layout.json`（除非显式 `--layout`）。
- 安装器不读写密码；`factory-admin.json` 不含 token/password。
- 环境限制（**真实缺 Python 时**）：现有离线包没有 Python 3 运行时，只有 Node；from-zero helper 是 Python。`.command`/安装器找不到 root-owned Python 3.9+（`/usr/bin/python3`、`/usr/local/bin/python3`、`/opt/homebrew/bin/python3`、`/Library/Frameworks/Python.framework/...`）时 **fail-closed** 返回 `TRUSTED_PYTHON_MISSING`（`factory-install.py` 同 blocker），给最小路径：
  1. `xcode-select --install`（/usr/bin/python3 为真实 root-owned Python 3）；或
  2. 从 python.org 取官方 macOS universal2 `.pkg`，管理员核对 SHA256 后 `--python-pkg <pkg> --python-pkg-sha256 <sha>`；安装器校验 hash → `/usr/sbin/installer -pkg ... -target /` → 找 framework python 并生成 root-owned wrapper。
  禁止从租客 HOME/Downloads 选 Python 作为可信 runtime。**本机未实际下载/安装 python.org pkg，真机需验证签名/公证与 Python.framework 行为。**

## 3. 安装/升级命令

### GUI 管理员授权桥（PR #227 之后的接入方式）

需要管理员/root 的操作由 GUI 直接弹系统授权框，不再因未安装 daemon 停住：

```sh
# GUI: /usr/bin/osascript（stdin AppleScript, do shell script ... with administrator privileges）执行：
/bin/bash '<部署包根>/rent-agent/install-factory-assistant.command' --apply \
  --source '<部署包根>' --allow-user-owned-source
```

- **显式管理员授权即信任起点**：root 下 `--apply` 时源包可以是租客可读/可写目录（如 Downloads 中解压的部署包），不再要求源包 root-owned 或先安装 daemon；安装器记录 `source`/`assistantSource`/payload `SHA256SUMS` hash/config hash/sourceDigest/euid/adminAuthorized 到 `install-manifest.json` 与 root-only `factory-state/audit/factory-install.jsonl`（**无密码/无 token**）。`--allow-user-owned-source` 可继续传（兼容）；`--admin-authorized` 可选（root `--apply` 自动视为授权）。非 root `--apply` 仍拒绝。
- 命令/参数由 bridge 传给安装器；`--bridge` 可选：安装器始终进程 exit 0，但 JSON 内 `exitCode`/`ok`/`blockers` 保留真实结果，便于 osascript 总能拿到最后一行 JSON（不传也可，GUI wrapper 捕获真实 rc 并取最后一行 JSON）。失败 JSON 含 `ok:false`、`code`/`error.code`、`error.message`、`blockers`、`warnings`。缺 Python 时 `.command` 在 Python 前给纯文本 `TRUSTED_PYTHON_MISSING` + exit 78（GUI 显示真实错误文本）；非 root `.command --apply` 纯文本 exit 77。
- GUI 侧先定位 `<source>`（用户选择的部署包目录 / 已有离线包目录 / App Resources 若为完整部署包 / `~/Downloads/...` 等）；若 App Resources 只有 `rent-agent/` 脚本而部署包在别处，加 `--assistant-source '<Resources>/rent-agent' --source '<部署包根>'`。
- 管理员取消/拒绝由 osascript 返回 error，安装器不运行；GUI 不得报成功。安装成功后 GUI 重试 `factory-adminctl plan`（daemon 可能需 1–2 秒起）；后续 apply/resume/finalize 经 daemon（不再同一次 admin 会话）。

### 管理员终端命令

```sh
# 0) 只读预检（可在租客终端；不改任何东西）
bash scripts/rent-agent/install-factory-assistant.command \
  --source <已解压部署包根> [--layout <Mac 已验证 layout.json>] [--trust-payload-sums-sha256 <payload/SHA256SUMS sha>]

# 1) 管理员终端（必须 root）；原包在租客可写 Downloads 时显式确认来源
sudo bash scripts/rent-agent/install-factory-assistant.command --apply \
  --source <部署包根> --allow-user-owned-source \
  [--layout <已验证 layout.json>] \
  [--python <root-owned python3>] [--python-pkg <官方pkg> --python-pkg-sha256 <sha>] \
  [--trust-payload-sums-sha256 <sha>]

# 2) 验证（只读）
/Library/Application Support/RentAgent/bin/factory-adminctl ping
/Library/Application Support/RentAgent/bin/factory-adminctl plan
```

- `.command` 只允许 `--apply` 以 root 运行；非 root 时提示用 sudo，**不**自动 osascript 提权。管理员也可用一次性 `--apply` 在管理员会话执行。
- 安装器默认要求源包文件 root-owned、不可写；若源包在租客可写位置，必须 `--allow-user-owned-source`（安装时打印 warning）；无论如何，安装后的副本全部 root-owned 且记录 hash，之后 daemon 只执行 root-owned 副本。管理员应核对来源包 SHA256（`--trust-payload-sums-sha256` 可 pin `payload/SHA256SUMS` 的 hash）；不做假“已验证”声明。
- `--skip-launchd` 仅供管理员手工 staging/排障；默认会写 plist、`launchctl bootout/bootstrap/enable`，失败自动回滚 root 目录并返回 `LAUNCHD_INSTALL_FAILED`。
- **runtime layout**：真实 Mac 上安装器会为四个工具选取已存在候选扩展根，缺失时创建 tenant-owned 根，并在 `extensions/layout.json` 写 `status:"mac-verified"` + `evidence: runtime-probed at install time`（同时写入 manifest `runtimeLayout`/审计）；不再因为仓库 catalog 全 `unverified` 而永远 layout-blocked。创建/探测失败真实返回 `RUNTIME_LAYOUT_FAILED`。`--layout` 显式提供时仍优先且不覆盖已有全 mac-verified 布局。
- 没有 GUI 安装按钮/没有自动安装：管理员显式运行，符合审计“管理员显式授权”。

## 4. 受控调用层（fixed actions，不是任意 root shell）

### 请求协议（Unix socket，每连接一条 JSON ≤16KiB）

| action | 允许字段 | 行为 |
|---|---|---|
| `ping` | `action` | 返回 daemonVersion/tenantUid/socket/allowedActions；不触达 worker。 |
| `plan` | `action` | root daemon 以固定 config 调 root-owned `factory-reset.py plan`；返回计划 JSON；成功时把 `planId` 记入一次性表（TTL 默认 900s，最多 8 个 pending）。 |
| `apply` | `action`, `planId`, `confirmFromZero:true` | 校验 planId 存在、未过期、未使用；**先作废再执行**；同一 planId 重放 → `PLAN_ALREADY_USED`；过期 → `PLAN_EXPIRED`；未知 → `PLAN_UNKNOWN`。返回 awaitingConfiguration/runId 或失败 JSON。 |
| `resume` | `action`, `runId`, `confirmFromZero:true` | 仅 root state 已存在该 run 才执行；固定 `--state-dir`；不可传路径。 |
| `finalize` | `action`, `runId` | run 存在才执行；credential status 来自 config 固定路径（租客 home 下 `.rent-agent/factory/credentials-status.json`，由 credential helper 写），不接收客户端路径。 |
| `status` | `action`, 可选 `runId` | 只读。 |
| 其它/额外字段 | — | 拒绝：`UNKNOWN_ACTION` / `INVALID_FIELD`（**不回显字段值**，防误传 token 入日志）。`token`/`password`/`bundle`/`home`/`command` 等都不是合法字段。 |

- 认证：生产 daemon 用 `getpeereid()`（macOS）或 `SO_PEERCRED`（Linux）取 kernel peer uid；仅 `tenantUid`（安装时由 `pwd` 解析）或 root 允许。socket 0666 只为让租客连接，**不**以 socket 文件权限当授权。不信任请求内自报 uid；`testPeerUid` 仅 `--test-fixture --stdio` 模式，生产出现该字段直接拒绝。
- 非 root 的 root-owned client 只能请求固定动作；不能指定可执行文件/参数/环境/路径；root daemon 用固定 argv 列表调用 root-owned `factory-reset.py`，`shell=False`；环境变量白名单（PATH/HOME/USER/LANG/PYTHONUTF8 等，无任何 token/password/RENT_*），cwd=租客 home。
- 单实例锁：`apply`/`resume`/`finalize` 非阻塞 `BUSY(75)`；`plan/status` 可并行；daemon 由 launchd KeepAlive 重启后，已发放 plan 表清空 → 旧 plan `PLAN_UNKNOWN`（更严格，不会重放）；未完成 run 仍可 `resume/finalize`（root state 持久化）。
- 超时：`Thread`/ACL 不适用；子进程 `start_new_session=True` → 超时 `os.killpg(SIGKILL)` 整组，返回 `TIMEOUT`/exitCode 124；不会自动重试 destructive 动作。默认 plan 300s、apply/resume 3600s、finalize 240s、status 60s（config 可覆盖）。
- 输出：只转发 `factory-reset.py` 最后一行 JSON + `exitCode`（daemon/client 不打印 stderr 原文；worker 无 JSON 返回 `WORKER_NO_JSON`）；错误响应 `{ok:false,passed:false,exitCode,error:{code,message},errorCode,blockers,failures}`，不含 token/文件内容。
- 审计：daemon 追加 `<stateDir>/audit/factory-admin.jsonl`（root 0700/0600，`O_APPEND|O_NOFOLLOW`，fsync），仅 ts/action/peerUid/planId/runId/outcome/exitCode/code/durationMs；不记录请求体/未知字段值。`factory-reset.py` 自己的 audit 继续追加（含 plan/run/阶段）。**请求里没有任何凭据字段**；凭据走原 `factory-credentials.py`（stdin JSON，token 不进 argv/env/日志）。
- 启动自检 `load_config`：生产要求 config root-owned 0600、root dir/assistant/bundle/layout/policy/helper/python root-owned 不可写、state root 0700；缺失则 daemon 起不来（launchd 重启循环但不会降级执行租客文件）。socket 路径存在且非 socket 时拒绝启动（防替换）。

## 5. 与主流程/重装/凭据的衔接

- `factory-reset.py`：**已删除全部文档级硬编码 blockers**，改为真实执行/真实失败：
  - 停租客 Safari/浏览器/DSH/Codex/Claude/Antigravity 等进程（保护 CATHE RENTAL/RentConsole/factory-adminctl/osascript/root/system；SIGTERM→SIGKILL；失败 `PREFLIGHT_FAILED`: `process-still-running:*`）。**没有**停租客 GUI 自身/root/system 进程；保留 GUI 以继续配置凭据。
  - TCC/FDA 实际探测：对存在的 Safari 容器/Library/Cookies/Safari/Preferences/Application Support/Keychains 目录建/删 0600 探针，并尝试打开 `Cookies.binarycookies` 句柄（不读内容）；权限拒绝真实报 `PREFLIGHT_FAILED`: `tcc-fda-*`。
  - Keychain：在停应用后按现有整目录条目删除（`Library/Keychains` 条目清空，目录空校验）；任何残留走 `WIPE_INCOMPLETE`。
  - HOME 外清理：只删 tenant uid 拥有的 `/Users/Shared`、`/private/tmp` 条目、tenant 的 `/var/folders/*/*/T` 内容、`/Volumes/*/.Trashes/<uid>`；错误真实报 `outside-cleanup-failed:*`（`WIPE_INCOMPLETE`）；不删其他账户/系统/管理员共享文件。
  - root 侧凭据校验：daemon 在 finalize 前 lstat 固定 status 文件（非 symlink/普通文件、属主 tenant、无组/其他权限），否则 `CREDENTIAL_STATUS_UNTRUSTED`；`factory-reset.py` finalize 再校验 status/env 属主与 mode（`credential-status-not-tenant-owned` 等）。**残留风险**：credential helper 仍以租客身份运行并调用租客可写 `rent-agent.sh`；root 只能验证文件属主/格式/字段，不能密码学证明 token 被服务端接受。不宣称已验证。
  - **不再用** `process-quiescence-*`/`full-disk-access-*`/`keychain-service-*`/`shared-temp-*`/`in-place-home-*`/`credential-finalize-*` 这些硬编码 not-implemented blockers；是否放行取决于检测/layout基线与真实执行结果（任何失败如实 blocker，不假成功）。in-place whole-home + 外部清理是当前实现范围，不是删除重建磁盘账户；不覆盖 iCloud Keychain/APFS 快照/其他账户/其他卷全部数据，需真机确认。
- `admin_run/admin_check`：当 `euid==0`（root daemon）时直接执行固定 argv，不再从 LaunchDaemon 走 `osascript with administrator privileges`；非 root 旧路径保留比较代码但生产 `factory-reset.py` 仍拒绝非 root。
- `planId`：改为一次性 nonce（`secrets.token_hex(16)` + canonical core hash）；apply 校验 plan 文件完整性（coreHash/nonce/planId）与当前 core 未变。相同状态重复 plan 得到不同 planId，daemon 再限制 TTL/一次使用。
- 凭据：GUI 仍以租客身份调用 `factory-credentials.py --from-stdin --report-check --discard-old --run-id <runId> --status-file ~/.rent-agent/factory/credentials-status.json`（token 仅 stdin）；daemon `finalize` 只读该固定状态文件并让 root-owned `factory-reset.py` 校验 env/状态。**注意**：状态文件路径在租客 home（租客可写），credential helper 本身也以租客身份运行并调用 `rent-agent.sh`；root 侧尚不能密码学证明 token 被服务端接受 → 保留 `credential-finalize-root-trust-not-implemented` blocker，不宣称完成。后续可让 daemon 以 tenant uid 启动 helper 并直接读取 stdout/验证 root-owned 的 rent-agent.sh 副本。
- 重装 helper root 模式：`client` 不直接调它；root daemon → root `factory-reset.py` → 重装 helper 以 root 进入 root_context → 卸载/写 install record root 执行，安装器降权 tenant。**仍存在的真机风险**：降权后的现有安装器内部仍会各自调用 `osascript with administrator privileges`；LaunchDaemon 无 GUI 会话时可能弹不出授权 → 安装失败（可重试、不假成功）。需真机验证 daemon 在租客 GUI 会话中运行（`launchctl asuser` 或由管理员会话触发）或后续替换安装器内授权；保留为未验证/真机前置。
- 旧 `rent-agent.sh` token argv 泄漏仍是独立遗留（另分支/teammate 处理）；本层不传 token、不落 token。

## 6. GUI 接入契约（需 mac-console-dev 单独改 Swift；本 PR 不改 Swift）

当前 PR #224 `ConsoleRuntime.swift` 的 `factoryExecutorGuard` 在 `geteuid()!=0` 时直接 `root_executor_required`，所以仍走不通。接入本层后应改为：

- 不再用 `trustedPythonPath()` 直接以租客身份启动 `factory-reset.py`；改为固定路径 `/Library/Application Support/RentAgent/bin/factory-adminctl`（存在且 root-owned 不可写、在 HOME 外）。
- `runFactoryPlan(bundlePreferred:)` → `factory-adminctl plan`（不再传 `--home/--bundle/...`；路径由 root config 固定；bundle 由安装器校验，GUI 不能指定租客目录 bundle）。
- `runFactoryApply(planId:)` → `factory-adminctl apply --plan-id <planId> --confirm-from-zero`。
- `runFactoryResume(runId:stateDir:)` → `factory-adminctl resume --run-id <runId> --confirm-from-zero`（stateDir 参数不再传给 helper；daemon 固定 root state）。
- `runFactoryFinalize(runId:stateDir:credentialStatus:)` → `factory-adminctl finalize --run-id <runId>`（daemon 固定 credential status 路径；apply 输出 `credentialStatusFile` 应保持同路径，供 GUI 写）。
- 退出码/JSON：client 输出最后一行即 `factory-reset.py` 的 JSON（加 `exitCode`）；`parseFactory` 可复用；不要传任何路径/命令/token 参数。
- 错误语义：`DAEMON_UNAVAILABLE`（未安装/daemon 未起）、`UNAUTHORIZED_PEER`、`PLAN_UNKNOWN/PLAN_EXPIRED/PLAN_ALREADY_USED`、`BUSY(75)`、`TIMEOUT(124)`、`RUN_UNKNOWN` 等需展示；`awaitingConfiguration` 仍不当作完成，只有 `finalize passed:true` 才报 `factory_reset_ok`。
- 本 PR 不改 Swift、不编译；接入该调用的 Swift 变更由 mac-console-dev 在独立分支完成，并需 macOS 编译 + 真机验收。

## 7. 隔离测试

`factory-root-executor.test.py`（stdlib unittest，临时目录；Windows 无 AF_UNIX 时用 `--stdio` 测试协议/客户端，真实 socket/peer creds 仅 POSIX 真机）。**本机结果：27 tests OK（1 skipped：Windows 无创建 symlink 权限，symlink 源包拒绝用例仅 POSIX 可跑；约 16s；日志 `.tmp/root-executor-auth-test.log`）。** 覆盖：
- installer plan 不写；apply 安装布局/哈希 manifest/config/bundle/state/baseline；升级保留 state/baseline/manifest 与已验证 layout；payload hash 篡改/缺文件/缺 Python/坏 layout 拒绝且不写；非 macOS 生产拒绝；测试模式与生产路径安全校验。
- daemon：peer uid 拒绝；未知 action/额外字段（含 token/password/path/command）拒绝且不触达 worker、不回显/不写审计；缺/错/过期/重放 planId；confirm 必填；固定 argv（不采用请求路径）；run 不存在拒绝 resume/finalize；单实例 BUSY；audit 无秘密；固定字段转发。
- client↔daemon `--test-fixture --stdio` 子进程端到端：plan→apply→awaiting→重放拒绝→finalize/resume 固定 argv；非法参数/peer/action 退出码；输出最后一行 JSON。
- factory-reset planId 唯一性/完整性沿用 `.tmp/factory-reset-tests` 回归（Windows fixture；不真实删除）。
- 不做的测试：真实 AF_UNIX/perl peer creds、真实 root、LaunchDaemon、chown/launchd、真实 Python runtime、真实安装器/凭据上报、FDA/TCC、Mac 清理/卸载/重装 — 全部列真机验收，不在本机伪装通过。
- 新增授权/真实前置测试：硬编码 6 个 blocker 字符串不再存在于 factory-reset；quiesce 选择只停目标租客 app、不选 root/CATHE RENTAL/osascript/factory-adminctl/rent-agent.sh/Finder；TCC 探针实际建删并打开 cookie 句柄且无残留；shared/tmp 清理删旧文件不动 HOME；`--bridge` 失败仍 exit 0 + JSON `exitCode:1`；非 root `--admin-authorized` 被拒；安装 manifest/audit 记录 adminAuthorized/sourceDigest/payload/config 无 token/password。

其他相关测试（Windows fixture）：`factory-root-executor.test.py` 之外，`factory-reset.py` 回归 7/7（`.tmp/factory-reset-tests/run_tests.py`，来自部署包）；真实凭据 helper 接口 PASS；`factory-reinstall.test.py` 34 tests OK（开发方最终，本机采样复跑过 29 OK 后其再加 root-executor 5 项）；`factory-credentials-test.py` 42（36 pass + 6 POSIX-only skip）。`rent-agent.sh` 已随 PR #225 合并为 v5.2（token 0600 `-K` 配置、响应不写日志）；部署包副本已同步 v5.2。未合并/未部署/未真机验收仍成立。

## 8. 真机验收（必须一次性测试 Mac/临时租客）

1. 管理员核对部署包 SHA256；确认可信 Python 3.9+（或按 §2 获取）；`sudo bash install-factory-assistant.command --apply ...`；检查 `.command` plan、`install-manifest.json`、所有文件 root:wheel 组/其他不可写、state 0700、plist、`launchctl print system/com.cathe.rentagent.factory-admin`、socket 0666 root、无租客所有权。
2. 租客 GUI/终端调 `factory-adminctl ping`、`plan`；确认 daemon 日志/audit 无秘密，peer 认证（其他本地用户/错误 uid 被拒），`plan` 返回真实 blockers（当前仍含审计真机 blocker，不伪成功）。
3. 实现/验证剩余 main blockers（停进程/注销、FDA/TCC 探测、Keychain 服务登出、shared/tmp/Trash、账户重建或等效、credential root 信任）后才允许 `canApply=true`；本 PR 不替他宣称完成。
4. 真机 root 执行：wipe → 重装（降权 tenant；安装器内部 osascript 在 LaunchDaemon 会话是否可弹框/是否需 GUI 会话启动）→ verify/baseline → awaitingConfiguration → credential helper stdout/上报 → finalize passed。验证旧 Token 401、Safari/DSH 全量、Keychain、非受管 app 安全、中断 resume、重放/超时/并发、日志篡改、重启 daemon 后行为。
5. 只有真机全部通过后再移除剩余 blockers 并宣称可用。
