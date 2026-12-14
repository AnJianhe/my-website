# Mac mini 上报代理（rent-agent）

放在韩国那台 Mac mini 上，每 5 分钟跑一次，做这几件事：

1. **运行指标**（CPU / 内存 / 磁盘 / 网络流量 / 对外连接数 / 邮件端口连接 / 进程名）→ 服务器判断有没有被拿去做挖矿、扫描、发垃圾邮件；
2. **交付待办**：心跳响应里带 `delivery` 时，先执行一次**客户隔离重置**（`reset-macos.sh --apply`）并把结果上报服务器，通过后才刷新一次 UU 远程验证码并回传给服务器，客户就能收到协助 ID 和验证码；
3. **换新凭据**：心跳响应里带 `rotate` 时（订单**到期 / 客户退租 / 退款**后），调用 `uuyc-cli assist reset-code` 让旧验证码失效、换一个新码，再把结果回传服务器。新码只留在 UU 端，不打印；旧客户手上的验证码随即作废。见[「换新凭据」](#换新凭据到期--退租--退款后)。

没有任何待办时，脚本只上报指标，行为和以前完全一致。

另有**可选的「交付收尾」**（`handover-macos.sh`，默认关闭）：在整条交付链成功之后关闭所有前台应用、核对自启动与权限、尽力关闭开机提示音/配置自动登录，最后重启 Mac mini。见下文[「交付收尾」](#交付收尾handover-macossh重启整台机器)。

> **重置是「部分隔离」，不是「保证隔离 / 彻底清除」**：它只降低上一租客的用户级数据残留，见下文[「交付前客户隔离重置」](#交付前客户隔离重置部分隔离不是保证)。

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
mkdir -p ~/.rent-agent
# 把 rent-agent.sh、reset-macos.sh、com.cathe.rentagent.plist 拷进 ~/.rent-agent/
# 需要自动收尾重启时再把 handover-macos.sh 也拷进去（可选）
chmod 700 ~/.rent-agent/rent-agent.sh ~/.rent-agent/reset-macos.sh ~/.rent-agent/handover-macos.sh 2>/dev/null
```

`reset-macos.sh` 必须和 `rent-agent.sh` 放在同一目录（交付前重置会按同目录查找，找不到就放弃本次交付）。可选的 `handover-macos.sh` 也在同目录（开了 `RESET_HANDOVER` 才用，找不到只记固定事件、不影响交付）。

**升级（不重装、不动 token）**：代理 v3 起交付依赖 `reset-macos.sh`，两个脚本都要更新；代理 v5 起到期 / 退租 / 退款后还会自动换新 UU 验证码（同样依赖 `uuyc-cli`）；要用交付收尾就再加一个 `handover-macos.sh`。三个文件都托管在本站，GitHub raw 在国内经常被连接重置，所以优先用这三个地址：

- <https://mycathe.com/rent/agent/rent-agent.sh>
- <https://mycathe.com/rent/agent/reset-macos.sh>
- <https://mycathe.com/rent/agent/handover-macos.sh>（可选）

```bash
curl -fsSL https://mycathe.com/rent/agent/rent-agent.sh -o /tmp/rent-agent.sh && shasum -a 256 /tmp/rent-agent.sh
curl -fsSL https://mycathe.com/rent/agent/reset-macos.sh -o /tmp/reset-macos.sh && shasum -a 256 /tmp/reset-macos.sh
curl -fsSL https://mycathe.com/rent/agent/handover-macos.sh -o /tmp/handover-macos.sh && shasum -a 256 /tmp/handover-macos.sh
# 哈希与仓库 scripts/rent-agent/ 下同名文件一致时再装
install -m 700 /tmp/rent-agent.sh ~/.rent-agent/rent-agent.sh
install -m 700 /tmp/reset-macos.sh ~/.rent-agent/reset-macos.sh
install -m 700 /tmp/handover-macos.sh ~/.rent-agent/handover-macos.sh
rm -f /tmp/rent-agent.sh /tmp/reset-macos.sh /tmp/handover-macos.sh
launchctl kickstart -k gui/$(id -u)/com.cathe.rentagent
```

装完 5 分钟内，后台设备台账的「最后心跳」下面会出现 **代理 v5**（`agentVersion` 字段就是脚本里的 `AGENT_VERSION`，v5 = 交付前隔离重置 + 到期 / 退租 / 退款后换新 UU 验证码；v4 = 只有交付前隔离重置）；一直没出现说明还是在跑旧脚本。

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
~/.rent-agent/handover-macos.sh         # 只打印交付收尾计划（dry-run，不关应用、不写设置、不重启）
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

   没有交付待办时响应里没有 `delivery`，脚本不执行重置、不走交付流程（若同一响应里带 `rotate`，按[「换新凭据」](#换新凭据到期--退租--退款后)处理）；
3. 脚本按顺序执行（都在 `run_delivery()` 里）：

   | # | 步骤 | 命令 / 请求 | 说明 |
   |---|---|---|---|
   | 0 | 客户隔离重置 | `~/.rent-agent/reset-macos.sh --apply` | 最后一行 stdout 是结果 JSON；不存在/不可执行视为失败 |
   | 0b | 上报重置结果 | `POST /rent/api/device/reset`，body `{deviceId, deliveryId, passed, items, reason, agentVersion:"5", scriptVersion:"reset-macos-1"}` | 服务端只认 `{"ok":true}`；请求/响应都不写日志 |
   | 1 | 取协助 ID | `/usr/local/bin/uuyc-cli assist id --json` → `data.assistId` | 失败只记固定事件 |
   | 2 | 刷新验证码 | `/usr/local/bin/uuyc-cli assist reset-code --json` → `data.code` | **只调一次，失败不重试**（重试等于连续刷新凭据） |
   | 3 | 回传凭据 | `POST /rent/api/device/delivery`，Bearer 设备 token，body `{deviceId, deliveryId, assistId, code}` | 失败用**同一份凭据**最多再试 2 次（共 3 次） |
   | 4（可选） | 交付收尾 | `~/.rent-agent/handover-macos.sh --apply --reset-json <重置结果>` | 只有 `RESET_HANDOVER=1` **且**上面全部成功时才执行；会关应用、写自动登录/提示音设置并重启，见[「交付收尾」](#交付收尾handover-macossh重启整台机器) |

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


## 交付收尾（handover-macos.sh，重启整台机器）

交付链（重置 → 重置结果上报 → 凭据回传）全部成功之后，可选的 `handover-macos.sh` 按固定顺序把机器收尾成「下一位客户开机即可用」的状态：

1. **核对数据已清**：读 `reset-macos.sh --apply --wipe-user-data` 的结果 JSON，要求 `passed:true`，并且 `Documents / Downloads / Desktop / Movies / Music / Pictures` 六个用户目录要么出现在 `items` 里（表示已清），要么现在已不存在；否则**拒绝继续**并给出原因。
2. **关闭所有前台应用**：`osascript` 枚举 `background only is false` 的进程，一次 AppleScript 里逐个 `quit`（优雅），超时后 `killall -TERM`；**排除** `Finder`、`Dock`、`SystemUIServer`、`loginwindow`、自己所在的终端（`TERM_PROGRAM`）、代理/重置/收尾脚本自身。关掉了哪些/哪些没关掉写进 JSON（应用没关掉不阻塞重启，重启本来就会强制关闭）。
3. **核对自启动注册**：`launchctl print gui/$(id -u)/com.cathe.rentagent`（失败再 `launchctl list`）+ plist 存在 + `ProgramArguments` 指向存在的 `.sh` + `RunAtLoad`/`StartInterval` 有有效值；**任一不通过就不重启**。
4. **权限（TCC）尽力检测**：`ls` `~/Library/Safari`、`~/Library/Mail`、`~/Library/Application Support/com.apple.TCC`、`~/Library/Messages` 和系统 TCC.db，把每个路径「存在/可读」写进 JSON。**脚本不能授予 TCC 权限**，只报告现状（见下）。
5. **开机提示音（best effort）**：按机型和系统版本尝试，结果写进 JSON；失败只记录，不影响收尾。
6. **开机自动登录（best effort + 前置检查）**：先 `fdesetup status` 检测 FileVault；开着就报告「不可行」并继续重启。关闭时写 `autoLoginUser` + `/etc/kcpassword`（600 root:wheel）。密码只从 `RESET_TARGET_PASSWORD` 或 `~/.rent-agent/rent-agent.env` 读，**不打印、不进 JSON、不进命令行参数**。
7. **重启**：所有前置检查通过后 `sudo /sbin/shutdown -r +1`（1 分钟后重启；失败再试 `sudo /sbin/reboot`），把「已发起重启」写进 JSON 后立即退出。

### 怎么开

默认**关闭**（`RESET_HANDOVER=0`，行为与旧版完全一致）。写进 `~/.rent-agent/rent-agent.env`：

```bash
RESET_HANDOVER=1              # 1 = 真执行（含重启）；dry-run = 只跑收尾的 dry-run，不重启
# RESET_HANDOVER_NO_REBOOT=1  # 分步验证用：关应用/写设置但不重启
# RESET_TARGET_PASSWORD=...   # 自动登录密码；handover 会自己读，不进代理日志/请求
```

**为什么放在「凭据回传成功」之后**：收尾会重启机器，如果在回传 UU 凭据之前重启，本轮协助 ID/验证码就丢了；更麻烦的是，一旦凭据一直回传失败，每次心跳都重启一次会变成重启循环。所以只有在整条交付链完成后才收尾。

服务端接口本期**不改**：`RESET_HANDOVER` 就是「服务端允许收尾」的本地占位。以后服务端在交付响应里返回允许字段（例如 `handover:true`）时，把 `rent-agent.sh` 里 `maybe_run_handover()` 的开关判断换成读那个字段即可，其它逻辑不用动。

### 手动 dry-run（建议第一次先在真机上看计划）

```bash
# 1) 先跑一次重置并保存结果（会真删数据！确认机器上确实只有租客数据）
~/.rent-agent/reset-macos.sh --apply --wipe-user-data | tail -n 1 > /tmp/reset.json

# 2) 只看收尾计划：不关应用、不写偏好、不重启
~/.rent-agent/handover-macos.sh --reset-json /tmp/reset.json

# 3) 真执行但不重启：关应用、写自动登录/提示音设置，便于分步验证
~/.rent-agent/handover-macos.sh --apply --no-reboot --reset-json /tmp/reset.json
```

最后一行 stdout 永远是单行 JSON，每一步都有 `ok` / `skipped` / `reason`。看到 `"passed":true` 且 `steps.reboot.initiated:true` 就表示已发起重启。

> `--apply` 会用 `id -un` 校验当前账户必须是租客账户（默认 `rent`）——收尾本来就该在租客账户下跑。用管理员账户手动验证时只能跑 dry-run（不加 `--apply`），或者 `su - rent` 后再跑。

### 必须人工做的四件事（脚本不能替代）

**① 给 handover 配 NOPASSWD sudo**（否则写自动登录/提示音/重启都会失败；`sudo -n true` 探测失败时，JSON 的 `sudoersSuggested` 里会给出建议行）：

```bash
# /etc/sudoers.d/rent-agent-handover（chmod 440 root:wheel，写完用 visudo -cf 校验）
rent ALL=(root) NOPASSWD: /sbin/shutdown -r +1
rent ALL=(root) NOPASSWD: /sbin/reboot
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

**② FileVault 必须关闭**（自动登录的前置条件）：`fdesetup status` 显示 `FileVault is On.` 时，预启动阶段必须输密码，**自动登录不可能**；handover 会直接报告「不可行」并继续重启，不会因此失败。要用自动登录：

```bash
fdesetup status                 # 确认是 FileVault is Off.
sudo fdesetup disable           # 关闭（会要求重启完成解密；这一步没有自动化）
```

**③ 开机提示音**：macOS 14+（含 Apple Silicon）系统设置里有「启动时播放声音」，但 **Apple 没有提供文档化的 CLI 键**；handover 会尽力写一个候选 `defaults` 键 + `nvram SystemAudioVolume=%00` 并读回，**但不能保证真的静音**。重启后仍然听到「噔」就人工关：

```text
系统设置 → 声音 → 关闭「启动时播放声音」
```

Intel 老机型（macOS 13 及以下）：脚本走 `sudo nvram StartupMute=%01` / `sudo nvram SystemAudioVolume=%00` 并读回 `nvram -p` 确认。Apple Silicon 上 `nvram` 写入通常无效，这是硬件/固件限制，不是脚本 bug。

**④ TCC 权限**（完全磁盘访问 / 屏幕录制）：无法用脚本授予。重置脚本要删 `~/Library/Safari` 之类受保护路径、收尾脚本要读它们，都需要人工给运行脚本的解释器授权：

```text
系统设置 → 隐私与安全性 → 完全磁盘访问权限 → ＋ → ⌘⇧G → 输入 /bin/bash
（手动在终端里跑时，Terminal / iTerm 本身也要加）
```

handover 只把这些路径的「存在/可读」写进 JSON（`steps.permissions.probes`），不声称能授权。

### 自动登录的安全含义（必读）

- **自动登录 = 物理接触机器的人直接进入已登录桌面**。这台机器是租给陌生人的：如果开机自动登录到租客账户，等于把「谁都能开机即用、无需密码」交出去。所以只有在**租客已经离开、数据已清、机器已经交给下一位客户**的窗口里才应该开启；这也是为什么 handover 必须排在重置之后。
- `/etc/kcpassword` 是**固定 key 的 XOR 混淆，不是加密**：任何能读 root 文件的人都能还原出密码。它只是让 macOS 自动登录流程拿到密码，不能当凭据保护。
- 密码只写在 `/etc/kcpassword`（600 root:wheel）和 `rent-agent.env`（600）里；不要写进任何日志、聊天记录或工单。
- 如果自动登录没生效：优先怀疑 FileVault、密码错误或 sudo 没配 NOPASSWD。可以手动在「系统设置 → 用户与群组 → 自动登录」重新设置一次，让 macOS 自己写一份正确的 `kcpassword`。

### 明确做不到 / 不可靠的部分

- TCC 权限不能用脚本授予，只能检测；
- macOS 14+/Apple Silicon 的开机提示音没有可靠 CLI 键（候选键可能写了也没效果，JSON 里会标 `"reliable":false`）；
- FileVault 开着时自动登录不可行；
- `/etc/kcpassword` 的 XOR 混淆不是安全存储；
- plist 解析只支持 XML 格式的 LaunchAgent（安装脚本拷进去的就是 XML；用 `plutil -convert binary1` 转成二进制后脚本会判「无法解析」，请保持 XML）；
- 关应用用的是 AppleScript `quit`，遇到带未保存对话框的应用可能弹窗/超时，超时后会 `killall -TERM`；仍有残留只记录、不阻塞重启；
- 这些逻辑目前只在 Git Bash 上用假命令做过回归（本机没有 macOS），真机第一次启用前请先 `dry-run`，再 `--apply --no-reboot` 分步确认。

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
- 凭据只通过 **stdin** 交给 `jq` 和 `curl`，不出现在命令行参数里（`ps` 看不到）；
- 日志里只有固定事件名，例如 `交付：读取协助 ID 失败，跳过本次交付`、`交付：凭据已回传，后台会发给客户`，不带任何凭据、不带 CLI 原始输出；
- 重置脚本的 stdout JSON 只解析、不写日志；重置结果上报的请求体和响应体也不写日志。`items` 里只有路径，不含凭据或 `rent-agent.env` 内容；
- `--dry-run` 在发心跳之前就退出，**不执行交付、不跑重置、不读取任何 UU 凭据**；
- 找不到重置脚本、重置未通过、重置结果上报失败、找不到 `uuyc-cli`、CLI 返回失败、凭据为空或超长、待办字段格式不对，都只记录固定事件并跳过本次交付，不影响指标上报；
- 交付流程里 `assist reset-code` 只调一次，回传重试只重复 POST，绝不重新刷新验证码；
- 换新凭据只按心跳里的 `rotate` 待办执行：**只校验 `data.code` 是否有效，不打印、不记录新码或 CLI 原始输出**；失败上报只带固定短语 `error`，不带 CLI stderr/原始返回；换码最多尝试 3 次、成功确认最多 POST 3 次、失败上报 POST 1 次，绝不阻塞后续心跳；
- 同一轮心跳同时有 `delivery` 和 `rotate` 时，交付已经 `reset-code` 换过新码就直接确认 `rotated:true`，不再重复刷新验证码；失败上报不清服务端待办，下一次心跳继续按上限重试；
- **自动登录密码**（`RESET_TARGET_PASSWORD`）：只用于生成 `/etc/kcpassword`，不打印、不写日志、不进 JSON、不放在命令行参数里；只允许从环境变量或 `~/.rent-agent/rent-agent.env`（600）读取；
- 交付收尾只在整条交付链成功后执行；`RESET_HANDOVER` 默认关闭，未开时行为与旧版完全一致；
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
- `交付收尾：前置检查未通过或重启失败，未重启` → 手动跑 `~/.rent-agent/handover-macos.sh --apply --no-reboot --reset-json <上次重置结果>` 看哪一步 `ok:false`（常见：数据没清干净、自启动没注册、sudo 不是 NOPASSWD）；
- `交付收尾：前置检查通过，未发起重启` → 正常（`RESET_HANDOVER=dry-run` 或 `RESET_HANDOVER_NO_REBOOT=1`）。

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
node --test scripts/rent-agent/rent-agent.test.cjs
node --test scripts/rent-agent/reset-macos.test.cjs
node --test scripts/rent-agent/handover-macos.test.cjs
node --test "scripts/rent-agent/*.test.cjs"   # 三个测试一起跑
```

`rent-agent.test.cjs` 使用隔离目录和模拟命令（`curl`、`uuyc-cli`、`jq`、`reset-macos.sh`、`handover-macos.sh` 都是 mock），覆盖：

- dry-run 不调用网络、不执行重置、不读取 UU 凭据、不输出 token；
- 正常上报的请求体只有设备编号和指标，认证 token 只放在请求头；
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
- 协助 ID / 验证码不出现在 stdout、stderr 和命令行参数里；
- `RESET_HANDOVER` 默认关闭；=1 时在凭据回传成功后才调用 `handover-macos.sh --apply` 并带上重置 JSON；dry-run 时调用收尾但不带 `--apply`；凭据回传失败时**不**调用（避免重启循环）；
- 脚本不含 bash 4+ 专有语法（保持 bash 3.2 兼容）。

`handover-macos.test.cjs` 用 `BASH_ENV` 注入假 `uname/id/sw_vers/osascript/killall/launchctl/fdesetup/defaults/nvram/sudo/shutdown`，在临时 HOME 上验证：

- `bash -n`、bash 3.2 兼容扫描、站点托管副本与 `scripts/rent-agent/` 逐字节一致；
- dry-run 不关应用、不写偏好、不写 `/etc/kcpassword`、不重启；
- 重置结果不是 `passed:true`、或用户目录还在且不在 `items` 里时拒绝收尾（不关应用、不重启）；
- 关闭应用时排除 Finder / Dock / SystemUIServer / loginwindow / 自己终端；先 `quit`，关不掉再 `killall -TERM`，结果写进 `closed/failed`；
- 自启动项缺失、`ProgramArguments` 指向不存在脚本时不重启；`launchctl print` 失败时用 `launchctl list` 兜底；
- FileVault 开启时自动登录跳过但继续重启；FileVault 关闭 + 有密码时按固定 key 做 XOR 校验 `/etc/kcpassword` 字节，密码不出现在 stdout/stderr/JSON；
- `--no-reboot` 不重启；`sudo -n` 不可用时输出 `sudoersSuggested` 且不重启；非 macOS 上 `--apply` fail closed；
- 开机提示音按 Apple Silicon/macOS 14+ 与 Intel 两条路径分别尝试并记录。

`reset-macos.test.cjs` 在临时 HOME（哨兵文件 + 受保护的 `rent-agent.env`）上验证：

- `bash -n` 语法检查、bash 3.2 兼容扫描；
- dry-run 的最后一行 stdout 是合法 JSON（恰好 `passed/items/reason` 三个字段），`passed:false`，哨兵文件和 `rent-agent.env` 全部保留；
- 在非 macOS 上 `--apply` fail closed：非零退出、`passed:false`、不删除任何东西；
- 未知参数 fail closed。

两个测试都不连接服务器、不访问真实 Mac，也**不会对真实用户主目录执行 `--apply`**。在 Windows 上跑时，用 `TEST_BASH` 指定 Git Bash 的绝对路径。