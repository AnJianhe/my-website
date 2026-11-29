---
title: 我的电脑开机要卡两分钟
published: 2026-11-29
description: 欢迎界面转圈两分钟、自启动要三到五分钟。查到最后，两分钟的根因没锁定，但「30 秒」的真相查清了。
image: https://dl.mycathe.com/img/covers/windows-boot-two-minutes.webp
tags: [Windows, 排查, 性能, 记录]
category: 开发记录
draft: false
---

现象是这样的：

> 开机时间还好，但只要进入 Windows 登录页面，就一定会在那儿卡住，两分钟左右。开机后 CPU 直接 100%，自启动要 3–5 分钟，连任务管理器打开都要等 30 秒。

后来补了一个关键细节：**不是按了密码之后卡，是欢迎界面自己就在转圈。**

## 一、先把“旧账”排除

先看磁盘和分页文件——这是开机慢最常见的背锅侠。

C 盘剩 18.62 GiB（8.51%），E 盘剩 5.35 GiB（2.24%）。分页文件只配在机械盘上，而且开机后峰值才用了 26 MB，根本轮不到它当瓶颈。

再看近七天的事件日志：没有 Disk / storahci / stornvme / Ntfs / WHEA 错误，也没有服务超时（7009/7011/7022）。

**结论：磁盘没问题，服务超时也没有。这两条路是死胡同。**

## 二、第一个真发现：30 秒不是“慢”，是“排队”

启动项审计出来一堆东西：Run 键 26 条（12 条明确启用）、开机与登录任务 58 条（41 条启用）、自动服务 105 条（98 条在跑）。

这里有两个细节很可疑：

- **20 个计划任务的执行程序被改成了 `by user disabled`**
- **10 个最近报 `0x80070002`（找不到文件）**

然后交叉验证那个「30 秒」。查 `Explorer_ExecutingFromRunKey` 事件（9707/9708）：21 对事件里有 **18 对耗时 29～35 秒**，而其中 9 个进程的 PID 在事件结束时还活着，创建时间紧贴着 9707。

这说明什么？

> 那 30 秒不是某个程序跑了 30 秒，是 Explorer 把它们**排队、串行放行**，一个等一个。

所以「任务管理器打开要 30 秒」这个描述，本身就是个误导——它不是在启动，它是在排队。

## 三、登录时序里没有那两分钟

导出了管理员登录的完整时间线：

| 阶段 | 耗时 |
|---|---:|
| 认证 | 0.089 秒 |
| Profiles | 2.825 秒 |
| TermSrv | 4.719 秒 |
| 到 StartShell | 约 7.883 秒 |

**常规登录链路里根本没记录到两分钟的阻塞。**

也就是说，那两分钟要么发生在登录之前（内核、驱动、会话初始化），要么发生在 Explorer 拉起之后（也就是排队）。

## 四、修的是什么

根据上面查到的，做了四件事：

1. **禁用三个残留服务**——它们的程序文件已经不存在了，却还在自动启动；其中一个启动后约 31 秒自己崩了（`0xc0000005`）
2. **禁用 20 个无效计划任务**——就是那批报 `0x80070002` 的
3. **清掉一条失效的启动项**——它的启动目标和父目录都已经不存在
4. **关掉 Windows 沙盒**——容器的初始化进程 `vmmemCm*` 在开机时抢 CPU

然后重启，对比：

| 指标 | 修复前 | 修复后 |
|---|---:|---:|
| 认证到桌面 | 48.3 秒 | **30.3 秒** |
| 约 30 秒的串行步骤 | 22 项 | **5 项** |
| 某预览工具 | 478.1 秒 | **215.6 秒** |
| 某即时通讯 | 598.7 秒 | **302.6 秒** |
| 某安全软件托盘 | 856.7 秒 | **369.1 秒** |

确实快了。但又没全好——「残余等待仍存在」。

## 五、没修好的部分

顺手想升级到 26H2，**装不上**。

错误停在部署缓存：

```
C:\WINDOWS\SoftwareDistribution\Download\...\ActionList.xml → ERROR_FILE_NOT_FOUND
CScenarioCtrlDesktopCBS::EvaluateActionList → 0x80070002
Installing the uplevel SSU failed
```

继续往下挖组件存储，查出更有意思的东西：**CBS 记录里有 3020 条缺失载荷**，主要涉及 `userexperience-core`、`CloudExperienceHost`、`OOBE`、`LockApp`、搜索、控制中心。

而且它们指向的是旧版本 `26100.1591`——也就是说，历次累计更新并没有把这些缺口补上。

这才是“慢慢变卡”的深层原因之一：组件存储已经是一个破了洞的仓库。

## 六、所以结论是什么

老实说：

> **「欢迎界面两分钟」的根因，没有锁定。**

能确定的是三件事：

1. 登录链路的常规阶段加起来不到 8 秒，**两分钟不在那里**
2. 「30 秒」是 Explorer 对启动项的排队等待，不是进程耗时
3. 清理残留服务和无效任务后，**确实快了四成，但没清零**

下一步只能走更重的路：用官方安装介质做就地修复，把 3020 条缺失载荷补齐。这个我没做，因为它的代价比“开机慢一分钟”大得多。

## 七、这次学到的

**「卡多久」不等于「什么东西慢」。** 我们看到的 30 秒、2 分钟，很多时候是排队、重试、拿不到文件后的超时——不是算力不够。

以及：日志里没记录到的东西，不代表没发生。它可能发生在你没导出日志的那一段。

---

## 参考资料

- [Run and RunOnce Registry Keys](https://learn.microsoft.com/en-us/windows/win32/setupapi/run-and-runonce-registry-keys)
- [The Old New Thing：启动程序的延迟放行](https://devblogs.microsoft.com/oldnewthing/20160502-00/?p=93395)
- [Windhawk：Startup App Delay Fix](https://github.com/ramensoftware/windhawk-mods/blob/main/mods/startup-app-delay-fix.wh.cpp)
- [StorageReliabilityCounter（磁盘延迟计数）](https://learn.microsoft.com/en-us/windows-hardware/drivers/storage/msft-storagereliabilitycounter)
- [Windows 更新错误码参考](https://learn.microsoft.com/en-us/windows/deployment/update/windows-update-error-reference)
- [用安装介质就地重装 Windows](https://support.microsoft.com/en-us/windows/deployment/install-upgrade/reinstall-windows-with-the-installation-media)

> 文中隐去了本机路径、机器标识、驱动与软件清单；耗时数字保留原值。
