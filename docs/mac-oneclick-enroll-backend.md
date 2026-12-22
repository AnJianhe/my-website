# CATHE 一键装机报名后端（MVP）——接口、安全边界与残余风险

状态：**已实现并通过本地 node:test；2026-12-23 起报名/设备鉴权/管理员密码信封以 D1 为权威
（KV 只是旧记录兼容与可选 best-effort 镜像）**。设计来源见工作区
`docs/mac-oneclick-provisioning.md`（本仓库 `docs/` 下没有该文件，以下按该设计落
`worker/rent/enroll.js`）。

涉及文件：

| 文件 | 改动 |
|---|---|
| `worker/rent/enroll.js` | 装机码签发、设备报名（D1 单事务权威提交）、旧设备 SN 显式绑定、管理员初始密码加密保存/受限读取、运行时幂等建表 |
| `worker/rent/device-auth.js` | 新增：设备 token 鉴权 D1 优先 + KV 旧记录兼容/自愈；管理员密码信封 D1 读取；设备台账 D1↔KV 形状转换；后台 token 下发的 D1 写入 |
| `worker/rent/schema.sql` | 追加 `enroll_codes`、`enroll_serials`、`device_enroll_meta`、`device_admin_credentials`（运行时也会 `CREATE TABLE IF NOT EXISTS`） |
| `worker/rent/admin.js` | `POST enroll-code`、`POST enroll-serial-bind`、`GET device-admin-password`；设备列表/编辑/`device-token`/`delivery-bind`/`bind` 适配 D1 优先 |
| `worker/rent/index.js` | `/rent/api/enroll` 路由；`/device/report`、`/device/rotate`、`/device/reset`、`/device/delivery`、`/lease` 设备 token 鉴权改为 D1 优先（旧 KV 兼容） |
| `worker/rent/config-api.js` | 设备控制台登录/概览的“设备已注册”判断 D1 优先（旧 KV 兼容） |
| `worker/rent/d1-store.js` | `syncDeviceLedger` 不再用滞后的 KV token 覆盖已迁移的 D1 token |
| `worker/rent/heartbeat-d1.js` / `offline-watch.js` / `preflight.js` | 既有 D1 心跳读取；鉴权口径随报名迁移调整（D1 token 可独立生效） |
| `worker/rent/drift.js` | D1 已有 token 时，不再把“KV 无 dev: 镜像”算作缺 token |
| `worker/rent/public-paths.js` | 白名单追加 `/rent/api/enroll` |
| `worker/rent/enroll.test.mjs` | 33 个 node:test（真实 SQLite 模拟 D1 + 内存 KV；含 KV 写全部失败、旧设备迁移、鉴权兼容、并发、故障注入、路由回归） |

设备鉴权/报名相关流程以外的交付、订单、退款、自动分配、心跳逻辑未改口径；后台设备列表/编辑与
token 下发为配合 D1 权威做了最小适配（见 §2/§3）。

---

## 1. 接口

### 1.1 管理员签发一次性装机码

`POST /api/admin/rent/enroll-code`（走现有 `handleRentAdmin`：需 admin 或 rent_admin 登录会话，
POST 需 `Origin` 同源 + `Content-Type: application/json`）

请求（字段都可省）：

```json
{ "limit": 1, "ttlMinutes": 30 }
```

- `limit`：整数 `1..20`，默认 `1`
- `ttlMinutes`：整数 `5..120`，默认 `30`

响应 `200`（明文装机码**只在此响应出现一次**）：

```json
{
  "ok": true,
  "codes": ["enr_<64 hex>"],
  "code": "enr_<64 hex>",
  "count": 1,
  "limit": 1,
  "ttlMinutes": 30,
  "expiresAt": 1790000000000,
  "notice": "..."
}
```

- `codes` 始终是字符串数组；仅在 `count === 1` 时额外给 `code` 便利字段。
- 256 bit CSPRNG（32 字节）随机码，约 68 字符；没有列出/重新获取装机码的接口。
- 服务端只存 `SHA-256(code)`：D1 `enroll_codes.hash` 与 KV `enroll:<hash>` 的 `hash` 字段。
  KV 镜像值为 `{kind, hash, createdAt, expiresAt, createdBy, usedAt, deviceId, serialHash}`，
  不含装机码原文与设备 token。
- 每次签发在 D1 `enroll_codes` 插一行（`created_by` 为登录用户名）；`limit` 多个码共享同一个
  `expiresAt`。
- `D1` 未绑定 / 建表失败 / D1 写失败 → `503`，不返回任何装机码。
- `KV` 镜像写失败（例如每日写额度 429）或未绑定 KV → **不影响签发**；D1 `enroll_codes` 行保留并照常返回装机码。线上镜像通过 `ctx.waitUntil` 异步执行，不阻塞响应。
- 参数非法 → `400`；无会话 → `401`；角色不足 → `403`；非同源 → `403`。
- 签发不依赖 `RENT_ADMIN_PASSWORD_KEY`；但在未配置该 secret 的环境里报名会 `503`（见 §3）。

### 1.2 设备报名

`POST /rent/api/enroll`（入口白名单已放行；仅 POST）

请求头：

```text
Content-Type: application/json
x-enroll-code: enr_<64 hex>
```

- 装机码**只从 `x-enroll-code` 请求头读取**；任何 URL 查询参数（`?code=`）都不会被读取，
  只放 URL 等同于没带码 → `400`。
- 请求头里的装机码区分大小写、需原样传递（仅忽略首尾空白）；不要把码转成大写/URL 编码后再放头里。
- 请求体：

```json
{
  "serial": "C07X1234AB",
  "model": "Mac mini M4 16GB",
  "label": "机房 A-01",
  "hardwareUuid": "11111111-2222-3333-4444-555555555555"
}
```

  - `serial`：必填；NFKC → 去首尾空白 → 大写 → 去掉空白/连字符；规范化后必须
    `^[A-Z0-9]{6,32}$`，否则 `400`。
  - `model` / `label`：可选，≤120 字符、无控制字符；省略/空串时保留设备已有值。
  - `hardwareUuid`：可选，`[A-Za-z0-9_-]{1,64}`；**只存哈希**（`hardwareUuidHash`）到
    `dev:<id>` 与 `rent:inventory:<id>`，不存原文。
  - `requestedDeviceId`：即使传了也**完全忽略**，设备号只能由服务端解析/派生。

成功响应 `200`（仅此一次返回 token）：

```json
{
  "ok": true,
  "deviceId": "sn-<32 hex>",
  "token": "<64 hex>",
  "tokenUpdated": false,
  "credentialDelivery": "server-only"
}
```

- `tokenUpdated`：本次之前该设备已有 token（KV `dev.tokenHash` 或 D1 `devices.token_hash`）为
  `true`，首次下发为 `false`。
- 响应**绝不包含**：管理员初始密码、密码密文、`tokenHash`、装机码、`sec:` 键名、存储内部字段。
- 错误：

| 状态 | 场景 |
|---|---|
| `400` | 非 JSON / 缺或格式错误的 `x-enroll-code` / 非法 serial、model、label、hardwareUuid |
| `401` | 装机码不存在或已过期 |
| `409` | 装机码已使用（重放）；设备已有活跃订单；SN 绑定/设备号冲突；同 SN 并发报名；存在未登记 SN 的占用中旧设备（见 §2 旧设备迁移） |
| `405` | 非 POST（带 `Allow: POST`） |
| `503` | 未绑定 D1；D1/建表失败；未配置或不合格的 `RENT_ADMIN_PASSWORD_KEY`；D1 提交校验失败。**KV 写失败不再导致 503** |

错误响应固定 `{ok:false, error}`，不回传设备号或 token。

### 1.3 管理员查看设备管理员初始密码

`GET /api/admin/rent/device-admin-password?deviceId=<id>`（需 admin 或 rent_admin 会话）

响应 `200`（`Cache-Control: no-store`）：

```json
{
  "ok": true,
  "deviceId": "sn-...",
  "password": "<decrypted initial admin password>",
  "updatedAt": 1790000000000,
  "auditedAt": 1790000000001,
  "notice": "..."
}
```

- 只有这个显式 GET 会解密并显示；普通设备响应、设备列表、订单接口、报名响应都不会带它。
- 读取前必须先成功写入 D1 `audit`（`action = 'device_admin_password_reveal'`，`actor` 为登录名，
  `device_id`，`detail_json` 仅记录用途/信封版本）；审计写失败 → `503`，不返回明文。
  审计行不含密码、密文、密钥。
- **信封存储**：D1 `device_admin_credentials` 是权威；旧 KV `sec:device-admin:<deviceId>` 只在
  D1 没有该行时兼容读取（迁移前的报名记录）。D1 有行但损坏/读失败 → `503`，不会悄悄回退 KV 旧值。
- 无会话 `401`；角色不足 `403`；设备不存在 `404`；设备号非法 `400`；
  无 key / 换 key / 密文被篡改 / 审计写失败 `503`。

---

## 2. 数据模型与权威边界

### D1（强一致、事务、权威）

| 表 / 字段 | 作用 |
|---|---|
| `enroll_codes(hash PK, created_at, expires_at, used_at, created_by, device_id, serial_hash)` | 装机码**核销权威**。`hash = SHA-256(code)`；`used_at > 0` 即已用 |
| `enroll_serials(serial_hash PK, serial, device_id UNIQUE, created_at, updated_at)` | 规范化 SN → deviceId 的**永久唯一绑定**；`serial_hash` 主键防一 SN 两设备，`device_id` 唯一防两个 SN 抢同一设备 |
| `devices`（既有表） | 设备身份 + **`token_hash` 权威** + `order_id` 占用 + 台账（`label/model/serial/note/cost/acquired_at/deployment_status/expected_available_at`）；报名后 `deployment_status='pending_deployment'` |
| `device_enroll_meta(device_id PK, hardware_uuid_hash, enrolled_at, token_updated_at, token_reset_at, token_issued_at)` | 报名专属元数据；`token_updated_at` 用于与旧 KV token 比较新旧（迁移后的写方都会推进它） |
| `device_admin_credentials(device_id PK, envelope_json, created_at, updated_at)` | 管理员初始密码 AES-256-GCM 信封（无明文、无密钥） |
| `device_assignments`（既有表） | 活跃未释放分配也视为占用 |
| `audit`（既有表；运行时也会幂等建表） | 管理员密码读取审计 |

### KV（可选镜像 + 旧记录兼容；不再是迁移字段的权威）

| Key | 值 | 作用 |
|---|---|---|
| `enroll:<sha256(code)>` | 装机码镜像（哈希 + 元数据 + `usedAt/deviceId/serialHash`） | 诊断/额外防御；**不是**并发仲裁者；写失败不影响签发/报名 |
| `sn:<sha256(normalizedSerial)>` | `deviceId` 字符串 | SN→设备号映射镜像（D1 `enroll_serials` 才是权威） |
| `dev:<deviceId>` | `tokenHash`、`orderId`、`assignments`、`uuRotatePending`、旧心跳字段等 | **只有 D1 无可用 token（纯 KV 旧设备）、D1 token 为空、或 KV 的 `tokenUpdatedAt` 明确更新时才用于鉴权**；迁移后以 D1 为准。`uuRotatePending`/`assignments` 等 KV 字段仍会叠加读取 |
| `rent:inventory:<deviceId>` | `deploymentStatus`、`serial/model/label`、成本/故障/备注等旧字段 | 后台展示与库存统计（KV 旧读方）；迁移后的台账权威是 D1 `devices`（后台列表已合并 D1） |
| `sec:device-admin:<deviceId>` | AES-256-GCM 密文信封 `{v, alg, iv, ct, createdAt, updatedAt}` | 旧记录兼容读取；报名仍尽力写镜像，D1 有行时不再读它 |

### 为什么不会一码多兑

1. 报名先读 D1 `enroll_codes`（不存在/过期/已用分别 `401/401/409`），并尽力检查 KV 镜像的
   `usedAt/expiresAt`（镜像说已用/过期也拒绝，额外防御）；KV 读失败/未绑定不阻断 D1 权威路径。
2. 真正核销是 D1 batch 里**一条条件 `UPDATE`**：
   `WHERE hash=? AND used_at=0 AND expires_at>now AND device_id=''
   AND SN 已绑定到本设备 AND 设备无占用 AND token_hash 仍等于预检值`。
   只允许 `meta.changes === 1`；并发同码的两个请求只有一个能把它从 `used_at=0` 改成 `now`，
   另一个必然 `changes=0` → 设备/meta/密码信封都不写、不返回 token（`409`）。
3. 同一个 D1 batch 里的设备 upsert、`device_enroll_meta` upsert、`device_admin_credentials` upsert
   都要满足 `EXISTS (SELECT 1 FROM enroll_codes WHERE hash=? AND used_at=now AND device_id=本设备)`
   且设备 `token_hash` 已是本次新值：**只有本事务刚核销的码才能写 token/meta/密码信封**。
   四条语句由 D1 batch 原子提交/回滚，不会出现“码没核销却换了 token”或只写一半。
4. KV `enroll:` 的 `usedAt` 只是镜像。即使 KV 被篡改/回滚，D1 已用仍拒绝重放；
   D1 未绑定直接 `503`，不会退回纯 KV 放行。
5. 同码并发时先插入 `enroll_serials` 的失败方会触发唯一约束 → 整个 batch 回滚，
   装机码不被消费。若绑定插入成功但条件核销 `changes=0`（例如目标设备刚好被占用），
   返回 `409` 前会清理本次刚插入、且没有被任何已核销装机码引用的 SN 绑定（目标设备行已存在也会清）。

### 为什么不会重复设备 / SN 映射稳定

`resolveDevice` 的解析顺序（只读，不写）：

1. D1 `enroll_serials` 绑定 → 用它，并校验 `serial` 一致、KV `sn:` 若存在必须一致。
2. 否则 KV `sn:<sha256(serial)>` → 用它，并校验 D1 中同 SN 行若存在必须是同一 id。
3. 否则 D1 `devices.serial` 规范化后等于本 SN 的唯一一行 → **沿用已有设备号**
   （兼容管理员以前手建过、serial 已填、id 不是派生值的机器；不会再多建一台）。
4. 都没有 → 由 SN 派生 `sn-` + `SHA-256("cathe-device-id-v1:" + SN)` 前 32 hex（35 字符，
   满足现有 `^[A-Za-z0-9_-]{6,64}$`）。

任何冲突（同 SN 多行、KV 映射与 D1 绑定不一致、目标设备号已被其他 SN 占用）都 `409`，
**不改映射、不建新设备、不消费装机码**。

首次报名时 `enroll_serials` 的 `serial_hash` 主键与 `device_id` 唯一约束在同一事务里兜底：
两个请求即使都通过预检，也只有一个能插入绑定并核销；另一个整批回滚（`409`，装机码未消费）。
同 SN 不同码并发运行时也只允许一个轮换成功（见 §4 并发测试），避免两个 token 互相覆盖。

### 旧设备迁移缺口（mac601 类）

早期手工建的设备可能是 `id='mac601'`、`serial=''`、id 不是 `sn-` 派生值。新报名只拿到 SN，
无法凭 SN 判断是不是同一台（也**禁止按 hostname/设备号前缀猜**）。处理方式是显式迁移：

- 没有显式登记前，只要 D1 里存在「`serial` 为空 + 仍占用（`order_id` 非空或未释放分配）+
  未绑定 SN」的旧设备，**需要新建 sn- 设备**的报名一律 `409`（不消费码、不建行、不轮换、不碰旧 token）。
  这挡住了“给现役 Mac 又建一台新设备”的缺口。
- 管理员核实物理机器后调用 `POST /api/admin/rent/enroll-serial-bind`（仅 `admin`；body
  `{deviceId, serial}`）。它只写 D1 `enroll_serials` + `audit`（`device_enroll_serial_bind`），
  不改 devices/占用/token/KV。之后同一 SN 的报名解析到旧设备号：占用中 → 活跃订单 `409`；
  管理员释放占用后 → 可重装并轮换旧设备 token（与正常重装一致）。
- 冲突保护：设备已有不同 SN / SN 已绑另一设备 / 台账里已有其他设备登记同一 SN → `409`；
  重复登记幂等返回 `duplicate:true`；不存在的设备 `404`、非法 serial `400`、`rent_admin` `403`。
- **不能自动推断**：serial 为空且没有任何显式 SN 绑定（KV 旧台账也没有可核对的 SN）时，系统不会猜。
  不登记时，新设备报名会被上面的 `409` 挡住，直到旧设备被登记或解除占用。
- 本仓库/本次改动未改真实 mac601 数据、未执行任何真实迁移；管理员登记动作需要线上人工操作。

### Token 轮换顺序（D1 权威，KV 只镜像）

```
预检（只读：D1 装机码/设备/绑定/meta + KV 旧记录兼容）
  → D1 单事务 batch：可选的 serial 绑定插入 → 条件核销装机码 → 条件 upsert devices（新 token_hash/台账）
      → 条件 upsert device_enroll_meta → 条件 upsert device_admin_credentials（AEAD 信封）
  → 回读 D1 校验（码归本设备 + devices.token_hash=新值 + order_id='' + meta 时间戳 + 信封）
  → 可选 KV 镜像（按旧顺序 sec → enroll → sn → inventory → dev 最后；每步吞错；线上 ctx.waitUntil 异步）
  → 200 返回 token
```

- **D1 batch 失败**：D1 原子回滚；不写任何 KV；旧 token 继续有效；同码可重试；返回 `503`。
- **D1 提交成功**：新 token 当场生效（设备鉴权 D1 优先）。即使随后所有 KV 写都 429/失败，
  也返回 `200` + 新 token；KV 仍是旧镜像不会让旧 token 复活（D1 `token_updated_at` 更新，
  旧 KV token 不再被采用）。装机码已核销，不能重放。
- **不再有“D1 已提交、KV 失败 → 回滚 D1”**：旧 `rollbackD1Device` 路径已删除；不会出现
  码已核销而设备行被删、或 `enroll_serials` 残留的状态。
- **KV 镜像滞后**：只影响仍依赖 KV 的旧读方/未迁移流程；D1 鉴权、后台设备列表（合并 D1）、
  后台设备编辑/验收（D1 先写）、管理员密码读取都以 D1 为准。镜像会在下一次成功写入时补齐。
- **D1 回读校验失败**：返回 `503`（fail closed）；可能已提交的新 token 不会返回，用新装机码重试。
  不会一码两兑。

### 活跃订单拒绝

出现任一情况即 `409`（文案明确含“设备已有活跃订单 / 拒绝自动轮换”）：

- D1 `devices.order_id <> ''`
- D1 `device_assignments` 存在 `released_at IS NULL` 的活跃行
- KV `dev:<id>.orderId` 非空（即使 D1 已空闲，陈旧占用也 fail closed，避免把现役客户踢掉）

该检查在 D1 核销前完成，也写进核销 SQL 的条件；被拒绝时**不消费装机码、不轮换 token、旧
token 继续有效**。管理员解除占用（释放 D1 / 清 KV `dev.orderId`）后，同一装机码可重试。
对“将新建设备”的报名还有旧设备迁移护栏（见上）；两条检查都在核销前完成。

---

## 3. 管理员初始密码

- 报名成功时为该设备写入初始密码 `123456`（需求指定值）。只在报名成功路径写入；未在
  生产环境执行过，也没有创建任何真实设备。
- 加密：`RENT_ADMIN_PASSWORD_KEY`（Worker secret，字符串长度与 UTF-8 字节数都 ≥32；
  建议 32 字节以上随机值）经 **HKDF-SHA256**（固定 salt/info，域分离到管理员密码专用）
  派生 256-bit key；**AES-256-GCM**，每次随机 96-bit IV，AAD = `cathe:device-admin:v1:<deviceId>`
  （密文移到另一设备名下无法解密），128-bit tag 随密文一起存。
- 存储：**D1 `device_admin_credentials(device_id, envelope_json, created_at, updated_at)`** 是权威，
  值 `envelope_json` 为 JSON 信封 `{v:1, alg:"AES-256-GCM", iv(hex), ct(hex), createdAt, updatedAt}`；
  与报名 batch 同一事务写入。KV `sec:device-admin:<deviceId>` 只是同一信封的 best-effort 镜像。
  D1 有行时读取只信 D1；D1 无行时（迁移前的旧记录）才回退读 KV。
  **不含明文、不含 key**；KV `dev:` / `rent:inventory:` / 装机码记录 / 审计 / 响应 / 日志里都没有它。
- 未配置或不合格的 secret：报名在预检阶段直接 `503`，不消费装机码、不建设备、不写 token、
  不保存任何明文；管理员读取同样 `503`。**绝不降级为明文**。
- 读取：只有 §1.3 的受保护 GET（admin/rent_admin 会话）解密显示；每次先写审计。换 key、
  D1 密文篡改（GCM 认证失败）、AAD 不匹配、审计写失败都 `503` 且不显示；只篡改 KV 镜像不影响
  D1 权威信封的读取。
- 运行环境需要显式配置（本次未执行任何 `wrangler secret put`）：

  ```powershell
  # 由运维在部署环境执行；密钥值不要进仓库/对话/日志
  wrangler secret put RENT_ADMIN_PASSWORD_KEY
  ```

---

## 4. 测试与已验证行为

运行（本机 Node v24.22.3，使用真实 `node:sqlite` 跑 D1 的 prepare/bind/run/first/all/batch；
D1 batch 用串行队列模拟单主库，KV 用内存 Map；不是 miniflare，未连接真实 Cloudflare）：

```powershell
node --test worker/rent/enroll.test.mjs
node --test "worker/**/*.test.mjs" "worker/**/*.test.js"
```

`worker/rent/enroll.test.mjs` 共 33 项，覆盖：

- SN 规范化 / deviceId 稳定派生与格式
- 管理员鉴权（未登录 401 / 普通用户 403 / admin、rent_admin 可签发）、同源、JSON、
  `limit 1..20` / `ttlMinutes 5..120`、默认值、多条码不重复
- 明文只返回一次；KV/D1 仅存 SHA-256；D1 绑定缺失 503
- 首次报名响应字段/无密码/tokenHash；KV/D1 只存 tokenHash；`pending_deployment`；
  设备 token 对 `/lease`、`/device/report` 生效；响应与设备列表不泄漏密码/tokenHash
- 同 SN 两次不同码（含格式变体）：同 deviceId、token 轮换、旧 token 401、历史 model/label 保留、
  只有一台设备；`requestedDeviceId` 被忽略
- 已有同 SN 旧设备号被沿用不重复建行；同 SN 多行 / KV 映射冲突 409 且不消费码
- 同码重放失败（同 SN 与换 SN）；同码并发（barrier 强制都通过预检）仅一个成功、无残留绑定；
  同 SN 不同码并发仅一个成功，失败方码未消费、串行重试成功
- 过期 / 错码 / 缺头 / 只放 URL / 格式非法 / 非 POST / 非 JSON / 非法 serial：不建设备、
  不消费有效码；KV 镜像已用/过期时额外拒绝
- 活跃订单拒绝：D1 `order_id`、仅活跃 `device_assignments`、仅 KV `orderId` 三种情况；
  拒绝不消费码、旧 token 有效；解除后同码重试成功
- 管理员初始密码：KV 仅密文、不含明文/key；KV+D1+响应无明文；无权限 401/403 不写审计；
  rent_admin/admin 读取成功并审计（actor/deviceId/无密码）；404/400；换 key、篡改密文、
  AAD 移用、审计写失败都 503
- 无/过短 `RENT_ADMIN_PASSWORD_KEY`：报名 503、不建设备、不消费码、不写明文；补 key 后同码成功
- D1 事务失败：503、无 token、KV 未写、旧 token 有效、码未消费、恢复后同码重试成功
- **KV 写全部失败（模拟 429）**：重装 200、拿到新 token、旧 token 立即 401、KV 仍是旧镜像；D1 token/meta/信封/码已核销；重放 409
- **KV 写全部失败时首次报名**：200；D1 devices/meta/credential/绑定完整；KV 无镜像；`/device/report` 使用 D1 token 成功；后台设备列表读到 D1-only 设备并可验收 `ready`；管理员密码可读
- **设备鉴权兼容**：D1 旧镜像 + KV 新 token（`tokenUpdatedAt` 更新）→ 旧 D1 token 401、KV 新 token 200 并自愈 D1；纯 KV 旧设备可鉴权；未绑定 D1 全走 KV
- **rotate/reset/delivery 鉴权**：旧 KV token 401；D1 新 token 通过；rotate 保留 KV `uuRotatePending` 并用 D1 权威 tokenHash 回写
- **旧设备迁移**：未登记 SN 的占用中旧设备挡住新建设备（409 不消费码、不建行、不自动绑定）；`enroll-serial-bind` 只写 `enroll_serials`+audit，登记后同 SN 走活跃订单 409，释放后同码可重装；新设备不再被挡；权限/冲突/幂等校验
- **核销失败不残留绑定**：目标设备行已存在时，预检后并发占用 → 409、新插入的 `enroll_serials` 被清、码未消费；解除后同码成功
- **后台 `device-token(reset:true)`**：同步写 D1 token+meta；KV 写失败仍 200、旧 token 401、新 token 200；非 reset 仍 409
- **纯 D1（KV 未绑定）**：签发、报名、`authenticateDeviceToken`、管理员密码读取/审计都工作
- **D1 未绑定**报名 503；**旧 D1 无新表**（含仅缺 meta/信封表）报名时运行时建表并完成报名/审计
- Worker 入口：`/rent/api/enroll` 经白名单生效、URL 装机码被拒、`/rent/api/enroll-code` 404、
  匿名 admin 签发 401

全量 worker 测试：654 tests / 653 pass / 1 fail；唯一失败为改动前基线就存在的
`worker/secret-scan.test.mjs` 对 `scripts/rent-agent/install-ai-tools.test.cjs:261` 的
AWS access key 假阳性（本次未改 `scripts/`）。其余既有测试全部通过。

---

## 5. 残余风险与运维注意

1. **D1 是权威，KV 只是镜像 + 旧记录兼容**：报名/鉴权不再依赖 KV 写；但依赖 KV 的旧流程
   （订单、交付待办 `dly:`/重置 `rst:`、退款、到期释放写 `dev:` 等）在 KV 写额度耗尽时仍可能
   失败，这些不在本次迁移范围。D1 commit 后回读失败会返回 503（可能已提交的新 token 不返回；
   用新装机码重试即可，不会一码两兑）。
2. **旧 KV token 的兼容窗口**：只有 D1 `token_hash` 为空、或 `device_enroll_meta.token_updated_at=0`
   （迁移前的旧镜像）、或 KV `tokenUpdatedAt` 严格更新（滚动发布时旧实例只写了 KV）时，KV 的
   token 才会被采用；采用后会 heal D1 并记录时间戳，下一次以 D1 为准。迁移后的 D1 写入不会被
   滞后的 KV 镜像覆盖。若旧实例在滚动发布期间执行了 token 轮换，新实例会以 KV 较新的时间戳为准。
3. **旧设备迁移缺口**：同 SN 已有 D1 行（或 `enroll_serials` 绑定）会被沿用；同 SN 多行 409。
   `serial` 留空、id 非 `sn-` 派生值的旧设备**无法凭 SN 推断**（禁止按 hostname 猜）：系统不会
   自动合并；未登记前，存在此类“占用中”旧设备会挡住新建设备的报名（409，不消费码）。管理员须
   用 `POST /api/admin/rent/enroll-serial-bind` 显式登记 SN→设备号（只写 D1 绑定 + 审计），之后
   同 SN 报名解析到旧设备并受活跃订单拒绝保护。**本次未改真实 mac601 数据、未执行真实迁移**。
4. **报名后设备为 `pending_deployment`**：D1 `devices` 与（尽力写的）KV 台账都置为待部署；
   后台设备列表合并 D1，管理员验收（`device` 编辑）先写 D1、KV 镜像写失败不影响 D1 结果。
   但自动分配/交付仍依赖 KV `dev:`/`dly:` 写入；KV 镜像缺失时分配前会读 D1 token 并尽力回写
   KV，若 KV 仍写失败则按既有失败/回滚逻辑处理（不在本次迁移范围）。
5. **活跃占用判断偏保守**：KV `dev.orderId` 陈旧非空也会 409；需管理员核对并释放。
6. **初始密码是需求指定的弱口令 `123456`**：静态加密只保护落盘/备份/误读；任何拿到
   admin/rent_admin 会话的人都能通过 §1.3 读取（有审计）。建议装机完成后尽快修改每台设备
   管理员密码，并限制 rent_admin 账号发放；后续可加“一设备一随机初始密码/首次查看后轮换”。
7. **审计可见性**：审计只写 D1 `audit`，暂无后台查看 UI/导出；审计表依赖 D1 权限与可写。
   读取接口本身没有额外频控（每次读取都写审计）；若担心管理员会话被盗刷，可后续加限流。
8. **Worker secret 轮换**：更换 `RENT_ADMIN_PASSWORD_KEY` 后旧密文无法解密（读取 503）；
   当前没有重加密/重置密码接口，需重新报名或后续补管理动作。`sec:` 密文可能进入 KV 备份，
   但无 secret 无法解密；secret 本身不得进仓库/日志/快照。
9. **D1 运行时建表**依赖 D1 写权限与 SQLite DDL；被拒时签发/报名/读取 fail closed 503。
   上生产前仍建议先执行更新后的 `schema.sql`（幂等），减少首请求 DDL 依赖。
10. **同 SN 不同码并发**：只允许一个成功；失败方 `409` 且码未消费，安装器应对 409 做有限
    重试/报错提示（不要无限重试）；同码并发失败方同样 `409`。
11. **未做 IP 限流**：装机码 256 bit 熵，在线枚举不现实；但 `POST /rent/api/enroll` 仍会消耗
    Worker/D1 资源，后续可在网关层加限流。
12. **验证边界**：§4 的测试是本机 `node:sqlite` + 内存 KV 的单元/故障注入验证，不是 miniflare，
    也不连接真实 Cloudflare；真实 Mac 一键装机联调、线上 D1/KV 探测、`enroll-serial-bind`
    的线上执行均待合并部署后人工做（本次未写生产 D1/KV/密码、未改真实设备）。
13. **`requestedDeviceId` 兼容**：设计文档提到该可选字段；当前实现明确忽略，只用服务端
    解析/派生设备号（避免客户端指定设备号劫持已有设备）。若安装器依赖回传设备号，请读响应
    `deviceId`。
14. **tokenUpdated 判定**：以报名预检时看到的有 token 状态（D1 `devices.token_hash` 或 KV
    `dev.tokenHash`）为准；若历史数据两处严重不一致，该布尔值仅作提示，不用于安全决策。
15. **装机码是 bearer 凭据，未与 SN 绑定**：设计只允许签发 `limit/ttlMinutes`，所以拿到一个
    未用有效码的人可以为任意 SN（包括一台空闲的已报名设备，若知道其 SN）完成报名/轮换 token。
    当前护栏：码高熵、一次性、TTL 5–120 分钟、活跃订单设备拒绝轮换、仅管理员可签发。
    请把码当作一次性密码通过安全渠道交付；如要更强隔离，后续可在签发时绑定 SN 或要求
    管理员会话参与重装轮换（会改变安装器流程，本次未做）。
16. **GET 读取管理员密码没有二次确认/限流**：会话持有者可直接读（有审计、no-store）；
    如管理会话被 XSS/设备入侵，攻击者可读已报名设备的管理员初始密码，并可能继续调用其他
    管理员接口。请限制 admin/rent_admin 账号与浏览器环境，按需轮换会话；后续可加 IP/用户
    频控或短期二次确认。
17. **旧 KV 依赖仍未全部迁移**：`dev:` 里的 `uuRotatePending`/`assignments`、交付 `dly:`/`rst:`、
    订单 `ord:`、后台 `sync-devices-d1` 等仍以 KV 为主；KV 写额度耗尽时这些流程可能失败。
    本次只保证报名、设备 token 鉴权、管理员密码读取与后台设备台账/验收不依赖 KV 写。
    `sync-devices-d1` 现在不会用滞后的 KV token 覆盖已迁移的 D1 token（按时间戳/迁移状态判断）。
18. **`enroll-serial-bind` 只有 API、没有后台按钮/UI**：需要管理员在已登录会话里调用
    `POST /api/admin/rent/enroll-serial-bind`（JSON `{deviceId, serial}`，同源）。旧设备 SN 需要
    从物理机器/台账人工核实；不要按 hostname 或猜测填写。未登记时新设备报名会被 409 挡住。
19. **后台设备列表的 D1/KV 合并边界**：有 `device_enroll_meta` 的已报名设备以 D1 字段为准；
    旧台账设备（无 meta）仍以 KV 优先、D1 补缺，避免升级后把历史上未同步的 `ready`/备注显示回退。
    没有 KV 镜像的 D1-only 设备现在能显示/验收；其中 `faults` 等仍只存在 KV 的旧字段需等镜像补齐。

---

## 6. 回滚

- 代码回滚即可停用新接口；新增的 `device_enroll_meta`、`device_admin_credentials` 表、`devices`
  里的 token/台账更新与 `audit` 行可保留（旧代码会忽略新表；旧代码的鉴权只读 KV，若新 token
  只在 D1 而 KV 镜像没写成功，回滚后该 token 会失效——回滚前先确认 KV 镜像或让管理员走
  `device-token(reset:true)` 重新下发并同步 KV）。
- 已签发未用装机码在回滚后无入口兑换；已报名设备保持 `pending_deployment`，可按既有后台流程
  人工处理。
- 回滚不会自动恢复旧 token（轮换已使旧 token 失效）；需要让设备重新上线时由管理员按现有
  `device-token(reset:true)` 流程处理。
- 回滚前的 D1 新表/行不需要删除；如果重新部署新版本，D1 数据仍是权威，KV 镜像缺失会在重装/
  后台操作/sync 时补齐。
