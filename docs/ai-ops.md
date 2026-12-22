# AI 操作入口（ai-ops）

> 目标：让 AI / 自动化用一个稳定、可审阅、默认只读的入口操作我们自己的三类软件：
> **Astro 博客**（`src/content/posts`）、**租赁后台**（`/api/admin/rent/*`）、**CatHe API**（`cathe-api` Worker）。
>
> 实现：`scripts/ai-ops.mjs`（零依赖 Node 脚本，`pnpm ai` 即可调用）。
> 状态：MVP；只读优先；**不发布、不部署、不修改真实订单、不调用付费模型（除非显式 `--yes`）**。
> 分支：`feat/ai-ops-cli-20261222`（基于 `origin/master` `435094a`，独立 worktree；未合并/未部署）。

## 1. 调研：已有的“CLI”是什么、能做什么

在 `my-website`、`cathe-api`、`scripts/`、`tools/`、工作区根目录和 `~/.dsh` 中查找了已有命令层，结论是：**代码里没有统一的操作 CLI**，只有下面这些专用脚本/接口。

| 已有入口 | 位置 | 实际能操作什么 | 能否当统一入口 |
|---|---|---|---|
| `factory-adminctl.py` | `scripts/rent-agent/factory-adminctl.py` | Mac 上经 UNIX socket 调 root daemon 的固定动作：`ping / plan / apply / resume / finalize / status`。只服务“从零重置 / 重装”流程，接受 `--plan-id`、`--run-id`、`--confirm-from-zero`，不接受路径、命令、token | **否**。仅 Mac + 已安装 root daemon 时可用；不覆盖博客、租赁订单、CatHe API。文档自己标注为原型、尚未真机验收。它最接近用户印象里“已有的 CLI”，但只是重置流程的固定动作客户端 |
| `factory-admind.py` / `factory-reset.py` / `factory-reinstall.py` / `factory-credentials.py` | `scripts/rent-agent/` | root daemon、从零清理编排、重装、本机凭据写入 | 否；底层/固定动作组件，不是日常操作层 |
| `rent-agent.sh` | `scripts/rent-agent/rent-agent.sh`、`public/rent/agent/rent-agent.sh` | Mac 设备上报代理：心跳/指标、交付待办、UU 换码；支持 `--dry-run`、`--uu-check` | 否；设备端代理，不提供后台管理/查询 |
| `scripts/new-post.js` | `scripts/new-post.js` | 生成一篇空白文章模板（`pnpm new-post <filename>`） | 否；只覆盖博客新建 |
| `cathe-api/scripts/verify-7.2.mjs` | `cathe-api/scripts/` | 本地静态断言（模型/别名/价格/UI/文档，共 66 项），不发网络请求 | 否；升级验证脚本 |
| `scripts/rent-migration-audit.mjs`、`scripts/rollback.ps1`、`scripts/d1-apply.mjs` | `scripts/` | 一次性迁移审计 / 回滚 / D1 应用 | 否；运维一次性工具 |
| DSH 自定义工具/插件 | 工作区与 `~/.dsh` | 未发现把这三类软件注册成 DSH 工具的入口 | 无 |

已存在、可复用的 **API/内容入口**：

- **博客**：内容是本地 Markdown 文件 `src/content/posts/**/*.{md,mdx}`，由 Astro 构建时读取；没有“改仓库文件”的远程 API。`/api/posts` 的 `POST` 写的是旧的 KV 文章，不是这套文件内容管线，不能混用。
- **租赁**：
  - 登录：`POST /api/auth/login`，`{name,password}` → 写入 `sid` Cookie，同时在 JSON 里返回 64 位 hex `token`；`GET /api/auth/me` 返回 `{name,role}`。
  - 会话两种带法：`Cookie: sid=<token>`（浏览器）或 `Authorization: Bearer <token>`（Worker 的 `currentUser()` 明确支持）。
  - 管理 API：`/api/admin/rent/*`，`admin` 或 `rent_admin` 可读订单、设备、队列、告警等；`funnel`、`snapshot`、`drift` 等仅 `admin`。所有 `POST` 还要求 `Origin` 与站点同源、`content-type: application/json`。
  - 现有写接口很多（交付、付款、退款、改设备、发邮件、删除测试单、同步 D1 等），都直接落 KV/D1，部分还会触发设备重置或真实邮件。
- **CatHe API**：
  - 公开：`GET /health`。
  - API Key（`cathe_...`，`Authorization: Bearer` 或 `x-api-key`）：`GET /v1/models`、`POST /chat/completions`（OpenAI 兼容）、`POST /v1/messages`（Anthropic 兼容）、`/v1/files/*`。
  - 管理员令牌（`x-admin-token` 或 Bearer；来自 `.admin-token` / Worker secret）：`GET /admin/keys|summary|usage|ledger`（只读），`POST /admin/keys|credit|keys/status`（创建 Key、充值、停用，财务/凭据敏感）。
  - 用户注册/登录/控制台是 HTML 表单 + `cathe_session` Cookie；`/account` 页面里直接渲染明文 Key，**没有稳定的 JSON “查我余额”接口**，所以不爬这个 HTML。

**为什么这样设计**：不新写一套服务器 API，也不复制浏览器 cookie；CLI 只做“已有 REST + 本地文件”的薄封装，把认证、JSON、退出码、确认和防误操作集中起来。`cathe-api` 服务端代码不需要改动。

## 2. MVP 命令面

```bash
pnpm ai --help
pnpm ai doctor [--online]

# 博客：本地文件，只读 3 个 + 校验 1 个 + 写草稿 2 个
pnpm ai blog list [--status draft|published|all] [--tag <tag>] [--limit N]
pnpm ai blog search <关键词> [--status ...] [--limit N]
pnpm ai blog read <slug>
pnpm ai blog validate
pnpm ai blog new --title <标题> --slug <slug> [--description <文本>] [--tags a,b]
                [--category <分类>] [--date YYYY-MM-DD] [--body-file <path|->]
                [--dry-run | --yes]
pnpm ai blog save <slug> --body-file <path|-> [--dry-run | --yes]

# 租赁：远程只读（默认 https://mycathe.cn）
pnpm ai rent whoami
pnpm ai rent orders [--status <状态>] [--order <订单号>] [--limit N] [--full]
pnpm ai rent devices [--full]
pnpm ai rent queue
pnpm ai rent alerts [--limit N]
pnpm ai rent preflight
pnpm ai rent drift

# CatHe API（默认 https://cathe-api.2789791910.workers.dev）
pnpm ai cathe health
pnpm ai cathe models
pnpm ai cathe chat (--prompt <文本> | --prompt-file <path|-> | <位置参数>)
                  [--system <文本>] [--model cathe-7.2-flash]
                  [--reasoning none|low|high|max] [--max-tokens N]
                  [--dry-run | --yes]
pnpm ai cathe admin summary
pnpm ai cathe admin keys
pnpm ai cathe admin usage [--key-id <id>] [--limit N]
pnpm ai cathe admin ledger [--key-id <id>] [--limit N]
```

`--base <url>` 可覆盖租赁或 CatHe 的 API 根地址（仅 http/https，不允许 URL 里带账号密码）；`--repo <dir>` / `AI_OPS_REPO` 可指定博客仓库根目录。

### 风险级别与确认

| 级别 | 命令 | 确认 | 说明 |
|---|---|---|---|
| `read` | `blog list/search/read/validate`、`rent whoami/orders/devices/queue/alerts/preflight/drift`、`cathe health/models/admin ...`、`doctor` | 不需要 | 不发写请求。`rent preflight/drift` 虽然是 `POST`，但服务端实现是只读诊断；输出带 `readOnly: true` |
| `write-draft` | `blog new`、`blog save` | 非 `--dry-run` 时必须 `--yes` | 只写当前工作树的本地 Markdown；**不 `git add/commit/push`、不部署**。`new` 默认 `draft: true`，绝不覆盖已有文件；`save` 只替换正文，不改 frontmatter |
| `spend` | `cathe chat` | 非 `--dry-run` 时必须 `--yes` | 真实调用 `/chat/completions`，按 token 从 Key 余额扣费；默认 `max_tokens=256`，上限 8192；超时 120 秒 |
| 不提供 | 发布/部署/删除、改订单/退款/发货/回收/发邮件/改设备凭据、CatHe 建 Key/充值/停用、账密注册登录 | — | 见 §5“暂不做” |

`--dry-run` 永远不产生写入/扣费，返回 `dryRun: true` 和计划（路径、字节数、请求参数摘要等）；`--yes` 和 `--dry-run` 同时给时，以 `--dry-run` 为准。

### 机器可读契约

- **成功**：`stdout` 一个 JSON（pretty-printed，UTF-8），退出码 `0`：
  ```json
  {"ok":true,"command":"rent.orders","risk":"read","dryRun":false,"data":{...}}
  ```
- **失败**：`stderr` 一个 JSON，退出码非 0；`stdout` 为空：
  ```json
  {"ok":false,"command":"cathe.chat","error":{"code":"CONFIRM_REQUIRED","message":"...","details":{"requires":"--yes"},"hint":"..."}}
  ```
- 退出码：`0` 成功（含 dry-run）；`2` 用法/输入校验/本地文件错误；`3` 需要显式 `--yes` 确认；`4` 凭据缺失/被拒绝/无权限；`1` 其他运行、网络或上游错误。
- 错误文本会脱敏（`cathe_*`、64+ 位 hex、`Bearer ...` 等）；**成功输出里不会出现凭据**。`AI_OPS_DEBUG=1` 时才在错误 JSON 里附脱敏后的 stack。

## 3. 认证与环境变量

| 变量 | 用于 | 说明 |
|---|---|---|
| `RENT_ADMIN_SESSION` | 租赁 | **推荐**。已登录会话的 64 位 token；CLI 走 `Authorization: Bearer`。不写入文件、不出现在输出 |
| `RENT_ADMIN_ACCOUNT` + `RENT_ADMIN_PASSWORD` | 租赁 | 没有 session 时的兜底：CLI 在内存里 `POST /api/auth/login` 换 token，用完即弃；密码只进请求体，不进 argv/日志 |
| `RENT_API_BASE` | 租赁 | 可选；默认 `https://mycathe.cn`；测试可指向本地 mock（允许 `http://127.0.0.1`） |
| `CATHE_API_KEY` / `CATHE_API_KEY_FILE` | CatHe `models`、`chat` | Key 从环境变量或“指向 Key 的文件路径”读取；不支持 `--api-key` 这类命令行明文 |
| `CATHE_ADMIN_TOKEN` / `CATHE_ADMIN_TOKEN_FILE` | CatHe `admin *` | 管理员令牌（对应 Worker 的 `ADMIN_TOKEN` / `.admin-token`），仅只读查询 |
| `CATHE_API_BASE` | CatHe | 可选；默认 `https://cathe-api.2789791910.workers.dev` |
| `AI_OPS_REPO` | 博客 | 可选；等价于 `--repo` |
| `AI_OPS_NO_USER_ENV=1` | 全部 | 关闭 Windows 用户级环境变量回退（测试/隔离用） |

**Windows 用户变量回退**：实测 DSH 启动的进程不一定继承后来写入“用户环境变量”的值。CLI 在 Windows 上如果进程环境缺少上表中的已知变量，会只读查询一次 `HKCU\Environment`（即用户级环境变量）作为兜底；值只在内存中使用，不打印、不落盘。这样用户按全局约定把凭据写进用户环境变量后，AI 直接跑 `pnpm ai rent whoami` 就能用。非 Windows 或设了 `AI_OPS_NO_USER_ENV=1` 时不会读取注册表。

**安全约定**：

- 凭据只从环境变量或环境变量指向的文件读取；**没有** `--password`、`--token`、`--api-key` 参数。
- 不复制/导出浏览器 cookie；登录只走现有 `/api/auth/login`，token 由服务端签发。
- `--base` 拒绝包含 `user:pass@` 的 URL；`doctor` 只打印 `present`/缺失，不打印值。
- 不发真实邮件、不改资料、不注册账号；注册/登录测试未做。
- `rent orders --full` 会返回客户姓名/联系方式/备注；默认列表只投影状态、套餐、金额、时间、设备号等字段。`--full` 输出带 `pii: true`，**不要写入日志、Issue、聊天或提交**。`rent devices --full` 同理可能带序列号/成本/指标，默认只给摘要。
- 凭据说明：`rent_admin` 可读订单/设备/告警/预检，但不能读 `funnel`/`snapshot`/`drift`（会返回 403 → 退出码 4）。`cathe admin *` 需要管理员令牌。

## 4. 典型用法

在 `my-website` 仓库根目录执行（未合并前可在本分支 worktree 执行；把 Node 加到 PATH，或 `node scripts/ai-ops.mjs ...`）：

```powershell
# 先看环境和凭据是否就绪（不打印任何密钥）
pnpm ai doctor
pnpm ai doctor --online

# 博客：先看、再写草稿；确认后用 --yes
pnpm ai blog list --limit 10
pnpm ai blog list --status draft
pnpm ai blog search "租赁" --limit 5
pnpm ai blog read cathe-speed-1672
pnpm ai blog validate
pnpm ai blog new --title "一篇新草稿" --slug my-new-draft `
  --description "一句话摘要" --tags "AI,草稿" --body-file draft.md --dry-run
pnpm ai blog new --title "一篇新草稿" --slug my-new-draft `
  --description "一句话摘要" --tags "AI,草稿" --body-file draft.md --yes
# 修改正文（frontmatter 不动；可用 - 从标准输入读）
pnpm ai blog save my-new-draft --body-file revised.md --yes

# 租赁：只读查询
pnpm ai rent whoami
pnpm ai rent orders --limit 5
pnpm ai rent orders --status paid --limit 10
pnpm ai rent devices
pnpm ai rent queue
pnpm ai rent alerts --limit 5
pnpm ai rent preflight
pnpm ai rent drift            # 仅 admin
# 只有确实需要客户信息时才用 --full；输出不要外传/落日志
pnpm ai rent orders --order <16位小写十六进制订单号> --full

# CatHe API
pnpm ai cathe health
pnpm ai cathe models
pnpm ai cathe admin summary
pnpm ai cathe admin keys
pnpm ai cathe admin usage --limit 20
pnpm ai cathe chat --prompt "用一句话介绍 CatHe API" --dry-run
pnpm ai cathe chat --prompt "用一句话介绍 CatHe API" --reasoning low --max-tokens 128 --yes
```

**发布流程不在 CLI 内**：`blog new/save` 只改工作区文件；要让文章上线，仍需走正常开发流程（检查 → 构建 → 提交 → PR → 合并后由 Cloudflare 部署）。是否由 AI 执行这一步，由用户/上层代理按权限决定。`rent` 只读命令可以直接安全运行；写操作请继续用后台页面并由人确认。

## 5. 明确暂不做 / 需要后续决定

1. **租赁写操作**（发起/失败/绑定交付、标记付款、改绑定/续期、退款、发邮件、改 RustDesk 密码、下发设备 token、删除/清理测试单、到期释放、同步 D1、优惠码、支出等）：会直接改生产 KV/D1，部分会触发 Mac 设备重置或给客户发信，`delete-test`/`purge-test` 还会删记录。没有隔离测试环境前不放进 CLI。要做的话，建议先建一个**专用测试订单/测试 KV 命名空间 + 服务端二次确认口令 + 审计**，只对测试数据开放；这需要单独评审。
2. **CatHe 账号体系**：注册、登录、改密、查看“我的 Key/余额”。`/account` 是 HTML 且含明文 Key，没有稳定 JSON 接口；`admin summary/keys` 只给管理员。后续若要给普通用户用，建议在 `cathe-api` 新增只读 JSON 接口（如 `/api/account/summary`，只回余额/用量/Key 标签，不回明文 Key），再让 CLI 接上。
3. **CatHe 管理写操作**（建 Key、充值、停用）：涉及余额/凭据，MVP 不提供；保留 `/admin/*` 原接口和页面。
4. **CatHe 流式与 Anthropic 格式**：`cathe chat` 只用 OpenAI 兼容的非流式 `/chat/completions`；未封 `stream:true`、`/v1/messages`、`/v1/files`。
5. **博客 frontmatter 结构化编辑 / 删除 / 发布**：`save` 只改正文；改标题/标签/草稿开关请直接编辑文件后 `blog validate`。CLI 不删除文章、不执行 git/发布。
6. **服务端审计**：现有 Worker 没有给管理员读请求记审计；CLI 只保证自己的输出可被调用方记录。若需要“谁在何时让 AI 查了什么”，应在 Worker 侧加结构化审计（另做）。

## 6. 测试与验证

- 自动测试：`node --test scripts/ai-ops.test.mjs`（已加入 CI 的 script tests 步骤）。
  - 18 个用例全部通过；远程部分只连 `127.0.0.1` 临时 mock，子进程使用最小环境并设 `AI_OPS_NO_USER_ENV=1`，不会继承本机真实凭据、不会碰生产。
  - 覆盖：JSON/退出码、帮助；博客 list/search/read/validate（含真实仓库 34 篇文章）、坏 frontmatter、new 的 `--yes`/`--dry-run`/不覆盖、save 只改正文与幂等、stdin；rent 会话 Bearer、缺凭据不发请求、订单摘要默认无 PII 与 `--full`、设备/告警摘要、preflight/drift 的 Origin+JSON+auth、账密登录兜底且不回显 token、401；cathe health/models/chat（扣费确认、参数、响应解析、stdin）、admin 只读（env 与 token 文件，不回显）、401/403；doctor 不泄露值、`--online`；拒绝带凭据/非 http 的 base URL。
- 本地静态检查（本分支 worktree，Node 24）：
  - `pnpm check` → 0 errors / 18 hints（均为既有提示）；
  - `biome ci ./src` → Checked 228 files，退出码 0（未改 `src`）；
  - `pnpm build` → 77 pages，退出码 0（生成的 `src/constants/lqips.json` 差异已还原，未纳入提交）；
  - 用 `blog new` 生成真实草稿 `ai-ops-smoke-draft.md` 后跑 `pnpm check` → 0 errors，随后删除该草稿：证明生成的 frontmatter 能被 Astro content schema 接受；
  - 额外跑了 `pnpm type-check` → 退出码 2，20 个既有 `TS9007/TS9010/TS9013` 错误，全在未改动的 `src/constants/constants.ts`、`src/content.config.ts`、`src/utils/*` 等；与本次改动无关（`src` 无 diff），CI 的 Astro 检查不跑这个脚本。
  - 顺带跑了既有 `pnpm test`（worker 测试）：590/591 通过；唯一失败是 `worker/secret-scan.test.mjs` 对 `scripts/rent-agent/install-ai-tools.test.cjs:261` 的“AWS access key”误报（该文件本次未触碰，`git diff origin/master -- <file>` 为空）。
- 真实只读冒烟（`mycathe.cn`，使用已有的 `rent_admin` 会话）：
  - `rent whoami` → `role=rent_admin`、`canOperate=true`；
  - `rent orders --limit 3` → 2 单摘要；`rent devices` → 2 台；`rent queue` → 0；`rent alerts --limit 3` → 1 条；`rent preflight` → `ok`（只读诊断）。
  - `cathe health` → `ok`、`service=cathe-api`。
  - 没有调用任何租赁写接口，也没有调用 CatHe chat/管理接口。
- 未做/缺凭据：当前用户环境里没有 `CATHE_API_KEY`、`CATHE_ADMIN_TOKEN(_FILE)`，所以 `cathe models / chat / admin *` 只用本地 mock 验证过；CLI 会以退出码 4 + `AUTH_MISSING` 明确报告。没有读取 `cathe-api/.admin-token` 的值，也没有用 QQ 邮箱做注册/登录/发信测试。
- `cathe-api`：未改服务端代码；只加了 `AI-OPS.md` 并在公开 README 里加了一小节入口说明（原始 README 已备份到 `.ai-ops-backup-20261222/`）；未部署。
- **发现一个既有漂移（不是本次引入）**：`cathe-api` 的 `node scripts/verify-7.2.mjs` 在当前源码上会失败（第 103 行 `payload[3]` 为 undefined）：脚本和 `README-INTERNAL.md` 期望 4 个模型 ID（含 `cathe-7.2-pro`、Pro 为 7.2），而当前 `src/index.js` 只有 3 个别名、Pro 为 `CatHe 7.1 Pro`（当前公开 README / `src/ui.js` 也写 7.1 Pro）。`src/index.js` 的 mtime（12-20 13:09）晚于自检脚本（12-20 12:37）；本次未改 `cathe-api` 源码/自检/内部文档，只改了公开 README 并新增本说明，因此没有擅自统一这个版本口径。需要 owner 决定 Pro 是保持 7.1 还是升级 7.2，再同步 `src/index.js`、`ui.js`、`README*`、`verify-7.2.mjs`。
