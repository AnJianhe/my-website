# CATHE 一键装机报名后端（MVP）——接口、安全边界与残余风险

状态：**已实现并通过本地 node:test；未合并、未部署、未写生产数据**。设计来源见工作区
`docs/mac-oneclick-provisioning.md`（本仓库 `docs/` 下没有该文件，以下按该设计落
`worker/rent/enroll.js`）。

涉及文件：

| 文件 | 改动 |
|---|---|
| `worker/rent/enroll.js` | 新增：装机码签发、设备报名、管理员初始密码加密保存/受限读取、运行时幂等建表 |
| `worker/rent/schema.sql` | 追加 `enroll_codes`、`enroll_serials` 两张表（运行时也会 `CREATE TABLE IF NOT EXISTS`，兼容未重新执行 schema 的 D1） |
| `worker/rent/admin.js` | 仅追加：`POST enroll-code`、`GET device-admin-password`（均在现有 admin/rent_admin 鉴权之后） |
| `worker/rent/index.js` | 仅追加：`/rent/api/enroll` 路由分派到 `handleEnroll` |
| `worker/rent/public-paths.js` | 白名单追加 `/rent/api/enroll` |
| `worker/rent/enroll.test.mjs` | 新增 25 个 node:test（真实 SQLite 模拟 D1 + 内存 KV；含并发、故障注入、路由回归） |

未改任何现有交付 / 轮换 / 订单 / 退款 / 分配逻辑。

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
- `D1` 未绑定 / 建表失败 / D1 写失败 / KV 镜像写失败 → `503`，不返回任何装机码。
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
| `409` | 装机码已使用（重放）；设备已有活跃订单；SN 绑定/设备号冲突；同 SN 并发报名 |
| `405` | 非 POST（带 `Allow: POST`） |
| `503` | 未绑定 D1；D1/KV/建表失败；未配置或不合格的 `RENT_ADMIN_PASSWORD_KEY`；凭据保存/校验失败 |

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
- 无会话 `401`；角色不足 `403`；设备不存在 `404`；设备号非法 `400`；
  无 key / 换 key / 密文被篡改 / 审计写失败 `503`。

---

## 2. 数据模型与权威边界

### D1（强一致、事务、权威）

| 表 / 字段 | 作用 |
|---|---|
| `enroll_codes(hash PK, created_at, expires_at, used_at, created_by, device_id, serial_hash)` | 装机码**核销权威**。`hash = SHA-256(code)`；`used_at > 0` 即已用 |
| `enroll_serials(serial_hash PK, serial, device_id UNIQUE, created_at, updated_at)` | 规范化 SN → deviceId 的**永久唯一绑定**；`serial_hash` 主键防一 SN 两设备，`device_id` 唯一防两个 SN 抢同一设备 |
| `devices`（既有表） | 设备身份 + `token_hash` 镜像 + `order_id` 占用 + `serial/model/label`、`deployment_status='pending_deployment'` |
| `device_assignments`（既有表） | 活跃未释放分配也视为占用 |
| `audit`（既有表；运行时也会幂等建表） | 管理员密码读取审计 |

### KV（最终一致；现有设备鉴权继续读它）

| Key | 值 | 作用 |
|---|---|---|
| `enroll:<sha256(code)>` | 装机码镜像（哈希 + 元数据 + `usedAt/deviceId/serialHash`） | 诊断/额外防御；**不是**并发仲裁者 |
| `sn:<sha256(normalizedSerial)>` | `deviceId` 字符串 | SN→设备号映射镜像 |
| `dev:<deviceId>` | 既有设备记录（`tokenHash`、`orderId`、`assignments`、`metrics` 等原字段保留） | 现有 `/device/*`、`/lease` 的实际鉴权来源；**新 token 只有写到这里才生效** |
| `rent:inventory:<deviceId>` | `deploymentStatus='pending_deployment'`、`serial/model/label`、`enrolledAt`，保留成本/故障/备注等旧字段 | 后台设备列表与库存统计（报名后设备必须重新人工验收才能回 `ready`） |
| `sec:device-admin:<deviceId>` | AES-256-GCM 密文信封 `{v, alg, iv, ct, createdAt, updatedAt}` | 管理员初始密码专用受限记录；无明文 |

### 为什么不会一码多兑

1. 报名先读 D1 `enroll_codes`（不存在/过期/已用分别 `401/401/409`），并检查 KV 镜像的
   `usedAt/expiresAt`（镜像说已用/过期也拒绝，额外防御）。
2. 真正核销是 D1 batch 里**一条条件 `UPDATE`**：
   `WHERE hash=? AND used_at=0 AND expires_at>now AND device_id=''
   AND SN 已绑定到本设备 AND 设备无占用 AND token_hash 仍等于预检值`。
   只允许 `meta.changes === 1`；并发同码的两个请求只有一个能把它从 `used_at=0` 改成 `now`，
   另一个必然 `changes=0` → 不再写设备、不写 KV、不返回 token（`409`）。
3. 同一 batch 里的设备行 upsert 以
   `EXISTS (SELECT 1 FROM enroll_codes WHERE hash=? AND used_at=now AND device_id=本设备)`
   为条件：**只有本事务刚核销的码才能写/轮换 token**；不会出现“码没核销却换了 token”。
4. KV `enroll:` 的 `usedAt` 只是镜像。即使 KV 被篡改/回滚，D1 已用仍拒绝重放；
   D1 未绑定直接 `503`，不会退回纯 KV 放行。
5. 同码并发时先插入 `enroll_serials` 的失败方会触发唯一约束 → 整个 batch 回滚，
   装机码不被消费；返回 `409` 前会清理失败方刚插入的、没有对应设备的残留绑定。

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

### Token 轮换顺序（哪些失败不会返回可用 token）

```
预检（只读）
  → D1 单事务 batch：可选的 serial 绑定插入 → 条件核销装机码 → 条件 upsert devices
  → 回读 D1 校验（码归本设备 + devices.token_hash=新值 + order_id=''）
  → KV 顺序写：sec: → enroll: 镜像 → sn: → rent:inventory: → dev:<id>（最后）
  → 回读/确认 dev:<id> 的 tokenHash 为新值 → 200 返回 token
```

- **D1 batch 失败**：D1 原子回滚；不写任何 KV；旧 token 继续有效；同码可重试；返回 `503`。
- **D1 成功、KV 任一步失败（包括 `dev:` 写入）**：不返回 token。若 `dev:` 写失败后会回读确认
  确实没写进去，则尽力把 D1 的 `token_hash`、`deployment_status`、`serial/model/label` 恢复为
  报名前值（新建设备则删除刚建的 D1 行）；返回 `503`。**装机码保持已核销**（fail closed，
  不允许一码多兑），旧 token 仍是唯一生效凭据；用新装机码重试成功轮换。
- **`dev:` 写入报错但实际已落盘**：回读发现 `tokenHash` 已是新值，视为成功并返回该 token
  （否则会把已生效的 token 藏着不返回）。
- **进程在 D1 提交后、KV 写完前崩溃 / D1 补偿也失败**：新 token 未写入 `dev:`，所以不生效、
  不会被返回；旧 token 仍可用。装机码已核销，D1 可能短暂保留新 `token_hash`/`pending_deployment`，
  而 KV 仍是旧值/旧状态；下一次 `sync-devices-d1`（KV 为设备台账来源）会把 `token_hash` 等
  同步回 KV 现状；或直接用新装机码重新报名即可覆盖。在此期间不会出现两台设备或一码两兑。

### 活跃订单拒绝

出现任一情况即 `409`（文案明确含“设备已有活跃订单 / 拒绝自动轮换”）：

- D1 `devices.order_id <> ''`
- D1 `device_assignments` 存在 `released_at IS NULL` 的活跃行
- KV `dev:<id>.orderId` 非空（即使 D1 已空闲，陈旧占用也 fail closed，避免把现役客户踢掉）

该检查在 D1 核销前完成，也写进核销 SQL 的条件；被拒绝时**不消费装机码、不轮换 token、旧
token 继续有效**。管理员解除占用（释放 D1 / 清 KV `dev.orderId`）后，同一装机码可重试。

---

## 3. 管理员初始密码

- 报名成功时为该设备写入初始密码 `123456`（需求指定值）。只在报名成功路径写入；未在
  生产环境执行过，也没有创建任何真实设备。
- 加密：`RENT_ADMIN_PASSWORD_KEY`（Worker secret，字符串长度与 UTF-8 字节数都 ≥32；
  建议 32 字节以上随机值）经 **HKDF-SHA256**（固定 salt/info，域分离到管理员密码专用）
  派生 256-bit key；**AES-256-GCM**，每次随机 96-bit IV，AAD = `cathe:device-admin:v1:<deviceId>`
  （密文移到另一设备名下无法解密），128-bit tag 随密文一起存。
- 存储：仅 KV `sec:device-admin:<deviceId>`，JSON 信封 `{v:1, alg:"AES-256-GCM", iv(hex), ct(hex), createdAt, updatedAt}`。
  **不含明文、不含 key**；KV `dev:` / `rent:inventory:` / D1 任何表 / 装机码记录 / 审计 / 响应 /
  日志里都没有它。
- 未配置或不合格的 secret：报名在预检阶段直接 `503`，不消费装机码、不建设备、不写 token、
  不保存任何明文；管理员读取同样 `503`。**绝不降级为明文**。
- 读取：只有 §1.3 的受保护 GET（admin/rent_admin 会话）解密显示；每次先写审计。换 key、
  密文篡改（GCM 认证失败）、AAD 不匹配、审计写失败都 `503` 且不显示。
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

`worker/rent/enroll.test.mjs` 共 25 项，覆盖：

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
- D1 已提交但 KV `dev:` 写失败：503、不返回新 token、旧 token 有效、码已核销不可重放、
  D1 回滚到旧 hash、新码重试成功
- D1 未绑定报名 503；旧 D1 没建新表时运行时建表并完成报名/审计
- Worker 入口：`/rent/api/enroll` 经白名单生效、URL 装机码被拒、`/rent/api/enroll-code` 404、
  匿名 admin 签发 401

全量 worker 测试结果见 PR 描述（含既有测试回归）。

---

## 5. 残余风险与运维注意

1. **跨 KV/D1 无事务**：正常与已测试的故障路径都不会返回可用新 token、不会一码多兑；
   但进程崩溃 / D1 补偿也失败等极端情况下，可能留下“码已核销但设备未拿到新 token”
   或短时 D1 token_hash 与 KV 不一致。恢复：用新装机码重新报名，或执行 `sync-devices-d1`
   （KV 设备台账为来源）并核对。不会自动把已用码恢复为可用。
2. **KV 最终一致**：新 `dev:` 写入后其他区域可能短暂读到旧 token；安装器拿到 token 后应允许
   首次心跳短暂 401 重试。同一区域回读用于确认写入。
3. **手工台账设备**：同 SN 已有 D1 行会被沿用；同 SN 多行会 409 需管理员清理。早期手工建的
   设备若 `serial` 留空、id 又不是派生值，无法凭 SN 识别为同一台，可能被当作新设备报名——
   请给既有设备补齐规范化 SN，或使用 `sn-` 派生设备号建账。报名后不要同时手动执行
   `device-token(reset:true)` 或手工绑定（现有管理动作与本流程没有跨入口锁）。
4. **报名后设备为 `pending_deployment`**：KV 台账与 D1 都重置为待部署，避免带着新 token
   直接被自动分配；管理员需按既有流程验收并同步回 `ready`。旧租客已释放的设备重装后也需重新验收。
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
12. **未做真机/线上验证**：本 PR 未合并、未部署、未写生产 D1/KV/密码；安装器与后端联调、
    真机心跳、线上 secret 配置、D1 迁移/探测均待后续。
13. **`requestedDeviceId` 兼容**：设计文档提到该可选字段；当前实现明确忽略，只用服务端
    解析/派生设备号（避免客户端指定设备号劫持已有设备）。若安装器依赖回传设备号，请读响应
    `deviceId`。
14. **tokenUpdated 判定**：以 KV `dev.tokenHash` 或 D1 `devices.token_hash` 任一存在为准；
    若历史数据两处严重不一致，该布尔值仅作提示，不用于安全决策。
15. **装机码是 bearer 凭据，未与 SN 绑定**：设计只允许签发 `limit/ttlMinutes`，所以拿到一个
    未用有效码的人可以为任意 SN（包括一台空闲的已报名设备，若知道其 SN）完成报名/轮换 token。
    当前护栏：码高熵、一次性、TTL 5–120 分钟、活跃订单设备拒绝轮换、仅管理员可签发。
    请把码当作一次性密码通过安全渠道交付；如要更强隔离，后续可在签发时绑定 SN 或要求
    管理员会话参与重装轮换（会改变安装器流程，本次未做）。
16. **GET 读取管理员密码没有二次确认/限流**：会话持有者可直接读（有审计、no-store）；
    如管理会话被 XSS/设备入侵，攻击者可读已报名设备的管理员初始密码，并可能继续调用其他
    管理员接口。请限制 admin/rent_admin 账号与浏览器环境，按需轮换会话；后续可加 IP/用户
    频控或短期二次确认。

---

## 6. 回滚

- 代码回滚即可停用新接口；新增两张 D1 表与 `audit` 行可保留（不影响旧代码）。
- 已签发未用装机码在回滚后无入口兑换；已报名设备保持 `pending_deployment`，可按既有后台流程
  人工处理。
- 回滚不会自动恢复旧 token（轮换已使旧 token 失效）；需要让设备重新上线时由管理员按现有
  `device-token(reset:true)` 流程处理。
