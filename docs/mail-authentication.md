# 租赁邮件认证现状（Resend）

## 2026-12-20：`.com` 被 clientHold 后的迁移状态

- **`.cn` 收信已启用**：Cloudflare Email Routing 在 `mycathe.cn` 上为 `ready / enabled`；已自动写入 3 条 MX（`route1/2/3.mx.cloudflare.net`）、根域 DKIM（`cf2024-1._domainkey.mycathe.cn`）以及 SPF（`include:_spf.mx.cloudflare.net`）。阿里 DoH 实测能查到 3 条 MX；未做真实的“发一封邮件到 hi@mycathe.cn”收件测试。
- **已验证的转发规则**：`hi@mycathe.cn` 与 `cathe@mycathe.cn` 都 forward 到已通过 Cloudflare 验证的 `2789791910@qq.com`；规则 enabled。`hi` 是站点公开联系地址，`cathe` 用于承接原发件身份回复。旧 `.com` 地址已 clientHold，不能再作为可靠入口。
- **发件代码迁移**：公开联系邮箱改为 `hi@mycathe.cn`；Cloudflare `send_email` 绑定默认 From 改为 `cathe@mycathe.cn`；Resend 兜底 From 改为 `rent@mail.mycathe.cn`。
- **发件域名尚未完成迁移（关键）**：本机没有 `RESEND_API_KEY`，无法在 Resend 控制台新增/验证 `mail.mycathe.cn`；Worker 现有 `MAIL_FROM` secret 尚未改，Resend 实际仍指向旧的 `.com`（clientHold 可能已无法投递）。`mail.mycathe.cn` 尚无 Resend 的 `send` 退信 MX、SPF、DKIM、DMARC 记录。**在新发件域名通过 Resend 验证并更新 `MAIL_FROM` 前，不能宣称客户邮件/验证码已恢复。** 管理员 `EMAIL` 绑定改发 `.cn` 也需要部署及真实投递验证。

以下为 `.com` 时代的历史实测记录，保留作对照。

这份文件记录**已经核实的事实**和**还没核实的部分**，避免把“DNS 有记录”误当成“邮件一定不会进垃圾箱”。

## 发信结构

| 用途 | 通道 | 发件人 |
|---|---|---|
| 新订单通知管理员 | Cloudflare `send_email` 绑定（`EMAIL`） | 由 Cloudflare 决定 |
| 客户交付 / 状态 / 到期提醒 | Resend（`RESEND_API_KEY` + `MAIL_FROM`） | `CatHe 租赁 <rent@mail.mycathe.com>` |
| 交付凭据（协助 ID + 验证码） | Resend，同上 | 同上 |

`MAIL_FROM` 与 `RESEND_API_KEY` 都已确认为 Worker 上的 `secret_text` 绑定（只核对绑定名称存在，没有读取值）。

## DNS 记录（2026-12-12 用 Cloudflare API 实测）

| 记录 | 值 | 作用 |
|---|---|---|
| `send.mail.mycathe.com` MX | `feedback-smtp.ap-northeast-1.amazonses.com` | Resend 退信/回执通道（SES） |
| `send.mail.mycathe.com` TXT | `v=spf1 include:amazonses.com ~all` | Return-Path 的 SPF |
| `resend._domainkey.mail.mycathe.com` TXT | `p=MIGf…`（RSA 公钥） | Resend DKIM 签名校验 |
| `_dmarc.mail.mycathe.com` TXT | `v=DMARC1; p=none` | 监控策略，不拒收 |
| `mycathe.com` MX | `route1/2/3.mx.cloudflare.net` | 收信走 Cloudflare Email Routing |
| `cf2024-1._domainkey.mycathe.com` TXT | DKIM 公钥 | Email Routing 自身签名 |

**root 域 `mycathe.com` 没有 DMARC 记录**；发信使用的是子域 `mail.mycathe.com`，DMARC 按该子域自己的记录执行，所以当前够用。若以后直接以 `@mycathe.com` 发信，需要单独补 DMARC。

## 已知现象（不是结论）

第一次测试发到 QQ 邮箱时，收到 `Authentication-Results` 里：

```
dkim=pass (Signatures with header.from domain failed verification, but signatures with other domains passed)
dmarc=none (permerror)
```

这符合 **DMARC 严格对齐（strict alignment）不通过、宽松对齐（relaxed）通过** 的典型表现：Resend 用 `mail.mycathe.com` 子域签名，而 `From:` 也是同一子域，理论上应通过；括号里那句是网关对“签名域与 From 域不完全相同”的提示。

第二次测试用户反馈**没有出现警告**，但没有拿到那一封的认证头，所以**不能据此断言 SPF/DKIM/DMARC 全部通过**。

## 怎么最终确认（需要一封真实邮件的原始头）

1. 收到任一封租赁邮件后，在邮箱里查看「显示原文 / 邮件源码」；
2. 找 `Authentication-Results:` 这一行，确认同时出现：
   - `spf=pass`
   - `dkim=pass` 且 `header.d=mail.mycathe.com`
   - `dmarc=pass`
3. 若只看到 `dmarc=none` 或 `permerror`，把这一行（**不要贴整封邮件**）发我，再决定是否：
   - 把 `p=none` 改成 `p=quarantine`（需先确认对齐通过，否则会误判进垃圾箱）；
   - 或调整 Resend 的 From 域与签名域一致。

## 不要在没验证前做的事

- 不要把 `_dmarc` 直接改成 `p=reject`；
- 不要删除 `send.mail.mycathe.com` 的 MX/TXT——那是 Resend 的退信与 SPF 通道；
- 不要为了“让它通过”去改 SPF 的 `~all` 为 `-all`，除非确认所有发信源都已列入。

## 代码侧的相关约束

- 客户邮件里的验证码/协助 ID 不进日志（`worker/rent/notify.js` 只记固定文案与 HTTP 状态码）；
- 交付邮件在 `sendDeliveryCodeMail()`，发信失败不影响交付落库，后台可人工补发。
