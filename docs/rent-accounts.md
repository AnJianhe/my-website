# 租赁账号上线

1. 先对 RENT_DB 执行 `worker/rent/account-schema.sql`（只创建新表和索引，不改订单）。可用 `wrangler d1 execute mycathe-rent --remote --file worker/rent/account-schema.sql`。
2. 生产 Worker 通过 `RENT_ACCOUNTS_V1=1` 启用账号流程。`RESEND_API_KEY` 必须可用；首次上线用受控邮箱检查重置。
3. 检查 `/rent/my/`、匿名订单列表返回 401、旧验证码接口返回 410。不要用真实客户订单做写入烟测。

新订单按租赁账号 ID 隔离；旧订单只有在完成邮箱重置后才按邮箱归属。旧初始密码不能签发会话。KV 独有的订单可在重置时附订单号并关联到列表。

Windows API：先 `POST /rent/api/account/login`（email/password），再用 Bearer 会话 `POST /rent/api/account/connect`（no）。后台校验订单归属、付款、交付、到期和当前设备归属后才返回 RustDesk 连接参数。会话 30 分钟有效；密码重置会注销全部旧会话。

RustDesk 原生密码不是短期连接票据。已交付给旧租客的固定密码不会随账单到期收回；面向多租客使用前应按订单轮换。平台拒发不等于服务端已经吊销已知密码。
