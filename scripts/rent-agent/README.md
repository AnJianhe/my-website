# Mac mini 上报代理（rent-agent）

放在韩国那台 Mac mini 上，每 5 分钟跑一次，做两件事：

1. **运行指标**（CPU / 内存 / 磁盘 / 网络流量 / 对外连接数 / 邮件端口连接 / 进程名）→ 服务器判断有没有被拿去做挖矿、扫描、发垃圾邮件；
2. **交付待办**：心跳响应里带 `delivery` 时，先执行一次**客户隔离重置**（`reset-macos.sh --apply`）并把结果上报服务器，通过后才刷新一次 UU 远程验证码并回传给服务器，客户就能收到协助 ID 和验证码。

没有交付待办时，脚本只上报指标，行为和以前完全一致。

> **重置是「部分隔离」，不是「保证隔离 / 彻底清除」**：它只降低上一租客的用户级数据残留，见下文[「交付前客户隔离重置」](#交付前客户隔离重置部分隔离不是保证)。

## 安装（在那台 Mac 上执行）

### 1. 装依赖

```bash
# jq 用来拼 JSON
brew install jq
```

`uuyc-cli` 是 UU 远程自带的命令行工具，交付时才用到，默认路径 `/usr/local/bin/uuyc-cli`；装在别处时在 `rent-agent.env` 里加 `UUYC_CLI=/实际/路径`。

客户隔离重置脚本 `reset-macos.sh` 只用 macOS 自带的 bash + coreutils，不需要 jq / python / node。

### 2. 放脚本

```bash
mkdir -p ~/.rent-agent
# 把 rent-agent.sh、reset-macos.sh 和 com.cathe.rentagent.plist 拷进 ~/.rent-agent/
chmod 700 ~/.rent-agent/rent-agent.sh ~/.rent-agent/reset-macos.sh
```

`reset-macos.sh` 必须和 `rent-agent.sh` 放在同一目录（交付前重置会按同目录查找，找不到就放弃本次交付）。

**升级（不重装、不动 token）**：代理 v3 起交付依赖 `reset-macos.sh`，两个脚本都要更新。两个文件都托管在本站，GitHub raw 在国内经常被连接重置，所以优先用这两个地址：

- <https://mycathe.com/rent/agent/rent-agent.sh>
- <https://mycathe.com/rent/agent/reset-macos.sh>

```bash
curl -fsSL https://mycathe.com/rent/agent/rent-agent.sh -o /tmp/rent-agent.sh && shasum -a 256 /tmp/rent-agent.sh
curl -fsSL https://mycathe.com/rent/agent/reset-macos.sh -o /tmp/reset-macos.sh && shasum -a 256 /tmp/reset-macos.sh
# 哈希与仓库 scripts/rent-agent/ 下同名文件一致时再装
install -m 700 /tmp/rent-agent.sh ~/.rent-agent/rent-agent.sh
install -m 700 /tmp/reset-macos.sh ~/.rent-agent/reset-macos.sh
rm -f /tmp/rent-agent.sh /tmp/reset-macos.sh
launchctl kickstart -k gui/$(id -u)/com.cathe.rentagent
```

装完 5 分钟内，后台设备台账的「最后心跳」下面会出现 **代理 v3**（`agentVersion` 字段就是脚本里的 `AGENT_VERSION`，v3 = 交付前必须先完成客户隔离重置）；一直没出现说明还是在跑旧脚本。

> 终端里粘贴时如果报 `zsh: bad pattern: '[200~curl`，说明粘贴带了 bracketed-paste 控制字符，先手动输入 `unset zle_bracketed_paste` 再粘贴。

### 3. 写配置

```bash
cat > ~/.rent-agent/rent-agent.env <<'EOF'
RENT_DEVICE_ID=mini-01
RENT_DEVICE_TOKEN=这里粘贴后台下发的 64 位 token
RENT_API_BASE=https://mycathe.com
EOF
chmod 600 ~/.rent-agent/rent-agent.env
```

> token 从后台 `/rent/admin/` 的设备台账「下发 token」拿到，只显示一次。
> 这个文件权限必须是 600，否则任何本地账户都能读到。

### 4. 先手动跑一次

```bash
~/.rent-agent/rent-agent.sh --dry-run   # 只打印指标 payload，不打印 token 或 UU 凭据，不发请求
~/.rent-agent/rent-agent.sh --uu-check  # 只读检查 UU 是否已登录（会跑一次 assist id，不上报、不重置）
~/.rent-agent/reset-macos.sh            # 只打印客户隔离重置计划（dry-run，默认不删除任何文件）
~/.rent-agent/rent-agent.sh             # 真跑一次（没有交付待办时不会执行重置）
```

看到 `上报结果：{"ok":true,...}` 就说明通了。重置脚本的默认模式永远是 dry-run，真正清理只由代理在交付时以 `--apply` 调用。

**心跳里的进程名只能说明「UU 在跑」，说明不了「UU 已登录」**。要确认登录态就跑 `--uu-check`：

- 已登录：`OK：UU 已登录，协助 ID XXXX***（长度 12）`（只打前 4 位，不打印完整协助 ID）
- 没登录 / 未授权：`UU 未登录或 CLI 调用失败（exit 1）`
- CLI 不在：`找不到可执行的 uuyc-cli：/usr/local/bin/uuyc-cli`

它用的是交付时那条一模一样的命令（`uuyc-cli assist id --json`），所以「这里 OK」= 真交付时能出码。

### 5. 装成定时任务

```bash
# 先把 plist 里的 REPLACE_ME 换成你的用户名
sed -i '' "s/REPLACE_ME/$(whoami)/g" ~/.rent-agent/com.cathe.rentagent.plist

launchctl load ~/.rent-agent/com.cathe.rentagent.plist
launchctl start com.cathe.rentagent
```

查看日志：

```bash
tail -f ~/.rent-agent/rent-agent.log
```

卸载：

```bash
launchctl unload ~/.rent-agent/com.cathe.rentagent.plist
```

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

## 交付流程（心跳驱动）

交付不是定时任务，也没有独立进程：**管理员在后台发起交付后，设备下一次心跳（≤ 5 分钟）才会拿到待办**。

1. 管理员在后台订单卡片点「发起交付」→ 服务端写设备待办 `dly:<设备号>`，状态 `pending`；
2. 设备心跳 `POST /rent/api/device/report`，响应里多一个字段：

   ```json
   {"ok":true, "risk":{...}, "delivery":{"deliveryId":"…16 位十六进制…", "orderId":"…16 位十六进制…"}}
   ```

   没有待办时响应里没有 `delivery`，脚本不执行重置、不碰 UU 凭据，和纯指标上报完全一样；
3. 脚本按顺序执行（都在 `run_delivery()` 里）：

   | # | 步骤 | 命令 / 请求 | 说明 |
   |---|---|---|---|
   | 0 | 客户隔离重置 | `~/.rent-agent/reset-macos.sh --apply` | 最后一行 stdout 是结果 JSON；不存在/不可执行视为失败 |
   | 0b | 上报重置结果 | `POST /rent/api/device/reset`，body `{deviceId, deliveryId, passed, items, reason, agentVersion:"3", scriptVersion:"reset-macos-1"}` | 服务端只认 `{"ok":true}`；请求/响应都不写日志 |
   | 1 | 取协助 ID | `/usr/local/bin/uuyc-cli assist id --json` → `data.assistId` | 失败只记固定事件 |
   | 2 | 刷新验证码 | `/usr/local/bin/uuyc-cli assist reset-code --json` → `data.code` | **只调一次，失败不重试**（重试等于连续刷新凭据） |
   | 3 | 回传凭据 | `POST /rent/api/device/delivery`，Bearer 设备 token，body `{deviceId, deliveryId, assistId, code}` | 失败用**同一份凭据**最多再试 2 次（共 3 次） |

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

## 交付前客户隔离重置（部分隔离，不是保证）

`reset-macos.sh` 在每次交付前清掉上一租客的**用户级**数据。**这是部分隔离，只用于降低上一租客的数据残留，不能保证隔离或彻底清除**：

- **默认 dry-run**：不带参数或 `--dry-run` 只打印计划、不删除、不移动任何文件；只有代理在交付时才会加 `--apply`。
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

**要不要连租客的文件一起清（默认不清）**：默认只清登录态、会话、凭据和历史，**不动**租客主目录下的
`Documents / Downloads / Desktop / Movies / Music / Pictures`。要连文件一起清，用：

```bash
# 临时一次
./reset-macos.sh --apply --wipe-user-data

# 或者让代理每次交付都带上（写进 rent-agent.env，代理会自动继承）
echo 'RESET_WIPE_USER_DATA=1' >> ~/.rent-agent/rent-agent.env
```

为什么默认不开：这台机器可能你自己也在用，默认开等于默认删真实数据。开启前先确认
`/Users/<租客账户>` 里的东西确实只是租客的。开启后这些路径会出现在重置结果的 `items` 里，后台看得见。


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

除了「收到交付待办后上报重置结果、回传当次凭据」这两条，没有别的数据出机器；这条是交付流程本身，写在《服务协议》里。
**改脚本时不要越过这条线。**

## 安全边界（凭据）

- 协助 ID / 验证码只在本次进程内存里出现，**不写日志、不写 stderr、不落任何文件**；
- 凭据只通过 **stdin** 交给 `jq` 和 `curl`，不出现在命令行参数里（`ps` 看不到）；
- 日志里只有固定事件名，例如 `交付：读取协助 ID 失败，跳过本次交付`、`交付：凭据已回传，后台会发给客户`，不带任何凭据、不带 CLI 原始输出；
- 重置脚本的 stdout JSON 只解析、不写日志；重置结果上报的请求体和响应体也不写日志。`items` 里只有路径，不含凭据或 `rent-agent.env` 内容；
- `--dry-run` 在发心跳之前就退出，**不执行交付、不跑重置、不读取任何 UU 凭据**；
- 找不到重置脚本、重置未通过、重置结果上报失败、找不到 `uuyc-cli`、CLI 返回失败、凭据为空或超长、待办字段格式不对，都只记录固定事件并跳过本次交付，不影响指标上报；
- 同一轮心跳里 `assist reset-code` 最多执行一次；回传重试只重复 POST，绝不重新刷新验证码；
- 两个脚本都兼容 macOS 自带的 **bash 3.2**（不用关联数组、`mapfile`、`${var^^}`、`&>>` 等新语法）。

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

**Q: 日志里为什么看不到验证码？**

故意的。日志可能被转发、被工单系统收录，凭据只走订单和客户邮件，不在日志里留痕。

## 安全提醒

- `rent-agent.env` 里是设备 token，**不要提交到任何仓库**，不要发给别人
- token 只能上报，不能读订单、不能改数据
- 如果 token 泄露了，后台重新下发一个，旧的立刻失效
- 转发日志前先扫一眼：正常情况下日志里不该有任何 6 位验证码或协助 ID

## 开发验证

```bash
bash -n scripts/rent-agent/rent-agent.sh
bash -n scripts/rent-agent/reset-macos.sh
node --test scripts/rent-agent/rent-agent.test.cjs
node --test scripts/rent-agent/reset-macos.test.cjs
```

`rent-agent.test.cjs` 使用隔离目录和模拟命令（`curl`、`uuyc-cli`、`jq`、`reset-macos.sh` 都是 mock），覆盖：

- dry-run 不调用网络、不执行重置、不读取 UU 凭据、不输出 token；
- 正常上报的请求体只有设备编号和指标，认证 token 只放在请求头；
- 心跳没有 `delivery` 时不调用 `uuyc-cli`、不执行重置脚本、不上报重置结果；
- 有 `delivery` 时先执行重置脚本并上报重置结果，通过后才按顺序调用一次 `assist id`、一次 `reset-code`，然后回传凭据；
- 重置未通过时仍上报结果，但不碰 UU 凭据、不回传凭据，日志输出固定放弃事件，退出码仍是 0；
- 重置结果上报失败（curl 失败 / 服务端 `ok:false`）时放弃交付，不碰 UU 凭据；
- 找不到重置脚本时记固定事件、上报合成的失败结果、放弃交付；
- 回传失败重试时不会重复执行 `reset-code`；3 次都失败时输出固定人工提示；
- 协助 ID / 验证码不出现在 stdout、stderr 和命令行参数里；
- 脚本不含 bash 4+ 专有语法（保持 bash 3.2 兼容）。

`reset-macos.test.cjs` 在临时 HOME（哨兵文件 + 受保护的 `rent-agent.env`）上验证：

- `bash -n` 语法检查、bash 3.2 兼容扫描；
- dry-run 的最后一行 stdout 是合法 JSON（恰好 `passed/items/reason` 三个字段），`passed:false`，哨兵文件和 `rent-agent.env` 全部保留；
- 在非 macOS 上 `--apply` fail closed：非零退出、`passed:false`、不删除任何东西；
- 未知参数 fail closed。

两个测试都不连接服务器、不访问真实 Mac，也**不会对真实用户主目录执行 `--apply`**。在 Windows 上跑时，用 `TEST_BASH` 指定 Git Bash 的绝对路径。