# 租赁 D1 运维手册

> 给未来的自己：这份文档只写**代码里现在真的有的行为**；计划中的东西会明确标「未实现 / 未验证」，不混在一起。
>
> - 基线：`origin/master` @ `5f10fd0`（2026-12-13，含 PR #111「恢复到期自动释放」）
> - 最后核对：2026-12-23（§9：一次性定时交付邮件；§8：一键装机报名 / 设备 token 鉴权 / 管理员密码信封是否 D1 权威；§7：心跳迁移）
> - 本文不含任何 token、密钥、客户姓名、订单号、IP；文中的「订单号」「设备号」都是占位符。

## 0. 现状（先看这段）

租赁现在同时用两份存储：

- **D1**：绑定 `RENT_DB`（见 `wrangler.jsonc` 的 `d1_databases`，库名 `mycathe-rent`）。负责「这台机器现在归谁」的权威判定：下单认领、到账分配、释放、排队、到期候选；另外是设备心跳/指标/告警（§7）与一键装机报名 / 设备 token / 管理员初始密码信封的权威（§8）。
- **KV**：绑定 `STATS`。订单正文、交付待办、定金/截图/优惠码/快照/埋点/会话仍然全在这里；设备心跳已改存 D1（§7）；报名与设备 token 的写入改以 D1 为准，KV 只作旧记录兼容与可选 best-effort 镜像（§8）。

两边**没有共同事务**。D1 内部用 `batch` 保证原子；跨存储靠「谁先写、失败后怎么补」的代码顺序，所以一定存在短暂不一致（4.1 节列了具体场景）。

先记住几条结论：

| 问题 | 结论 |
|---|---|
| 没跑 `sync-devices-d1` 会怎样 | D1 的 `devices` 是空的（或旧的），认领基本抢不到机器：新订单要么变成预定单，要么按 D1 里的旧状态误判 |
| 下单时机器归谁 | D1 说了算；KV 的库存数字只用于展示和「没抢到就转预定」 |
| 订单正文以谁为准 | KV；D1 的 `orders` 只是**部分镜像** |
| 到期会自动释放吗 | 会，`expiry-d1.js` 随 cron 每 4 小时跑一次（宽限 24 小时），也可手动触发；它已合入 master，线上是否已经在跑以部署状态为准 |
| 排队会自动派机吗 | 不会，预定单没付清，排队只用来显示「第几位」 |

## 1. 数据分工

### 1.1 KV（`STATS`）

| 键 | 内容 | 为什么留在这 |
|---|---|---|
| `ord:<订单号>` | 订单全文（客户信息、状态、金额、租期、交付状态、UU 凭据、续期记录…） | 订单的事实来源，后台/查单/交付/退款/统计都读它 |
| `dev:<设备号>` | 设备鉴权与占用（`orderId`、`claimedAt`、`assignments`、`tokenHash`、`uuRotatePending` 等） | 迁移后 token/占用以 D1 为准，KV 仅旧记录兼容与可选镜像（§8）；`uuRotatePending`/`assignments` 等仍从 KV 叠加读取；`metrics`/`lastSeenAt`/`risk`/`agentVersion` 已迁 D1（§7） |
| `rent:inventory:<设备号>` | 设备台账（名称/型号/序列号/成本/`deploymentStatus`/预计可用时间/故障记录） | 人工维护，低频写；已报名设备的台账权威是 D1 `devices`（后台列表合并 D1，§8） |
| `sn:<sha256(SN)>` / `enroll:<sha256(装机码)>` / `sec:device-admin:<设备号>` | 报名相关旧镜像/旧记录 | §8：D1 `enroll_serials` / `enroll_codes` / `device_admin_credentials` 为权威；这些 KV 键写失败不影响报名，读取只在 D1 无记录时兼容 |
| `dly:<设备号>` | 交付待办（`id`/`orderId`/`state`） | 每台设备一条，心跳单次 `get`，不用 list |
| `deposit:` / `deposit-receipt:` / `rcpt:` | 定金台账、定金截图、全款截图 | 与订单支付状态独立，人工核对 |
| `promo:` / `fleet:` / `rt:` / `bak:` / `del:` / `s:` / `u:` | 优惠码、旧台账、埋点、快照、审计快照、会话 | 非权威、可丢、或写入频率低；设备告警/每日摘要已迁 D1（§7） |
| `dev:index` | 设备号清单（加速表） | 避免为了知道「有哪些设备」而 list |

留 KV 的原因：单键读写便宜快、天然适合「每台设备一条」。但 KV 最终一致、没有事务，而且 `list` 每天只有 1000 次、单页最多 1000 键——所以「抢最后两台机器」「同一台机器不能有两个未释放占用」这类判定不能放 KV。

### 1.2 D1（`RENT_DB`）

| 表 | 内容 | 现在谁在写 |
|---|---|---|
| `devices` | 设备（占用关系 `order_id`、部署状态、成本、`token_hash`、预计可用时间等） | `sync-devices-d1`、下单认领、到账分配、释放、到期释放 |
| `enroll_codes` / `enroll_serials` | 一次性装机码（只存 SHA-256）与 SN→设备号永久绑定 | 管理员 `enroll-code` / 报名 batch；`enroll-serial-bind` 显式登记旧设备（§8） |
| `device_enroll_meta` | 报名元数据（`hardware_uuid_hash`、`enrolled_at`、`token_updated_at`、`token_reset_at`、`token_issued_at`） | 报名 batch；管理员 `device-token`/`bind` 更新 token 时间戳（§8） |
| `device_admin_credentials` | 管理员初始密码的 AES-256-GCM 信封（无明文/密钥） | 报名 batch 写入；受保护 GET 审计后解密（§8） |
| `device_heartbeats` | 每台设备最新心跳（`last_seen_at`、`agent_version`、`metrics_json`、`risk_json`、`cpu_streak`、`last_net_tx`） | `/device/report`（绑定 `RENT_DB` 时；替代 KV `dev:` 里这几项） |
| `device_metric_days` | 每日运行摘要（`max_cpu`、`total_tx`、`reports`、`rule_hits`、`codes_json`、`procs_json`） | `/device/report`；替代 KV `met:`，200 天留存 |
| `device_alerts` | 设备风险告警记录（`level`、`codes_json`、`detail_json`、`at`） | `/device/report`；替代 KV `alt:`，后台 `/alerts` 读取并合并迁移前旧 KV 记录 |
| `alert_dedupe` | 告警去重窗口（`ald:` 6 小时、`offline:` 30 小时） | `/device/report`、离线巡夜；替代 KV `ald:` / `offline:` 写 |
| `alert_escalations` | P1 告警 30 分钟未处理后的升级待办（3 小时 TTL） | `/device/report` 登记；cron `escalateAlerts` 读取/删除；替代 KV `esc:` |
| `scheduled_delivery_emails` | 一次性定时交付邮件排期（`order_id` / `due_at` / `status` / `attempts` / `claimed_at` / `sent_at` / `last_error` / `note`） | owner 经 D1 API 手工插入 `pending` 行；cron 每 15 分钟原子抢占 → 发正常交付邮件 → 写 `sent` / `failed`。不写订单、不写 KV（§9） |
| `device_assignments` | 分配历史；`idx_assignments_active` 唯一索引保证「同一设备只有一条未释放记录」 | 同上 |
| `orders` | 订单镜像（含客户信息、金额、状态、租期、交付状态、IP） | 下单时插入；到账分配改 `status`/`delivered_at`/`expires_at`；释放清 `device_id`；到期脚本改 `expires_at`/`released_at`；清理测试单删行 |
| `queue` | 排队（`position` 越小越靠前） | 下单入队、到账/退款/清理出队 |
| `deliveries` / `deposits` / `resets` / `audit` | 表结构存在 | **没有写入/读取代码，别当数据源**（见 4.5） |

留 D1 的原因：单主库 + 真事务 + 唯一索引，可以把「占设备 + 插订单 + 回填设备号 + 定状态 + 写分配历史」压进一个 batch；代价是每次查询一次往返、比 KV 慢，所以只在必须原子的地方用，并刻意合并成尽量少的 batch。

### 1.3 一致性模型

- D1 是「有没有货、能不能认领」的权威，也是一键装机报名 / 设备 token / 管理员密码信封 / 设备心跳的权威（§7、§8）；KV 仍是订单正文和大部分交付/定金流程的权威。
- 设备心跳/指标/风险/告警：绑定 `RENT_DB` 时**只写 D1**，不双写 KV（避免两边不一致）；读取时 D1 心跳行优先，只有 D1 还没有这台设备的心跳行（迁移前的老数据）才读 KV `dev:` 旧字段。未绑定 `RENT_DB` 时仍全走 KV。
- 设备 token 鉴权（`/device/report`、`/device/rotate`、`/device/reset`、`/device/delivery`、`/lease`、配置控制台）：D1 `devices.token_hash` 优先；只有 D1 无可用 token、D1 仍是迁移前旧镜像（`token_updated_at=0`）或 KV `tokenUpdatedAt` 严格更新时才用 KV，并把 KV token 自愈进 D1（§8）。D1 已绑定但读失败 → 503 fail closed。
- 报名（`/rent/api/enroll`）：D1 单事务提交 `enroll_codes` 核销 + `devices` token/台账 + `device_enroll_meta` + `device_admin_credentials`；KV 写（`dev:`/`rent:inventory:`/`sn:`/`enroll:`/`sec:device-admin:`）只是可选、best-effort 镜像，线上 `ctx.waitUntil` 异步，写失败/额度耗尽不影响结果（§8）。
- `orders` 是**部分镜像**，不是完整同步：下单一定插一行，但付款状态只有「自动分配成功」时才会同步过去；续期和手工绑定都不写 D1 订单。
- 没绑定 `RENT_DB` 的环境（本地、预览）里，D1 相关函数返回 `null` / `{ ok:false, reason:"no_d1" }`，调用方退回纯 KV 行为。本地测到的行为和线上不一致时，先想想是不是这个原因。

## 2. 关键流程

每一步都写清楚：**改了哪些存储、失败怎么退、有没有残留风险**。

### 2.1 下单认领（`worker/rent/index.js` + `d1-store.js` + `queue-d1.js`）

| 步骤 | 写了什么 | 失败怎么办 |
|---|---|---|
| 1. KV 算库存 | 读 `rent:inventory:` / `fleet:` / `ord:`，每个前缀最多 6 页 | list 失败或数据坏 → 退回最近快照，`available` 按 0 处理并标 `stale` |
| 2. D1 认领 | `claimAndInsertOrder` 一个 batch 五条 SQL：占设备 → 插订单 → 回填 `device_id` → 定状态 `pending`/`reserved` → 写分配历史 | D1 抛错 → 订单照常创建，但标 `stockUnverified: true`，状态按 KV 判断（日志 `d1 claim failed`）；D1 未绑定 → 函数返回 `null`，不标 `stockUnverified`，订单按 KV 库存判断（本地/预览即如此） |
| 3. 写 KV 订单 | `ord:<订单号>`（含 `deviceId`、`status`） | KV 写失败 → 请求以 503 结束，但 D1 已经有订单行和设备占用 |
| 4. 预定入队 | `reserved` 时 `queue` 插一行（`position = max+1`） | 失败 `.catch(()=>null)` 吞掉，订单仍是预定但后台看不到排位 |
| 5. 收尾 | 非预定单核销优惠码；发新单通知（异步） | 都不影响订单是否创建 |

残留风险：

- **D1 写成功、KV 写失败**：D1 有订单行 + 设备被占，KV 没订单。客户看到 503 会重试，可能产生第二单。对账会报 `orphan_d1_order` / `orphan_device_order`，目前没有后台按钮能清，需要脚本或手工处理。
- **下单即占机**：抢到设备时订单只是「待付款」，客户不付钱也会一直占着机器。到期释放只处理 `paid`，所以未付款订单不会自动释放；也**没有取消/释放按钮**，只能人工清理。
- 第 2、3 步之间不是原子的：这是「两个存储没有共同事务」最典型的暴露点。

### 2.2 确认到账 → 自动分配 → 发起交付（`admin.js` 的 `paid` 分支）

| 步骤 | 写了什么 | 失败怎么办 |
|---|---|---|
| 1. 管理员点「确认到账」 | KV 订单 `status=paid`、`paidAt` | KV 写失败 → 请求以 503 结束，之后什么都没改 |
| 2. 已绑定设备 | 直接返回「已分配到某设备，没有重复分配」 | 不会重复分配 |
| 3. D1 分配 | `assignDeviceToOrder` 一个 batch 三条 SQL：占设备（`ready` 且空闲）→ 写分配历史 → 订单回填 `device_id` 并改 `paid` + `delivered_at` + `expires_at` | 没抢到 → 返回人工处理，KV 不会写设备字段（订单在此之前已标 paid）；测试单不参与 |
| 4. 写 KV 台账 | 读 `dev:<设备号>` 校验 `tokenHash`；写订单（`deviceId`/`deviceTokenHash`/`deliveredAt`/`expiresAt`）、写 `dev:`（占用 + 最近 20 条分配历史）、更新 `dev:index` | 设备没 token → 释放 D1 占用并退回人工；KV 写失败 → 释放 D1 占用、把订单字段恢复成未分配（恢复写再失败就只能人工核对） |
| 5. 发起交付 + 出队 | 分配写完后 `startDelivery` 写 `dly:<设备号>` 和订单 `deliveryId`/`deliveryState=pending`；分配成功返回后再 `leaveQueue` | 发起交付失败**不回滚分配**，返回 `manualActionRequired`，让管理员再点「开始交付」；出队失败被吞（paid 单残留在队列） |

返回字段：`autoDelivered`、`deliveryStarted`、`manualActionRequired`、`message`。后台 toast 就是按这几个字段提示的，别只看 `ok`。

### 2.3 交付（`delivery.js` 在 KV；设备心跳的指标/风险在 D1）

1. 管理员发起交付 → 写 `dly:<设备号>`（`pending`）+ 订单 `deliveryId`/`deliveryState=pending`；同一设备已有 `pending` 时拒绝重复发起。
2. Mac 上的 rent-agent 每 5 分钟心跳，`POST /rent/api/device/report` 的响应里带 `delivery: { deliveryId, orderId }`；**心跳不下发验证码**。
3. 设备执行 `uuyc-cli assist id` / `assist reset-code`（只刷新一次，失败不重试），再 `POST /rent/api/device/delivery` 回传协助 ID 和验证码。
4. 服务端 `completeDelivery`：把 `uuCode`/`uuPass`/`uuAssistId`/`deliveryState=done` 写进订单，`dly:` 标 `done`（保留审计，不删除），然后发客户邮件。发信失败只记录，不影响交付结论。
5. 失败时管理员点「标记交付失败」→ `dly:` 和订单标 `failed`，可以重新发起；已经 `done` 的不能标失败；同一份凭据重复提交是幂等的，内容不同则拒绝。

残留风险：`dly:` 和订单是两次 KV 写（先设备、后订单），中间理论上有窗口；「拒绝重复交付」是先读后写，没有 CAS，依赖管理员串行操作。D1 的 `deliveries` 表**没有写入代码**，查交付不要去看它。

### 2.4 退款 / 清理释放（`admin.js` 的 `refund`、`purge-test`、`delete-test`）

| 操作 | 写了什么 | 失败/残留 |
|---|---|---|
| 退款 | 前置 `status=paid`：KV 改 `refunded` + 金额/原因/操作人 → `leaveQueue` → 清 KV `dev:` 占用（保留 tokenHash 和历史）→ D1 `releaseDevice`（设备清占用、关分配历史、订单清 `device_id` + `released_at`）→ 发客户邮件 | D1 释放失败被 `catch` 吞掉：订单已退款、设备却还占着，对账能发现（`occupancy_conflict`），但没有自动修复；再点退款会被 409 挡住 |
| 清理测试单 | 需要 `isTest=true` + 原样输入订单号：先写 `del:<订单号>:<时间>` 审计快照（1 年）→ 清 `dly:` / KV `dev:` 占用 / 定金和截图 / `ord:` → D1 `forgetOrder`（关历史、释放设备、删 `queue` 行、删订单行） | `forgetOrder` 失败被吞：D1 留下订单行和占用 |
| 删除测试单 | 只处理「未付款、无付款记录、无设备、已标测试、已确认订单号」的单，只删 KV `ord:` | **不删 D1 订单行**，会留下孤儿（`orphan_d1_order`）；这类单没占设备，只是脏数据 |

注意：`delete-test` 和 `purge-test` 都不是「取消订单」；普通未付款订单没有可用的释放入口。

### 2.5 到期释放（`expiry-d1.js`，随 cron）

- **触发**：cron 每 15 分钟一次，但重活只在 UTC 4 小时整点跑（`isFourHourSlot`）；到期释放是其中一个任务，另外还有文章同步、到期提醒、催款、数据快照。也可以手动触发（见 3.2）。
- **候选**：D1 `orders.status='paid'`、`device_id` 非空、`expires_at > 0` 且 `expires_at <= now - 24 小时`（宽限期固定 24 小时），每轮最多 20 单。
- **复核（全部满足才动手）**：KV 里订单存在且 id 一致、`status=paid`、没有 `releasedAt`、`expiresAt` 同样过了宽限；并且确实交付过（`deliveredAt > 0` 或 `deliveryState=done`）。
- **动作**：D1 一个 batch（关分配历史、设备清占用、订单清 `device_id` 并写 `released_at`）→ KV 订单写 `releasedAt` → KV `dev:` 清 `orderId`（保留并更新 `assignments`）。
- **跳过规则**：KV 读失败或数据坏 → 一律不动（fail closed）；KV 显示已续期 → 不释放，并把 D1 的 `expires_at` 纠正成 KV 的值；未交付 → `needsReview+1` 交人工。
- **返回（成功时）**：`{ ok, checked, released, skipped, needsReview }`；没绑 D1/STATS 时返回 `ok:false`。
- **历史**：旧的「扫 KV 列表」版本因会误释放有效订单，在 PR #83 被停用；现在这版是「D1 找候选 + KV 逐单复核」，PR #111 已合入 master。**合入不等于线上已验证**，第一次上线后要自己看日志确认。

残留风险：D1 里没有订单行的历史订单永远不会被这个脚本挑中（`orphan_kv_order`）；每轮 20 条上限，积压时要多跑几轮；KV 设备记录写失败时 D1 已释放而 KV 还挂着——这时**先修 KV 再同步**，否则 `sync-devices-d1` 会按 KV 把 D1 又写回「占用」。

### 2.6 排队入队 / 出队（`queue-d1.js`）

- **入队**：下单认领失败（`reserved`）时写 `queue`，`position = max(position)+1`；同一订单重复入队是幂等的，不会把位置往后推。
- **出队**：确认到账且自动分配成功 → `leaveQueue`；退款 → `leaveQueue`；清理测试单 → `forgetOrder` 一起删。
- **不自动派机**：预定单还没付清，自动分配等于把库存押在未付款的订单上，客户可能反悔或只是问问。所以队列只维护顺序，后台会显示「排队第 N 位」，真正的分配仍由「确认到账」触发。
- **残留风险**：入队失败被吞会少一条记录；位置只增不回收；先付款的新单可能直接抢到设备（认领是「先到先得空闲设备」，不看队列），排队不代表锁位。

## 3. 每季度核对

### 3.1 `sync-devices-d1`（把 KV 台账镜像进 D1）

**什么时候必须跑**：设备部署状态改成 `ready` 之后、改完成本/预计可用时间之后、手工绑定过设备之后、以及每季度例行一次。不跑的话 D1 的 `devices` 与 KV 不一致，认领结果会错。

**怎么跑**：

- 后台 `/rent/admin/` → 设备台账右上角「同步到 D1」按钮；
- 或 `POST /api/admin/rent/sync-devices-d1`（需要 admin 会话、同源 Origin、`content-type: application/json`；只有 `admin` 能调，`rent_admin` 不行）。

**返回字段**：`synced`（共同步几台）、`created`（新建几行）、`updated`（更新几行）、`conflicts`（占用关系与 D1 旧值不同的设备）。
`conflicts` 里只有设备号和两侧的订单号，不要外传。

**要点**：

- 这个接口**只写 D1 `devices`，不改 KV、不改订单**。
- 冲突时**以 KV 为准**，直接用 KV 的值覆盖 D1。如果判断 D1 才是对的（例如 D1 已经释放、KV 还挂着旧占用），必须**先手工修 KV，再同步**，否则会把 D1 写回错误状态。
- 每次点击会 list 两遍 KV（`rent:inventory:` 和 `dev:`，每页 100），有 KV list 额度成本，不要反复点。

### 3.2 手动触发 `expiry-release`

没有后台按钮，只有接口：`POST /api/admin/rent/expiry-release`（admin 会话，同源 Origin，JSON）。条件和 cron 完全一致（D1 候选 + KV 复核 + 24 小时宽限期），手动点不会放宽。成功时返回 `{ ok, checked, released, skipped, needsReview }`：

- `needsReview > 0`：有「到了期但没交付」或「KV 设备记录没写成功」的单，去订单时间线人工看，别直接当成功。
- 正常每季度跑一次对账；cron 每 4 小时也会自动跑。

### 3.3 迁移对账脚本 `scripts/rent-migration-audit.mjs`

**性质**：纯离线、只读本地文件，不连 KV/D1、不发网络请求；参数只能是**本地文件路径**（URL、UNC、`\\` 开头一律拒绝，退出码 2）；脚本保证输出不回显输入值、路径和解析错误。

**输入**：一份**已脱敏**的 JSON 快照。KV 部分只认 `dev:`、`rent:inventory:`、`ord:` 三个前缀（`dev:index` 忽略），`value` 可以是对象或 JSON 字符串；D1 部分给 `devices` 和 `orders` 的原始行（snake_case 字段）。示意（编号都是占位符）：

```json
{
  "kv": [
    { "key": "dev:<设备号>", "value": { "orderId": "", "tokenHash": "[redacted]" } },
    { "key": "rent:inventory:<设备号>", "value": { "deploymentStatus": "ready" } },
    { "key": "ord:<订单号>", "value": { "status": "paid", "deviceId": "", "releasedAt": 0 } }
  ],
  "d1": {
    "devices": [{ "id": "<设备号>", "order_id": "", "deployment_status": "ready" }],
    "orders": [{ "id": "<订单号>", "status": "paid", "device_id": "", "released_at": 0 }]
  }
}
```

**怎么准备快照**：从 Cloudflare 控制台或只读 API 导出上述 KV 键和 D1 两张表，然后把姓名、联系方式、邮箱、IP、`tokenHash`、`metrics` 等全部删掉或替换（脚本用不到，但留在磁盘上就是风险）。**不要**把未脱敏的原始导出放进仓库或桌面。

**怎么跑**：

```sh
node scripts/rent-migration-audit.mjs ./snapshot.json
```

**输出**：`counts`（kv 条数、d1Devices、d1Orders、findings 数）+ `findings`（每条形如 `{ code, source, row, field }`）。脚本永远 `dryRun: true`，只出报告，不改任何东西。

**看什么**：

| code | 含义 / 处理 |
|---|---|
| `missing_field`、`invalid_record`、`duplicate_id` | 数据本身坏了；先查导出和写入路径，别急着修 |
| `orphan_kv_device`、`orphan_d1_device` | 设备只在一侧存在，补同步或确认真的是弃用设备 |
| `missing_inventory`、`orphan_inventory` | `dev:` 和 `rent:inventory:` 不配对 |
| `deployment_conflict`、`invalid_deployment_status` | KV 与 D1 的部署状态不一致 / 枚举外；先修 KV 再同步 |
| `occupancy_conflict` | KV `dev.orderId` ≠ D1 `devices.order_id`；先判断哪边是事实，再改 KV 后同步 |
| `orphan_device_order`、`orphan_order_device` | 设备占用指向不存在的订单 / 订单指向不存在的设备 |
| `order_device_conflict` | 订单的 `deviceId` 与设备记录里的 `orderId` 不一致 |
| `multiple_orders_for_device` | **最严重**：同一台设备被多个未释放订单占用（超卖痕迹）；按「先下单者赢」人工处理，另一单重派 |
| `orphan_kv_order`、`orphan_d1_order` | 订单只在一侧存在；历史 KV 订单在 D1 没有对应行，会报 `orphan_kv_order`，属已知（见 4.5） |

**处理顺序**：先修「一机多单」→ 再修占用/部署漂移（先改 KV，再 `sync-devices-d1`）→ 最后清孤儿行。

### 3.4 顺带核对

- `node scripts/d1-apply.mjs --dry-run`：只打印 `schema.sql` 会执行的语句和条数，确认建表脚本没被漏改（`schema.sql` 是幂等的，正式应用用 `node scripts/d1-apply.mjs`）。
- `GET /rent/api/health`：返回 `{ ok, kvBound, combos }`，只能证明 KV 绑没绑，不能证明 D1。
- Cloudflare Workers 日志（`wrangler.jsonc` 开了 observability）：搜 `rent expiry`、`rent notify`、`kv_list`、`d1 claim failed`、`expiry-d1: 已释放到期设备`。
- 改过代码就 `pnpm test`（Node 22+，测试用了内置 `node:sqlite` 跑真实 SQLite 事务）。

## 4. 已知缺陷与限制（最重要，老实写）

### 4.1 两个存储没有共同事务

KV 和 D1 之间没有分布式事务，补偿也只在单个函数里做，跨函数、跨请求不保证。已知会出现的不一致：

| 场景 | 可能的结果 | 现在怎么发现/恢复 |
|---|---|---|
| 下单：D1 写成功、KV 写失败 | D1 有订单 + 设备被占，KV 没订单；客户重试可能多一单 | 对账 `orphan_d1_order` / `orphan_device_order`；手工清或写脚本 |
| 到账：D1 分配成功、KV 写失败 | 代码会释放 D1 并恢复订单字段；恢复写再失败就两边都不认 | 后台提示「台账写入失败」，人工核对 |
| 退款：KV 已退款、D1 释放失败 | 订单退款了，设备还占着 | 对账 `occupancy_conflict`；目前没有自动修复 |
| 到期：D1 已释放、KV 设备记录写失败 | D1 释放了，KV 还挂着旧占用 | 下次 `sync-devices-d1` 会按 KV 写回占用——**先修 KV 再同步** |
| 清理测试单：`forgetOrder` 失败 | D1 订单行和占用残留 | 对账 `orphan_d1_order` |

没有跨库事务、补偿队列、定时自动对账修复；只能靠 `rent-migration-audit.mjs` + 手工处理。

### 4.2 自动分配没有在真实机器上验证过

- 单测用**真实 SQLite** 覆盖了分配、无货退回、无 token 回滚、KV 写失败回滚、重复确认到账等路径（`paid-auto-assign.test.mjs` 等），但这些是模拟环境。
- 目前库存里**两台机器仍是 `pending_deployment`**（12-23 之前都应是这个状态；代码里认领会跳过待部署设备）。只要没有 `ready` 设备，认领就永远抢不到，线上也就没有真正跑过「到账 → 自动分配 → 心跳取待办 → 回传凭据 → 发邮件」这条全链路。
- 第一台机器验收成 `ready` 之后，请按顺序做：`sync-devices-d1` → 用一笔测试单确认到账 → 观察 D1 `devices`/`orders`、KV `dev:`/`ord:`、`dly:` 和客户邮件 → 再开放给真实客户。

### 4.3 客户隔离重置没有实现完整

- `schema.sql` 里有 `resets` 表和订单/交付的 `reset_required_at` 字段，但 **worker 里没有任何写入、校验或强制执行代码**；交付流程不会检查「这台机器上一次重置成功了吗」。
- **重置范围只覆盖用户态数据**（用户目录、应用配置等）；系统级残留（系统账户、系统级安装/服务、全局配置）不在覆盖范围，不能对外承诺「换客户 = 彻底干净」。这条是当前设计边界，仓库里没有对应的实现代码可核对。
- 现在换客户靠人工重置 + 人工核对；`scripts/rent-agent/rent-inventory.py` 只是**只读盘点线索**，不删除、不清理、也不能作为清理授权。

### 4.4 排队不自动派机

- 原因：预定单还没付清，自动派机等于把库存押在未付款的订单上，客户可能反悔。
- 后果：机器空出来后，队首**不会**自动拿到；必须人工确认到账（触发 D1 分配）或手工绑定。排队只用于显示顺序，不锁库存。
- 因为认领是「先到先得空闲设备」、不看队列，先付款的新单可能直接插到排队客户前面。

### 4.5 其他代码核对出来的坑

- **手工 `bind` / `delivery-bind` 只写 KV，不写 D1**：绑完必须跑 `sync-devices-d1`。而且这两条路径不会把 D1 订单改成 `paid`、也不会写 `expires_at`，到期释放看不到这类订单。
- **下单即占机 + 没有取消/释放入口**：未付款订单会一直占着设备，`expiry-d1` 只处理 `paid`；「清理测试单」只对标记 `isTest` 的单有效。未付款单泄漏库存只能人工处理。
- **D1 里没有订单行的订单，确认到账会「占机后失败」**：`assignDeviceToOrder` 先占设备、写分配历史，再更新 `orders` 行；如果这单在 D1 没有行（历史 KV 订单，或下单时 D1 插入失败的订单），batch 后面两条更新 0 行，函数最终返回失败（`reason` 还会是误导性的 `no_ready_device`），但调用方只对「无 token / KV 写失败」做补偿释放，**不会释放这台设备**——D1 里留下一个没有订单的占用。对账表现为 `orphan_device_order`；恢复时先确认 KV `dev:` 没占用，再 `sync-devices-d1`（以 KV 为准写回空闲）。给旧订单做自动分配前，先在 D1 补订单行，或改走人工绑定。
- **`devices.agent_version` / `last_seen_at` 仍没有写入代码**：心跳时间/版本改存 `device_heartbeats`，不写 `devices` 这两列；后台设备列表、接单预检、离线巡夜、配置概览直接读 `device_heartbeats`（没有行时退回 KV 旧字段）。
- **`delete-test` 不删 D1 订单行**：会留孤儿行（不影响设备，但污染对账）。
- **后台「标为未到账」只改 KV**：D1 里已经分配的设备和分配历史不会回滚，别拿它当取消按钮用。
- **D1 `orders` 是部分镜像**：历史 KV 订单不在 D1（对账报 `orphan_kv_order`），这类订单的到期释放要人工处理；付款状态只有自动分配成功才同步。
- **`deliveries` / `deposits` / `resets` / `audit` 四张表只有建表语句**，没有写入代码；别去那里查交付、定金或审计。审计留痕实际是 KV 的 `del:` 键（1 年 TTL）。
- **KV 列表额度（1000 次/天）仍被消耗**：库存展示、后台列表、到期提醒、快照、`sync-devices-d1` 都会 list。用尽时库存退回快照（`available=0`、`stale`），后台按订单号操作仍可用。
- **订单/交付/退款读路径仍全在 KV**：KV 最终一致窗口内可能看不到刚写的状态；界面数字不是强一致，不要拿它当「已锁定」的依据。
- **D1 单主库**：每次查询一次往返，下单/到账比纯 KV 慢；不要在这些路径上再加串行查询。

## 5. 出事时先看哪里

| 症状 | 先看 |
|---|---|
| 新订单大量变成预定单 / 分配异常 | 后台设备台账是否 `ready`；有没有跑过 `sync-devices-d1`；D1 `devices` 是否为空/旧 |
| 客户付了钱但没分到机器 | 确认到账返回的 `message` 里的原因（无 ready 设备 / 无 token / D1 没抢到 / KV 写失败）；设备台账 token 是否下发 |
| 设备一直显示被占用 | D1 `devices`/`order_id` 与 KV `dev:` 是否一致；对账 `occupancy_conflict` |
| 客户没收到交付邮件 | 订单 `deliveryState` 是否 `done`、`deliveryMailState`；`dly:` 是否 `done`；设备日志里的 `交付：` 行 |
| 到期了设备没释放 | 订单在 D1 是否有行、是否 `paid`、是否交付过、是否过了 24 小时宽限；手动触发 `expiry-release` 看 `needsReview` |
| 后台列表空/报错 | KV list 额度是否用尽（日志 `kv_list` 的 `outcome`）；用「按订单号操作」兜底 |
| 本地/预览行为和线上不一致 | 本地没有绑定 `RENT_DB`，D1 相关逻辑会退回纯 KV |

## 6. 维护约定

- **本文只写已实现的行为**。改 D1 相关代码时，同步更新：第 1 节的数据分工、第 2 节的失败/回滚、第 4 节的缺陷列表。
- 主要文件：`worker/rent/schema.sql`、`d1-store.js`、`queue-d1.js`、`expiry-d1.js`、`delivery.js`、`admin.js`（`paid`/`refund`/`purge-test`/`sync-devices-d1`/`expiry-release`）、`worker/index.js` 的 `scheduled()`、`scripts/rent-migration-audit.mjs`、`scripts/d1-apply.mjs`。
- 本文不写任何 token、密钥、客户姓名、订单号、IP；要贴日志先脱敏。D1 的 `orders` 里也有客户个人信息（姓名、联系方式、邮箱、IP），导出和对账前按个人信息处理。
- 改完记得更新开头的「基线 commit」和「最后核对」日期；基线对不上就说明文档又落后了。

## 5. 2026-12-13 深夜补记（后来合入的改动）

上面写的是 PR #111 时的状态，之后又合了几个 PR，行为有变化，以这一节为准：

- **#112**：D1 里没有订单行的历史订单在确认到账时，会先补订单行再认领设备；旧实现会「占住设备却报分配失败」，造成泄漏。
- **#113**：后台设备台账多了「立即检查到期」按钮（调用 `expiry-release`），订单卡上会出现重置状态行。
- **#114 交付强制隔离重置**：`completeDelivery` 在写凭据前要求这台设备上报过「本次交付发起之后」的成功重置记录（`rst:<设备号>`，绑定 deliveryId，时间用服务端收到上报的时间），否则 409 且不写凭据。**代理必须升到 v3**，旧代理过不了闸门。重置脚本是部分隔离（只清用户态数据），不是彻底擦除。
- **#115**：未付款订单占用设备超过 2 小时自动释放（`releaseStaleHolds`）；后台人工绑定会补写 D1（`recordManualBinding`），且不会从别的订单手里抢设备；`delete-test` 会清 D1 孤儿行。
- **#116**：新增只读对账 `auditDrift`（每日 UTC 0 点随 cron 跑一次、只打计数；admin 接口 `drift` 可随时看），报四类偏差：设备占用不一致、KV 有设备但 D1 没同步、D1 有机器但 KV 没 token、D1 孤儿占用、已付款却没设备。**只报告不自动纠正。** 续期时同步写 D1 的 `expires_at`。

当前真实环境核对结果（2026-12-13 18:19，脱敏快照跑 `scripts/rent-migration-audit.mjs`）：KV 4 项、D1 设备 2 台、D1 订单 0 条，两处偏差都可解释——`mac602` 还没下发 token、那笔预定单在 D1 上线前创建所以没有 D1 行（确认到账时会自动补）。

## 6. 2026-12-15 补记（客户退租并发 + 台账恢复一致性）

- `/order/finish`（客户自助退租）不再拿请求开头读到的旧订单整单写回：写前重读最新订单，只合并退租字段；最新状态若已有 `finishedAt` 则幂等返回，若已 `refunded`/`cancelled` 则按 409 返回。管理员并发的确认到账/绑定/续期/备注/退款不会被旧对象回滚。KV 没有 CAS，两个写请求几乎同时落到 `put` 的窗口仍只能人工核对。
- `sync-devices-d1`（KV → D1 台账恢复/重建）：
  - 同步范围改为 `rent:inventory:` 与 `dev:` 的并集；只有 `dev:` 记录的设备也会重建（缺 inventory 时按 `pending_deployment`，且不覆盖已有部署状态）。
  - 有效占用仍「只补空、不清空」；但补进来的占用会同时补齐 `orders.device_id`（缺订单行时按 KV 订单最小字段补行）和 active `device_assignments`。重建后占用能被 `releaseDevice` / 到期释放正常释放。
  - KV 订单已终结、已滞留释放（`releasedAt`）或缺失时，不再把陈旧占用补进空 D1；D1 已占用且 KV 明确显示该单已不再占设备时，同步会安全释放这段陈旧占用（订单引用与分配历史一并清）。
  - mapping 缺少 `tokenHash` 时保留 D1 已有 `token_hash`；KV 明确给出新 token 才更新。
  - 返回新增 `released`、`ordersLinked`、`assignmentsLinked`、`orderConflicts`；`conflicts` 中 `keptD1` / `releasedStale` / `stale` 标明处理结果。
  - 第 3.1 节「冲突时以 KV 为准，直接用 KV 的值覆盖 D1」是 2026-12-13 的旧描述，已不准确；以本节为准。
- 仍未覆盖：D1 的「一机多单」、订单与设备互相指向不同设备等情况只报冲突，不自动选边；KV 读失败时按「未知」保留 D1 占用；后台同步按钮的提示文案仍写着「已按台账覆盖」，与实际「冲突保留 D1」不一致（仅文案，未改界面）。

## 7. 2026-12-23 补记（设备心跳 / 指标 / 告警迁移到 D1）

背景：Cloudflare 免费 KV 每天只有 1000 次写入。设备每 5 分钟一次心跳，原本每次写 `dev:<设备号>` 和 `met:<设备号>:<日期>` 两条，约 576 次/天，是当时最大的 KV 写源。绑定 `RENT_DB` 的生产路径现在把心跳拥有的字段和记录写到 D1：

- **写**：`/device/report` 的 `recordMetricsD1` 在一个 `batch` 里原子 upsert `device_heartbeats` + `device_metric_days`；风险命中时另写 `device_alerts`、`alert_dedupe`，P1 另写 `alert_escalations`。普通心跳**零 KV 写**；`dev:<设备号>` 只读（tokenHash / orderId / uuRotatePending 等），不再回写心跳字段。
- **读**：`admin.js` 设备列表、`offline-watch.js`、`preflight.js`、`config-api.js` 的配置概览把 `device_heartbeats` 叠加到 KV 设备记录上：有 D1 心跳行时以 D1 为准，没有行时退回 KV 旧字段（部署当天的过渡兼容）。`alert_dedupe` 同时识别 KV 里迁移前仍在有效期内的 `ald:` / `offline:` 标记，避免重复告警。
- **告警**：`shouldAlert` / `scheduleEscalation` / `escalateAlerts` 在有 `RENT_DB` 时改走 D1，告警通道（邮件 / Bark / 飞书 / TG / 阿里云）不变。`escalateAlerts` 顺带按 200 天清理摘要与告警记录，并清理过期的去重窗口 / 升级记录；`device_alerts` 是后台 `/alerts` 的新来源，并合并迁移前的 KV `alt:` 旧记录。
- **本地 / 预览**：未绑定 `RENT_DB` 时仍走 `monitor.js` / `alert.js` 的 KV 路径，行为不变。
- **Schema**：`schema.sql` 追加了 `device_heartbeats`、`device_metric_days`、`device_alerts`、`alert_dedupe`、`alert_escalations`；运行时 `heartbeat-d1.js` 的 `ensureHeartbeatSchema` 也会幂等 `CREATE TABLE IF NOT EXISTS`，不改旧表，因此不需要先执行迁移脚本。`devices.last_seen_at` / `devices.agent_version` 两列仍不写，心跳快照在 `device_heartbeats`。
- **兼容 / 限制**：`/device/report` 的设备 token 鉴权仍只信 KV `dev:`（保持原有安全口径，避免 D1 里可能滞后的 `token_hash` 让旧 token 继续有效）；`dev:`、订单、`dly:`、`rst:`、`dev:index`、`cfg:` 等仍会写 KV。非心跳的 KV 写（下单、交付、后台编辑、快照、登录会话等）不在本次范围；`makeSnapshot` 仍只打包 KV，不再包含最新心跳/指标（它们只在 D1，需单独导出备份）。D1 心跳相关代码见 `worker/rent/heartbeat-d1.js` 与其回归测试 `worker/rent/heartbeat-d1.test.mjs`。
- **回退**：回滚本 PR 对应提交即可；已经写入 D1 的心跳行不会自动回到 KV，回滚后的首个心跳会重新写入 `dev:` / `met:`（之前读 KV 旧字段作为过渡）。回滚前如需保留证据，先备份上述 D1 表，不要直接删表。

## 8. 2026-12-23 补记（一键装机报名 / 设备 token 鉴权 / 管理员密码信封迁移到 D1）

背景：KV 写额度耗尽时，`POST /rent/api/enroll` 在 D1 提交（核销装机码 + upsert devices）之后，
第一个 KV put（`sec:device-admin:`）就 429 → 返回 503；旧逻辑的 D1 补偿删掉了新 `devices` 行，
却留下 `enroll_serials` 绑定，同一装机码重试变成 409。本次把报名与设备 token 的权威整体迁到 D1：

- **D1 权威（同一个 batch）**：`enroll_codes` 条件核销 → `devices` upsert（`token_hash` / `serial` /
  `label` / `model` / 台账字段 / `deployment_status='pending_deployment'`）→ `device_enroll_meta`
  → `device_admin_credentials`（AES-256-GCM 信封）。四个条件语句都要求本事务刚核销的码与设备新
  `token_hash`，要么一起提交要么一起回滚。回读校验码、token、meta、信封后才返回 token。
- **KV 只做镜像**：`sec:device-admin:` → `enroll:` → `sn:` → `rent:inventory:` → `dev:`（最后）按旧顺序
  尽力写，每步吞错；Worker 路线用 `ctx.waitUntil` 异步，不阻塞响应。KV 写失败（如 429 额度耗尽）、
  KV 未绑定都**不影响报名结果**；签发装机码同样不再因 KV 镜像写失败而失败。旧的 D1 回滚路径已删除。
- **鉴权 D1 优先**（`worker/rent/device-auth.js`）：`/device/report`、`/device/rotate`、`/device/reset`、
  `/device/delivery`、`/lease`、配置控制台都先读 D1 `devices.token_hash`；旧 KV `dev:` 只在
  (a) D1 无该设备/无 token，(b) D1 还是迁移前旧镜像（`device_enroll_meta.token_updated_at=0`），
  或 (c) KV `tokenUpdatedAt` 严格更新（滚动发布期间旧实例只写 KV）时生效，并尽力把 KV token
  自愈进 D1 + 记录时间戳。迁移后 D1 新 token 立即生效，滞后的 KV 旧 token 不再有效。D1 绑定后
  读失败 → 503 fail closed。
- **token 写方同步 D1**：后台 `device-token`（含 reset）、管理员/legacy `bind` 都会在 D1 已有该设备时
  先写 `devices.token_hash` + meta（同一 batch），KV 仅镜像（后台 `device-token` 的 KV 写失败不再
  影响新 token）；`sync-devices-d1` 不再用滞后的 KV token 覆盖已迁移 D1 token（按 meta 时间戳/
  迁移状态判断；D1 未迁移时仍按旧 KV 优先）。
- **管理员初始密码**：D1 `device_admin_credentials` 为权威；旧 KV `sec:device-admin:` 只在 D1 无行时
  兼容读取。D1 有行但损坏/读失败 → 503，不回退 KV；仍先写 D1 `audit` 再返回明文；响应/审计/日志
  均无明文/密钥。后台设备列表合并 D1：已报名设备（有 meta）以 D1 字段为准，旧台账设备 KV 优先、
  D1 补缺；KV list 失败时只要 D1 可读仍返回设备。后台 `device` 编辑/验收先写 D1 `devices`，KV 仅镜像。
- **旧设备迁移缺口**：`serial` 为空、id 非 `sn-` 派生值的旧设备（如 `mac601`）不能凭 SN/hostname
  自动认领。新增 `POST /api/admin/rent/enroll-serial-bind`（仅 admin，body `{deviceId, serial}`）：
  只写 D1 `enroll_serials` + `audit`，不改设备/占用/token/KV。**未登记前**，只要存在“serial 为空 +
  占用中 + 未绑定 SN”的旧设备，需要新建 sn- 设备的报名一律 409（不消费码、不建行、不轮换）；
  登记后同 SN 报名解析到旧设备：占用中走活跃订单 409，释放后可正常重装轮换；其他新机器不再被挡。
  **不能自动推断的情况如实保留**：没有显式绑定就不猜。本次未改真实 mac601 数据、未执行真实迁移。
- **Schema**：`schema.sql` 追加 `device_enroll_meta`、`device_admin_credentials`（`enroll_codes` /
  `enroll_serials` 此前已有）；`enroll.js` 的 `ensureEnrollSchema` 运行时幂等建表，旧 D1 只缺新表
  时首个报名请求自动建表（无需先手工迁移）。
- **仍依赖 KV 的流程（不在本次范围）**：订单 `ord:`、交付待办 `dly:`/重置 `rst:`、`uuRotatePending`/
  `assignments`、退款/到期释放写 `dev:`、`sync-devices-d1` 的列表来源、快照、后台编辑 KV 镜像等。
  KV 写额度耗尽时这些旧流程仍可能失败；自动分配/交付在 KV `dev:` 镜像缺失时会读 D1 token 并
  尽力回写 KV，但 KV 仍写不进去时按既有失败/回滚逻辑处理。
- **与 §7 的关系**：§7 里“设备 token 鉴权仍只信 KV `dev:`”已被本节取代（D1 优先 + 旧 KV 兼容）；
  `heartbeat-d1.test.mjs` 对应的“只有 D1 token、KV 无记录”用例已改为期望鉴权成功（D1-only 报名）。
  心跳本身的零 KV 写、D1 心跳优先逻辑不变。
- **验证**：`enroll.test.mjs` 33 项（含 KV 写全部失败时首次报名/重装、D1-only 后台列表/验收/密码读取、
  旧设备迁移与 `enroll-serial-bind`、核销失败无残留绑定、D1/KV token 新旧兼容、rotate/reset/delivery
  鉴权、纯 D1 无 KV、旧 D1 缺新表运行时建表）；全量 worker 测试 654 项 / 653 通过，唯一失败是
  改动前基线就存在的 `secret-scan` 对 `scripts/rent-agent/install-ai-tools.test.cjs:261` 的假阳性。
  未做真机/线上写操作验证；上线后仍以只读探测为准。
- **回退**：revert 对应提交即可；D1 新表/行可保留。回滚后旧代码鉴权只读 KV，若新 token 只在 D1
  而 KV 镜像未写成功，该 token 会失效，需管理员 `device-token(reset:true)` 重发并同步 KV（或先
  确认镜像已补齐）。

## 9. 2026-12-23 补记（一次性定时交付邮件）

窄口运维能力：owner 在 D1 `scheduled_delivery_emails` 插入一行排期，cron 到点后发送**正常的交付凭据邮件**
（复用 `notify.js` 的 `sendDeliveryCodeMail` 模板，可附一段纯文本说明）。没有公开 HTTP 入口；不新增订单、
不改订单凭据、不写 KV、不影响自动交付邮件和后台重发。完整操作手册见
[scheduled-delivery-email.md](scheduled-delivery-email.md)。

- **流程**：`scheduled()` 每次 cron（每 15 分钟，**在 `isFourHourSlot` 提前返回之前**）调用
  `runScheduledDeliveryEmails(env)`。它先幂等建表，读取 `status='pending' AND due_at <= now` 的到期行，
  用条件 `UPDATE ... SET status='sending', attempts=attempts+1, claimed_at=? WHERE id=? AND status='pending'
  AND due_at=? AND due_at<=?` 原子抢占；只有 `changes=1` 的那次调用继续。
- **到点窗口**：`due_at <= now <= due_at + 60 分钟`。60 分钟宽限覆盖 cron 每 15 分钟一次时最多 4 个延迟
  slot；超过宽限的旧行只标 `failed` / `last_error='expired_grace'`，绝不补发。10:00 北京时间 =
  2026-12-23T02:00:00Z = `due_at=1797991200000`，宽限到 03:00Z（`1797994800000`）。
- **订单校验**：从 KV 重新读 `ord:<order_id>`（不缓存，轮换后的当前 RustDesk 验证码生效）；要求 16 位
  十六进制订单号、JSON 内 `id` 一致、`status='paid'`、未终结（无 `refundedAt`/`finishedAt`/
  `credentialsRevokedAt`/非滞留释放的 `releasedAt`）、`deliveryState='done'`、`expiresAt > now`、
  有邮箱、且 RustDesk 凭据齐全或是旧 UU 凭据齐全。任一不满足 → 标 `failed` 短码，不发信。
- **发信**：RustDesk 订单沿用正常自动交付邮件（主入口 RustDesk，不附旧 UU 备用段）；旧 UU 订单仍用
  原 UU 模板。`MAIL_FROM` 仍由现有 `env.MAIL_FROM` 提供；`note` 经 `sanitizeDeliveryNote` 去控制字符、
  统一换行、压缩空行并限制 500 字符后，以纯文本追加在正文末尾；`note` 为空时正文与旧版逐字一致。
- **at-most-once**：每行只抢占一次；发送后无论成功、HTTP 失败、网络异常、未配置发信服务都不会自动回到
  `pending`。上游失败标 `failed`（短码），不再重试；发信后写 D1 失败时行留在 `sending`（`stateErrors`
  计数），同样不重试。宁可少发，不可重发；人工确认上一封没发出后可另插新行显式重排。
- **日志/存储**：日志只记 `{checked, claimed, sent, failed, expired, stateErrors}` 聚合计数；不记收件人、
  订单号、凭据、正文、`note` 或上游响应。D1 `last_error` 只存固定短码（或 `mail_http_<三位状态码>`）。
- **Schema/回退**：`schema.sql` 追加 `scheduled_delivery_emails` 与 `idx_scheduled_delivery_emails_due`；
  运行时 `ensureScheduledDeliverySchema` 幂等 `CREATE TABLE IF NOT EXISTS`，不需要先手工迁移。回退只需
  revert 对应提交；已有排期行/表可保留（旧代码不会读它）。上线验证仅做健康检查、schema 只读与合成测试行
  清理，未发送任何真实邮件。
