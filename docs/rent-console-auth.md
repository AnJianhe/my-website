# 租赁 Mac 原生控制台：配置入口、鉴权与受控动作队列

> 状态：**开发中，尚未部署到生产 Worker，尚未配置生产 secrets；原生 GUI 尚未在 macOS 真机运行验证。** 本文描述的是当前分支代码与测试覆盖的行为，不代表已上线能力。

## 1. 目标与边界

- Mac 上的界面租客可以看到，因此未解锁时只显示：上报运行状态（正常/异常）、最近成功上报时间、配置按钮和“立即检查一次”。不显示指标明细、任务内容、订单信息、凭据、清理路径。
- 解锁使用**专用配置密码**，由 Cloudflare Worker 服务端验证；不复用 `ADMIN_TOKEN`、设备 token 或管理员口令。密码不写到 Mac、KV、日志或 URL。
- 解锁会话只保存在原生 GUI 内存，带短有效期；主动锁定、关闭窗口、过期或服务端 401 都会退回只读。解锁后只从服务端拿白名单概览与受控动作。
- “完整运维配置”是目标而非现状：当前只实现显示名/上报间隔设置和受控动作队列；破坏性动作必须在本机再次显式确认，`reinstall_tools` 尚未接入本地受管助手，**不会执行**；`cleanup_user_data` 只清理当前租客账户的用户级数据，**不是整盘抹除**。
- 正常退租/到期仍按既有链路只换 UU 凭据；下一次交付前才清理用户级数据，不在这里改变交付语义。

## 2. Worker secrets

在 Cloudflare Worker secrets 中配置（不要写进仓库、网页或聊天）：

- `RENT_CONFIG_PASSWORD_HASH`：64 位十六进制 SHA-256，值是专用配置密码 UTF-8 字节的摘要。
- `RENT_CONFIG_SESSION_SECRET`：至少 32 字符的随机密钥，用于 HMAC-SHA256 签会话。
- `RENT_CONFIG_SESSION_TTL_SECONDS`：可选，60–3600 的整数，默认 900。

任一必需项缺失或格式不合法时 `/rent/api/config/*` 返回 503（fail closed），不会开放未配置的入口。轮换密码或会话密钥后旧会话立即无法通过验签。

生成示例（不把密码放进 shell 历史，在本机交互输入）：

```sh
python3 - <<'PY'
import getpass, hashlib, secrets
p = getpass.getpass("配置密码: ")
print("RENT_CONFIG_PASSWORD_HASH=" + hashlib.sha256(p.encode()).hexdigest())
print("RENT_CONFIG_SESSION_SECRET=" + secrets.token_urlsafe(48))
PY
```

只把值配置进 Worker secrets；不要提交到仓库或放进部署包。

## 3. 通用规则

- 基础路径 `/rent/api`；`/rent/api/config/*` 在 Worker 内先于设备/管理/公开路由处理，不经过 `ADMIN_TOKEN` 或设备 token 校验。
- 只接受 HTTPS 请求（非 `https:` 直接 400）。
- JSON 请求体上限 8192 字节；按 `Content-Length` 预检并流式计数，超限返回 413。畸形 JSON 返回 400。
- 响应头包含 `cache-control: no-store`、`x-content-type-options: nosniff`、`referrer-policy: no-referrer`；不设置 CORS 允许头，浏览器跨站页面读不到响应。
- 配置会话放在 `Authorization: Bearer <token>`；不写 cookie、不写 localStorage、不放到 URL。
- 非白名单字段一律 400；未知路径 404；已知路径方法不对 405。

## 4. 接口

### 4.1 `POST /config/session`

请求：`{"password":"…","deviceId":"已登记设备号"}`。

- 同一 `cf-connecting-ip` 15 分钟内最多 5 次**密码错误**；达到后返回 429 + `retryAfter` / `Retry-After`，即使密码正确也先拒绝。成功登录清除该 IP 的失败桶。
- 失败桶 key 为 `cfg:fail:<SHA-256(ip)>`，不保存原始 IP；KV 值只有 `{count, resetAt}`。
- 密码错误统一 401「配置密码不正确」；设备号非法 400；设备不存在/没有 tokenHash 403。先校验密码再校验设备，未知设备不能借响应差异探测。
- 成功返回：`{ok:true, token, expiresAt, serverTime, deviceId}`。`token` 是 `base64url(payload).base64url(HMAC-SHA256)`，payload 含 `sub:"rent-config"`、`did`、`iat`、`exp`、`sid`；只对该设备有效，寿命 60–3600 秒（默认 900）。
- 服务端不保存会话、不提供注销列表；锁定只是客户端清除内存 token。泄露的 token 在到期前仍有效（见局限）。

### 4.2 `GET /config/overview?deviceId=…`

请求头 `Authorization: Bearer <会话>`；会话必须绑定该 `deviceId`。

返回字段（白名单）：

```json
{
  "ok": true,
  "serverTime": 0,
  "device": {
    "id": "…",
    "agentVersion": "5.1",
    "heartbeatAt": 0,
    "heartbeatFresh": true,
    "hasActiveOrder": true,
    "rotatePending": false
  },
  "settings": { "reportIntervalSeconds": 300, "displayName": "" },
  "revision": 0
}
```

不返回设备 token hash、token 明文、订单号、联系人、指标原文（CPU/内存/磁盘/进程等）或清理路径。`heartbeatAt` 取设备记录 `metrics.at / lastSeenAt / heartbeatAt` 中第一个可用值；`heartbeatFresh` 按 `max(60, reportIntervalSeconds*2.5)` 秒判定。`hasActiveOrder`/`rotatePending` 只是布尔值。

### 4.3 `POST /config/settings`

请求头同上；JSON：`{"deviceId":"…","settings":{"reportIntervalSeconds":300,"displayName":"…"},"revision":n}`。

- 只允许 `reportIntervalSeconds`（60–3600 的整数）和 `displayName`（≤64 个 UTF-16 码元、拒绝控制字符、保存前 trim）；其余字段 400。
- `revision` 必须为 ≥0 的整数；与当前 revision 不一致返回 409。这是乐观并发检查，不是原子比较交换（见局限）。
- 单独存 `cfg:device:<id>`，不改写心跳用的 `dev:<id>` 记录，降低与设备上报互相覆盖。
- 写审计 `cfg:audit:<deviceId>:<时间>-<uuid>`，保存 90 天：`{at, event:"settings_saved", changed:[字段名], revision}`；不记密码、token、设备值。

### 4.4 受控动作队列

Worker 只记录动作意图和结果，**自身不执行任何设备操作**。动作存 `cfg:actions:<deviceId>`（单 key JSON，最多保留 20 条；活跃动作最多 5 条；同一类型同一时间只允许一条 pending/queued）。每次创建/确认/取消/结果/设置都写审计。

固定 allowlist：

| type | 敏感 | 服务端确认口令 | 当前 GUI 行为 |
|---|---|---|---|
| `refresh_report` | 否 | 无 | 自动执行一次 `rent-agent.sh`，回传成功/失败 |
| `cleanup_preview` | 否 | 无 | 自动执行 `reset-macos.sh --dry-run --wipe-user-data`，只回传计数，不删除 |
| `cleanup_user_data` | 是 | `CLEANUP_USER_DATA` | **不自动执行**；需服务端确认口令 → 本机再次点击 → 警告弹窗确认 → 重新核对仍为 queued → 执行 `reset-macos.sh --apply --wipe-user-data` |
| `reinstall_tools` | 是 | `REINSTALL_TOOLS` | **未接入执行**：只记录 pending/queued；如队列里出现，GUI 不运行任何命令、不弹管理员授权，直接回传 `failed / not_implemented` |

状态：`pending`（仅敏感动作创建后，等待服务端确认口令）→ `queued`（已批准，等待本机）→ `succeeded` / `failed` / `cancelled` / `expired`。安全动作创建即 `queued`。

TTL：安全动作 5 分钟；敏感动作 pending 10 分钟；确认后 queued 再给 10 分钟。`GET` 会把过期的 pending/queued 标为 `expired`；过期只阻止再被取走/确认，不吞掉“已取走并在有效期内执行、结果稍后到达”的结果上报。

#### `POST /config/actions`

JSON：`{"deviceId":"…","type":"allowlist 中的类型"}`；需要会话。

- 未知类型 400；同类活跃动作已存在 409；活跃动作达到上限 429。
- 安全动作直接 `queued`；敏感动作 `pending`，响应中的 `action.confirmHint` 是该类型确认口令（仅在 pending 时回显，便于 GUI 提示；口令不是密码）。

#### `POST /config/actions/confirm`

JSON：`{"deviceId":"…","actionId":"uuid","confirmation":"口令"}`；需要会话。

- 只有 `pending` 的敏感动作可确认；口令必须完全匹配，否则 400，状态不变。
- 成功转 `queued`，更新 `confirmedAt`/`expiresAt`，清掉 `confirmHint`。
- 非敏感动作无需/不能确认（400）；已过期 409；其它终态 409。

#### `GET /config/actions?deviceId=…`

需要会话；返回 `{ok, serverTime, actions:[…]}`，按创建时间倒序，最多 20 条。动作字段白名单：`id, type, status, createdAt, expiresAt, sensitive, confirmedAt?, finishedAt?, confirmHint?, result?`；`result` 只允许 `{code, exitCode?, count?}`。不返回密码、token、确认口令（pending 的 `confirmHint` 除外）、本地输出或路径。

#### `POST /config/actions/result`

JSON：`{"deviceId":"…","actionId":"uuid","status":"succeeded|failed","code":"[a-z0-9_]{1,48}","exitCode":0,"count":0}`；需要会话。`exitCode` 可选（-1..255）；`count` 可选（0..100000 整数）。

- 只有 `queued` 可上报结果；`pending` 返回 409。终态动作重复上报返回 200 + `{action, duplicate:true}`，不覆盖已记录结果（网络重试幂等）。
- `code` 白名单格式，拒绝自由文本，避免把路径/日志/凭据带进服务端。GUI 目前使用的代码：`report_ok`、`report_auth_failed`、`report_failed`、`preview_ok`、`preview_failed`、`preview_timeout`、`helper_missing`、`cleanup_ok`、`cleanup_failed`、`cleanup_timeout`、`not_implemented`。
- 写审计 `{at, event:"action_finished", actionId, type, status, code, exitCode?}`。

#### `POST /config/actions/cancel`

JSON：`{"deviceId":"…","actionId":"uuid"}`；需要会话。pending/queued 转 `cancelled`，`result.code="cancelled_by_admin"`；终态重复取消返回 200 `duplicate:true`。取消与本地执行并发时不是原子事务（见局限）。

## 5. 原生 GUI 本地行为（`Mac一键部署-arm64-权限修复/rent-agent/mac-console/`）

- **最小状态页**（未解锁）：只显示上报状态圆点/文字、最近成功上报时间、“进入配置”、“立即检查一次”；不显示服务端概览、动作列表、指标、设备 token 或日志。
- **定时上报**：启动后立即调用一次 `~/.rent-agent/rent-agent.sh`（`/bin/bash`，不传敏感参数），之后按间隔循环；同一时刻只允许一个子进程。子进程 stdout/stderr/stdin 全部接到 `/dev/null`，GUI 不读取、不显示、不落盘其输出。
- **PATH**：GUI 启动子进程时与 LaunchAgent 都显式补上 `/opt/homebrew/bin`、`/usr/local/bin`，与旧脚本任务一致，避免 launchd 下找不到 `jq`。
- **关闭窗口/锁定不等于停止上报**：上报模型由 App 持有，窗口关闭只清空配置会话与解锁界面；关闭窗口不会结束进程。LaunchAgent `KeepAlive=true`，崩溃、被杀或 Cmd+Q 退出会被 launchd 拉起；管理员用 `launchctl bootout` 正常停用（bootout 后不会被拉起）。
- **单实例**：启动时对 `~/.rent-agent/console.lock` 做 `flock(LOCK_EX|LOCK_NB)`；拿不到锁说明已有 GUI 在跑，第二个进程直接退出，避免两个 GUI 同时调用 `rent-agent.sh`。
- **会话**：密码用 `SecureField` 收集，提交时立即清空输入框，POST `/config/session`；成功后只在内存保存 token，并按服务端返回的 `serverTime`/`expiresAt` 计算本地到期时间（不依赖本机时钟准确性）；到期自动锁定，收到 401 也锁定。锁定清空 `overview`、动作列表、草稿、口令输入。
- **设置**：解锁后读取 `/config/overview`，应用服务端的 `reportIntervalSeconds` 到本机调度；保存带 revision，409 时显示“请刷新后重试”。只把非敏感的上报间隔存 `UserDefaults`（`reportIntervalSeconds`）以便重启保持；设备名不落盘。
- **轮询**：解锁期间每 5 秒拉一次 `/config/actions`；窗口关闭/锁定后停止轮询。只有当前会话有效时才执行动作。
- **安全动作**：`refresh_report` 直接调用一次 `rent-agent.sh` 并回传结果；若定时上报正在跑，则跳过等下一轮。`cleanup_preview` 在后台线程运行 dry-run，只解析最后一行 JSON 的 `passed` 与 `items` 条数；输出的路径立即丢弃，不显示、不写日志、不上报。
- **破坏性 `cleanup_user_data` 闸门**：
  1. 在解锁界面点击“请求清理用户数据…”只会创建服务端 `pending` 请求；
  2. 界面显示“等待服务端确认口令”，必须输入 `CLEANUP_USER_DATA` 并点“批准”，才变 `queued`；
  3. `queued` 只显示“等待本机确认（不会自动执行）”，点“执行本地清理…”后弹系统警告框，再点“确认清理（不可撤销）”；
  4. 执行前重新 GET 动作列表，确认仍是 `queued` 且未被处理/取消/过期；网络失败或状态不是 queued 就不执行；
  5. 本地运行 `/bin/bash ~/.rent-agent/reset-macos.sh --apply --wipe-user-data`，240 秒超时；只回传退出码、是否 `passed`、`items` 条数，不显示路径；
  6. 结果上报先落 `UserDefaults`（`consolePendingActionResults` + `consoleHandledActionIDs`，均不含路径/凭据/日志），网络失败会重试；已处理动作 ID 不会重复执行。
- **限制**：`cleanup_user_data` 只在当前登录账户为 `rent`（`reset-macos.sh` 的 `RESET_TARGET_USER` 默认值）且安全检查通过时才会真正执行；`reset-macos.sh` 不关应用、不注销、不重启、不整盘擦除；不清理系统级数据；不是“保证彻底清除”。`cleanup_preview` 是只读计划，可能包含受系统保护的 `blocked` 项，`items` 只是显示条数，不等于全部清理成功。
- **`reinstall_tools`**：当前版本没有本地受管重装助手，GUI 不提供重装按钮；即使通过 API 排入并批准该动作，GUI 也只回传 `failed / not_implemented`，不会运行任何脚本，也不会触达 macOS 管理员授权/TCC。要真正实现，需另行提供一个 root/管理员保护、不可被租客篡改的受管助手，并在本地再次确认后调用；这不在本轮范围。
- **管理员正常停用**：
  - 临时停止（登录后 plist 仍会自启）：`launchctl bootout "gui/$(id -u)/com.cathe.rentagent.console"`
  - 彻底停用：先 `bootout`，再 `launchctl disable "gui/$(id -u)/com.cathe.rentagent.console"`，并移除 `~/Library/LaunchAgents/com.cathe.rentagent.console.plist`。
  - 用户态进程无法绝对阻止租客结束进程/卸载；这是本机租客账户可操作资源，不是安全边界。
- **安装/接管（`install-console.command`）**：先校验并管理员授权安装新 App、校验签名、生成并校验新 plist；停掉残留的旧 GUI 实例；再 bootout 旧 `com.cathe.rentagent` 并等待在途 `rent-agent.sh` 结束（避免新旧同时上报/并发交付）；然后 bootstrap 新 GUI 并确认 launchd 服务与 `RentConsole` 进程都在运行；**只有新 GUI 验证成功后才删除旧 plist**。新任务启动失败会尝试 `bootstrap` 恢复旧任务。若旧脚本在 45 秒内仍未结束，本次不启用新 GUI、保留旧 plist，提示管理员稍后重试。

## 6. 审计与隐私

- `cfg:audit:<deviceId>:<时间>-<uuid>`，TTL 90 天；事件：`settings_saved`、`action_requested`、`action_confirmed`、`action_finished`、`action_cancelled`。只含时间、字段名/类型/动作 ID/结果代码/退出码，不含密码、会话 token、确认口令、订单信息、指标或路径。
- 登录失败限速桶只存 IP 摘要与计数；成功登录即删除该 IP 桶。
- GUI 日志：LaunchAgent 只把 App 自身的 stdout/stderr 重定向到 `~/.rent-agent/console.log` 与 `console-error.log`；GUI 不打印子进程输出、概览、动作、密码或 token，因此这些日志应基本为空或只有系统框架输出。旧 `rent-agent.log` 不迁移、不删除。
- `build-app.command` 只做本地临时签名（ad-hoc），未做 Apple 公证；`install-console.command` 需要本机管理员授权安装到 `/Applications`；不绕过 TCC/管理员。

## 7. 已知局限（不要当成强一致或完整安全）

1. **KV 最终一致，不是事务**：
   - 登录失败限速是 KV 读-改-写；并发请求或跨机房/缓存可能让同一 IP 在窗口内超过 5 次尝试、或计数略有偏差；它是提高暴力破解成本，不是唯一安全边界。生产建议再叠加 Cloudflare WAF/Rate Limiting，并使用高熵专用密码。
   - `revision` 检查与写入不是原子 CAS：两个并发保存都可能读到同一 revision 并都成功，后写覆盖先写。单设备、单人操作下风险低；需要严格并发安全时应迁移到 D1 事务并另做迁移/回滚验证。
   - 动作创建去重、确认、取消与结果上报同为 KV 读-改-写；极端并发下可能丢一次更新或“取消已记录但本机已执行”。GUI 的本地执行前重查和幂等结果上报降低影响，但不能宣称原子。
   - 审计写入与业务写入不是同一事务；KV 写失败时接口会报错或留下不完整审计，不以审计作为唯一追责依据。
2. **会话不能服务端即时吊销**：锁定/关闭窗口只清客户端内存；被窃取的 token 在 TTL 内仍可用。TTL 上限 3600 秒（默认 900），通过轮换 `RENT_CONFIG_SESSION_SECRET`/密码可让全部旧会话失效。没有实现 per-session 黑名单。
3. **服务端确认口令不是秘密**：`CLEANUP_USER_DATA`/`REINSTALL_TOOLS` 是防止误触的显式确认文字，不是认证因子。真正阻止“拿到会话就静默清数据”的是本机界面上的再次确认与警告框；`refresh_report`/`cleanup_preview` 是低风险动作，会自动执行。
4. **`reinstall_tools` 未实现**：见上，当前失败关闭、不执行。
5. **清理范围有限**：`reset-macos.sh` 只清当前租客账户可枚举的用户级数据；不清理系统级目录、其它账户、系统日志，不做整盘擦除；不保证 keychain/登录态完全清除；不关闭正在运行的应用；`--apply` 要求账户为 `rent`。管理员应在退租后、下一次交付前使用。
6. **未编译、未真机验证**：原生 GUI 只做了源码审查、`bash -n` 与 plist 校验。本机是 Windows，没有 `swiftc`；GitHub Actions 在本仓库当前被禁用（`workflow_dispatch` 返回 422「Actions has been disabled for this repository.」），因此 **Swift 源码尚未经过 `swiftc` 编译**（CI 工作流 `Rent Console Build` 已加入 master，启用 Actions 后才会实际运行）。更未在 Mac 上真实运行过登录、锁屏/关闭窗口、定时上报、launchd KeepAlive、安装脚本的 AppleScript 管理员授权、`flock`、`reset-macos.sh` 调用与弹窗。不能把这些描述为已在 Mac 验收。
7. **未部署**：Worker secrets 未配置、Worker 未部署、未探测线上 `/rent/api/config/*`；旧交付 zip 不包含任何本轮 GUI/配置/动作能力。

## 8. 验证状态与未完成

以 `Mac一键部署-arm64-权限修复/TESTS.md` 的“2026-12-20 后续开发中验证”小节为准（包含实际执行的测试数量、输出、CI 被禁用的证据与未验证项）。当前明确未完成：Swift 编译验证（GitHub Actions 被禁用）、macOS 真机验收、生产部署与线上探测、受管重装工具助手、服务端 MDM 擦除、强一致 D1 动作/配置事务、完整运维动作面（换码/重新部署等）。

## 9. 部署前检查（尚未执行）

1. 在独立测试 Worker（不要先动生产）配置测试专用 `RENT_CONFIG_PASSWORD_HASH` 与 `RENT_CONFIG_SESSION_SECRET`，确认 `KV` 绑定存在。
2. 运行 Worker 相关测试；部署测试 Worker；用 HTTPS 实测：未配置时 503、错误密码 401/5 次 429、正确登录、概览白名单、设置 revision/非法字段、动作 pending→confirm→result、审核 KV 中无密码/token 原文。
3. 在 Mac 上先 `bash build-app.command`（需 Xcode CLT），再在真实租客账户运行 `bash install-console.command`；验证登录、自动上报、关闭窗口仍上报、崩溃后 launchd 拉起、bootout 停用、旧任务只保留新 GUI、`~/.rent-agent/console.log` 无敏感输出。
4. 单独在测试设备上验证 `cleanup_preview` 与 `cleanup_user_data`（先用可丢弃的租客账户），确认 `reset-macos.sh` 当前账户校验、路径与 `passed` 行为；未验证前不要在生产 Mac 上执行真实清理。
5. 完成上述后再考虑合并/上线；上线后需再次实际探测线上行为，不能仅凭合并或部署成功宣称已上线。
