# 一次性定时交付邮件（scheduled_delivery_emails）

> 状态：2026-12-23 新增；窄口、一次性、at-most-once。**没有公开 HTTP 接口**，只有 owner 通过 D1 插入排期、
> Worker cron 读取发送。本文不含任何真实收件人、订单号、凭据。
>
> 适用场景：owner 已确认某订单完成交付（`deliveryState='done'`、已付款、未过期），但希望在指定时间
> （例如 2026-12-23 10:00 北京时间）才发送**正常的交付凭据邮件**，并可选附一段纯文本说明。

## 1. 行为一览

- **入口**：`worker/index.js` 的 `scheduled()` 每次 cron（`*/15 * * * *`）都会调用
  `runScheduledDeliveryEmails(env)`；调用位于 `isFourHourSlot(event.scheduledTime)` 提前返回**之前**，
  所以 02:00 UTC（北京 10:00）这类非 4 小时档也会执行。
- **表**：D1 `RENT_DB` 的 `scheduled_delivery_emails`（运行时幂等建表；`schema.sql` 已追加）。
- **一行 = 一封邮件**：到点后先用条件 `UPDATE` 原子抢占 `pending → sending`，只有抢到的调用继续；
  每行 `attempts` 最多推进一次，**任何失败/异常/不确定都不会自动重试**。
- **到点窗口**：`due_at <= now <= due_at + 60 分钟`（`SCHEDULED_DELIVERY_GRACE_MS`）。
  cron 每 15 分钟一次，60 分钟宽限覆盖最多 4 个延迟 slot。超窗旧行只标 `failed` /
  `expired_grace`，**绝不补发**（不会几天后才发）。
- **每次现读订单**：从 KV `ord:<order_id>` 读取当前订单（不缓存），因此排期后轮换的 RustDesk 验证码
  会生效；排期表不存任何凭据、邮箱或邮件正文。
- **正常模板**：复用 `notify.js` 的 `sendDeliveryCodeMail` + 现有 `env.MAIL_FROM` / `env.RESEND_API_KEY`。
  RustDesk 订单沿用自动交付邮件文案（RustDesk 主入口，不附旧 UU 备用段）；旧 UU 订单沿用 UU 模板。
- **可选附言**：`note` 经 `sanitizeDeliveryNote` 清洗（去控制字符/零宽字符、统一换行、压缩多余空行、
  限制 500 字符）后，以纯文本追加在正文末尾（`— CatHe` 之后，空一行）。`note` 为空 / 非文本时，
  正文与旧版**逐字一致**。不产生 HTML 邮件部分；`<...>` 只会作为普通文本显示。
- **不写业务数据**：不改订单、不写 KV、不写其它 D1 表；只更新本排期行的 `status` / `attempts` /
  `claimed_at` / `sent_at` / `last_error`。后台订单的 `deliveryMailState` 等字段不会因定时发送改变。
- **日志**：只记 `{checked, claimed, sent, failed, expired, stateErrors}` 聚合计数；不记收件人、
  订单号、凭据、正文、`note` 或上游响应。`last_error` 只存固定短码或 `mail_http_<三位状态码>`。

## 2. 表结构

```sql
CREATE TABLE IF NOT EXISTS scheduled_delivery_emails (
	id TEXT PRIMARY KEY,
	order_id TEXT NOT NULL,
	due_at INTEGER NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
	attempts INTEGER NOT NULL DEFAULT 0,
	claimed_at INTEGER,
	sent_at INTEGER,
	last_error TEXT,
	note TEXT
);
CREATE INDEX IF NOT EXISTS idx_scheduled_delivery_emails_due
	ON scheduled_delivery_emails(status, due_at);
```

- `id`：排期行主键，owner 自拟（建议 `sde-<yyyymmdd-hhmm>-<order>`，仅作标识，不参与发信）。
- `order_id`：必须与 KV 订单号一致（16 位小写十六进制）。
- `due_at`：到期时间，**毫秒 Unix 时间戳**。
- `status`：`pending` → `sending` → `sent` / `failed`。`sending` 表示已抢占、结果可能不确定；
  **不会自动重试**，需人工核对。
- `attempts`：抢占次数（正常为 0 或 1）；`claimed_at` / `sent_at` 为毫秒时间戳；
  `last_error` 为短码（见 §4）；`note` 为可选纯文本附言。

部署后的首个 cron（每 15 分钟整点）会运行 `ensureScheduledDeliverySchema` 幂等建表；也可以先执行上面的
DDL（`IF NOT EXISTS`）再插入。未绑定 `RENT_DB` 时该任务直接空转。

## 3. 订单前置校验（发信前）

读取 KV `ord:<order_id>` 后，必须全部满足才发信；否则抢占已发生，直接标 `failed` + 短码，**不发信**：

1. `order_id` 是 16 位小写十六进制（防止读取任意 KV 键）。
2. KV 里存在该键，内容是 JSON 对象。
3. 订单 JSON 里的 `id` 严格等于排期行的 `order_id`。
4. `order.status === "paid"`（pending/reserved/refunded/cancelled 均不发）。
5. 未终结：无 `refundedAt` / `finishedAt` / `credentialsRevokedAt`；`releasedAt` 仅允许「滞留释放」形态
   （`releasedAt === holdReleasedAt` 且未 `holdReleaseClearedAt`）。
6. `order.deliveryState === "done"`（交付已完成；未发起/进行中/失败/释放均不发）。
7. `Number(order.expiresAt)` 有限且 **严格大于 `now`**（订单已过期不发）。
8. `order.email` 是非空字符串。
9. 有可发送的凭据：`rustdeskConfigured(order)`（`rustdeskId` + `rustdeskPassword` 非空）或旧 UU 凭据齐全
   （`uuAssistId || uuCode` 与 `uuPass` 非空）。

发信时凭据取自刚刚读到的订单：

- RustDesk 齐全：`sendDeliveryCodeMail(env, order, {}, { note })`（与 `/device/delivery` 正常自动发信一致）；
- 否则旧 UU：`sendDeliveryCodeMail(env, order, { assistId: uuAssistId || uuCode, code: uuPass }, { note })`。

## 4. 状态与 `last_error` 短码

| `last_error` | 含义 / 是否发信 |
|---|---|
| （空，`status=sent`） | 上游 Resend 已接受（HTTP 2xx）；`sent_at` 已写 |
| `expired_grace` | 到点后超过 60 分钟宽限，**未发**；之后也不补发 |
| `bad_due` | 抢占后复核时间异常（防御性），未发 |
| `order_id_invalid` | `order_id` 不是 16 位小写十六进制，未读 KV、未发 |
| `order_missing` | KV `ord:<order_id>` 不存在/为空，未发 |
| `order_invalid` | 订单不是合法 JSON 对象，未发 |
| `order_mismatch` | 订单 JSON 的 `id` 与 `order_id` 不一致，未发 |
| `order_not_paid` | `status !== "paid"`，未发 |
| `order_terminated` | 已退款/已结束/凭据已撤销/已释放，未发 |
| `order_not_delivered` | `deliveryState !== "done"`，未发 |
| `order_expired` | `expiresAt` 无效或 `<= now`，未发 |
| `order_no_email` | 订单没有邮箱，未发 |
| `order_missing_credentials` | 没有完整 RustDesk 或旧 UU 凭据，未发 |
| `order_read_failed` | 读 KV 抛错，未发 |
| `mail_not_configured` | `RESEND_API_KEY` 未配置，未发 |
| `mail_http_<status>` | Resend 返回非 2xx（如 `mail_http_503`）；**可能已发出也可能没发**，不重试 |
| `mail_network_error` | 请求网络异常/超时；**结果不确定**，不重试 |
| `mail_exception` | 发信函数意外抛错；结果不确定，不重试 |
| `mail_failed` | 其它未归类的发信失败，不重试 |
| （空，`status=sending`） | 已抢占但未完成落态：发信途中进程终止，或上游接受后写 D1 失败。**结果不确定，不重试** |

`attempts` 每抢占一次 +1；正常最多为 1。`sent_at` 只在 `sent` 时写入；`failed`/`sending` 时为空。

## 5. 操作步骤（owner）

> 所有示例都用占位符 `<...>`；不要把真实订单号、邮箱或凭据提交进仓库/日志/对话。

### 5.1 确认时间戳

目标时间 `2026-12-23 10:00 Asia/Shanghai` = `2026-12-23T02:00:00Z`：

| 值 | 毫秒时间戳 |
|---|---|
| `due_at` | **`1797991200000`** |
| 宽限截止（03:00:00Z） | `1797994800000` |

cron 在 UTC `02:00 / 02:15 / 02:30 / 02:45 / 03:00` 触发。正常情况下 02:00Z 这一轮就会发送；
若 Cloudflare 延迟或漏掉前几个 slot，后面的轮次在宽限内仍会发送；03:15Z 及之后只会标记 `expired_grace`。

可用下面的公式核对任意时间（Node）：

```js
Date.parse("2026-12-23T10:00:00+08:00"); // 1797991200000
```

### 5.2 插入排期（D1 REST API）

```powershell
$cf  = [Environment]::GetEnvironmentVariable('CLOUDFLARE_API_TOKEN','User')
$url = 'https://api.cloudflare.com/client/v4/accounts/a7e778c2ea02322d7cfac31f0cb73b5f/d1/database/45dc6bd3-ec23-4c58-bc5d-0d2370505d54/query'
$sql = @'
INSERT INTO scheduled_delivery_emails (id, order_id, due_at, status, attempts, note)
VALUES (?1, ?2, ?3, 'pending', 0, ?4)
'@
$payload = @{
  sql    = $sql
  params = @(
    'sde-20261223-1000-<order>',   # id：自拟、唯一
    '<16-hex-order-id>',           # order_id：真实订单号占位符
    1797991200000,                 # due_at：2026-12-23 10:00 北京时间
    '<在此填写纯文本免责声明>'      # note：可选；最多 500 字符；纯文本
  )
} | ConvertTo-Json -Depth 4
$tmp = Join-Path $env:TEMP 'scheduled-delivery-insert.json'
[IO.File]::WriteAllText($tmp, $payload, (New-Object Text.UTF8Encoding($false)))
curl.exe -sS --noproxy '*' -X POST $url -H "Authorization: Bearer $cf" -H 'Content-Type: application/json' --data-binary "@$tmp"
```

期望响应里 `success` 为 `true`、`result[0].meta.changes` 为 `1`（若 `changes=0` 说明主键冲突或 SQL 未生效）。
SQL 等价的命名/位置参数：

```sql
INSERT INTO scheduled_delivery_emails (id, order_id, due_at, status, attempts, note)
VALUES (?1, ?2, ?3, 'pending', 0, ?4);
-- params: [id, orderId, 1797991200000, note]
```

最少只需 `id, order_id, due_at`（`status='pending'`、`attempts=0` 由默认值补；`note` 可空）。
**不要**为了“保险”对同一订单插多行：一行就是一封；重复行会各发一封。

### 5.3 到点后查看结果

```powershell
$payload = @{
  sql    = "SELECT id, order_id, due_at, status, attempts, claimed_at, sent_at, last_error, note FROM scheduled_delivery_emails WHERE id = ?1"
  params = @('sde-20261223-1000-<order>')
} | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText($tmp, $payload, (New-Object Text.UTF8Encoding($false)))
curl.exe -sS --noproxy '*' -X POST $url -H "Authorization: Bearer $cf" -H 'Content-Type: application/json' --data-binary "@$tmp"
```

- `status=sent`：已接受；记下 `sent_at`。**不要再插同一订单的排期**，除非确实需要补发。
- `status=failed`：看 `last_error`（§4）。`order_*` 类不会发信，可修正订单/时间后**另插一行新 id**；
  `mail_*` 类结果不确定，先与收件人核对或在 Resend 控制台确认，不要盲目重排。
- `status=pending`：还没到点，或 cron 延迟；在 `due_at` 起 60 分钟内等下一轮（每 15 分钟）再看。
  超过 60 分钟后下一轮会把它标 `expired_grace`。
- `status=sending`：已抢占但没落终态（见 §4）；**不会自动重试**。

排查 cron 是否运行：Worker 日志里有 `scheduled delivery: { checked, claimed, sent, failed, expired, stateErrors }`
聚合行（仅在有到期行或状态写入异常时打印）；不含客户/凭据信息。

### 5.4 取消 / 清理

到点前取消某条排期，可把行改成 `failed` 或直接删除；到点后变成 `sent`/`failed`/`sending` 的行不会被再次发送。

```powershell
$payload = @{
  sql    = "DELETE FROM scheduled_delivery_emails WHERE id = ?1 AND status = 'pending'"
  params = @('sde-20261223-1000-<order>')
} | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText($tmp, $payload, (New-Object Text.UTF8Encoding($false)))
curl.exe -sS --noproxy '*' -X POST $url -H "Authorization: Bearer $cf" -H 'Content-Type: application/json' --data-binary "@$tmp"
```

## 6. 限制与风险（如实）

- **at-most-once，不是 exactly-once**：抢占后若进程崩溃/超时，或 Resend 5xx/网络异常，可能实际没发出去，
  但不会重试；`sending` / `failed` 表示结果不确定。需要重发时由 owner 核对后另插新行（或走后台
  `delivery-mail` 重发入口）。
- **发信成功后写 D1 失败**：行会停在 `sending`（`attempts=1`、`sent_at` 为空），`stateErrors` +1；邮件可能
  已发出，同样不重试。
- **宽限 60 分钟**：cron 延迟超过 60 分钟（或连续 5 个 slot 都没跑）就不会发，只标 `expired_grace`。
  需要“宁可晚也要发”的场景请另把 `due_at` 往后排并接受时间不精确。
- **不做多次重试/退避**：只有一次尝试。Resend 临时抖动也可能导致该行失败。
- **无唯一性约束**：同一订单可被插多行（有意如此，用于显式重排/多次发送）；owner 需自行避免重复插入。
- **单轮最多 10 行**：同一轮到期行超过 10 条时，余下留在 `pending` 等下一轮（15 分钟后），可能因此接近或
  超过宽限。该能力是窄口运维工具，不适合批量群发。
- **订单状态以 KV 为准**：D1 `orders` 只是部分镜像，不用于本功能校验。订单在排期后若被轮换凭据，发送会用
  最新值；若被退款/过期/改状态，会在发信前被拦下（`order_*` 短码）。
- **不改订单的邮件状态**：定时发送不会更新订单 `deliveryMailState` / `deliveredMailedAt`，后台“邮件可能
  没发出”的提示仍只反映自动交付那次的结果；以排期行状态为准。
- **纯文本**：`note` 不转义、不渲染 HTML（邮件只有 `text` 部分）；控制字符会去掉，过长截到 500 UTF-16
  码元；不会出现在日志里。
- **只对 `RENT_DB` + KV 均绑定的线上环境生效**；本地/预览无 D1 时任务空转。表由运行时/DDL 创建，无额外
  迁移脚本；回退 commit 即可，已有表/行可保留。

## 7. 代码与测试

- 实现：`worker/rent/scheduled-delivery.js`；模板附言：`worker/rent/notify.js` 的
  `sanitizeDeliveryNote` / `sendDeliveryCodeMail(..., { note })`；cron 接线：`worker/index.js`；
  schema：`worker/rent/schema.sql`。
- 测试：`worker/rent/scheduled-delivery.test.mjs`（DDL 幂等、到期/提前、只发一次、并发抢占、
  宽限边界与过期、缺订单、订单状态校验、上游失败不重试、日志不泄露、附言清洗与旧正文逐字不变、
  旧 UU 订单、凭据轮换）；`worker/scheduled.test.mjs`（02:00 UTC / 10:00 北京 cron 端到端仅发一封）。
- 上线验证仅限健康检查、schema 只读、合成测试行的插入/清理；**未发送任何真实邮件**。
