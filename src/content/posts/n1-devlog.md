---
title: 斐讯 N1 服务器搭建日志
published: 2026-12-08
description: 从原厂固件到 Armbian，从公网 IPv6 走不通到 Tailscale 直连，最后改首尔时区寄到韩国。完整记录，含失败部分。
tags: [开发记录, 硬件, 服务器, 运维]
category: 开发记录
series: n1
seriesOrder: 2
draft: false
---

一条一条记下来。失败的部分也记，因为失败的部分才是这次真正学到东西的地方。

## 0. 目标与约束

**目标**：在韩国有一个长期在线的出口节点，我这边能通过它访问只在韩国可用的服务。

**约束**：

| 约束 | 说明 |
|---|---|
| 硬件成本 | 越低越好，最好不动现有设备 |
| 功耗 | 要 24 小时开着，不能是个电老虎 |
| 现场维护 | 那边没人会 Linux，出问题只能远程 |
| 网络环境 | 对方的家用网络，我不能随便改路由器配置 |
| 稳定性 | 断网、断电、IP 变化都要能自己恢复 |

这几条约束里，"现场维护"和"网络环境"是最硬的。它们直接否掉了好几种常见方案。

## 1. 硬件

| 项目 | 参数 |
|---|---|
| 型号 | 斐讯 N1 |
| SoC | Amlogic S905D，四核 Cortex-A53 |
| 内存 | 2 GB |
| 存储 | 8 GB eMMC |
| 功耗 | 数瓦级，原装电源 12V/2A |
| 指示灯 | **无电源指示灯**，仅网口 Link/Act 两颗灯 |

这台机器原本是运营商定制电视盒子。二手市场价在 85 元左右，我买的那台 **¥85 含运费**，带原装 12V/2A 电源，闲鱼下单第二天发货。

硬件规格对服务器来说偏弱，但对"跑一个隧道加几个小服务"完全够。

![闲鱼订单：85 元包邮，含原装电源](/posts/n1-buy.jpg)

## 2. 系统选型

用 **Armbian**，版本 26.11.0：

```
发行版    Debian 12 (bookworm)
内核      6.12.120-ophub
设备树    meson-gxl-s905d-phicomm-n1.dtb
```

选它的原因：ophub 维护的 amlogic 分支对 S905D 支持成熟，设备树齐全，apt 源可用，安全更新能正常跟。

## 3. 刷写流程

### 3.1 准备

- 32 GB U 盘（**会被全部清空**）
- balenaEtcher 或等价烧录工具
- 镜像：`Armbian_26.11.0_amlogic_s905d_bookworm_6.12.120_server_2026.12.01.img.gz`，约 700 MB
- HDMI 线 + 显示器（仅首次需要）
- 网线、原装 12V/2A 电源

### 3.2 首次启动

烧盘 → 插 U 盘 → 插网线 → 接 HDMI → 上电。启动后按提示设置 root 密码，随后即可 SSH 登录，HDMI 不再需要。

> 注意：N1 的 USB 口是 2.0，U 盘读写速度会限制安装时间，不必额外追求高速盘。

### 3.3 写入 eMMC（关键步骤）

Armbian 默认运行在 U 盘上。**必须执行一次 `armbian-install` 把系统写到机身 eMMC**，否则拔掉 U 盘就无法启动。

安装完成后：

| 分区 | 设备 | 文件系统 | 大小 | 已用 |
|---|---|---|---|---|
| 启动 | `/dev/mmcblk2p1` | vfat | 511 MB | — |
| 系统 | `/dev/mmcblk2p2` | ext4 | 6.4 GB | 2.2 GB |

此后 U 盘可拔除，系统不再依赖它。

## 4. 网络方案：第一次尝试（失败）

### 4.1 思路

家庭宽带已有 IPv6 公网地址。理论上：

1. 路由器放行入站 IPv6
2. 机器监听端口
3. Cloudflare 上配 AAAA 记录做 DDNS：`home.mycathe.com → 家宽 IPv6`

### 4.2 测试方法

在 N1 上开一个 8099 端口的静态页：

```bash
mkdir -p /tmp/wantest
echo "N1_WAN_OK $(date -Is)" > /tmp/wantest/index.html
ip6tables -I INPUT 2 -p tcp --dport 8099 -m conntrack --ctstate NEW -j ACCEPT
cd /tmp/wantest && nohup python3 -m http.server 8099 --bind :: &
```

然后从手机移动网络访问 `http://home.mycathe.com:8099/`。

### 4.3 排查过程

| 步骤 | 假设 | 结果 |
|---|---|---|
| 1 | IPv6 防火墙拦截 | 关闭防火墙，仍不通 |
| 2 | 路由器未放行入站 | 检查规则，仍不通 |
| 3 | 需要 DMZ | 未采用（等于全端口暴露） |
| 4 | **看包计数器** | **入站包数为 0** |

第 4 步是决定性的：

```bash
ip6tables -vnL INPUT | awk '/dpt:8099/{print "pkts="$1" bytes="$2}'
```

输出始终是 `pkts=0 bytes=0`。

**结论：数据包在到达本机之前就被上游丢弃。** 家庭宽带的上游侧对入站 IPv6 有限制，本地任何配置都无法改变这一点。

### 4.4 得到的经验

- 家用宽带能否做公网服务，取决于上游策略，不取决于本地配置。
- 排查"服务不可达"时，**先看包有没有到**，再看别的。这一条省掉了很多无用功。
- 不要迷信"有了公网 IP 就能被访问"。

## 5. 网络方案：第二次尝试（采用）

### 5.1 思路

放弃入站，改为**主动出站**建立隧道。使用 Tailscale（WireGuard）。

### 5.2 实测

```
连接方式        地址              延迟
tailnet 直连    100.64.120.14     2 ms（P2P，非中继）
局域网          192.168.31.213    <1 ms
公网直连        —                 不通
```

P2P 直连成功，未走 DERP 中继。

### 5.3 SSH 别名

写入 `~/.ssh/config`，三条通道随时切换：

```
Host n1
    HostName 100.64.120.14
    User root
    IdentityFile ~/.ssh/n1_ed25519

Host n1-lan
    HostName 192.168.31.213
    User root
    IdentityFile ~/.ssh/n1_ed25519

Host n1-direct
    HostName home.mycathe.com
    User root
    IdentityFile ~/.ssh/n1_ed25519
```

### 5.4 选型对比

| 方案 | 需要公网 IP | 需要改对方路由器 | 现场维护 | 结论 |
|---|---|---|---|---|
| 公网 IPv6 入站 | 是 | 是 | 高 | ✗ 上游拦截 |
| 端口映射 + DDNS | 是（IPv4 需公网） | 是 | 高 | ✗ 同上 |
| DMZ | — | 是 | 高 | ✗ 风险过大 |
| **Tailscale** | **否** | **否** | **低** | **✓ 采用** |

关键优势：**不需要碰对方路由器的任何设置**。

## 6. 系统加固

### 6.1 SSH

- 仅允许密钥登录，禁用密码
- 使用独立密钥 `~/.ssh/n1_ed25519`
- `ServerAliveInterval 30` 防长连接断开

### 6.2 apt 源

替换为国内镜像（清华），显著缩短更新耗时。

### 6.3 自动安全更新

安装 `unattended-upgrades`，但**严格限制来源**：

```
Unattended-Upgrade::Origins-Pattern {
    "origin=Debian,label=Debian-Security";
};
```

同时把 `armbian-*`、内核包加入黑名单，避免自动更新换掉内核导致远程失联。

**理由**：一台两千公里外、无人值守的机器，最大的风险不是漏洞，而是"更新后起不来"。

## 7. 可靠性

| 组件 | 作用 | 状态 |
|---|---|---|
| `net-watchdog.timer` | 网络异常时自动恢复 | active |
| `cf-ddns.timer` | IPv6 变化时更新 Cloudflare AAAA 记录 | active |
| `ipv6-firewall.service` | 入站规则，并放行 `tailscale0` | active |
| `ssh` | 远程访问 | active |
| `tailscaled` | 隧道 | active |

DDNS 脚本里所有 `curl` 都加了 `--retry 3 --retry-delay 2 --retry-all-errors`，降低瞬时失败概率。

防火墙脚本里 `tailscale0` 的放行规则必须写在 flush 之后、其它规则之前，否则重载规则时会把隧道自己打死。

## 8. 安全更新执行记录

共 11 个包升级完成：

```
libpam0g / libpam-modules-bin / libpam-modules / libpam-runtime
patch / libzstd1 / zstd / zlib1g / wireless-regdb
linux-libc-dev / openvpn
```

剩余可升级 3 个（`armbian-config`、`armbian-plymouth-theme`、`base-files`），均来自 Armbian 源、非 Debian 安全更新，按策略跳过属预期行为。

`dpkg --audit` 无异常，`/var/run/reboot-required` 不存在，全程未重启，SSH 连接未中断。

## 9. 移交准备

### 9.1 时区

```bash
timedatectl set-timezone Asia/Seoul
echo "Asia/Seoul" > /etc/timezone
```

不改时区的后果：日志时间与当地差一小时，远程排查时时间线对不上。

### 9.2 上电指南

做了中文、韩文两版单页卡片，只保留四个步骤：

1. 插网线
2. 接电源（原装 12V/2A）
3. 等 90 秒
4. 看网口指示灯

### 9.3 一个差点写错的地方

初稿写的是"看机身指示灯是否亮起"。

**N1 没有电源指示灯。**

它只有网口上两颗灯（Link 与 Act）。如果照着初稿交付，现场人员会面对一台毫无反应的黑色盒子，误判为设备故障。

改为："看网口那颗在闪的灯"。

这类错误的共同点是——**技术上完全正确，交付上完全错误。**

## 10. 最终状态

```
型号      斐讯 N1（Amlogic S905D / 2G RAM / 8G eMMC）
系统      Armbian 26.11.0 / Debian 12 bookworm
内核      6.12.120-ophub
存储      eMMC 2.2G 已用，U 盘已脱离
主机名    n1
时区      Asia/Seoul (UTC+9)
连接      Tailscale 直连 2ms / 局域网 / 公网入站不可用
功耗      数瓦，24 小时运行
```

## 11. 踩坑清单

| # | 坑 | 代价 | 教训 |
|---|---|---|---|
| 1 | 以为装完就能拔 U 盘 | 差点留下一个不能自启的系统 | 必须 `armbian-install` 写 eMMC |
| 2 | 花数小时排查公网不通 | 半晚 | 先看包计数，别猜 |
| 3 | 关 IPv6 防火墙做测试后忘恢复 | 安全暴露窗口 | 测试规则用完立刻删 |
| 4 | 防火墙重载把 `tailscale0` 打死 | 远程失联风险 | 放行规则要写在链首 |
| 5 | 指南写"看机身指示灯" | 差点交付错误说明 | 交付前把机器当真机看一遍 |

## 12. 结论

这次最有价值的不是任何一个配置项，而是两条判断：

1. **排查不可达，先确认包到没到。** 计数器归零的那一刻，比任何猜测都值钱。
2. **交付标准不是"服务起来了"，而是"无人值守也能活"。** 时区、自动恢复、限制自动更新、写对指示灯——这些不在任何教程里，却决定机器在异地能不能长期运行。
