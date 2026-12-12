# Mac mini 上报代理（rent-agent）

放在韩国那台 Mac mini 上，每 5 分钟上报一次：

**运行指标**（CPU / 内存 / 磁盘 / 网络流量 / 对外连接数 / 邮件端口连接 / 进程名）→ 服务器判断有没有被拿去做挖矿、扫描、发垃圾邮件

## 安装（在那台 Mac 上执行）

### 1. 装依赖

```bash
# jq 用来拼 JSON
brew install jq
```

### 2. 放脚本

```bash
mkdir -p ~/.rent-agent
# 把 rent-agent.sh 和 com.cathe.rentagent.plist 拷进 ~/.rent-agent/
chmod +x ~/.rent-agent/rent-agent.sh
```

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

## 它上报什么、不上报什么

| 上报 | 不上报 |
|---|---|
| CPU / 内存 / 磁盘使用率 | 任何文件内容 |
| 网络累计收发**字节数** | 网络报文内容 |
| 对外连接**数量** | 连接的具体内容 |
| 邮件端口连接**数量** | 邮件内容 |
| 进程**名字** | 进程命令行参数（可能含密钥） |
| 设备编号 | UU 设备码及验证码、屏幕、剪贴板、浏览器记录 |

这条边界写在《服务协议》第五条里，是给客户的承诺，也是你出事时的护身符。**改脚本时不要越过这条线。**

## 常见问题

**Q: 上报返回「设备认证失败」**

token 不对或已被重置。到后台重新下发一个，更新 `rent-agent.env`。

**Q: 想确认服务端收到了**

在 `/rent/admin/` 的设备台账里，会显示实时 CPU 和上行流量。

## 安全提醒

- `rent-agent.env` 里是设备 token，**不要提交到任何仓库**，不要发给别人
- token 只能上报，不能读订单、不能改数据
- 如果 token 泄露了，后台重新下发一个，旧的立刻失效

## 开发验证

```bash
bash -n scripts/rent-agent/rent-agent.sh
node --test scripts/rent-agent/rent-agent.test.cjs
```

测试使用隔离目录和模拟命令，覆盖 dry-run 不调用网络、不读取 UU 凭据、不输出 token；正常上报的模拟请求体仅包含设备编号和指标，认证 token 只放在请求头。测试不连接服务器或 Mac。在 Windows 上跑时，用 `TEST_BASH` 指定 Git Bash 的绝对路径。
