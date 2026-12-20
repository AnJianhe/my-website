# 技能/插件安装基线（原型 v2，未接入安装器与交付闸门）

更新：2026-12-20。**当前没有在真实 Mac 租客账户上执行过 record/apply，也没有接入 `install-ai-tools.sh` 或 `rent-agent.sh`。** 本文件描述的是可隔离测试的原型和接入前必须补齐的步骤，不代表已上线或已经能保护真实租客的扩展。

相关文件：

- `extension-baseline.py`：记录 / 只读盘点 / 对账（Python 标准库）。
- `extension-layouts.catalog.json`：四工具候选目录与证据状态；**全部不是 `mac-verified`**。
- `tenant-cleanup.py` + `cleanup-policy.json`：保护清单外清理原型；先调用本基线对账（见 `CLEANUP-AND-BASELINE.md`）。

## 1. 已实现的安全语义

### record（安装完成后记录）

- 只接受 `--root TOOL=相对 HOME 的路径`，且该路径必须出现在 `--layout` 的候选表中。拒绝绝对路径、`..`、`.`、空段、反斜杠、不在证据表里的路径。
- 默认 `extension-layouts.catalog.json` 的条目全是 `docs-only` / `unverified`；不加 `--allow-unverified-layout` 就拒绝记录。只有 `status: "mac-verified"` 的条目能在生产不带测试开关时记录。
- 同名路径可被多个工具共用（例如 `.agents/skills` 同时是 Codex、DSH、Antigravity 的候选）：record 只扫描一次，manifest 的 `tools` 列出全部工具。
- 某个根在安装时不存在：记录 `present:false`、空目录/文件表；之后租客若创建它，对账会删除其中的新增内容并移除该根。
- 空目录（含空根）会记录；基线内的空目录会被保留/恢复。
- 根和其中的任何符号链接（POSIX symlink / Windows junction 等 reparse point）一律拒绝记录，不做“选择性支持”。根路径的任一父目录是链接/非目录也会拒绝。
- 每个普通文件以 `lstat` → `O_NOFOLLOW` 打开 → `fstat` 校验 dev/ino/size → SHA-256 读取；记录的值和备份时重新计算的值不一致即失败。硬链接按普通文件内容哈希处理（未拒绝）；FIFO/socket 等特殊文件直接拒绝。
- 备份先写入同父目录的临时目录（每个内容按 SHA-256 命名，权限 0600）；manifest 写临时文件、`fsync`、最后 `os.replace`。manifest 是提交点；失败时清理本次临时产物，不覆盖已有基线。
- 生产（POSIX）record 必须以 root 运行，`--layout`、manifest 父目录、备份父目录属主 root 且组/其他不可写。非 root 仅能在隔离测试里用 `--allow-user-owned-manifest`（它同时放宽布局/输出属主检查）。

### reconcile（交付前对账，默认 dry-run）

- 默认只输出计划；必须显式 `--apply` 才删除/恢复。拒绝以 root 运行 `--apply`（租客文件应由租客账户处理）。
- 校验 manifest：schema/kind、HOME 字符串、HOME 属主 uid（若记录）、HOME dev/ino 身份、roots 的 tool/path 白名单、重复路径、安全相对路径、目录/文件父目录闭合、无路径嵌套于基线文件下、SHA-256 格式/大小/权限、`symlinks` 必须为空、`present` 与内容一致。
- 生产 `--apply` 要求：manifest 为 root 所有普通文件、组/其他不可写、非硬链接；备份目录与其中的备份文件为 root 所有且组/其他不可写；`--allow-user-owned-manifest` 只给隔离测试。
- 符号链接只当作链接本身：不跟随、不把链接目标内容纳入基线；新增链接只 unlink；基线文件被链接占用时 unlink 链接再用备份恢复原文件；基线目录被链接占用时 unlink 链接、建真实目录并恢复内容；根或根路径父段是链接则 `blocked`，整次 `--apply` 在改动前拒绝。
- 新增文件/链接/注入内容删除；非基线目录删除其中全部内容后移除空目录；基线内未改动（SHA-256 一致）保留；基线内修改/缺失/被错误类型占用则删除修改版并用备份恢复（保留原 mode，去除 setuid 类位）。
- **POSIX 后端使用目录 fd + `openat`/`unlinkat`/`lstat(..., dir_fd=...)` + `O_NOFOLLOW|O_DIRECTORY`**，递归过程不通过完整路径字符串追踪，降低目录被替换为链接的 TOCTOU 风险；备份文件也经备份目录 fd + `O_NOFOLLOW` 打开。Windows 仅路径级回退，用于本机隔离测试，不作为生产后端。
- 恢复文件：备份 SHA-256/大小先核对；同目录临时文件写入、`fsync`、`fchmod`、重新哈希、`os.replace`；失败不会用半截文件覆盖。
- 动作后始终复验：基线文件必须在且是普通文件且哈希一致；基线目录必须在且为真实目录；不能有额外文件/链接/目录（逐层比对）；`present:false` 的根必须不存在。任何删除/恢复失败或复验不一致都 `ok:false`、非零退出，并出现在 `failures`。dry-run 的计划文件为 `ok:true` 不代表 apply 一定成功，apply 以复验结果为准。
- 输出是单行 JSON（stdout 最后一行），含 `remove`/`rmdir`/`restore`/`restore_content`/`restore_dirs`/`create_root`/`keep`/`blocked`/`failures` 以及逐项 `actions`（动作、路径、原因），便于审计；不含文件内容。
- 退出码：0 成功/计划成功；1 对账失败/有 blocked/有复验失败；2 参数/校验错误。

### probe（只读盘点，新增）

`probe --home <HOME> [--layout ...]` 只列候选根是否存在及 `dirs/files/symlinks/special` 数量、顶层条目名；**不读文件内容、不写文件**。用于在目标 Mac 上先收集实际布局证据。

## 2. 四工具目录证据（截至 2026-12-20）

这不是“上线目录清单”，只是候选证据；来源链接只作查证依据。当前安装器仅把 CLI 装到系统级 `~/.local`/`/usr/local` 受管树、把桌面 app 装到 `/Applications`；**安装器本身不写用户技能/插件目录**。是否首次启动时才在 HOME 落官方插件/技能，是必须在 Mac 上验证的关键点。

| 工具 | 候选根（相对 HOME） | 状态 | 证据/说明 |
|---|---|---|---|
| Codex | `.agents/skills` | docs-only | [Codex skills](https://developers.openai.com/codex/skills) / Codex manual 当前把用户全局 skills 指向 `$HOME/.agents/skills`；与 Antigravity/DSH 共用。 |
| Codex | `.codex/skills` | unverified | 本机 Windows `~/.codex/skills` 存在，旧文章/旧版工具可能读取；当前官方文档已指向 `.agents/skills`，Mac 目标版本不一定读。 |
| Codex | `.codex/plugins` | unverified | 本机 Windows `~/.codex/plugins` 存在（Codex 0.177.x 环境）。macOS 的用户插件落盘/缓存语义与安装阶段是否写入未核实。 |
| Claude Code | `.claude/skills` | docs-only | [Claude Code skills](https://code.claude.com/docs/en/skills)：个人技能从 `~/.claude/skills` 加载。 |
| Claude Code | `.claude/plugins` | docs-only | [Plugins loading](https://code.claude.com/docs/en/plugins/loading)：插件文件和状态在 `~/.claude/plugins`；`CLAUDE_CODE_PLUGIN_CACHE_DIR` 覆盖路径不在覆盖内，需另配/拒绝。 |
| DSH | `.dsh/skills` | docs-only | 已安装 DSH 0.3.0-rc.2 的 `app.asar` 源码 `skill-filesystem`：`user-dsh` 根为 `$DSH_HOME/skills` 或 `~/.dsh/skills`，并跳过其 `.system` 子项；`DSH_HOME` 覆盖需处理。 |
| DSH | `.agents/skills` | docs-only | 同一源码：`user-agents` 根为 `$DSH_AGENTS_HOME/skills` 或 `~/.agents/skills`。 |
| DSH | `.dsh/profiles` | unverified（范围未定） | DSH 源码：profile 在 `$DSH_HOME/profiles/<name>`，插件 bundle 的依赖在 `node_modules/`、清单在 `package.json`；同一目录混有运行配置/可能出现链接。整树快照既不是纯插件清单，也可能触发“拒链接”；**不能直接启用**，需先决定只抽取哪些插件文件/目录。 |
| DSH | `.dsh/plugins` | unverified | DSH 0.3.0-rc.2 源码与本机 `~/.dsh` 都未发现此目录；仅留作待核实候选，禁止无证据启用。 |
| Antigravity | `.agents/skills` | docs-only | [Customization discovery](https://antigravity.google/docs/customization-discovery/) / [Agent skills](https://antigravity.google/docs/skills)：全局跨工具 skills。 |
| Antigravity | `.gemini/config/skills` | docs-only | 同上：`~/.gemini/config/skills/<skill-folder>` 优先于 `.agents/skills`。 |
| Antigravity | `.gemini/config/plugins` | docs-only | discovery 表把插件放在 `.gemini/config/plugins/<plugin-folder>/`；skills 文档示例 `~/.gemini/config/plugins/<plugin-folder>/skills/`。安装时是否有内容需 Mac 核对。 |
| Antigravity | `.gemini/antigravity/skills` | unverified | 文档称 legacy supported；不假定目标安装会用。 |
| Antigravity | `.gemini/antigravity-cli/skills`、`.gemini/skills` | unverified | 文档说仅 Antigravity CLI 读取；当前安装器安装的是 App/IDE，需确认 CLI 是否存在/被使用。 |

注意：原 v1 原型示例里的 `Library/Application Support/Antigravity/skills` 没有找到目标版本的官方证据，已从目录表和允许根里移除；不能把旧猜测写死。

### 在真 Mac 上如何确认

1. 用临时租客账户（不是真实客户）完成一次与交付一致的离线系统安装；**记录安装器结束、桌面 app 首次启动前后**四个工具目录的快照（`probe` 只读输出；不要输出内容）。
2. 结合每个工具的设置页/插件安装动作确认实际读写哪个目录：安装一个测试技能/插件后看哪个候选目录新增；再删除看哪个目录减少。`.agents/skills` 为共享目录，需分别确认四工具是否实际读取。
3. 确认首次启动是否会生成官方内置技能/插件到 HOME。若会：record 必须发生在这些官方内容落盘之后（或把它们单独纳入可信来源）；否则对账会把首次启动生成的官方内容当“租客新增”删掉。
4. 把确认过的条目改为 `status: "mac-verified"`，填目标版本/验证日期/验证人/实际样本；只对 `--root` 显式选中的目录记录。仍然不自动记录整个 HOME 或整个 `.dsh/profiles`。

## 3. 使用方式（仅隔离测试 / 待 Mac 验证命令）

只读盘点（任何 Mac 上先跑，不加 `--apply`，不写文件）：

```sh
python3 extension-baseline.py probe --home "$HOME"
```

隔离测试命令（在临时目录）：

```sh
python3 extension-baseline.py record --home <temp-home> \
  --manifest <temp>/baseline.json --backup <temp>/baseline-backup \
  --root codex=.codex/skills --root claude=.claude/skills --root dsh=.dsh/skills \
  --root codex=.agents/skills --root antigravity=.agents/skills \
  --root antigravity=.gemini/config/skills --root antigravity=.gemini/config/plugins \
  --allow-unverified-layout --allow-user-owned-manifest

python3 extension-baseline.py reconcile --home <temp-home> \
  --manifest <temp>/baseline.json --backup <temp>/baseline-backup \
  --allow-user-owned-manifest                 # dry-run，不改
# 核对计划后才加 --apply
```

生产命令（**确认布局并完成下面的接入后**）：由管理员授权步骤执行 record，输入为 `/Users/rent`、root 拥有的已验证 layout、root 拥有的输出目录；随后由租客账户执行 reconcile。实际命令与权限流见 `CLEANUP-AND-BASELINE.md` 的“接入设计”。**当前不要在真实 Mac 上对真实租客执行 `--apply`。**

## 4. 为什么还没有接入安装器与交付闸门

1. **目录与首次启动行为未实机确认**（见上）。自动 record 若猜错目录，会对账时删掉官方技能/插件；自动闸门若直接启用会把所有交付挡住或误删。目录表当前默认全部未验证，所以生产 record 本就会 fail-closed。
2. **macOS 运行时不保证有 Python 3**。部署 payload 有 Node 24，但没有 Python；macOS 不预装 `python3`（除非有 Xcode CLT）。这两个原型目前用 Python 标准库。接入前二选一：随安装器提供 root 拥有/校验过的可信 Python 3 运行时，或把逻辑移植到自带的 Node 并复用同一测试向量。**未解决前不能把原型放进强制交付路径。**
3. **root 拥有 manifest/backup 的落盘权限流未实现**。生产 reconcile 要求 manifest 与备份为 root 拥有；租客进程不能写 root 目录。安装流程需在管理员授权步骤中跑 record（脚本允许 root 记录，拒绝 root 对账改动），或把租客侧生成的暂存产物经管理员校验后 root 拥有地落盘。需要 Mac 实测 `osascript ... with administrator privileges` 与目录属主/模式。
4. **安装器/租客首次启动的插入点未定**。系统级 CLI/app 安装成功并不等于用户扩展目录已就绪；不能在安装中途或首次启动前盲记基线。
5. **POSIX fd 后端未在真实 POSIX 上跑过**。本机 Windows 无 symlink 权限、Docker 守护进程未运行，测试覆盖的是 Windows 路径级回退、junction、文件锁、备份损坏、manifest 异常；fd 分支只做了代码审查，必须在 Mac 上用临时账户 + 测试插件验收。
6. **`CLAUDE_CODE_PLUGIN_CACHE_DIR` / `DSH_HOME` / `DSH_AGENTS_HOME` / `customSkillDirs` 等环境配置未覆盖**。若租客或安装器改变了这些路径，固定相对 HOME 的候选会漏掉扩展。接入前应只允许受管配置/默认路径；检测到覆盖则 fail-closed 并提示人工。

## 5. 拟接入设计（尚未写进安装器/代理）

### 5.1 安装完成 record

- 定位：`install-ai-tools.sh` 在 CLI 与所需桌面 app 处理完成、且 `FAILED`/必要项确认之后，**安装成功才进入**；Antigravity 安装入口同样处理。不要放在 `main()` 最前面，也不要让 LaunchAgent 每小时重复覆盖已有基线（manifest/backup 已存在应拒绝并保留首次基线；重装/升级需显式重新生成并留版本）。
- 首次启动问题：如果 Mac 实测证明官方扩展只在首次启动落盘，安装器应在临时租客配置下完成一次必要初始化（或记录这些官方目录来源），然后再 record；不能把“安装器结束瞬间”直接当成完整基线。
- 权限流：安装器（租客进程）通过 `osascript ... with administrator privileges` 调一个受管 helper；helper 以 root 运行 `python3 extension-baseline.py record --home /Users/rent --layout /Library/Application\ Support/RentAgent/extensions/layout.json --manifest .../baseline.json --backup .../backup --root ...`。layout 文件、manifest 父目录、备份父目录均 root:wheel、组/其他不可写。helper 不读取/不打印租客文件内容；只复制哈希备份。
- 安装完成提示里报告 `record` 是否成功（根数、文件数、版本）；失败则安装应标记“基线未建立”，而不是悄悄按“空基线”继续。

### 5.2 交付前 reconcile 闸门

- 在 `rent-agent.sh` 的 `run_delivery` 里，**必须在刷新 UU 验证码（`assist reset-code`）之前**；与现有 reset 的顺序建议：先 `tenant-cleanup.py --apply`（内部先 reconcile，通过后才删 HOME 数据；失败即 `passed:false`），通过后再跑现有 `reset-macos.sh` 处理 `/Users/Shared` 与既有 keychain 自愈规则（或把 Shared 逻辑迁入后再下线旧脚本，二者不要无测试同时改）。
- 只有清理链整体 `passed:true` 才上报 `passed:true`；任何基线/清理/验证失败都上报 `passed:false` + 原因，不换码/不回传凭据。现有 `run_delivery` 的“重置结果上报成功才继续/未通过不碰 UU”结构保持不变。
- 新增环境开关不能从 `rent-agent.env` 默认为开；当前版本完全没有接入，默认行为与旧版一致。
- 服务端 `/device/reset` 接收的 `items/reason/scriptVersion` 字段需要扩展或把新清理摘要放进 `items`/`reason`；本次不改 Worker。

## 6. 本机已跑测试（仅 Windows 隔离 fixture）

详细结果与测试文件见 `TESTS.md` 和 `.tmp/cleanup-baseline-tests/`：

- 扩展基线 11 个用例（record/共享根/缺失根、verified layout 模拟、probe、拒链接、dry-run/apply/幂等、整根恢复、根/父段链接阻断、根内链接只删链接、备份损坏/缺失、Windows 文件锁、恶意 manifest 15 类、HOME 不匹配等）。
- 没有使用真实用户目录、真实凭据或真实租客数据；未执行任何 Mac 删除。
