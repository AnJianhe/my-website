# 保护清单外的租客清理 + 安装基线接入设计（原型，未上线）

更新：2026-12-20。**当前 `reset-macos.sh`、`rent-agent.sh` 的交付路径没有被替换成新清理；没有连接真实 Mac、没有清理真实用户数据。** 本轮交付的是可隔离测试的清理原型、加固后的基线原型、策略模板和接入设计。不要把本文件当作“已完成上线”。

> **重要范围更新（2026-12-20 晚）：** 用户后来要求独立的“从零开始（from-zero）”模式。from-zero **不使用本文的 `tenant-cleanup.py`/`cleanup-policy.json`**，也不得继承这里的 Safari 自愈、Keychain/工具配置宽泛保留、`--allow-blocked` 或 baseline reconcile 复用；它改由 `factory-reset.py` + `factory-reset-policy.json` + `provision-detect.py` 实现，规则/信任模型/阻塞项见 `FACTORY-RESET.md`。本文保留为**普通交付清理原型**（未接入）与扩展基线背景说明，不能当作 from-zero 已实现或已上线。

## 1. 规则拆成两层，避免把“工具配置”一刀切

1. **技能/插件层（安装时基线）**：只针对 Codex、Claude Code、DSH、Antigravity 四类工具的扩展目录。安装时带来的内容未改则保留；被改/缺失的恢复原版；安装后新增的删除。由 `extension-baseline.py` 负责，细节与目录证据见 `EXTENSION-BASELINE.md`。应用/CLI 本身装在系统级 `/Applications`、`/usr/local/lib/rent-agent-ai-tools` 等位置，不在这层当作用户扩展。
2. **租客 HOME 其余内容（保护清单外清理）**：本原型 `tenant-cleanup.py`。只处理当前租客 HOME 内的用户级数据；先做基线对账（失败就中止），对账通过后把基线目录当作受保护树，再执行策略。
3. **不清理、只报告**：系统级 app/CLI、系统库/偏好、其他账户、`/Users/Shared`、recovery/SMC/NVRAM；密钥链等“删条目 + 系统自动重建”的路径沿用旧 reset 认可的自愈例外。不是全盘擦除，不保证不可恢复。

## 2. 清理策略模型（`cleanup-policy.json`）

策略是 root 拥有的数据文件（模板在部署包里，**`status: template-not-mac-verified`**）。引擎语义：

- **HOME 根默认**：不在保护项、不是策略容器、且下面没有规则的顶层项 → 整项删除（目录树/文件/链接）。这是“保护清单之外全删”的默认动作。
- **`protected`**：明确保护的文件或整棵树。包括：
  - 代理运行配置与脚本：`.rent-agent`（env、脚本、日志、安装状态）、`Library/LaunchAgents/com.cathe.rentagent*.plist`，以及运行时自动保护**当前脚本自身目录**（若在 HOME 内；不保护会让清理删掉自己）。
  - 安装器写入的 shell PATH 文件：`.zprofile`、`.zshrc`、`.bash_profile`、`.profile`。
  - 工具/系统配置：`.claude.json`、`Library/Application Support/UURemote`（UU 远程；旧 reset 一直保留）。各工具容器内还显式保护 `.codex/config.toml`、`.claude/settings.json`、`.dsh/AGENTS.md`。
  - 基线对账通过后的全部扩展根（动态加入）。
- **`containers`**：受保护容器（`.codex`、`.claude`、`.dsh`、`.agents`、`.gemini`、`Library`，以及 `Library/Keychains`），容器目录本身不删，只按规则处理其直接/深层子项：
  - 列出 `delete` 的才删：沿用旧 reset 的凭据、会话、历史、浏览器 profile/容器、Safari/WebKit/Cookies、Keychains 内条目等；`Library/Caches`、`Logs`、`HTTPStorages`、`Saved Application State` 是新增候选清理项，需 Mac 核对。
  - 列出 `protect` 的保留。
  - **未分类项默认 `manual`**：不删除、进入 `manualReview`，且 `passed:false`。不会悄悄当已清理放行。策略把某容器 `default` 改成 `delete` 才会整块删除，本模板不给工具容器或 Library 用这个默认值。
- **规则约束**：所有路径必须是相对 HOME 的安全路径（拒绝 `..`、绝对路径、空段、反斜杠）；拒绝重复规则、保护/删除精确冲突、删除项在保护树内、保护项在删除树内、容器在删除/保护树内。策略有误直接非零退出，不删任何东西。
- **安全删除**：只会删计划里列出的目标；删除前会先对账基线；POSIX 用目录 fd + `O_NOFOLLOW` 递归，不跟随链接；Windows 测试回退能识别 junction/reparse point，只 unlink/rmdir 链接本身。根/父段被链接替换 → 失败不跟随。
- **删除后验证**：计划删除项必须消失；`Library/Keychains/*` 与 `Library/Containers/com.apple.Safari` 若删掉后被系统立即重建，仅当确实删除成功时记入 `recreated`，不算残留（沿用旧 reset 规则）；其余残留即失败。受保护项若原本存在，事后必须仍在且类型不变；HOME 本身必须仍在。
- **不跟随/不删除系统级内容**：脚本不操作 HOME 之外；`outOfScope` 固定列出 `/Applications`、`/Library`、`/System`、`/usr/local`、其他账户、`/Users/Shared`、整盘擦除等未处理项。

### 模板里“删什么 / 保护什么 / 需人工什么”

| 类别 | 模板行为 |
|---|---|
| 代理/安装器 | 保护 `.rent-agent`、两个 LaunchAgent、UU 运行数据、shell PATH 文件、脚本自身目录；删 `.codex`/`.claude`/`.dsh` 的既有凭据/会话/历史项，额外把 `.dsh/.env` 列为候选删除（DSH 源码显示它是凭证存储；原 reset 未清，属需 Mac 确认的扩展项） |
| 一般租客数据 | `Documents`、`Downloads`、`Desktop`、`Movies`、`Music`、`Pictures`、`~/Applications`、`.ssh`、`.aws`、`.config`、`.local`、`.cache`、`.Trash`、`.zsh_history`、`.bash_history`、`Projects` 等 HOME 顶层非保护项整项删 |
| 浏览器/缓存 | Chrome/Chromium/Edge/Firefox/Brave/Arc/Opera/Vivaldi 的 `Library/Application Support/*` 与部分 `Library/Containers/*`；`Safari`、`WebKit`、`Cookies`、`Caches`、`Logs`、`HTTPStorages`、`Saved Application State`；`Keychains` 只删里面条目、保留目录 |
| 工具配置/扩展 | 基线目录按基线对账；`.codex/config.toml`、`.claude/settings.json`、`.dsh/AGENTS.md`、`.claude.json` 等明确项保护；`.agents`、`.gemini`、`.codex`、`.claude`、`.dsh` 内**未列出的项**默认 `manualReview` |
| 明确需人工 | `Library/Preferences`、`Library/Application Support/<未列出的应用>`、`Library/Mail`、`Messages`、`Calendars`、`Contacts`、`Accounts`、`Group Containers`、`LaunchAgents` 中非代理项、DSH `profiles` / 其他未列出的工具状态、任何未分类容器项、任何未知顶层 DSH 数据等。dry-run 会逐项列出；不会删，也不会让交付通过 |
| 绝不清 | `/Applications`、`/Library`、`/System`、`/usr/local`、其他 `/Users/*`、`/Users/Shared`（仍由旧 reset 单独处理）、recovery/SMC/NVRAM；不做整盘擦除；不保证不可恢复 |

**模板不是 Mac 验收过的最终策略**。例如 `.dsh/.env`、`Library/Caches` 等新增项、`Library/Application Support/UURemote` 仅按旧 reset 保留但未核实内部布局，都应在临时账户 dry-run 后由负责人决定。不要为了让 `passed:true` 而把未核实项批量改成删除；应逐项核对并写入有理由的分类。

## 3. 原型工作方式

```sh
# 1) 先只读盘点候选扩展目录（Mac，不写文件）
python3 extension-baseline.py probe --home "$HOME"

# 2) 隔离环境里试跑极简策略前，先看 dry-run；不要直接 --apply
python3 tenant-cleanup.py --home <temp-home> \
  --manifest <root-owned-baseline.json> --backup <root-owned-backup-dir> \
  --policy /Library/Application\ Support/RentAgent/cleanup-policy.json \
  --script-dir <部署脚本目录>
```

- 不加 `--apply`：执行基线 dry-run + 清理计划；不改任何文件；`passed:false`（未执行），`wouldPass` 表示“若此刻 apply 是否预计通过”，有 `manualReview` 则 `false`。
- `--apply`：先跑基线 `reconcile --apply`；失败立即停止，不做 HOME 清理；通过后清理策略列出的目标；最后验证。成功 `passed:true`；有未分类项仍会清掉已分类项但 `passed:false`（退出 1），需人工/补策略后重跑。
- 生产保护（不带 `--test-fixture`）：只允许 macOS（Darwin）；拒绝 root；用 `pwd` 核对当前账户名（默认 `rent`）、账户 HOME、环境 `HOME`；策略文件 root 所有/普通文件/组其他不可写，父目录同样受检；基线 manifest/备份由 `extension-baseline.py` 做 root 属主检查。任何一项不满足直接退出，不删。
- `--test-fixture` 仅用于隔离临时目录（跳过 Darwin/账户/root 属主检查）。本机测试命令见 `TESTS.md`。

### 审计输出字段

stdout 前部是可读计划，**最后一行是单行 JSON**（不要把它当成旧的 `reset-macos.sh` JSON，字段不同）：

- `passed` / `ok` / `wouldPass` / `dryRun` / `reason` / `scriptVersion=tenant-cleanup-0.1-prototype`
- `baseline`：基线对账摘要（`ok`、`remove/rmdir/restore/...`、`failures`）；对账失败时不开始清理。
- `actions`：`delete` / `manual-review` / `protect`，含 `path`、`kind`、`reason`；`deletes` 是实际删除目标；`deleted` 是已成功删除目标。
- `manualReview`：未分类项 + 原因；`failures`：`residual:`、`protected-missing:`、`manual-review:`、`apply:` 等；`recreated`：允许的自愈重建项；`outOfScope`：未处理范围。
- 不记录文件内容或凭据值；模型/脚本错误只给类型与路径。

## 4. 本机测试覆盖（只临时目录）

测试位于 `.tmp/cleanup-baseline-tests/`，用本机 Python 3.12、`PYTHONDONTWRITEBYTECODE=1`；所有 HOME 与外部哨兵都在 `tempfile.TemporaryDirectory` 下。

- `test_extension_baseline.py`：11/11 通过（见 `TESTS.md`）。
- `test_tenant_cleanup.py`：7/7 通过：
  - 完整 dry-run 不改 → apply 先恢复/清理基线，再删保护清单外数据；二轮幂等；
  - `manualReview` 不删、不判通过；人工移除后重跑通过；
  - 基线对账失败时中止，不先删 Documents；
  - 清理目标内/顶层 junction（本机无创建 symlink 权限，退用 junction）只删链接本身，外部目标完好；
  - 受保护容器/基线根被链接替代时 fail-closed，不跟随；
  - 脚本自身目录在 HOME 内（如 Downloads 下）受保护，其父目录不被整删；
  - 非 macOS 未加 `--test-fixture`、策略路径穿越、保护/删除冲突、JSON 损坏、manifest 缺失均拒绝且不删除。
- 旧 `reset-macos.sh` 未被新原型替换；把当前 `reset-macos.sh` 复制到临时测试目录后，用原 `reset-macos.test.cjs` 回归 **12/12 通过**。修改 `rent-agent.sh` 的兜底版本常量后 `bash -n`（`rent-agent.sh`、`reset-macos.sh` 均 0）与 JSON 解析检查（通过）。

### 未验证清单（不要当作已通过）

- **没有 Mac 真机**：Darwin 平台/账户/`pwd`/`HOME` 校验、真实 LaunchAgent/plist、真实只读/TCC 权限、macOS 自动重建 keychain/Safari 的行为均未实测。
- **POSIX fd 后端未实际运行**：Windows 无创建 symlink 权限（`REAL_SYMLINK=False`），且 Docker 守护进程未启动；POSIX `openat/unlinkat` 分支只做了代码审查与 `py_compile`，测试覆盖的是 Windows 路径级回退 + junction。这是接入生产前必须补的验证。
- **真实 symlink 文件用例**（文件链接替换基线文件等）本机因无 symlink 权限未跑；目录链接用 Windows junction 覆盖，junction 识别也覆盖了。额外真实 symlink 测试要在 Mac/有权限的 CI 上跑。
- **四工具目录与首次启动落盘位置**：全部候选仍是 `docs-only`/`unverified`，没有任何条目达到 `mac-verified`；`record` 生产默认拒绝是正确的 fail-closed 行为。
- **Python 运行时**：部署包只有 Node，无 Python；macOS 不保证有 `python3`。这两个工具目前不能直接假定在目标 Mac 上可运行。
- **root 拥有 manifest/备份的安装流程**：record 允许 root 运行的口子已实现但未在 Mac 的 `osascript` 管理员流程里实测；安装器尚未调用。
- **新清理尚未接入 `rent-agent.sh`**：没有修改 `run_delivery`、服务端 `/device/reset`、`reset-macos.sh` 清理逻辑，也没有改变默认交付行为。旧 zip 未被覆盖。

## 5. 接入设计（尚未执行，需按顺序完成）

### 5.1 先实机验收（阻塞项）

1. 在 Apple Silicon Mac 用**临时租客账户**做一次完整离线安装；在 app 首次启动前后分别运行 `probe`，按 `EXTENSION-BASELINE.md` §2 用测试插件确认四工具实际目录与官方初始化内容，填 `mac-verified` 目录表。
2. 解决 Python 运行时：要么由安装器提供 root 拥有、校验哈希的可信 Python 3（augment payload，不调用未知 PATH 的 python），要么把两个原型逻辑迁到自带 Node 并用相同测试向量重跑。**不要**让 rent-agent 在生产直接执行租客可写的 `python3`/脚本。
3. 在临时租客上演练 record（root/管理员授权）→ 修改/新增/删/替换类型/注入 junction 或 symlink → dry-run → apply → 二次幂等；确认 manifest/备份属主、root-owned 策略、脚本自身目录保护、`Library` 受保护项、`/Users/Shared` 仍由旧 reset 正确处理。
4. 在测试租客上准备完整 dry-run，人工逐项看 `manualReview`，再确定模板策略（明确每项删除/保护理由）。未分类项不能通过“忽略/强行通过”上线。

### 5.2 安装完成 record（将来代码位点）

- `install-ai-tools.sh` 在 CLI + 选定桌面 app 安装结束并确认成功之后，调用新的管理员 helper 记录基线；`install-antigravity.command` 同样在其系统 app 安装成功后处理 Antigravity 候选根。建议仅在**本次安装成功**且 manifest 尚不存在时记录；失败把 `baselineStatus:failed` 写入安装状态/可见提示，不把失败当空基线。
- helper 以 root 运行，读取已 `mac-verified` 的 root-owned layout，写 root-owned manifest/备份到 `/Library/Application Support/RentAgent/extensions/`；不读取/不打印文件内容。
- 若首次启动才会产生官方扩展：把这个事实纳入安装/初始化步骤与验证；不存在“完全没验证就自动 record”的版本。

### 5.3 交付前闸门（将来代码位点）

当前 `rent-agent.sh::run_delivery` 的成功链是：`reset-macos.sh --apply --wipe-user-data` → 上报 `/device/reset` → 通过后才 `assist reset-code` → 回传凭据。拟改为（**现在没有改**）：

1. 若受管开关启用：运行 `tenant-cleanup.py --apply --home /Users/rent --manifest <root-owned> --backup <root-owned> --policy <root-owned>`（内部先 `reconcile --apply`；基线失败即中止）。
2. 仅当新清理 `passed:true` 时再跑现有 `reset-macos.sh --apply --wipe-user-data` 处理 `/Users/Shared` 与关键自愈项；或先把 Shared 逻辑迁入新清理并完成 Mac 验收后再下线旧 reset。不要把两套删除逻辑同时无测试地合并。
3. 组合结果（`passed`、摘要/失败原因、版本）上报现有 `/device/reset`；失败不刷新/不回传 UU 凭据。保留现有“上报成功但 passed:false 也不交付”的检查。
4. 新功能默认关闭/未安装时行为不变；若生产启用后缺策略、缺 Python、布局未验证或任何一项校验失败，必须 fail-closed（不交付），而非退回“只跑旧白名单然后当全部清干净”。同时服务端需要接受/展示新的清理摘要（本轮不改 Worker）。

### 5.4 已发现的小修正

- `reset-macos.sh` 输出 `RESET_VERSION="reset-2026-12-20-apps"`，而 `rent-agent.sh` 的兜底常量原为 `reset-macos-2`（只在脚本未输出 `scriptVersion` 时使用）。本轮把兜底改为 `reset-2026-12-20-apps`，并加注释；不改变重置逻辑，不改变正常输出路径。`bash -n` 通过。旧重置脚本其余行为未改。
