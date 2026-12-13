# 定金接线说明（未上线）

本工作树保留原 `/receipt` 暂停状态，避免在另一个工作树的新版 OTP 代码合并前误接受旧 ticket。需先合并 agent-60 的 `otp.js` 版本：`verifyTicket` 只接受 `tkt-v2:` 且与当前邮箱绑定。之后在租赁 Worker 中 import `handleDepositReceipt` 和 `verifyTicket`，将经过路由识别的定金截图请求转交 `handleDepositReceipt(request, kv, verifyTicket)`；该处理仅接受 `stage: deposit`，全款需要单独实现，不能误用定金台账。成功 OTP 响应需要添加 `customerDeposit(await readDeposit(kv, o.id))`，仅输出脱敏状态、金额和预计交付文本；UI 需据此展示状态并禁止重复付款。后台可通过 `GET /api/admin/rent/deposit?id=...`、`GET /api/admin/rent/deposit-receipt?id=...` 查询，通过 `POST /api/admin/rent/deposit-confirm` 携带 `id`, 整数 `receivedAmount`, `reference`, 可选 `estimatedDelivery` 进行人工确认；另外的 `deposit-submit` 是人工补录凭证引用接口。现有管理鉴权和同源 JSON 限制适用。仍须完成后台 UI 和这些路径的端到端测试。

`deposit:` 独立键不覆盖订单 KV，定金确认不把整单标为 paid。KV 最终一致且没有原子检查写入；并发重复提交、后台串行确认和订单修改之间仍可能丢写、重复收款或读到过期金额，必须人工串行核对，不能用于自动锁位。截图与记录分两次写，失败会留孤儿，应人工清理；请勿承诺实时到账。OTP 限速及邮箱变更撤销也只有尽力而为。定金金额沿用订单整数元，0 不收；不处理退款、重复付款或自动尾款抵扣。不得把本原型说成已上线。
