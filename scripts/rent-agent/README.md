# Mac mini 上报代理（rent-agent）

放在韩国那台 Mac mini 上，每 5 分钟跑一次，做这几件事：

1. **运行指标**（CPU / 内存 / 磁盘 / 网络流量 / 对外连接数 / 邮件端口连接 / 进程名）→ 服务器判断有没有被拿去做挖矿、扫描、发垃圾邮件；
2. **交付待办**：心跳响应里带 `delivery` 时，先执行一次**客户隔离重置**（默认 `reset-macos.sh --apply --wipe-user-data`，可用 `RESET_WIPE_USER_DATA=0` 退回只清登录态）并把结果上报服务器，通过后才刷新一次 UU 远程验证码并回传给服务器，客户就能收到协助 ID 和验证码；
3. **换新凭据**：心跳响应里带 `rotate` 时（订单**到期 / 客户退租 / 退款**后），调用 `uuyc-cli assist reset-code` 让旧验证码失效、换一个新码，再把结果回传服务器。新码只留在 UU 端，不打印；旧客户手上的验证码随即作废。见[「换新凭据」](#换新凭据到期--退租--退款后)。

没有任何待办时，脚本只上报指标，行为和以前完全一致。

另有**可选的「交付收尾」**（`handover-macos.sh`，默认关闭）：在整条交付链成功之后关闭所有前台应用、核对自启动与权限、尽力关闭开机提示音/配置自动登录，最后重启 Mac mini。见下文[「交付收尾」](#交付收尾handover-macossh重启整台机器)。

另有**可选的「预装 AI 工具」**（`install-ai-tools.sh` + 独立 LaunchAgent `com.cathe.rentagent.tools`，默认不会自动启用）：登录时和每小时检查并补装 DSH / Codex / Claude 的 CLI 与桌面应用，只补缺失项、只走官方 HTTPS 完整包、校验代码签名；与 5 分钟一次的心跳互相独立，下载再慢也不会阻塞心跳。见下文「预装 AI 工具（DSH / Codex / Claude，可选）」一节。

> **版本号约定**：代理从 `v5.0` 起按小版本递增（`5.1`、`5.2`……），不再每加一个功能就跳到 `v6`、`v7`。`AGENT_VERSION`、README 和测试会同步更新。

> **新 Mac 一键装机 MVP**：`provision-cathe.sh` + `build-oneclick-app.sh` 负责新机报名、agent/reset 安装、RustDesk/helper/LaunchAgent 安装；不执行 reset/交付/换码，UU 登录、TCC、管理员初始密码为明确的人工步骤。详见 `docs/mac-oneclick-installer.md`。

> **重置是「部分隔离」，不是「保证隔离 / 彻底清除」**：它只降低上一租客的用户级数据残留，见下文[「交付前客户隔离重置」](#交付前客户隔离重置部分隔离不是保证)。

> **⚠️ 不可逆数据警告（代理交付默认连用户文件一起清）**：代理交付默认 `RESET_WIPE_USER_DATA=1`，会以租客账户执行 `reset-macos.sh --apply --wipe-user-data`，把 `Documents / Downloads / Desktop / Movies / Music / Pictures` 连同登录态、会话、凭据一起删除，**不可恢复**。只有在确认这台机器上确实只有租客数据时才使用；要退回「只清登录态/凭据」就在 `~/.rent-agent/rent-agent.env` 设 `RESET_WIPE_USER_DATA=0`。注意区分：**手动**运行 `reset-macos.sh` 默认是 dry-run（不删任何东西）；手动 `--apply` 默认**不**清这六个目录，必须显式加 `--wipe-user-data`（或 `RESET_WIPE_USER_DATA=1`）。

## 安装（在那台 Mac 上执行）

### 1. 装依赖

```bash
# jq 用来拼 JSON
brew install jq
```

`uuyc-cli` 是 UU 远程自带的命令行工具，**交付**和**换新凭据**（到期 / 退租 / 退款后重置验证码）时都会用到，默认路径 `/usr/local/bin/uuyc-cli`；装在别处时在 `rent-agent.env` 里加 `UUYC_CLI=/实际/路径`。没有 `uuyc-cli` 时交付会放弃、换新凭据会回传失败（服务端保留待办，下次心跳重试），但都不会影响指标上报。

客户隔离重置脚本 `reset-macos.sh` 只用 macOS 自带的 bash + coreutils，不需要 jq / python / node。

### 2. 放脚本

```bash
mkdir -p ~/.rent-agent ~/Library/LaunchAgents
# 把 rent-agent.sh、reset-macos.sh、com.cathe.rentagent.plist 拷进 ~/.rent-agent/
# 需要自动收尾重启时再把 handover-macos.sh 也拷进去（可选）
chmod 700 ~/.rent-agent/rent-agent.sh ~/.rent-agent/reset-macos.sh ~/.rent-agent/handover-macos.sh 2>/dev/null
```

`~/.rent-agent/` 只放脚本和配置；`com.cathe.rentagent.plist` 先放 `~/.rent-agent/` 作模板，第 5 步会安装到 **`~/Library/LaunchAgents/com.cathe.rentagent.plist`**——`handover-macos.sh` 的自启动检查读的就是这个路径（不是 `~/.rent-agent/`）。**只把 plist 留在 `~/.rent-agent/` 不会通过收尾的自启动闸门**。

`reset-macos.sh` 必须和 `rent-agent.sh` 放在同一目录（交付前重置会按同目录查找，找不到就放弃本次交付）。可选的 `handover-macos.sh` 也在同目录（开了 `RESET_HANDOVER` 才用，找不到只记固定事件、不影响交付）。

**升级（不重装、不动 token）**：代理 v3 起交付依赖 `reset-macos.sh`，两个脚本都要更新；代理 v5.0 起到期 / 退租 / 退款后还会自动换新 UU 验证码（同样依赖 `uuyc-cli`）；要用交付收尾就再加一个 `handover-macos.sh`。三个文件都托管在本站，GitHub raw 在国内经常被连接重置，所以优先用这三个地址：

- <https://mycathe.cn/rent/agent/rent-agent.sh>
- <https://mycathe.cn/rent/agent/reset-macos.sh>
- <https://mycathe.cn/rent/agent/handover-macos.sh>（可选）

```bash
curl -fsSL https://mycathe.cn/rent/agent/rent-agent.sh -o /tmp/rent-agent.sh && shasum -a 256 /tmp/rent-agent.sh
curl -fsSL https://mycathe.cn/rent/agent/reset-macos.sh -o /tmp/reset-macos.sh && shasum -a 256 /tmp/reset-macos.sh
curl -fsSL https://mycathe.cn/rent/agent/handover-macos.sh -o /tmp/handover-macos.sh && shasum -a 256 /tmp/handover-macos.sh
# 哈希与仓库 scripts/rent-agent/ 下同名文件一致时再装
install -m 700 /tmp/rent-agent.sh ~/.rent-agent/rent-agent.sh
install -m 700 /tmp/reset-macos.sh ~/.rent-agent/reset-macos.sh
install -m 700 /tmp/handover-macos.sh ~/.rent-agent/handover-macos.sh
rm -f /tmp/rent-agent.sh /tmp/reset-macos.sh /tmp/handover-macos.sh
launchctl kickstart -k gui/$(id -u)/com.cathe.rentagent
```

装完 5 分钟内，后台设备台账的「最后心跳」下面会出现 **代理 v5.2**（`agentVersion` 字段就是脚本里的 `AGENT_VERSION`；v5.2 = 设备 token 不再进 curl argv、心跳响应原文不写日志；v5.1 = 重置脚本版本兜底和 `~/Applications` 用户应用清理，仍包含 v5.0 的交付前隔离重置和到期 / 退租 / 退款后换新 UU 验证码；v4 = 只有交付前隔离重置）；一直没出现说明还是在跑旧脚本。

> 终端里粘贴时如果报 `zsh: bad pattern: '[200~curl`，说明粘贴带了 bracketed-paste 控制字符，先手动输入 `unset zle_bracketed_paste` 再粘贴。

### 3. 写配置

```bash
cat > ~/.rent-agent/rent-agent.env <<'EOF'
RENT_DEVICE_ID=mini-01
RENT_DEVICE_TOKEN=这里粘贴后台下发的 64 位 token
RENT_API_BASE=https://mycathe.cn
EOF
chmod 600 ~/.rent-agent/rent-agent.env
```

> token 从后台 `/rent/admin/` 的设备台账「下发 token」拿到，只显示一次。
> 这个文件权限必须是 600，否则任何本地账户都能读到。

### 4. 先手动跑一次

```bash
~/.rent-agent/rent-agent.sh --dry-run   # 只打印指标 payload，不打印 token 或 UU 凭据，不发请求
~/.rent-agent/rent-agent.sh --uu-check  # 只读检查 UU 是否已登录（会跑一次 assist id，不上报、不重置）
~/.rent-agent/reset-macos.sh            # 只打印客户隔离重置计划（dry-run，不删任何文件；手动模式默认也不清六个用户目录）
~/.rent-agent/handover-macos.sh         # 只打印交付收尾计划（dry-run，不关应用、不写设置、不重启；默认不写自动登录）
~/.rent-agent/rent-agent.sh             # 真跑一次（没有交付待办时不会执行重置）
```

看到 `上报结果：成功` 就说明通了（心跳响应原文不再写日志；失败/认证失败只记 `上报结果：失败` / `上报结果：设备认证失败`）。重置脚本的默认模式永远是 dry-run，只有 `--apply` 才真删；**代理交付默认执行 `reset-macos.sh --apply --wipe-user-data`**（连六个用户目录一起清，除非在 `rent-agent.env` 设 `RESET_WIPE_USER_DATA=0`）；手动 `reset-macos.sh --apply` 默认只清登录态/凭据，不碰六个用户目录。

**心跳里的进程名只能说明「UU 在跑」，说明不了「UU 已登录」**。要确认登录态就跑 `--uu-check`：

- 已登录：`OK：UU 已登录，协助 ID XXXX***（长度 12）`（只打前 4 位，不打印完整协助 ID）
- 没登录 / 未授权：`UU 未登录或 CLI 调用失败（exit 1）`
- CLI 不在：`找不到可执行的 uuyc-cli：/usr/local/bin/uuyc-cli`

它用的是交付时那条一模一样的命令（`uuyc-cli assist id --json`），所以「这里 OK」= 真交付时能出码。

### 5. 装成定时任务

`handover-macos.sh` 检查的是 **`~/Library/LaunchAgents/com.cathe.rentagent.plist`**，并要求 launchd 已加载该服务。手动安装步骤：

```bash
# 1) 把模板里的 REPLACE_ME 换成当前用户名
sed -i '' "s/REPLACE_ME/$(whoami)/g" ~/.rent-agent/com.cathe.rentagent.plist

# 2) 安装到 ~/Library/LaunchAgents/（不要留在 ~/.rent-agent/）
mkdir -p ~/Library/LaunchAgents
install -m 644 ~/.rent-agent/com.cathe.rentagent.plist ~/Library/LaunchAgents/com.cathe.rentagent.plist

# 3) 用 launchctl bootstrap 注册（重装时先 bootout，避免 already loaded）
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.cathe.rentagent.plist 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.cathe.rentagent.plist

# 4) 核对已加载（应看到 com.cathe.rentagent）
launchctl print gui/$(id -u)/com.cathe.rentagent | head -n 5
```

> 仓库里的 `com.cathe.rentagent.plist` 顶部注释还是旧示例（`~/.rent-agent/` + `launchctl load`）；**以本 README 为准**，`ProgramArguments` 里的 `REPLACE_ME` 照常替换。旧安装如果 plist 还在 `~/.rent-agent/`，请按上面复制到 `~/Library/LaunchAgents/` 并用 `launchctl bootstrap` 重新注册，否则收尾会报 `plist 不存在` 并拒绝重启。

查看日志：

```bash
tail -f ~/.rent-agent/rent-agent.log
```

卸载：

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.cathe.rentagent.plist
rm -f ~/Library/LaunchAgents/com.cathe.rentagent.plist   # 可选：确认不再需要定时任务时再删
```

**一键部署.command（与手动安装的差异）**：同目录的 `一键部署.command` 是交互式安装脚本：

- 它只安装 `rent-agent.sh` 和 `rent-agent.env`，**不会安装 `reset-macos.sh` / `handover-macos.sh`**；需要交付/收尾时仍要把这两个脚本手动放进 `~/.rent-agent/`。
- 它要求 `jq` 和 `python3`，会把 plist 直接生成到 `~/Library/LaunchAgents/com.cathe.rentagent.plist`，并用 `launchctl bootstrap gui/$(id -u) "$PLIST"` 注册（与 handover 检查的路径一致）；卸载同样是 `launchctl bootout`。
- 检测到已有 `~/.rent-agent`、plist 或已加载服务时，它会先询问是否删除旧配置并重装；输入 `y` 会 `rm -rf ~/.rent-agent`（连同已放进去的 reset/handover 脚本和旧 token）并重新输入设备编号/token。升级或补装脚本前先备份配置。
- 它装完会跑一次本机采集试运行（`rent-agent.sh --dry-run`），不会发送上报；注册成功不代表服务器已收到心跳。

### 6. 关掉自动休眠（租出去的机器必须做）

心跳是每 5 分钟一次，靠 launchd 定时触发。**Mac 一睡，launchd 就不会按时跑**，
表现就是后台看到「最后一次心跳停在几小时前」，交付待办一直没人领 —— 客户在等凭据，机器却在睡觉。

```bash
sudo pmset -a sleep 0 disksleep 0 displaysleep 10   # 系统/硬盘不休眠，屏幕照常 10 分钟关
sudo pmset -g                                      # 确认 sleep 0 disksleep 0
```

显示器可以关（省电），但系统不能睡。要恢复默认：

```bash
sudo pmset -a sleep 10 disksleep 10 displaysleep 10
```

临时不让它睡（手动跑交付时）：`caffeinate -dimsu -t 3600`。

### 7. 预装 AI 工具（可选）

AI 工具安装**独立于心跳**：不装不影响上报、交付和换码；装的时候由单独的 LaunchAgent `com.cathe.rentagent.tools` 负责，不会占用每 5 分钟一次的 `rent-agent.sh`。安装/升级/卖点/限制见下一节「预装 AI 工具（DSH / Codex / Claude，可选）」。

## 预装 AI 工具（DSH / Codex / Claude，可选）

给租客预装三套常用 AI 工具的 **CLI + 桌面应用**：DSH（DeepSeek Harness）、Codex（OpenAI Codex CLI + ChatGPT.app）、Claude（Claude Code CLI + Claude.app）。由独立 LaunchAgent `com.cathe.rentagent.tools` 在**登录时和每小时**运行 `install-ai-tools.sh --apply --quiet`；`rent-agent.sh` 心跳仍是每 5 分钟一次，两者互不等待、互不阻塞。

### 它装什么、装到哪

| 工具 | 形式 | 来源（官方 HTTPS 完整包） | 安装位置 |
|---|---|---|---|
| DSH CLI | `dsh` | 用户级 Node `24.24.0`（nodejs.org，校验 SHA-256）+ npm `@deepseek-ai/dsh@0.3.0-rc.2`（完整依赖树） | `~/.local/bin/dsh`；私有 Node 在 `~/.local/share/rent-agent-ai-tools/node` |
| Codex CLI | `codex` | `https://chatgpt.com/codex/install.sh` 官方安装器（下载完整独立包并校验 digest） | `~/.local/bin/codex`（运行数据在 `~/.codex`，安装器不写登录态） |
| Claude Code CLI | `claude` | `https://claude.ai/install.sh` 官方安装器（校验完整二进制） | `~/.local/bin/claude` |
| DSH 桌面 | `DeepSeek Harness.app` | 官方 DMG `https://download.deepseek.com/desktop/dsh-latest-macos-arm64.dmg`（只支持 Apple 芯片） | `/Applications`（当前账户可写时）或 `~/Applications` |
| Codex 桌面 | `ChatGPT.app` | `https://persistent.oaistatic.com/codex-app-prod/Codex.dmg`（arm64）/ `Codex-latest-x64.dmg`（x64） | 同上 |
| Claude 桌面 | `Claude.app` | 从 `https://downloads.claude.ai/releases/darwin/universal/RELEASES.json` 解析 universal DMG（失败时回退 `https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect`） | 同上 |

- **只补缺失项**：已经在常见位置且 `--version` 可运行的 CLI、以及 `Contents/Info.plist` 存在的 `.app` 会被跳过，不覆盖、不重复下载。**本脚本不升级已有工具**（升级见下文）。
- **不用 sudo、不写系统目录**：桌面应用只在 `/Applications` 当前账户可写时放那里，否则放 `~/Applications`；CLI 全在用户目录。
- **只信官方 HTTPS + 签名**：curl 带 `--proto '=https' --proto-redir '=https'`（重定向也不允许降到 HTTP）；DMG 挂载后先 `codesign --verify --deep --strict`，再核对开发者 Team ID（DSH `NAN929V4UM`、OpenAI/ChatGPT `2DC432GLL2`、Anthropic `Q6L2SF6YDW`），通过后才复制；复制到暂存目录后再校验一次，最后才移入应用目录。
- **不碰凭据**：不读取 `rent-agent.env`；安装器拿不到 `RENT_DEVICE_TOKEN` / `RESET_TARGET_PASSWORD`（脚本启动时 `unset`）；不写 API key、不替租客登录、不写 `~/.claude` / `~/.codex` / `~/.dsh` 的登录态。失败时只把**脱敏后的末尾日志**写到 `~/.rent-agent/ai-tools-last-failure.log`（Bearer / API key / password / token / 带账号的代理 URL 等会被替换或整行丢弃）。

### 安装 / 启用

```bash
# 1) 先把脚本放到 ~/.rent-agent/（和 rent-agent.sh 同目录）
install -m 700 install-ai-tools.sh ~/.rent-agent/install-ai-tools.sh

# 2) 先只检查，不下载、不安装（有缺失或不支持的桌面端时退出码 10）
~/.rent-agent/install-ai-tools.sh --check

# 3) 手动装一次（先看输出；只想装 CLI 或桌面端可加 --cli-only / --desktop-only）
~/.rent-agent/install-ai-tools.sh --apply

# 4) 安装独立 LaunchAgent（把 REPLACE_ME 换成当前账户；不要留在 ~/.rent-agent/）
sed -i '' "s/REPLACE_ME/$(whoami)/g" com.cathe.rentagent.tools.plist
install -m 644 com.cathe.rentagent.tools.plist ~/Library/LaunchAgents/com.cathe.rentagent.tools.plist
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.cathe.rentagent.tools.plist 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.cathe.rentagent.tools.plist
launchctl print gui/$(id -u)/com.cathe.rentagent.tools | head -n 5
```

两个新文件都托管在本站（GitHub raw 在国内经常被连接重置），优先从这里下：

- <https://mycathe.cn/rent/agent/install-ai-tools.sh>
- <https://mycathe.cn/rent/agent/com.cathe.rentagent.tools.plist>

```bash
curl -fsSL https://mycathe.cn/rent/agent/install-ai-tools.sh -o /tmp/install-ai-tools.sh && shasum -a 256 /tmp/install-ai-tools.sh
curl -fsSL https://mycathe.cn/rent/agent/com.cathe.rentagent.tools.plist -o /tmp/com.cathe.rentagent.tools.plist && shasum -a 256 /tmp/com.cathe.rentagent.tools.plist
# 哈希与仓库 scripts/rent-agent/ 下同名文件一致时再装
install -m 700 /tmp/install-ai-tools.sh ~/.rent-agent/install-ai-tools.sh
sed -i '' "s/REPLACE_ME/$(whoami)/g" /tmp/com.cathe.rentagent.tools.plist
install -m 644 /tmp/com.cathe.rentagent.tools.plist ~/Library/LaunchAgents/com.cathe.rentagent.tools.plist
rm -f /tmp/install-ai-tools.sh /tmp/com.cathe.rentagent.tools.plist
```

- 只想手动跑、不要定时任务：跳过第 4 步；`--check` / `--apply` 随时可手动执行。
- `一键部署.command` **不会**安装这个 LaunchAgent，也不会拷贝 `install-ai-tools.sh`；需要按上面单独装。
- 登录时 `RunAtLoad` 会立刻跑一次；当时没网时失败项会在下一次每小时运行重试。首次安装要下载 Node、npm 依赖和 2–3 个几百 MB 的 DMG，耗时取决于网络，**不会占用心跳**。
- 日志：`tail -f ~/.rent-agent/ai-tools.log`（`--quiet` 只记警告/错误）；手动排查先跑 `~/.rent-agent/install-ai-tools.sh --check`。
- 代理：脚本不改写代理设置；如需经代理下载，在 plist 的 `EnvironmentVariables` 里加 `HTTPS_PROXY`（模板里有注释示例），curl / npm / 官方安装器会继承。不要把带账号密码的代理地址写进仓库或日志。
- 卸载：

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.cathe.rentagent.tools.plist
rm -f ~/Library/LaunchAgents/com.cathe.rentagent.tools.plist
# 可选：删除脚本与状态（缓存、旧失败日志）；不会卸载已装好的工具
rm -rf ~/.rent-agent/install-ai-tools.sh ~/.rent-agent/ai-tools-cache ~/.rent-agent/ai-tools-last-failure.log
```

### 升级 / 修复

- **升级安装器本身**：从站点重新下载 `install-ai-tools.sh` 和 `com.cathe.rentagent.tools.plist`（哈希与仓库一致），覆盖 `~/.rent-agent/install-ai-tools.sh` 和 `~/Library/LaunchAgents/com.cathe.rentagent.tools.plist`，然后重新 `launchctl bootout` + `launchctl bootstrap`（或 `launchctl kickstart -k gui/$(id -u)/com.cathe.rentagent.tools`）。`sed` 替换过账户名的 plist 记得重新替换。
- **工具自身的更新**：Codex CLI 可用 `codex update`（默认启动时检查更新）；Claude Code 原生安装会自动更新；DSH 桌面端自带自动更新；ChatGPT / Claude 桌面端的自动更新未在本项目核实，必要时手动重装。脚本不会主动覆盖已装版本。
- **DSH CLI 升级**：先看 `~/.local/bin/dsh --version`，再按需用私有 Node 的 npm 安装新版本：

  ```bash
  ~/.local/share/rent-agent-ai-tools/node/bin/npm install --global --prefix ~/.local @deepseek-ai/dsh@<新版本>
  ```

  或在更新脚本里的默认版本后，删掉 `~/.local/bin/dsh`（以及 `~/.local/lib/node_modules/@deepseek-ai/dsh`）让脚本重装。
- **强制重装某项**：删掉对应入口再跑 `--apply`。CLI 删 `~/.local/bin/<name>`（DSH 建议连同 `~/.local/lib/node_modules/@deepseek-ai/dsh` 一起删）；桌面应用把 `.app` 从 `/Applications` 或 `~/Applications` 移到废纸篓。脚本不会覆盖已存在的 `.app`。
- **只清理诊断**：删 `~/.rent-agent/ai-tools-last-failure.log` 即可；缓存位于 `~/.rent-agent/ai-tools-cache`（成功后默认自动删除安装包，`AI_TOOLS_KEEP_CACHE=1` 才保留）。

### 卖点（对租客 / 运营）

- **开箱即用**：三套当前最常用的 AI 编码/桌面工具，CLI + 桌面应用一次补齐；缺什么补什么，已装的不动。
- **完整下载，不是引导壳**：官方安装器/完整 DMG 一次下完并校验；不依赖运行后再联网补全的引导小文件。
- **安全边界清楚**：不 sudo、不读 token、不写登录态；只信官方 HTTPS + 代码签名 + 厂商 Team ID；失败日志脱敏。
- **不拖累交付**：与心跳隔离的独立 LaunchAgent，`ProcessType=Background`、低优先级 IO、`Nice 10`；`--quiet` 不刷日志；安装锁避免多个进程同时下载；挂载失败时绝不递归删除挂载点内容。
- **换租客后工具还在**：`reset-macos.sh` 只清 AI 工具的登录态/会话（`.codex/auth.json`、`.claude/.credentials.json`、`.dsh/.credentials.yaml` 等），不删已装 CLI 和桌面应用；下一位租客拿到的是装好工具、但未登录任何账号的环境。
- **架构感知**：Apple 芯片装 DSH 桌面；Intel 机器跳过 DSH 桌面（官方下载页标注暂不支持），Codex 自动选 x64 包，Claude 用 universal 包；不会把不支持的包硬装上。

### 限制与未核实项（别当成保证）

- 只支持 macOS（`--apply` 在非 Darwin 上直接退出 3）；依赖系统自带 `curl`、`tar`、`shasum`、`hdiutil`、`ditto`、`codesign`，不会自动安装 Homebrew 或 Xcode 命令行工具。
- **DSH 桌面端只支持 Apple 芯片（arm64）**：官方下载页标注 Intel 暂不支持，所以 x64 机器会跳过 DSH 桌面（不下载、不安装）；DSH CLI 在 x64 上仍会装（私有 Node 有 x64 包）。
- **检测范围有限**：CLI 只查 `~/.local/bin`、`~/.claude/local/claude`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.npm-global/bin` 和 `PATH`；桌面应用只查 `/Applications`、`~/Applications`。装在别处的工具会被当成缺失（不会覆盖已有安装，但可能在用户目录再装一份）。
- **只补缺失、不升级**：脚本不校验已装 CLI 的版本号，只看 `--version` 能否运行；已存在的 `.app` 一律跳过。
- **不验证 Apple 公证 / Gatekeeper（`spctl`）**：这里只校验 `codesign` 签名完整性和 Team ID。2026-12-16 已在真实 Mac mini（arm64）验证：构建器真实下载与离线回放、三个 DMG 的 `hdiutil` 挂载与 `codesign`/Team ID 校验（DSH `NAN929V4UM`、ChatGPT `2DC432GLL2`、Claude `Q6L2SF6YDW`）、三套 CLI 的 `--version`、`--check` 全部已安装、LaunchAgent 加载、rent-agent 更新到 5.0；仍**未验证**：应用首次启动与登录、自动更新、Intel 机器的跳过行为、FileVault/自动登录/TCC 等系统级交互。自动化测试仍是在隔离沙箱里用 mock 命令跑的（见「开发验证」）。
- **首次安装体积大**：Node 压缩包约 53 MB、DSH 完整 npm 依赖树、Codex / Claude CLI 完整包，加上 DSH 桌面约 288 MB、Codex 桌面约 582 MB（arm64）/ 624 MB（x64）、Claude 桌面约 450 MB；实际总下载量可能超过 1.5 GB，建议至少预留 3 GB 磁盘。断网/被墙时安装会失败并在下一次定时运行重试，失败原因看 `~/.rent-agent/ai-tools-last-failure.log`（某些阶段只有警告，例如 Node 校验失败）。
- **版本/地址会变**：DSH 桌面端是滚动下载地址（当前 `0.3.0-rc.2`，DMG 没有官方校验和）；Codex 桌面 arm64 用 `Codex.dmg` 滚动包；Claude 桌面版本靠 `RELEASES.json` 解析。三者都依赖官方 CDN 当前行为，官方改地址/重定向时会失败（不会装错包：签名 + Team ID 会挡住）。
- 桌面应用装到 `~/Applications` 时不在 `/Applications` 里；Launchpad / Spotlight 通常能搜到，但少数只扫描 `/Applications` 的工具可能看不到。
- 不替租客登录任何账号、不写 API key；首次使用仍要租客自己登录（Codex / Claude 需要对应订阅或账号）。安装器可能写自己的运行配置/缓存（如 `~/.codex`、`~/.claude`、`~/.npm`），这些不是租客登录凭据；`reset-macos.sh` 会在换租客时清掉登录态与会话。
- 若 Mac 处于休眠或未登录图形会话，LaunchAgent 不会按时运行；按「关掉自动休眠」处理。

## 离线自包含安装包（Windows 构建 + Mac 离线安装）

适用于 Mac 端不想在安装时联网下载、或网络不稳的场景：在一台 Windows 上双击构建器，自动下载官方完整包并打成 zip；Mac 解压后双击 `install-offline.command`，全程不联网下载。

### Windows 构建

需要本机已有 Node.js（建议 24.x，含 npm）、`curl.exe`、`tar.exe`，并已连上可用代理/VPN；双击 `build-ai-tools-offline.cmd` 即可（等价于运行 `build-ai-tools-offline.ps1`）。构建器与双击入口也托管在站点，可直接下载：

- <https://mycathe.cn/rent/agent/build-ai-tools-offline.cmd>
- <https://mycathe.cn/rent/agent/build-ai-tools-offline.ps1>
- <https://mycathe.cn/rent/agent/install-ai-tools-offline.command>

```powershell
# 默认 arm64（Apple 芯片 Mac mini）；需要 Intel 时用 -Arch x64
.\build-ai-tools-offline.cmd
.\build-ai-tools-offline.ps1 -Arch x64
.\build-ai-tools-offline.ps1 -DryRun            # 只检查环境，不下载
.\build-ai-tools-offline.ps1 -ProxyMode env     # 强制走环境代理（默认 auto）
```

- **网络路径（`-ProxyMode`）**：默认 `auto`：先实测 `nodejs.org` 直连是否可用；直连可用就临时忽略环境里的 `HTTP(S)_PROXY`（实测有些 Windows 机器 VPN 直连已通，但残留的旧代理环境变量会让 curl/npm 全部 TLS 失败），否则自动回退到环境代理。也可以显式指定 `direct` 或 `env`。若 npm 需要代理而直连可用，请用 `-ProxyMode env` 或设置正确的代理环境变量。

- 默认输出到当前用户桌面 `AI工具离线包\ai-tools-offline-<arch>-<时间>.zip`，并写同名 `.sha256`。
- 构建器会：
  - 用 `npm view` 解析 Codex CLI / Claude Code CLI 当前最新版本（可用参数覆盖；默认 registry `https://registry.npmjs.org`，可用 `-NpmRegistry` 换成镜像——必须和 Mac 端用同一个 URL，否则 npm 缓存 key 对不上）；
  - 下载 Node v24.24.0 的 macOS 包并核对 `SHASUMS256.txt`；
  - 下载 DSH / Codex / Claude 的官方桌面 DMG；
  - 用 `npm install --os=darwin --cpu=<arch> --include=optional --ignore-scripts --registry <registry>` 下载三套 CLI 的**完整依赖缓存**（含 macOS 平台二进制包）；随后在全新 prefix 里用 `--offline` **回放安装一次**，断言 `dsh`/`codex`/`claude` 包、Codex/Claude 平台包、DSH 平台可选包、`node-pty` 的 macOS prebuild 都在；回放失败不出 zip；
  - 写 `payload/manifest.env`（含 `NPM_REGISTRY`、`HAS_DSH_DESKTOP`、`BUNDLE_ID` 含缓存哈希）、`payload/SHA256SUMS`，连同 `install-ai-tools.sh`、`install-offline.command`、`com.cathe.rentagent.tools.plist` 和 `README-OFFLINE.txt` 打进 zip。
- 所有下载只接受 HTTPS；Node 包校验 SHA-256；构建器从站点下载安装脚本/plist 时会检查首行/内容并把 SHA-256 打到控制台。Windows 上无法做 macOS 的 codesign/Team ID 校验，留到 Mac 安装时做。
- 构建器 npm 使用空 `--userconfig`（忽略构建机 `~/.npmrc`，与 Mac 离线安装保持一致），并固定 `-NpmRegistry`；如果 npm 需要走代理，请用系统 VPN 或 `HTTPS_PROXY`/`HTTP_PROXY` 环境变量，不要只写在 `~/.npmrc` 里。
- 构建器会检查下载到的 DMG 是否带 UDIF `koly` 尾部（防止代理返回 HTML 错误页）；Claude 重定向失败/内容不是 DMG 时会回退到 `RELEASES.json` 解析。
- 单个大文件 curl 最长 2 小时（`--max-time 7200`），并带低速超时（30 秒低于 1 KB/s 会中断重试）；中断后重跑会尽量续传。VPN 极慢时可能触发超时，换更快的线路或稍后重试。
- `build-ai-tools-offline.ps1 -PrepOnly` 是测试用开关：只创建/清理工作目录并写空 npmrc，不下载；用来守住“先建目录再写 npmrc”的顺序回归。
- 输出 zip 可能超过 1.5–2 GB，首次构建耗时取决于 VPN/代理速度。

### Mac 离线安装

1. 把 zip 完整解压到一个文件夹（必须保留 `payload/` 和同目录的 `install-offline.command`、`install-ai-tools.sh`、plist）。
2. 双击 `install-offline.command`。如果 macOS 报无法打开：右键 → 打开；或打开终端执行：

   ```bash
   bash install-ai-tools.sh --offline --bundle payload --apply
   ```

3. 启动时会先执行 `shasum -a 256 -c payload/SHA256SUMS` 并检查必需文件；之后：
   - CLI 用私有 Node 的 npm 从随包缓存离线安装（`--offline --cache --registry <manifest 里的 registry> --include=optional --ignore-scripts --userconfig <空文件>`，不调用 curl；不执行第三方生命周期脚本；**唯一例外**：Claude Code 包内 `install.cjs` 由安装器显式执行，只把 optionalDependencies 的原生二进制复制到 `bin/claude.exe`，不联网）；
   - 安装 DSH 后显式给 `node-pty` 的 `spawn-helper` 补 `chmod +x`（对应 `@deepseek-ai/dsh-subprocess-local` 的 postinstall）；
   - 桌面应用从 `payload/desktop/` 的 DMG 安装，仍做 `codesign` + Team ID 校验；
   - 已有工具不覆盖、不升级；只补缺失项。
4. 全部成功后，入口才把 `install-ai-tools.sh` 复制到 `~/.rent-agent/`，并把 `com.cathe.rentagent.tools` LaunchAgent 安装/重载。**LaunchAgent 是 `--apply --quiet` 在线模式**：以后缺工具时它会联网补装；如果本次有失败项，不会装 LaunchAgent、也不会自动补装，请修好后重新双击入口。

**离线包说明与未核实项**

- 离线安装使用 CLI 的 npm 完整包（DSH / Codex / Claude，各含平台包），不再调用三个官方在线安装脚本；桌面端仍使用官方 DMG。
- `SHA256SUMS` 只防传输损坏/缺文件，**不防有人同时改包和清单**；真实性要靠另外核对的 zip `.sha256`（构建器输出）+ DMG 的 codesign/Team ID + npm registry integrity。README 里不要把它当成“真实性校验”。
- 离线缓存解压到 `~/.rent-agent/npm-cache`；首次安装会额外占用 1–2 GB 临时空间，成功后缓存保留以便复用（可手动删除）。
- 本包不包含 `rent-agent.sh` 本身，也不包含账号登录态/API key。
- **已于 2026-12-16 实测**：VPN 恢复后构建器真实下载并产出 1,794 MB zip（Node 24.24.0 / DSH 0.3.0-rc.2 / Codex 0.177.4 / Claude 2.1.347；npm 缓存 487.5 MB / 669 包，`--offline` 回放通过），解压真实 zip 用真实 SHA-256 复验 payload；随后通过 UU 文件传输把 zip 传到 Mac mini（arm64）完成真机离线安装——三套 CLI、`--check`、LaunchAgent、三个 DMG 的挂载/签名/Team ID 全部验证通过。自动化测试同时保留离线安装器的 mock 流程、构建器 `-DryRun`/`-PrepOnly` 与 PS 5.1 BOM 检查。仍未验证：应用首次启动/登录、自动更新、Intel x64 路径、LaunchAgent 长时定时行为。
- 构建器已用 `--ignore-scripts` 生成缓存、Mac 端也用 `--ignore-scripts` 安装；DSH 依赖里 `koffi`、`node-pty`、`dsh-subprocess-local`、`protobufjs` 等生命周期脚本不会运行。`spawn-helper` 的 chmod 已显式补；真机上三套 CLI 均已验证可运行（Claude 的 `install.cjs` 例外见下条）。如果未来依赖新增必须联网的 install 脚本，离线安装会失败并留下失败诊断；当前已验证的版本不需要。
- **macOS 自带 bash 3.2 兼容**：真机首次运行发现 `$VAR` 后直接跟中文/全角标点（如 `$BUNDLE_DIR（`）时，bash 3.2 会把多字节字符并进变量名，`set -u` 下报 `VAR?: unbound variable`。已把脚本里所有这类写法改为 `${VAR}`，并加了静态守卫测试（`$VAR` 后紧跟非 ASCII 一律失败）。修复过程中又发现：在 Windows 上用默认文本模式改写脚本会写成 CRLF，Mac bash 会把 `\r` 当命令内容，报 `set: invalid option name` / `command not found`；现已强制脚本为 LF，并加静态守卫（含 `\r` 一律失败）。这两项都是真机验收抓到并修掉的真实问题。
- **Claude Code CLI 离线原生二进制**：npm 包 `@anthropic-ai/claude-code` 的 `bin/claude.exe` 最初只是占位脚本，真正原生二进制放在 optionalDependencies，由包内 `install.cjs` 复制过去；`--ignore-scripts` 会跳过它，`claude --version` 只输出 `Error: claude native binary not installed.`。安装器现在在离线 npm 安装后显式执行 `install.cjs`（纯本地复制、不联网），并把 `cli_version` 收紧为：退出码 0、输出非空、且拒绝 `Error:` / `not installed` / `not found` 这类错误输出，避免把占位报错误判为安装成功。真机验证：`claude --version` → `2.1.347 (Claude Code)`。
- `install-offline.command` 未做 Apple 签名/公证；若 Gatekeeper 拦截按上面的右键/终端方式运行。

## 交付流程（心跳驱动）

交付不是定时任务，也没有独立进程：**管理员在后台发起交付后，设备下一次心跳（≤ 5 分钟）才会拿到待办**。

1. 管理员在后台订单卡片点「发起交付」→ 服务端写设备待办 `dly:<设备号>`，状态 `pending`；
2. 设备心跳 `POST /rent/api/device/report`，响应里多一个字段：

   ```json
   {"ok":true, "risk":{...}, "delivery":{"deliveryId":"…16 位十六进制…", "orderId":"…16 位十六进制…"}}
   ```

   没有交付待办时响应里没有 `delivery`，脚本不执行重置、不走交付流程（若同一响应里带 `rotate`，按[「换新凭据」](#换新凭据到期--退租--退款后)处理）；
3. 脚本按顺序执行（都在 `run_delivery()` 里）：

   | # | 步骤 | 命令 / 请求 | 说明 |
   |---|---|---|---|
   | 0 | 客户隔离重置 | `~/.rent-agent/reset-macos.sh --apply --wipe-user-data` | **默认带 `--wipe-user-data`，连六个用户目录一起清（不可逆）**；`RESET_WIPE_USER_DATA=0` 时不带。最后一行 stdout 是结果 JSON；不存在/不可执行视为失败 |
   | 0b | 上报重置结果 | `POST /rent/api/device/reset`，body `{deviceId, deliveryId, passed, items, reason, agentVersion:"5.0", scriptVersion:"reset-macos-1"}` | 服务端只认 `{"ok":true}`；请求/响应都不写日志 |
   | 1 | 取协助 ID | `/usr/local/bin/uuyc-cli assist id --json` → `data.assistId` | 失败只记固定事件 |
   | 2 | 刷新验证码 | `/usr/local/bin/uuyc-cli assist reset-code --json` → `data.code` | **只调一次，失败不重试**（重试等于连续刷新凭据） |
   | 3 | 回传凭据 | `POST /rent/api/device/delivery`，Bearer 设备 token，body `{deviceId, deliveryId, assistId, code}` | 失败用**同一份凭据**最多再试 2 次（共 3 次） |
   | 4（可选） | 交付收尾 | `~/.rent-agent/handover-macos.sh --apply --reset-json <重置结果>` | 只有 `RESET_HANDOVER=1` **且**上面全部成功时才执行；会关应用、尽力处理提示音/自动登录，并在硬前置通过 + `RESET_REBOOT_CONFIRM=1` 时重启。默认不自动写自动登录（`RESET_AUTOLOGIN=1` 才写），见[「交付收尾」](#交付收尾handover-macossh重启整台机器) |

   **重置没通过、或重置结果没上报成功时，脚本直接放弃本次交付**：不调用 `uuyc-cli`、不刷新、不回传任何凭据（服务端同样会拒绝没有有效重置结果的交付）。日志只输出固定事件：

   ```
   交付：找不到客户隔离重置脚本，放弃本次交付
   交付：客户隔离重置未通过，放弃本次交付
   交付：重置结果上报失败，放弃本次交付
   ```

   重置通过后才继续，并记一行：

   ```
   交付：客户隔离重置已通过，继续交付
   ```

4. 服务端把协助 ID 和验证码写进订单并邮件发给客户；重复提交同一份凭据是幂等的，不会重复发信；
5. 如果 reset-code 成功后 3 次回传都失败，日志输出固定提示：

   ```
   [时间] 交付凭据未能上报，请到后台人工处理
   ```

   此时**不打印验证码**。可以在后台人工核对/重新发起交付；未完成的待办还在，设备下一次心跳会重新取到并自动再走一遍。

交付失败或没开始，都不影响指标上报的退出码：心跳成功仍按成功退出（0），token 失效仍是 2，其余仍是 1。重置失败/上报失败只放弃本次交付，交付待办保持 `pending`，下一次心跳会重试。

## 换新凭据（到期 / 退租 / 退款后）

**为什么要做**：订单到期、客户自助退租或退款时，服务端只会清空自己存的 `uuCode / uuPass / uuAssistId` 并写 `credentialsRevokedAt` —— 那只是「我们不再展示 / 不再发给客户」，**机器上的 UU 验证码并没有变**，旧客户手上的验证码仍可能连得上机器。所以释放时服务端会给设备挂一个轮换待办，让机器上的代理调用 `uuyc-cli assist reset-code` **把旧码作废、换一个新码**（新码只留在 UU 端，不发给旧客户，也不需要回传）。

### 服务端 ↔ 代理契约

释放路径（`expiry-d1.js` 到期回收、`/order/finish` 客户退租、`admin.js` 退款）会写：

- 设备记录 `dev:<设备号>.uuRotatePending = { orderId, reason: "expired" | "finished" | "refunded", at }`（读改写，保留 `tokenHash / assignments / metrics / agentVersion` 等原字段）；
- 订单上 `uuRotatePending: true`（后台/导出能看到还有待执行的轮换）。

设备心跳 `POST /rent/api/device/report` 的响应里，当该设备有 `uuRotatePending` 时多一个字段（没有待办就不加，旧响应结构不变）：

```json
{"ok":true,"risk":{...},"rotate":{"orderId":"…16 位十六进制…","reason":"expired"}}
```

脚本处理心跳里的 `rotate`（`run_rotate()`）：

| # | 步骤 | 命令 / 请求 | 说明 |
|---|---|---|---|
| 1 | 换新验证码 | `/usr/local/bin/uuyc-cli assist reset-code --json` → 校验 `data.code` 非空、≤64 字符 | 只校验、**不打印新码**；失败最多尝试 3 次（首次 + 2 次重试） |
| 2 | 确认成功 | `POST /rent/api/device/rotate`，body `{deviceId, rotated:true}` | 失败只重试 POST（最多 3 次），不会因此再刷新一次验证码 |
| 3 | 确认失败 | `POST /rent/api/device/rotate`，body `{deviceId, rotated:false, error:"reset-code failed"}` | 服务端回 `ok` 但**不清待办**，下一次心跳还会下发 `rotate` 继续重试 |

- 成功后服务端清掉 `dev.uuRotatePending`、写 `dev.uuRotatedAt = now`，并给对应订单写 `uuCredentialsRotatedAt = now`、把订单 `uuRotatePending` 置为 `false`（订单已经被删除/清理时忽略，不影响设备侧确认）。
- 失败上报带 `error`（固定短语，例如 `reset-code failed` / `invalid code` / `uuyc-cli not executable`），不把 CLI 原始输出和验证码写进请求或日志。
- 重复上报是幂等的：待办已经清掉时再 POST `rotated:true`，服务端返回 `{"ok":true,"rotated":true,"duplicate":true}`，不会刷新第一次的时间戳。
- 单轮心跳最多尝试 3 次，**绝不阻塞后续心跳**：换码失败、找不到 `uuyc-cli`、确认 POST 失败都只记固定事件，心跳成功仍退出 0。
- 同一轮心跳里同时有 `delivery` 和 `rotate` 时：交付流程本身就会 `reset-code` 换一次新码（旧码同样失效），所以脚本不再重复调 `reset-code`，交付完成后直接 POST `rotated:true` 确认——否则会把刚回传、即将发给客户的新验证码又刷掉。若交付在 `reset-code` 之前就失败了，才按上面的换新凭据流程单独处理。

日志里只有固定事件（不打印新码/CLI 原始输出）：

```
换新凭据：已换新码
换新凭据：新码已生效并上报
换新凭据：刷新验证码失败，重试
换新凭据：刷新验证码失败，上报失败结果
换新凭据：新码已生效，但结果上报失败，下次心跳重试
```

> 换新凭据需要 `uuyc-cli`（默认 `/usr/local/bin/uuyc-cli`，可用 `UUYC_CLI` 指定）。和交付一样，它来自 UU 远程自带的命令行工具；重置脚本清 keychain 后 UU 需要重新登录，没登录时 `assist reset-code` 会失败，脚本会如实上报 `rotated:false` 并保留待办，下次心跳继续重试。

## 交付前客户隔离重置（部分隔离，不是保证）

`reset-macos.sh` 在每次交付前清掉上一租客的**用户级**数据。**这是部分隔离，只用于降低上一租客的数据残留，不能保证隔离或彻底清除**：

- **默认 dry-run**：不带参数或 `--dry-run` 只打印计划、不删除、不移动任何文件；手动 `--apply` 默认只清登录态/会话/凭据，不碰六个用户目录；代理交付默认额外带 `--wipe-user-data`（见下）。
- **会清理**（存在才删）：浏览器 profile/登录态（Chrome、Chromium、Edge、Firefox、Brave、Arc、Opera、Vivaldi）、`~/Library/Safari`、`~/Library/WebKit`、`~/Library/Cookies`、Safari/Chrome/Edge/Firefox 容器目录、`~/Library/Keychains` 里的条目（保留目录本身）、`~/.ssh`、`~/.aws`、`~/.config`、`~/.claude`、`~/.codex`、shell 历史与 `~/.git-credentials`、`~/.netrc` 等令牌缓存文件、`/Users/Shared` 的直接子项（保留目录本身，跳过 macOS 管理的 `SC Info`）。
- **受保护、永不删除**：`~/.rent-agent`（代理脚本、`rent-agent.env`、日志）、`~/Library/LaunchAgents/com.cathe.rentagent.plist`、`reset-macos.sh` 自身所在目录；也绝不删主目录本身、`/Users/Shared` 本体、系统路径、其他账户。
- **做不到**：不清理系统级残留（`/Library`、`/Applications`、系统日志、其他账户）、不做整盘擦除、不碰 recovery 分区、不注销当前会话、不结束正在运行的浏览器/应用，也不保证 keychain/登录态被清干净（账户可能仍处于登录状态，keychain 只删条目且可能被系统进程持有）。删完会逐项回查残留，有残留就报 `passed:false` 并放弃交付。
- **安全校验**：仅支持 macOS；`--apply` 会校验当前账户必须是租客账户（默认 `rent`）、`dscl` 记录的主目录必须是 `/Users/rent`、`$HOME` 必须与之一致，任一不符都拒绝执行、不删除任何东西。
- 脚本兼容 macOS 自带的 **bash 3.2**，只用自带 bash + coreutils，不需要 jq / python / node。

### 重置之后必须先做的两件事

清钥匙串是这套隔离的**必然副作用**：凡是把登录凭据存在 keychain 里的应用都会掉登录，包括 **UU 远程**本身。所以每次 `--apply` 之后、把机器交给下一位租客之前，必须：

1. **重新登录 UU 远程**（否则它显示离线，交付用的协助 ID 拿不到，`uuyc-cli assist id` 会失败，代理会 fail-closed 放弃本次交付）；
2. **确认 UU 已在线**（登录后再看一眼客户端状态，别只看进程在不在）。

这一步没有自动化：脚本刻意不去动 UU 的登录，因为自动登录等于把凭据再写回去，和"清干净"矛盾。

顺带提醒：浏览器、微信、Claude 桌面端等存了登录态的应用，重置后同样需要重新登录——这正是要让下一位租客看到的效果。
### 真机上会遇到的两类权限障碍（实测）

第一次在真 Mac 上跑 `--apply` 时，11 项里有 6 项删不掉。脚本会把它们列进 JSON 的 `blocked` 字段并说明原因，但你需要先处理掉才能通过闸门：

**① TCC 保护（`Operation not permitted`）** —— 典型是 `~/Library/Safari`、`~/Library/Cookies`、`~/Library/Containers/com.apple.Safari`。这是 macOS 的隐私保护，未授权时连 `ls` 都会被拒。解决办法：给运行脚本的解释器授予**完全磁盘访问**

```text
系统设置 → 隐私与安全性 → 完全磁盘访问权限 → ＋ → ⌘⇧G → 输入 /bin/bash
```

手动在终端里跑时，还要给终端 App（Terminal / iTerm）本身也加上；LaunchAgent 跑的是 `/bin/bash`，所以那个也要加。授完重新跑一次 `--apply`，这几项才会真的删掉。

**② `/Users/Shared` 里属主不是当前账户** —— 例如 `UURemote` 属主是管理员账户，共享目录有 sticky 位，租客账户无权删除。脚本现在会直接跳过并归入 `blocked`，不会每轮白撞。要么用管理员账户执行：

```bash
sudo rm -rf /Users/Shared/UURemote
```

要么确认它不含租客数据、可以留着。注意 `UURemote` 是 UU 远程的共享数据，删掉大概率要重新登录 UU。

**放行开关（谨慎）**：确实只剩受系统保护的项时，可以加 `--allow-blocked`（或设 `RESET_ALLOW_BLOCKED=1`）让它 `passed:true`——但 `blocked` 里会如实列出哪些没删，后台也看得到，这不是"清干净了"的证据。默认不开。

**要不要连租客的文件一起清（手动默认不清；代理交付默认清）**：

| 场景 | 是否清 `Documents / Downloads / Desktop / Movies / Music / Pictures` | 怎么控制 |
|---|---|---|
| 手动 `reset-macos.sh`（不带参数 / `--dry-run`） | 不清（dry-run 不删任何东西） | 默认就是 dry-run |
| 手动 `reset-macos.sh --apply` | **默认不清**，只清登录态/会话/凭据/历史 | 加 `--wipe-user-data` 才清 |
| 代理交付（`rent-agent.sh` 收到交付待办） | **默认清六个用户目录（不可逆）** | `RESET_WIPE_USER_DATA` 默认 `1`；设 `0` 才退回只清登录态 |

```bash
# 手动：只清登录态/凭据（默认；不碰六个用户目录）
./reset-macos.sh --apply

# 手动：连六个用户目录一起清（不可逆！确认机器上只有租客数据）
./reset-macos.sh --apply --wipe-user-data

# 代理交付默认就是 --apply --wipe-user-data；要退回只清登录态：
echo 'RESET_WIPE_USER_DATA=0' >> ~/.rent-agent/rent-agent.env
```

> **不可逆警告**：`--wipe-user-data` 删除的文件不可恢复。开启前先确认 `/Users/<租客账户>` 里的东西确实只是租客的；开启后这些路径会出现在重置结果的 `items` 里，后台看得见。这台机器可能你自己也在用，误删就是丢真实数据。
>
> **与交付收尾的冲突**：`handover-macos.sh` 的数据闸门要求六个用户目录出现在 `items` 里或已不存在。若设了 `RESET_WIPE_USER_DATA=0` 又开 `RESET_HANDOVER=1`，收尾会因「数据未确认已清」拒绝重启（fail closed）；用收尾时保持默认 `RESET_WIPE_USER_DATA=1`。


## 交付收尾（handover-macos.sh，重启整台机器）

交付链（重置 → 重置结果上报 → 凭据回传）全部成功之后，可选的 `handover-macos.sh` 按固定顺序把机器收尾成「下一位客户开机即可用」的状态：

1. **核对数据已清**：读 `reset-macos.sh --apply --wipe-user-data` 的结果 JSON，要求 `passed:true`，并且 `Documents / Downloads / Desktop / Movies / Music / Pictures` 六个用户目录要么出现在 `items` 里（表示已清），要么现在已不存在；否则**拒绝继续**并给出原因。未指定 `--reset-json` 时，`--apply` 会自己跑 `reset-macos.sh --apply --wipe-user-data`（不可逆，见上面的数据警告）。
2. **关闭所有前台应用**：`osascript` 枚举 `background only is false` 的进程，一次 AppleScript 里逐个 `quit`（优雅），超时后 `killall -TERM`；**排除** `Finder`、`Dock`、`SystemUIServer`、`loginwindow`、自己所在的终端（`TERM_PROGRAM`）、代理/重置/收尾脚本自身。关掉了哪些/哪些没关掉写进 JSON（应用没关掉不阻塞重启，重启本来就会强制关闭）。
3. **核对自启动注册**：`launchctl print gui/$(id -u)/com.cathe.rentagent`（失败再 `launchctl list`）+ plist 存在 + `ProgramArguments` 指向存在的 `.sh` + `RunAtLoad`/`StartInterval` 有有效值；**任一不通过就不重启**。plist 必须安装在 **`~/Library/LaunchAgents/com.cathe.rentagent.plist`**（只放在 `~/.rent-agent/` 会判「plist 不存在」）。
4. **权限（TCC）只读探测**：`ls` `~/Library/Safari`、`~/Library/Mail`、`~/Library/Application Support/com.apple.TCC`、`~/Library/Messages` 和系统 TCC.db，把每个路径「存在/可读」写进 JSON。**脚本不能授予 TCC 权限，也不把 `ls` 可读当成 TCC 已授权或已验证**：该步骤固定输出 `"verified":false`、`"tccGranted":"unknown"`、`ok:false`，只报告现状（见下）。
5. **开机提示音（best effort）**：按机型和系统版本尝试，结果写进 JSON；失败只记录，不影响收尾。
6. **开机自动登录（默认不写；best effort + opt-in）**：先 `fdesetup status` 检测 FileVault；开着就报告「不可行」。**默认（未设 `RESET_AUTOLOGIN=1`）只检测并提示人工在「系统设置 → 用户与群组 → 自动登录」配置，不写 `autoLoginUser`/`/etc/kcpassword`**。只有显式 `RESET_AUTOLOGIN=1` 且 FileVault 关闭时才尝试写 `autoLoginUser` + `/etc/kcpassword`（600 root:wheel；11 字节 key XOR + 补零到 12 字节倍数）。**脚本绝不自动关闭 FileVault，也不改任何安全设置**。密码只从 `RESET_TARGET_PASSWORD` 或 `~/.rent-agent/rent-agent.env` 读，**不打印、不进 JSON、不进命令行参数**；临时文件用 trap 清理。
7. **重启闸门**：硬前置（数据已清、自启动有效）通过 + sudo 可用 + **显式 `RESET_REBOOT_CONFIRM=1`**（人工确认自动登录及必要权限已处理/接受）后，才执行 `sudo /sbin/shutdown -r +1`（1 分钟后重启；失败再试 `sudo /sbin/reboot`），把「已发起重启」写进 JSON 后立即退出。**缺任何一项都不重启（fail closed）**；`--apply --no-reboot` 不需要该确认。

### 怎么开

默认**关闭**（`RESET_HANDOVER=0`，行为与旧版完全一致）。写进 `~/.rent-agent/rent-agent.env`（普通 `KEY=1` 行即可；handover 会自己读文件，不依赖 `rent-agent.sh` 是否 export，环境变量优先）：

```bash
RESET_HANDOVER=1              # 1 = 真执行；dry-run = 只跑收尾 dry-run，不重启
RESET_REBOOT_CONFIRM=1        # 必填（要重启时）：人工确认自动登录与必要权限已处理/接受、同意重启
# RESET_AUTOLOGIN=1           # 可选：允许自动写 autoLoginUser + /etc/kcpassword；默认 0 只检测并提示人工配置
# RESET_HANDOVER_NO_REBOOT=1  # 分步验证：关应用/尽力写设置但不重启（不需要 RESET_REBOOT_CONFIRM）
# RESET_TARGET_PASSWORD=...   # 仅 RESET_AUTOLOGIN=1 时需要的自动登录密码；handover 自己读，不进代理日志/请求
```

> **重启是 fail closed**：只写 `RESET_HANDOVER=1` 而没写 `RESET_REBOOT_CONFIRM=1` 时，handover 仍会核对数据/自启动、关应用、按需要写提示音/自动登录，但会**拒绝重启**，`passed:false` 并非零退出；rent-agent 日志会显示 `前置检查未通过或重启失败，未重启`。这是有意的。
>
> **自动登录默认不动**：不写 `RESET_AUTOLOGIN=1` 时，handover 不会写 `autoLoginUser`/`/etc/kcpassword`，只提示人工到「系统设置 → 用户与群组 → 自动登录」配置（或明确接受不自动登录）。人工确认自动登录与权限已处理后，再设 `RESET_REBOOT_CONFIRM=1` 才重启。若要脚本代写，见下面「自动登录的安全含义」与 sudoers。
>
> **不要关掉 wipe**：`RESET_HANDOVER=1` 依赖六个用户目录已清；若同时设 `RESET_WIPE_USER_DATA=0`，数据闸门会因「数据未确认已清」拒绝收尾/重启。用收尾时保持默认 `RESET_WIPE_USER_DATA=1`。

**为什么放在「凭据回传成功」之后**：收尾会重启机器，如果在回传 UU 凭据之前重启，本轮协助 ID/验证码就丢了；更麻烦的是，一旦凭据一直回传失败，每次心跳都重启一次会变成重启循环。所以只有在整条交付链完成后才收尾。

服务端接口本期**不改**：`RESET_HANDOVER` 就是「服务端允许收尾」的本地占位。以后服务端在交付响应里返回允许字段（例如 `handover:true`）时，把 `rent-agent.sh` 里 `maybe_run_handover()` 的开关判断换成读那个字段即可，其它逻辑不用动。

### 手动验证（建议第一次先在真机器上看计划）

```bash
# 1) 先跑一次重置并保存结果（会真删数据！代理交付默认连六个用户目录一起清；确认机器上确实只有租客数据）
~/.rent-agent/reset-macos.sh --apply --wipe-user-data | tail -n 1 > /tmp/reset.json

# 2) 只看收尾计划：不关应用、不写偏好、不写自动登录、不重启
~/.rent-agent/handover-macos.sh --reset-json /tmp/reset.json

# 3) 真执行但不重启：关应用、尽力处理提示音；写自动登录需显式 RESET_AUTOLOGIN=1（分步验证不需要 RESET_REBOOT_CONFIRM）
RESET_AUTOLOGIN=1 ~/.rent-agent/handover-macos.sh --apply --no-reboot --reset-json /tmp/reset.json

# 4) 真正重启：先人工确认自动登录与权限，再提供确认开关
RESET_REBOOT_CONFIRM=1 ~/.rent-agent/handover-macos.sh --apply --reset-json /tmp/reset.json
```

最后一行 stdout 永远是单行 JSON，含 `dryRun` 和每一步的 `ok` / `skipped` / `reason`；重启步骤还带 `confirmed` / `initiated`。看到 `"passed":true` 且 `steps.reboot.initiated:true` 表示已人工确认并发起重启；`"dryRun":true` 表示什么都没执行。

> `--apply` 会用 `id -un` 校验当前账户必须是租客账户（默认 `rent`）——收尾本来就该在租客账户下跑。用管理员账户手动验证时只能跑 dry-run（不加 `--apply`），或者 `su - rent` 后再跑。

### dry-run 的 `passed` 语义（三个脚本不同，别混用）

- `reset-macos.sh` dry-run：`passed` 为 `false`（表示本次没有执行删除），输出不含 `dryRun` 字段；只打印计划与受保护项，硬前置失败会写进 `reason`/`blocked`。
- `handover-macos.sh` dry-run：`dryRun:true`；硬前置（数据已清、自启动有效、sudo 可用；未 `--no-reboot` 时）通过时可以 `passed:true`，表示「计划可执行、但什么都没执行」；**硬前置失败时 `passed:false` 并非零退出**，不误导。
- `rent-agent.sh --dry-run`：只打印指标 payload，在发心跳前就退出；**不发请求、不执行交付/重置、不调用 handover、不读取任何 UU 凭据**。

### 必须人工处理的六件事（脚本不能替代）

**① 给 handover 配 NOPASSWD sudo**（否则写自动登录/提示音/重启都会失败；探测命令是 `sudo -n /usr/bin/true`，所以建议行里必须包含 `/usr/bin/true`；探测失败时 JSON 的 `sudoersSuggested` 会给出同样内容）：

```bash
# /etc/sudoers.d/rent-agent-handover（chmod 440 root:wheel，写完用 visudo -cf 校验）
rent ALL=(root) NOPASSWD: /sbin/shutdown -r +1
rent ALL=(root) NOPASSWD: /sbin/reboot
rent ALL=(root) NOPASSWD: /usr/bin/true
rent ALL=(root) NOPASSWD: /usr/bin/defaults write /Library/Preferences/com.apple.loginwindow autoLoginUser -string rent
rent ALL=(root) NOPASSWD: /usr/bin/defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser
rent ALL=(root) NOPASSWD: /bin/cp * /etc/kcpassword
rent ALL=(root) NOPASSWD: /usr/sbin/chown root:wheel /etc/kcpassword
rent ALL=(root) NOPASSWD: /bin/chmod 600 /etc/kcpassword
rent ALL=(root) NOPASSWD: /usr/bin/stat -f * /etc/kcpassword
rent ALL=(root) NOPASSWD: /usr/bin/defaults write /Library/Preferences/Audio/com.apple.audio.SystemSettings PlayStartupSound -bool false
rent ALL=(root) NOPASSWD: /usr/sbin/nvram SystemAudioVolume=%00
rent ALL=(root) NOPASSWD: /usr/sbin/nvram StartupMute=%01
```

> 上面把账户名写死成 `rent`；租客账户名不是 `rent` 时按实际账户改。**不要自己用脚本改 `/etc/sudoers`**：手写一行错了可能把 sudo 锁死，用 `visudo -f /etc/sudoers.d/rent-agent-handover` 编辑。
>
> 如果只按旧版 README 配了 11 行、漏掉 `/usr/bin/true`，探测会失败（handover 会报 sudo 不可用并拒绝重启）；请补上这一行并用 `visudo -cf` 校验。

**② FileVault（自动登录的前置条件；脚本绝不自动关闭）**：`fdesetup status` 显示 `FileVault is On.` 时，预启动阶段必须输密码，**自动登录不可能**；handover 只报告「不可行」，**绝不自动关闭 FileVault，也不改任何安全设置**。要不要为了自动登录关闭 FileVault 由人工评估决定（会降低磁盘加密保护，且 `sudo fdesetup disable` 后需要重启完成解密，这一步没有自动化）：

```bash
fdesetup status                 # 查看状态；确认是否接受关闭 FileVault
# sudo fdesetup disable         # 仅人工评估后手动执行；脚本不会代跑
```

不关闭 FileVault 也可以交付：接受不自动登录，由下一位客户手动登录；但重启前仍需人工确认并设 `RESET_REBOOT_CONFIRM=1`。

**③ 自动登录（默认不写；人工配置或显式 opt-in）**：

- 默认：handover 不写任何自动登录配置，只提示人工在「系统设置 → 用户与群组 → 自动登录」配置。
- opt-in：只有 `RESET_AUTOLOGIN=1` 且 FileVault 关闭、sudo 可用、有 `RESET_TARGET_PASSWORD` 时，才尝试写 `autoLoginUser` + `/etc/kcpassword`；缺任一项就跳过并提示。
- 每次写入后都应人工在重启后验证自动登录是否真的生效；没生效时优先检查 FileVault、密码、sudo，并按上面方式手动在系统设置重新配置一次。
- 不管人工配置还是 opt-in，重启前都要人工确认自动登录（已配置/明确接受不自动登录）和权限已处理，然后设 `RESET_REBOOT_CONFIRM=1`。

**④ 开机提示音**：macOS 14+（含 Apple Silicon）系统设置里有「启动时播放声音」，但 **Apple 没有提供文档化的 CLI 键**；handover 会尽力写一个候选 `defaults` 键 + `nvram SystemAudioVolume=%00` 并读回，**但不能保证真的静音**。重启后仍然听到「噔」就人工关：

```text
系统设置 → 声音 → 关闭「启动时播放声音」
```

Intel 老机型（macOS 13 及以下）：脚本走 `sudo nvram StartupMute=%01` / `sudo nvram SystemAudioVolume=%00` 并读回 `nvram -p` 确认。Apple Silicon 上 `nvram` 写入通常无效，这是硬件/固件限制，不是脚本 bug。

**⑤ TCC 权限**（完全磁盘访问 / 屏幕录制）：无法用脚本授予。重置脚本要删 `~/Library/Safari` 之类受保护路径、收尾脚本要读它们，都需要人工给运行脚本的解释器授权：

```text
系统设置 → 隐私与安全性 → 完全磁盘访问权限 → ＋ → ⌘⇧G → 输入 /bin/bash
（手动在终端里跑时，Terminal / iTerm 本身也要加）
```

handover 只把这些路径的「存在/可读」写进 JSON（`steps.permissions.probes`），固定 `verified:false`、`tccGranted:"unknown"`、`ok:false`；**`ls` 可读不等于 TCC 已授权**，权限步骤只报告、不算已验证，也不能由脚本授予。重启前请人工确认权限已处理，再设 `RESET_REBOOT_CONFIRM=1`。

**⑥ 重启人工确认（`RESET_REBOOT_CONFIRM=1`）**：这是**重启闸门的人工证据**，表示你已确认自动登录（已按需配置，或明确接受不自动登录）与必要权限（TCC、FileVault、sudo 等）已处理，并同意重启。**缺确认一律不重启（fail closed）**：handover 会 `passed:false` 并非零退出，`steps.reboot` 记录 `confirmed:false`、`initiated:false`。`--apply --no-reboot` 不重启，因此不需要该确认。

### 自动登录的安全含义（必读）

- **默认不写**：只有显式 `RESET_AUTOLOGIN=1` 才尝试写 `autoLoginUser`/`/etc/kcpassword`；默认只检测并提示人工配置。`RESET_REBOOT_CONFIRM=1` 是重启前的独立人工确认，缺确认绝不重启。
- **自动登录 = 物理接触机器的人直接进入已登录桌面**。这台机器是租给陌生人的：如果开机自动登录到租客账户，等于把「谁都能开机即用、无需密码」交出去。所以只有在**租客已经离开、数据已清、机器已经交给下一位客户**的窗口里才应该开启；这也是为什么 handover 必须排在重置之后。
- **绝不自动关闭 FileVault、不改任何安全设置**：FileVault 开着或状态未知时自动登录直接跳过；是否关闭 FileVault 由人工决定。
- `/etc/kcpassword` 是 **11 字节固定 key 的 XOR 混淆**（明文先补 `0x00` 到 12 字节的整数倍且至少补 1 个 0，再逐字节与 key 循环 XOR），**不是加密**：任何能读 root 文件的人都能还原出密码。它只是让 macOS 自动登录流程拿到密码，不能当凭据保护。已知识别向量：`"short"` → `0ee13d51a6bcddeaa3b91f7d`；12 字节密码 → 24 字节。
- 密码只写在 `/etc/kcpassword`（600 root:wheel）和 `rent-agent.env`（600）里；不要写进任何日志、聊天记录或工单。生成时的临时文件用 `trap` 清理（正常退出、失败或中断都不残留）。
- 如果自动登录没生效：优先怀疑 FileVault、密码错误或 sudo 没配 NOPASSWD。可以手动在「系统设置 → 用户与群组 → 自动登录」重新设置一次，让 macOS 自己写一份正确的 `kcpassword`。

### 明确做不到 / 不可靠的部分

- TCC 权限不能用脚本授予，只能只读探测；`ls` 可读不等于 TCC 已授权，权限步骤固定 `verified:false`，**不把探测当验证**；重启依赖 `RESET_REBOOT_CONFIRM=1` 的人工确认；
- 自动登录默认不写；FileVault 开启/未知时不写；**不会自动关闭 FileVault，也不会自动改任何安全设置**；
- macOS 14+/Apple Silicon 的开机提示音没有可靠 CLI 键（候选键可能写了也没效果，JSON 里会标 `"reliable":false`）；
- FileVault 开着时自动登录不可行；
- `/etc/kcpassword` 的 XOR 混淆不是安全存储；
- plist 解析只支持 XML 格式的 LaunchAgent（安装脚本拷进去的就是 XML；用 `plutil -convert binary1` 转成二进制后脚本会判「无法解析」，请保持 XML）；plist 必须位于 `~/Library/LaunchAgents/com.cathe.rentagent.plist`；
- 关应用用的是 AppleScript `quit`，遇到带未保存对话框的应用可能弹窗/超时，超时后会 `killall -TERM`；仍有残留只记录、不阻塞重启；
- 这些逻辑目前只在 Git Bash 上用假命令做过回归（本机没有 macOS），**真机尚未验证**：首次启用前请先在真实 Mac 上 `dry-run`，再 `--apply --no-reboot` 分步确认，人工确认自动登录与权限后再 `--apply` 重启；FileVault 状态、自动登录是否生效、提示音、TCC 授权、重启结果都需要人工验收。

## 它上报什么、不上报什么

| 上报 | 不上报 |
|---|---|
| CPU / 内存 / 磁盘使用率 | 任何文件内容 |
| 网络累计收发**字节数** | 网络报文内容 |
| 对外连接**数量** | 连接的具体内容 |
| 邮件端口连接**数量** | 邮件内容 |
| 进程**名字** | 进程命令行参数（可能含密钥） |
| 设备编号 | 屏幕、剪贴板、浏览器记录 |
| **仅在收到交付待办时**：客户隔离重置结果（`passed` / 被清理路径 `items` / 固定 `reason` / `agentVersion` / `scriptVersion`） | 任何被清理文件的内容 |
| **仅在收到交付待办时**：交付编号、订单号、UU 协助 ID、当次验证码（直接回传服务器，落订单后发给客户） | UU 设备码以外的任何 UU 账号信息 |
| **仅在收到换新凭据待办时**：订单号、释放原因（`rotate.orderId/reason`）与换码结果（`rotated` / 固定短语 `error`） | UU 换出来的新验证码；新码只留在 UU 端，不回传、不打印 |

除了「收到交付待办后上报重置结果、回传当次凭据」和「收到换新凭据待办后回传换码结果」这几条，没有别的数据出机器；它们分别属于交付流程与到期/退租/退款的凭据作废流程，写在《服务协议》里。
**改脚本时不要越过这条线。** 可选的交付收尾 `handover-macos.sh` 全程只在本机操作，**不向服务器发送任何请求**；它的单行 JSON 只写到本机 stdout（也就是 launchd 日志），里面没有密码、没有凭据。

## 安全边界（凭据）

- 协助 ID / 验证码只在本次进程内存里出现，**不写日志、不写 stderr、不落任何文件**；
- **设备 token 不再进 curl 命令行参数**：发包前把认证头写进 `mktemp -d` 创建的私有目录（0700）里的 `curl-auth.conf`（0600），curl 用 `-K` 读取；命令行里只有随机临时路径，不含 token。脚本正常退出、失败或收到 INT/TERM/HUP 都由 `trap` 删除临时目录；硬杀（SIGKILL/断电）不在 trap 覆盖范围内，依赖系统临时目录清理策略；
- 协助 ID / 验证码与重置、交付、换码请求体只通过 **stdin** 交给 `jq` / `curl`，不出现在命令行参数、不落盘；
- 日志里只有固定事件名，例如 `交付：读取协助 ID 失败，跳过本次交付`、`交付：凭据已回传，后台会发给客户`，不带任何凭据、不带 CLI 原始输出；
- 心跳响应原文、重置脚本的 stdout JSON、重置结果/交付/换码的请求体和响应体一律只解析、不写日志。`items` 里只有路径，不含凭据或 `rent-agent.env` 内容；
- `--dry-run` 在发心跳之前就退出，**不执行交付、不跑重置、不读取任何 UU 凭据**；
- 找不到重置脚本、重置未通过、重置结果上报失败、找不到 `uuyc-cli`、CLI 返回失败、凭据为空或超长、待办字段格式不对，都只记录固定事件并跳过本次交付，不影响指标上报；
- 交付流程里 `assist reset-code` 只调一次，回传重试只重复 POST，绝不重新刷新验证码；
- 换新凭据只按心跳里的 `rotate` 待办执行：**只校验 `data.code` 是否有效，不打印、不记录新码或 CLI 原始输出**；失败上报只带固定短语 `error`，不带 CLI stderr/原始返回；换码最多尝试 3 次、成功确认最多 POST 3 次、失败上报 POST 1 次，绝不阻塞后续心跳；
- 同一轮心跳同时有 `delivery` 和 `rotate` 时，交付已经 `reset-code` 换过新码就直接确认 `rotated:true`，不再重复刷新验证码；失败上报不清服务端待办，下一次心跳继续按上限重试；
- **自动登录密码**（`RESET_TARGET_PASSWORD`）：只在显式 `RESET_AUTOLOGIN=1` 时才用于生成 `/etc/kcpassword`；不打印、不写日志、不进 JSON、不放在命令行参数里；只允许从环境变量或 `~/.rent-agent/rent-agent.env`（600）读取；kcpassword 临时文件用 `trap` 清理；
- **自动登录默认不写**：未设 `RESET_AUTOLOGIN=1` 时只检测 FileVault 并提示人工配置；**绝不自动关闭 FileVault、不改安全设置**；
- 权限步骤只报告可读性（固定 `verified:false`），不把 `ls` 可读算作 TCC 已授权/已验证；
- 交付收尾只在整条交付链成功后执行；`RESET_HANDOVER` 默认关闭，未开时行为与旧版完全一致；`--apply` 要重启时必须有人工确认 `RESET_REBOOT_CONFIRM=1`，缺确认一律不重启（fail closed）；`--apply --no-reboot` 不需要确认；
- 两个交付脚本（`reset-macos.sh`、`handover-macos.sh`）和代理都兼容 macOS 自带的 **bash 3.2**（不用关联数组、`mapfile`、`${var^^}`、`&>>` 等新语法）。

## 常见问题

**Q: 上报返回「设备认证失败」**

token 不对或已被重置。到后台重新下发一个，更新 `rent-agent.env`。

**Q: 想确认服务端收到了**

在 `/rent/admin/` 的设备台账里，会显示实时 CPU 和上行流量。

**Q: 后台发起了交付，但客户没收到邮件**

看设备日志里有没有 `交付：` 开头的行：

- `找不到客户隔离重置脚本` → 确认 `~/.rent-agent/reset-macos.sh` 存在且权限 700（和 `rent-agent.sh` 同目录）；
- `客户隔离重置未通过` → 手动跑 `~/.rent-agent/reset-macos.sh --dry-run` 看计划，再跑 `--apply` 看残留原因；
- `重置结果上报失败` → 检查网络和 `rent-agent.env` 里的 token；服务端也会拒收没有有效重置结果的交付；
- `找不到可用的 uuyc-cli` → 确认 CLI 路径（`UUYC_CLI`）；
- `读取协助 ID 失败` / `刷新验证码失败` → 在设备上手动跑对应命令排查，再让管理员重新发起；
- `交付凭据未能上报，请到后台人工处理` → 凭据已生成但没上去，到后台核对订单并人工补发。

**Q: 客户已经收到凭据了，但机器没有重启（收尾没执行）**

按顺序检查：

- 日志里有没有 `交付收尾：` 开头的行？没有就是没开开关：`~/.rent-agent/rent-agent.env` 里加 `RESET_HANDOVER=1` 后 `launchctl kickstart -k gui/$(id -u)/com.cathe.rentagent`；
- `交付收尾：找不到 handover-macos.sh，跳过本次收尾` → 把脚本装到 `~/.rent-agent/handover-macos.sh`；
- `交付收尾：前置检查未通过或重启失败，未重启` → 手动跑 `~/.rent-agent/handover-macos.sh --apply --no-reboot --reset-json <上次重置结果>` 看哪一步 `ok:false`。常见原因：
  - **没设 `RESET_REBOOT_CONFIRM=1`**（缺人工确认，fail closed；日志会显示重启失败，`steps.reboot.reason` 含 `RESET_REBOOT_CONFIRM`）；
  - 数据没清干净（例如设了 `RESET_WIPE_USER_DATA=0`，六个用户目录仍在且不在 `items` 里）；
  - 自启动没注册（plist 不在 `~/Library/LaunchAgents/com.cathe.rentagent.plist`，或没有 `launchctl bootstrap` 加载）；
  - sudo 不是 NOPASSWD，或 sudoers 漏了 `/usr/bin/true`（探测失败；JSON 的 `sudoersSuggested` 有完整建议行）。
- `交付收尾：前置检查通过，未发起重启` → 正常（`RESET_HANDOVER=dry-run` 或 `RESET_HANDOVER_NO_REBOOT=1`）。
- 另：默认不写自动登录（不设 `RESET_AUTOLOGIN=1`）；如果客户开机没有自动登录，请人工在「系统设置 → 用户与群组 → 自动登录」配置（或 opt-in 后重跑），确认后再设 `RESET_REBOOT_CONFIRM=1`。

**Q: 到期 / 退租 / 退款后，怎么确认机器上的旧验证码已经失效？**

看设备日志里有没有 `换新凭据：` 开头的行：

- `换新凭据：已换新码` → 本轮已调过 `assist reset-code`，旧码已经失效；
- `换新凭据：新码已生效并上报` → 服务端已确认，设备记录写了 `uuRotatedAt`、订单写了 `uuCredentialsRotatedAt`，待办清掉；
- `换新凭据：刷新验证码失败，上报失败结果` → 已上报 `rotated:false`，服务端保留待办；常见原因：UU 没登录（重置清 keychain 后需要重新登录）、没装/找不到 `uuyc-cli`。下一次心跳会继续重试；
- `换新凭据：新码已生效，但结果上报失败，下次心跳重试` → 新码已经生成（旧码已失效），只是确认没送到服务端；下一次心跳会再跑一次换码流程，不用人工处理；
- 后台订单导出里可以看 `uuRotatePending`（是否还有待机器执行的轮换）与 `uuCredentialsRotatedAt`（机器换码完成时间）；设备记录里对应 `uuRotatePending` / `uuRotatedAt`。

**Q: 日志里为什么看不到验证码？**

故意的。日志可能被转发、被工单系统收录，凭据只走订单和客户邮件，不在日志里留痕。换新凭据换出来的新验证码也一样：只做有效性校验，不打印、不上报。

## 安全提醒

- `rent-agent.env` 里是设备 token，**不要提交到任何仓库**，不要发给别人
- token 只能上报，不能读订单、不能改数据
- 如果 token 泄露了，后台重新下发一个，旧的立刻失效
- 转发日志前先扫一眼：正常情况下日志里不该有任何 6 位验证码或协助 ID

## 开发验证

```bash
bash -n scripts/rent-agent/rent-agent.sh
bash -n scripts/rent-agent/reset-macos.sh
bash -n scripts/rent-agent/handover-macos.sh
bash -n scripts/rent-agent/install-ai-tools.sh
node --test scripts/rent-agent/rent-agent.test.cjs
node --test scripts/rent-agent/reset-macos.test.cjs
node --test scripts/rent-agent/handover-macos.test.cjs
node --test scripts/rent-agent/install-ai-tools.test.cjs
node --test "scripts/rent-agent/*.test.cjs"   # 四个测试一起跑
```

`rent-agent.test.cjs` 使用隔离目录和模拟命令（`curl`、`uuyc-cli`、`jq`、`reset-macos.sh`、`handover-macos.sh` 都是 mock），覆盖：

- dry-run 不调用网络、不执行重置、不读取 UU 凭据、不输出 token；
- 正常上报的请求体只有设备编号和指标；设备 token 只经 `0600` 的 `-K` 临时配置文件作为请求头发送，不出现在任何 curl argv/输出里；认证临时文件与私有目录在退出、认证失败、其他失败后都清理（POSIX 断言 0600/0700）；token 含引号/换行/空白等危险字符或 `TMPDIR` 不可用时 fail closed，不发请求、不打印 token；
- 心跳响应原文不写日志：成功 / 设备认证失败（退出 2）/ 其他失败（退出 1）只记固定结果事件；响应里带标记字段也不会出现在 stdout/stderr；
- 心跳没有 `delivery` 时不调用 `uuyc-cli`、不执行重置脚本、不上报重置结果；
- 有 `delivery` 时先执行重置脚本并上报重置结果，通过后才按顺序调用一次 `assist id`、一次 `reset-code`，然后回传凭据；
- 重置未通过时仍上报结果，但不碰 UU 凭据、不回传凭据，日志输出固定放弃事件，退出码仍是 0；
- 重置结果上报失败（curl 失败 / 服务端 `ok:false`）时放弃交付，不碰 UU 凭据；
- 找不到重置脚本时记固定事件、上报合成的失败结果、放弃交付；
- 回传失败重试时不会重复执行 `reset-code`；3 次都失败时输出固定人工提示；
- 心跳带 `rotate` 时按「`report` → `reset-code` → `/device/rotate`」顺序执行并回传 `{deviceId, rotated:true}`，新码不出现在输出里；
- 心跳不带 `rotate` 时不调 `reset-code`、不 POST `/device/rotate`；
- `reset-code` 失败时单轮最多尝试 3 次并上报 `{deviceId, rotated:false, error}`；下一次心跳仍能正常换码并确认；
- 同一轮心跳同时有 `delivery` 与 `rotate` 时，交付换过新码后只再 POST 一次 `rotated:true`，不会第二次调 `reset-code`；
- 换码成功后确认 POST 失败只重试 POST（最多 3 次），不会重新刷新验证码；找不到 `uuyc-cli` 时上报 `rotated:false` 且退出码仍是 0；
- 协助 ID / 验证码不出现在 stdout、stderr 和命令行参数里；设备 token 不出现在 stdout/stderr/任何 curl 参数里；
- 源码守卫：不存在 `-H "Authorization: Bearer ${RENT_DEVICE_TOKEN}"`，5 处 curl 都用 `-K "$AUTH_CONFIG"`；不存在 `log "上报结果：$resp"`；认证临时文件有 `trap ... EXIT/INT/TERM/HUP` 清理；
- `RESET_HANDOVER` 默认关闭；=1 时在凭据回传成功后才调用 `handover-macos.sh --apply` 并带上重置 JSON；dry-run 时调用收尾但不带 `--apply`；凭据回传失败时**不**调用（避免重启循环）；
- 脚本不含 bash 4+ 专有语法（保持 bash 3.2 兼容）。

`handover-macos.test.cjs` 用 `BASH_ENV` 注入假 `uname/id/sw_vers/osascript/killall/launchctl/fdesetup/dscl/defaults/nvram/sudo/shutdown`，在临时 HOME / TMPDIR 上验证：

- `bash -n`、bash 3.2 兼容扫描、handover 与 README 的站点托管副本都与 `scripts/rent-agent/` 逐字节一致；
- dry-run 不关应用、不写偏好、不写 `/etc/kcpassword`、不重启，输出带 `dryRun:true`；硬前置失败（重置不是 `passed:true`、自启动未注册、sudo 不可用）时 `passed:false` 并非零退出；
- dry-run 无 HOME 时用只读 `dscl` 补全 `/Users/rent`（不写任何东西）；无 HOME 且无 dscl 时 fail closed；
- 重置结果不是 `passed:true`、或用户目录还在且不在 `items` 里时拒绝收尾（不关应用、不重启）；
- 关闭应用时排除 Finder / Dock / SystemUIServer / loginwindow / 自己终端；先 `quit`，关不掉再 `killall -TERM`，结果写进 `closed/failed`；
- 自启动项缺失、`ProgramArguments` 指向不存在脚本时不重启；`launchctl print` 失败时用 `launchctl list` 兜底；plist 只放在 `~/.rent-agent/` 时不通过（只认 `~/Library/LaunchAgents/`）；
- 权限步骤只报告、固定 `verified:false`，`ls` 可读不算 TCC 已授权；
- 自动登录默认不写（即使有密码）；`RESET_AUTOLOGIN=1` 才写；FileVault 开启时跳过且不调用 `fdesetup disable`；`kcpassword` 用已知向量 `"short"` → `0ee13d51a6bcddeaa3b91f7d`、12 字节密码 → 24 字节校验，密码不出现在 stdout/stderr/JSON，临时文件成功/失败路径都不残留；
- 重启缺 `RESET_REBOOT_CONFIRM=1` 时 `passed:false`、非零退出、不执行 shutdown；提供确认后才发起重启；`--no-reboot` 不需要确认也不重启；
- `sudo -n /usr/bin/true` 探测；sudo 不可用时输出含 `/usr/bin/true` 的 `sudoersSuggested` 且不重启；非 macOS 上 `--apply` fail closed；
- `rent-agent.env` 里的 `RESET_AUTOLOGIN=1` / `RESET_REBOOT_CONFIRM=1` 会被 handover 自己读取（不依赖 export）；
- 开机提示音按 Apple Silicon/macOS 14+ 与 Intel 两条路径分别尝试并记录；
- README 守卫：plist 路径与安装命令、wipe 默认与不可逆警告、自动登录 opt-in / 重启确认、README 与脚本副本一致。

`reset-macos.test.cjs` 在临时 HOME（哨兵文件 + 受保护的 `rent-agent.env`）上验证：

- `bash -n` 语法检查、bash 3.2 兼容扫描；`reset-macos.sh` 与站点托管副本逐字节一致；
- dry-run 的最后一行 stdout 是合法 JSON：`passed:false`（输出不含 `dryRun` 字段），哨兵文件和 `rent-agent.env` 全部保留；手动 `--apply` 默认不纳入六个用户目录，加 `--wipe-user-data` 才纳入；
- 在非 macOS 上 `--apply` fail closed：非零退出、`passed:false`、不删除任何东西；
- 未知参数 fail closed。

`install-ai-tools.test.cjs` 在临时 HOME / TMPDIR 里用 mock 的 `curl`、`hdiutil`、`ditto`、`codesign`、`shasum`、`tar`、`node`、`npm` 验证（全部离线，不下载真实安装包、不碰真实 `/Applications`）：

- `bash -n`、bash 3.2 兼容扫描；脚本、plist、README、离线入口与构建器的站点托管副本都与 `scripts/rent-agent/` 逐字节一致；
- plist 结构（独立 Label、`StartInterval=3600`、`RunAtLoad`、`--apply --quiet`、日志、`Background` / `LowPriorityIO` / `Nice 10`）、注释里没有非法的 `--`、不含真实用户名或凭据；README 写清安装/升级/卖点/限制/卸载与未核实项；
- `--check`：全部已装退出 0；全部缺失退出 10 且不联网、不创建应用；x64 上 DSH 桌面报「不支持」并退出 10；`~/.claude/local/claude` 不会被误判成 `dsh`；
- `--apply`：全部已装时跳过（不调 `curl` / `hdiutil` / `codesign`）；只补缺失项、不覆盖已装 CLI；
- `--apply --cli-only`：Codex 安装器拿到 `CODEX_NON_INTERACTIVE=1` / `CODEX_RELEASE` / `CODEX_INSTALL_DIR`；Claude 安装器默认不带 target、显式 target 时透传；安装器退出 0 但找不到命令记为失败；
- DSH CLI：私有 Node 下载 + SHA-256 校验 + 解压 + `npm --prefix` 安装 `@deepseek-ai/dsh@0.3.0-rc.2`，npm 运行时 `node` 指向私有 Node；SHA-256 不匹配时失败且不调用 npm；
- 桌面端：arm64 使用三个官方 URL（Claude 从 `RELEASES.json` 的 `.zip` 推导 `.dmg`），`hdiutil attach -readonly` 后校验 `codesign --verify --deep --strict` 与 Team ID，挂载点和暂存副本各校验一次；x64 不下载/不安装 DSH 桌面、Codex 选 `Codex-latest-x64.dmg`；非 HTTPS 覆盖地址被拒绝；签名失败、Team ID 不匹配、DMG 找不到应用、复制后校验失败都不落盘并清理暂存；挂载点无法卸载时不递归删除挂载内容；
- 凭据：`RENT_DEVICE_TOKEN` / `RESET_TARGET_PASSWORD` 不会传给安装器、`rent-agent.env` 不被读取/改写；失败日志会脱敏 Bearer、API key、password、token、带账号的代理 URL、`AKIA` / `xoxb-` / `ghp_` / `sk-` 等并保留普通诊断行；
- 锁：已有安装任务运行时跳过且不删锁；PID 被复用时回收陈旧锁；PID 已死时回收；读不到命令行时保守跳过；失败退出后释放锁；
- PATH：`--apply --cli-only` 会写 shell PATH（幂等、带标记），`--desktop-only` 不写；`AI_TOOLS_SKIP_PROFILE=1` 可关闭。
- 离线模式（全部 mock，不联网）：`--check --offline` 会校验 `payload/SHA256SUMS`、必需文件、不调用 curl/npm、缺工具返回 10；`--apply --offline` 从 payload 安装 Node（tar 解压）、三套 CLI（npm `--offline --cache --registry ... --include=optional --ignore-scripts --userconfig ...`）和三个 DMG，全程不调用 curl；`--desktop-only --offline` 不调用 npm/curl；x64 使用 `Codex-x86_64.dmg` 并跳过 DSH 桌面；`HAS_DSH_DESKTOP=0` 的 arm64 包跳过 DSH 桌面；另一个任务持锁时离线安装退出 75（不误报成功）；SHA-256 校验失败、架构不匹配、找不到 payload、清单漏列必需文件都退出 3 且不安装；`--offline --check/--apply` 默认找脚本同目录 `payload/`，也可用 `--bundle` 指定。
- 离线构建器：`build-ai-tools-offline.ps1 -DryRun` 在 Windows 下能启动并报告计划（Node/npm 缓存/DMG/输出）；`-PrepOnly`（测试用）验证 WorkRoot 与空 npmrc 的创建顺序；文件必须带 UTF-8 BOM（PS 5.1 读中文）；真实下载、npm 缓存构建/回放、zip 打包已在本机实际跑通（2026-12-16，见「离线安装包」）。自动化测试仍覆盖 `Set-ZipUnixHost` 的 zip 属性、BOM、DryRun/PrepOnly 与打包后校验。

四个测试都不连接服务器、不访问真实 Mac，也**不会对真实用户主目录执行 `--apply`**。在 Windows 上跑时，用 `TEST_BASH` 指定 Git Bash 的绝对路径。**2026-12-16 已在真实 Mac mini（arm64）验证：构建器真实下载 / npm 缓存构建与离线回放 / zip 产出、AI 工具离线安装、三套 CLI `--version`、`--check`、LaunchAgent 加载、三个 DMG 的挂载 + 签名 + Team ID、rent-agent 5.0。仍尚未验证：FileVault、自动登录、TCC 权限、提示音、重启结果，以及 AI 应用首次启动 / 登录 / 自动更新、Intel x64 路径。**
