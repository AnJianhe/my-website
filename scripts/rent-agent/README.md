# Mac mini 上报代理（rent-agent）

放在韩国那台 Mac mini 上，每 5 分钟跑一次，做两件事：

1. **运行指标**（CPU / 内存 / 磁盘 / 网络流量 / 对外连接数 / 邮件端口连接 / 进程名）→ 服务器判断有没有被拿去做挖矿、扫描、发垃圾邮件；
2. **交付待办**：心跳响应里带 `delivery` 时，刷新一次 UU 远程验证码并回传给服务器，客户就能收到协助 ID 和验证码。

没有交付待办时，脚本只上报指标，行为和以前完全一致。

## 安装（在那台 Mac 上执行）

### 1. 装依赖

```bash
# jq 用来拼 JSON
brew install jq
```

`uuyc-cli` 是 UU 远程自带的命令行工具，交付时才用到，默认路径 `/usr/local/bin/uuyc-cli`；装在别处时在 `rent-agent.env` 里加 `UUYC_CLI=/实际/路径`。

### 2. 放脚本

```bash
mkdir -p ~/.rent-agent
# 把 rent-agent.sh 和 com.cathe.rentagent.plist 拷进 ~/.rent-agent/
chmod +x ~/.rent-agent/rent-agent.sh
```

**升级（不重装、不动 token）**：脚本也托管在本站，GitHub raw 在国内经常被连接重置，所以优先用这个地址：

```bash
curl -fsSL https://mycathe.com/rent/agent/rent-agent.sh -o /tmp/ra.sh && shasum -a 256 /tmp/ra.sh
# 哈希与仓库 scripts/rent-agent/rent-agent.sh 一致时再装
install -m 700 /tmp/ra.sh ~/.rent-agent/rent-agent.sh && rm -f /tmp/ra.sh
launchctl kickstart -k gui/$(id -u)/com.cathe.rentagent
```

装完 5 分钟内，后台设备台账的「最后心跳」下面会出现 **代理 v2**（`agentVersion` 字段就是脚本里的 `AGENT_VERSION`）；一直没出现说明还是在跑旧脚本。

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
~/.rent-agent/rent-agent.sh             # 真跑一次
```

看到 `上报结果：{"ok":true,...}` 就说明通了。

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

## 交付流程（心跳驱动）

交付不是定时任务，也没有独立进程：**管理员在后台发起交付后，设备下一次心跳（≤ 5 分钟）才会拿到待办**。

1. 管理员在后台订单卡片点「发起交付」→ 服务端写设备待办 `dly:<设备号>`，状态 `pending`；
2. 设备心跳 `POST /rent/api/device/report`，响应里多一个字段：

   ```json
   {"ok":true, "risk":{...}, "delivery":{"deliveryId":"…16 位十六进制…", "orderId":"…16 位十六进制…"}}
   ```

   没有待办时响应里没有 `delivery`，脚本不碰 UU 凭据，和纯指标上报完全一样；
3. 脚本按顺序执行（都在 `run_delivery()` 里）：

   | 步骤 | 命令 / 请求 | 说明 |
   |---|---|---|
   | 取协助 ID | `/usr/local/bin/uuyc-cli assist id --json` → `data.assistId` | 失败只记固定事件 |
   | 刷新验证码 | `/usr/local/bin/uuyc-cli assist reset-code --json` → `data.code` | **只调一次，失败不重试**（重试等于连续刷新凭据） |
   | 回传凭据 | `POST /rent/api/device/delivery`，Bearer 设备 token，body `{deviceId, deliveryId, assistId, code}` | 失败用**同一份凭据**最多再试 2 次（共 3 次） |

4. 服务端把协助 ID 和验证码写进订单并邮件发给客户；重复提交同一份凭据是幂等的，不会重复发信；
5. 如果 reset-code 成功后 3 次回传都失败，日志输出固定提示：

   ```
   [时间] 交付凭据未能上报，请到后台人工处理
   ```

   此时**不打印验证码**。可以在后台人工核对/重新发起交付；未完成的待办还在，设备下一次心跳会重新取到并自动再走一遍。

交付失败或没开始，都不影响指标上报的退出码：心跳成功仍按成功退出（0），token 失效仍是 2，其余仍是 1。

## 它上报什么、不上报什么

| 上报 | 不上报 |
|---|---|
| CPU / 内存 / 磁盘使用率 | 任何文件内容 |
| 网络累计收发**字节数** | 网络报文内容 |
| 对外连接**数量** | 连接的具体内容 |
| 邮件端口连接**数量** | 邮件内容 |
| 进程**名字** | 进程命令行参数（可能含密钥） |
| 设备编号 | 屏幕、剪贴板、浏览器记录 |
| **仅在收到交付待办时**：交付编号、订单号、UU 协助 ID、当次验证码（直接回传服务器，落订单后发给客户） | UU 设备码以外的任何 UU 账号信息 |

除了「收到交付待办后回传当次凭据」这一条，没有别的数据出机器；这条是交付流程本身，写在《服务协议》里。
**改脚本时不要越过这条线。**

## 安全边界（凭据）

- 协助 ID / 验证码只在本次进程内存里出现，**不写日志、不写 stderr、不落任何文件**；
- 凭据只通过 **stdin** 交给 `jq` 和 `curl`，不出现在命令行参数里（`ps` 看不到）；
- 日志里只有固定事件名，例如 `交付：读取协助 ID 失败，跳过本次交付`、`交付：凭据已回传，后台会发给客户`，不带任何凭据、不带 CLI 原始输出；
- `--dry-run` 在发心跳之前就退出，**不执行交付、不读取任何 UU 凭据**；
- 找不到 `uuyc-cli`、CLI 返回失败、凭据为空或超长、待办字段格式不对，都只记录固定事件并跳过本次交付，不影响指标上报；
- 同一轮心跳里 `assist reset-code` 最多执行一次；回传重试只重复 POST，绝不重新刷新验证码；
- 脚本兼容 macOS 自带的 **bash 3.2**（不用关联数组、`mapfile`、`${var^^}`、`&>>` 等新语法）。

## 常见问题

**Q: 上报返回「设备认证失败」**

token 不对或已被重置。到后台重新下发一个，更新 `rent-agent.env`。

**Q: 想确认服务端收到了**

在 `/rent/admin/` 的设备台账里，会显示实时 CPU 和上行流量。

**Q: 后台发起了交付，但客户没收到邮件**

看设备日志里有没有 `交付：` 开头的行：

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
node --test scripts/rent-agent/rent-agent.test.cjs
```

测试使用隔离目录和模拟命令（`curl`、`uuyc-cli`、`jq` 都是 mock），覆盖：

- dry-run 不调用网络、不读取 UU 凭据、不输出 token；
- 正常上报的请求体只有设备编号和指标，认证 token 只放在请求头；
- 心跳没有 `delivery` 时不调用 `uuyc-cli`；
- 有 `delivery` 时按顺序调用一次 `assist id`、一次 `reset-code`，然后回传凭据；
- 回传失败重试时不会重复执行 `reset-code`；3 次都失败时输出固定人工提示；
- 协助 ID / 验证码不出现在 stdout、stderr 和命令行参数里；
- 脚本不含 bash 4+ 专有语法（保持 bash 3.2 兼容）。

测试不连接服务器或 Mac。在 Windows 上跑时，用 `TEST_BASH` 指定 Git Bash 的绝对路径。
