# Mac mini 租赁：整条链路怎么跑

这份文档只回答一件事：**从客户看到价格，到机器被清空交给下一位租客，中间每一步是谁在做什么、状态存在哪、哪一步有人工闸门。**

代码位置：`worker/rent/`（服务端）、`src/pages/rent.astro`（客户页）、`src/pages/rent/admin.astro`（后台）、`scripts/rent-agent/`（Mac 上的代理与重置脚本）。

---

## 1. 一张图（状态流转）

```
 客户下单                确认收款                     代理执行                     客户使用
┌─────────┐   claim   ┌──────────┐  startDelivery  ┌──────────────┐  complete    ┌────────┐
│ pending │──────────▶│ reserved │────────────────▶│ dly:<设备>   │─────────────▶│ paid   │
└─────────┘           └──────────┘   (D1 分配)     │ pending      │   Delivery   │ 使用中 │
      │                     │                       └──────────────┘              └────────┘
      │ 上传截图 + 人工核对   │  D1 事务占用机器                ▲                      │
      ▼                     ▼                                │ rst:<设备>            │
   ord:<订单号>         devices.order_id              reset-macos.sh --apply         │
                                                                                      ▼
                        ┌──────────────┐   24h 宽限期   ┌──────────────────────────────────┐
                        │ 释放：设备回池 │◀──────────────│ 到期 / 客户点「我用完了（退租）」  │
                        │ 凭据作废      │               └──────────────────────────────────┘
                        └──────────────┘
```

关键点：**重置（清数据）永远发生在「下一次交付之前」**，不是在退租的瞬间。
客户点「我用完了」只是把设备释放回池子并挂上「待清理」旗子，真正擦机器要等下一单交付前那一次重置。

---

## 2. 每一步的落点

| 步骤 | 触发 | 代码 | 写入 |
|---|---|---|---|
| 下单 | 客户提交表单 | `worker/rent/index.js` `/order`、`d1-store.claimAndInsertOrder` | `ord:<16位订单号>`（KV）+ `orders`/`devices`/`device_assignments`（D1） |
| 上传截图 | 客户传定金/全款图 | `/receipt`（stage=deposit / full，需 OTP 票据） | `deposit:<订单号>`、`deposit-receipt:<ref>`、`rcpt:<订单号>` |
| 确认到账 | 后台点「确认收款」 | `admin.js` `paid` 分支 → `autoAssignAfterPayment` / `completePreboundAssignment` | `orders.status=paid`、`delivered_at`、`expires_at`、`dly:<设备>`（pending） |
| 交付发起 | 同上，或后台点「发起交付」 | `delivery.js` `startDelivery` | `ord.deliveryId`、`resetRequiredAt`、`dly:<设备>.state=pending` |
| 代理重置 | Mac 上的代理读到心跳里的待办 | `scripts/rent-agent/rent-agent.sh` → `reset-macos.sh --apply` | 上报 `/device/reset` → `rst:<设备>` |
| 回传凭据 | 重置通过后代理刷新 UU 验证码 | `/device/delivery` → `delivery.js` `completeDelivery` | `ord.uuCode/uuPass/deliveryState=done` + 给客户发信 |
| 到期回收 | cron 每 4 小时 | `expiry-d1.js` `releaseExpiredRentals` | `releasedAt`、清空凭据、`credentialsRevokedAt`、`resetPending` |
| 客户自助退租 | 客户点「我用完了」 | `index.js` `/order/finish` | 同上 + `finishedAt/finishedBy=customer` |

---

## 3. 三道闸门（别绕过去）

1. **重置闸门**：`completeDelivery` 要求 `rst:<设备>` 的 `deliveryId` 与本次交付一致，且时间戳在
   `resetRequiredAt` 之后。没重置就回传凭据 → 409「本次交付还没有通过客户隔离重置」。
2. **归属闸门**：`dev:<设备>.orderId` 必须指向这一单；分配用 D1 事务 + 唯一部分索引
   `idx_assignments_active`，不会两台订单抢同一台机器。
3. **终态闸门**：退款/取消/已释放（到期）的订单不允许再完成交付，避免「既退钱又给验证码」。

---

## 4. 人工与自动的边界

| 环节 | 谁做 | 为什么不能全自动 |
|---|---|---|
| 收款确认 | **人工** | 支付宝个人收款码没有回调，只能看截图核对 |
| 分配机器 | 自动 | — |
| 清数据 | 自动（代理执行） | 需要 Mac 有屏幕录制/完全磁盘访问权限，脚本已按 `blocked` / `sharedSkipped` 分类上报 |
| 刷新 UU 验证码 | 自动（代理调 UU） | UU 首次登录必须人工在机器上点一次 |
| 退款 | **人工** | 钱的事不自动；超过 24 小时未确认会自动打 `refundEligibleAt` 标记，后台显示「可退款」 |
| 到期后是否立刻擦机器 | 不擦，等下一次交付 | 协议写明：无人接租时数据保留，客户可以自己点「我用完了」 |

---

## 5. 协议承诺 ↔ 代码实现对照

| 协议原文（`src/pages/rent/terms.astro`） | 实现 |
|---|---|
| 12 小时内确认收款，超时赔 1 天 | `late-confirm.js` + `admin.js` 确认到账时补 `expiresAt += 1 天`，写 `compensation`；`unconfirmed-payment.js` 在客户说付了 10 小时还没确认时先提醒自己一次；后台订单卡片显示「待确认已等 N 小时」，超 12 小时变橙 |
| 超过 24 小时你可以选择退款 | `refundEligibleAt` 标记，后台卡片显示「可退款」，客户查单页也会提示 |
| 到期前 7 / 3 / 1 天各发一封提醒 | `notify.js` `notifyExpiringOrders`，按 `nt:exp7/3/1:<订单号>` 去重 |
| 到期后 24 小时宽限期 | `expiry-d1.js` `DEFAULT_GRACE_MS = 24h` |
| 提前用完可以点「我用完了（退租）」 | `index.js` `/order/finish`（需订单邮箱 OTP 票据，幂等） |
| 需要交付给下一位租客时，交付前强制清空数据 | 重置闸门 `resetRequiredAt` + `rst:<设备>` |
| 数据清空后无法恢复 | `reset-macos.sh` 做的是「用户级清理」：登录态 / 会话 / 凭据 / 历史 + 默认清理租客主目录（文稿 / 下载 / 桌面等），不清理系统级残留；手动执行时默认 `--dry-run`，代理交付时用 `--apply` |

---

## 5.5 自动化巡检与通知（谁在替你盯着）

后台那两个按钮 + 几条 cron，就是「不用一直盯着也出事会被叫醒」的那套东西。

**后台两个只读按钮（`/rent/admin/`）**

| 按钮 | 接口 | 回答什么 |
|---|---|---|
| 现在能不能接单 | `POST /api/admin/rent/preflight` | 可用机器几台 / 这些机器心跳是否新鲜 / 有没有卡住的交付 / 有没有「已到账但没机器」/ UU 登录态只能人工确认 |
| 检查漂移 | `POST /api/admin/rent/drift` | KV 与 D1 的 8 类不一致（只报告，不自动改） |

**cron 分工（`worker/index.js` `scheduled`）**

| 频率 | 任务 | 说明 |
|---|---|---|
| 每 15 分钟 | 告警升级 `escalateAlerts` | P1 超过 30 分钟没人确认就升级 |
| 每 15 分钟 | 机器掉线巡夜 `watchOfflineDevices` | **有单或有待交付**的机器超过 30 分钟没心跳 → P2 告警，每台每天一次；空闲机掉线不打扰 |
| 每 4 小时 | 客户到期提醒 `notifyExpiringOrders` | 7 / 3 / 1 天各一封，按订单去重 |
| 每 4 小时 | 到期回收 `releaseExpiredRentals` | 过 24 小时宽限期 → 释放设备、作废远程凭据、标待清理 |
| 每 4 小时 | 收款待确认提醒 `notifyUnconfirmedPayments` | 客户说付了、等满 10 小时还没确认 → 汇总提醒（超 12 小时的点名） |
| 每 4 小时 | 催款 `notifyPendingOrders` | 下单超 24 小时没付款 → 汇总提醒 |
| 每 4 小时 | 排队清理 `pruneQueue` | 订单已不存在 / 已到账 / 躺过 7 天的预定单移出队列 |
| 每天 0 点（UTC） | 快照 + 漂移对账 | 快照留档；漂移只写日志告警 |

**告警走到哪**：`alert.js` 的邮件通道收件人是 `env.ALERT_EMAIL || OWNER_EMAIL`（`notify.js` 里的运维邮箱）。
线上只配了 `RESEND_API_KEY`，所以**兜底给运维本人**——以前没配 `ALERT_EMAIL` 时所有告警都是静默的，已修。

**状态字段速查（订单上）**

| 字段 | 含义 |
|---|---|
| `deliveryState` / `deliveryId` | 交付走到哪一步（`pending` / `done` / 失败重试） |
| `resetRequiredAt` + `rst:<设备>` | 重置闸门：设备必须在这之后、用同一个交付号跑过重置 |
| `resetPending` / `resetPendingReason` | 租期结束（到期 / 退租 / 退款）后待清理；下次交付成功时自动收掉 |
| `credentialsRevokedAt` | 远程凭据作废时间（到期回收、退款、客户退租都会写） |
| `uuRotatePending` / `uuCredentialsRotatedAt` | 到期 / 退租 / 退款后要求**机器上**也换新 UU 验证码：订单与 `dev:<设备>` 各写一份待办，代理心跳拿到 `rotate` 后调 `uuyc-cli assist reset-code` 并回 `POST /rent/api/device/rotate`；成功后清待办、设备写 `uuRotatedAt`、订单写 `uuCredentialsRotatedAt` |
| `compensation` / `lateConfirmDays` / `refundEligibleAt` | 12 小时补偿与 24 小时退款资格 |
| `finishedAt` / `finishedBy` | 客户自助「我用完了」 |

**定金台账（`deposit:<订单号>`）**

`pending_review`（客户传了截图，待人工核对）→ `confirmed`（人工已核对金额）→
`applied`（整单确认到账，自动抵扣）/ `refunded`（客户不租了，人工先在收款账户退钱，再在这里记账）。
已抵扣的不能再标退还；重复操作幂等。定金退还**只记账不转账**。
> 注意：按当前约定，**代理交付流程**默认会连租客主目录下的 `Documents / Downloads / Desktop / Movies / Music / Pictures` 一起清理（`rent-agent.sh` 会传 `--wipe-user-data`）；裸跑 `reset-macos.sh` 默认不带 `--wipe-user-data`。
> 如遇机器另有自用数据等特殊情况，可在执行时用运维开关临时关闭（`RESET_WIPE_USER_DATA=0`，具体见 `scripts/rent-agent/README.md`）。
> 即使打开，这也只是「用户级清理」：不清理系统级残留（`/Library`、`/Applications`、系统日志、其他账户等），
> 不注销会话、不结束正在运行的应用，也不做整盘擦除。明细见 `scripts/rent-agent/README.md`。

---

## 6. 自己怎么验一遍

```bash
# 单测（含整条生命周期）
node --test "worker/**/*.test.mjs" "worker/**/*.test.js"

# 只看生命周期那两条
node --test worker/rent/e2e-rental-lifecycle.test.mjs

# 构建
pnpm build
```

`e2e-rental-lifecycle.test.mjs` 用真 SQLite（`node:sqlite`）+ 真 `schema.sql` 跑完：
下单 → 确认到账 → 分配 → 代理重置 → 回传凭据 → 到期作废 → 下一单不重置被拒 → 重置后放行；
以及下单 → 交付 → 客户自助退租 → 下一单重新过闸门。

---

## 7. 线上排障速查
```powershell
# 某台机器的心跳（有没有 UU 进程、agent 版本）
curl.exe -sS --noproxy '*' -H "Authorization: Bearer $env:CLOUDFLARE_API_TOKEN" `
  "https://api.cloudflare.com/client/v4/accounts/a7e778c2ea02322d7cfac31f0cb73b5f/storage/kv/namespaces/be3f4daaca614f0bae64e55d5a3b8c3a/values/dev:mac601"
```

- `dev:<设备>` 里 `metrics.procs` 能看到 `UURemote*` → UU 在跑；看不到就是登录态掉了
- `ord:<订单号>` 里 `deliveryState` / `resetPending` / `credentialsRevokedAt` 说明走到哪一步
- `rst:<设备>` 是重置结论，`reset-macos.sh` 的 JSON 里 `passed` / `blocked` / `sharedSkipped` 都要看


---

## 8. 交付前 checklist（给操作的人）

一笔订单从「客户说付了」到「客户拿到 UU 验证码」，操作上只做这几步：

0. **先点「现在能不能接单」**：它会直说缺哪一项（没有已验收就绪的机器 / 机器心跳太旧 / 有卡住的交付 / 已到账没机器）

1. **核对到账**：后台订单卡片点「确认收款」（定金、全款截图分开看；个人收款码没有回调，只能人看）
   - 到账后系统会自动分配机器 + 发起交付，不需要再点别的
   - 超过 12 小时才确认的，系统按协议自动补 1 天，卡片上会出现「补 N 天」
2. **确认机器是「已验收就绪」**：D1 里 `deployment_status` 必须是 `ready`，
   否则自动分配会失败 → 会收到一封 P1「分配失败」告警，订单退回人工
   （后台设备卡片里可以改部署状态）
3. **机器要在线**：15 分钟一次的巡夜会在「有单/有待交付」的机器掉线时告警
4. **UU 得有人登录过**：UU 远程目前没有无界面登录，机器重装或登出后需要人工登一次
5. **机器不能自动休眠**：心跳靠 launchd 定时跑，Mac 一睡就不再上报，交付待办也没人领；sudo pmset -a sleep 0 disksleep 0（详见 scripts/rent-agent/README.md）
5. **看交付结果**：`ord:<订单号>.deliveryState = done` + 客户邮箱收到凭据；
   发信失败时 `deliveryMailState = failed`，后台可以重发

之后再出现的新问题，先看这几个键：`ord:` 走到哪一步、`dev:` 有没有心跳、`rst:` 重置过没过。

---

## 9. 未实现 / 待办（文档与实现的差距）

协议里已经改成「可兑现口径」，下面这几件事仍是**文档先于代码**的部分，落地前请按这里的现状理解：

| # | 待办 | 现状 | 影响 |
|---|---|---|---|
| 1 | **订单保留期清理任务** | 没有 TTL、也没有定时清理任务：KV 的 `ord:` 与 D1 的 `orders` 都长期保留（D1 只是镜像，历史单可能没有对应行）。删除只能靠后台手工「匿名化」 | 隐私声明里「期满匿名化或删除」目前没有自动执行者，只能人工兜底 |
| 2 | **退款公式计算器** | 85% 公式只写在协议里；后台退款金额靠人工填写，15% 违约金也没有独立字段 | 每次退款都要人算，算错无从校验，口径容易不一致 |
| 3 | **终止 / 暂停服务的人工路径** | 违约终止、安全风险暂停目前靠人工改状态 + 线下沟通，没有后台「终止并通知客户」的一键流程 | 处理不一致，容易漏发通知或漏记退款口径 |

> 说明：第 1 条对应的「订单保留期」在协议里已按「保存至服务结束后，期满匿名化或删除，依法需保留的除外」表述，
> 不再承诺具体的 2 年期限；真正的自动化清理任务属于后续开发项。