/**
 * 客户页 /rent/ 可以直接调用的公开接口白名单。
 *
 * 为什么单独放一个文件：worker/index.js 里原来是一行超长的数组，新增接口
 * 很容易只加路由、忘了加白名单 —— 结果线上直接 404「请使用博客管理后台」，
 * 单元测试却全绿（因为测试直接调 handleRentApi，绕过了入口白名单）。
 * 现在白名单集中在这里，public-paths.test.mjs 会拿客户页里真实出现的
 * fetch("/rent/api/...") 逐个比对，漏加就会红。
 *
 * 注意：
 *   - 这里只是「不需要管理口令」的公开面；每个接口自己还有订单号 + OTP 票据等校验。
 *   - 设备回传接口（device/report、device/delivery、device/reset、device/rotate）靠设备 token
 *     鉴权，不属于客户页范围，但仍然需要在白名单里，否则机器人调不通。
 */
export const PUBLIC_RENT_PATHS = [
	"/rent/api/track",
	"/rent/api/order",
	"/rent/api/account/login",
	"/rent/api/account/logout",
	"/rent/api/account/orders",
	"/rent/api/account/order",
	"/rent/api/account/connect",
	"/rent/api/account/reset/request",
	"/rent/api/account/reset/confirm",
	"/rent/api/order/find",
	"/rent/api/order/finish",
	"/rent/api/order/otp",
	"/rent/api/order/otp-verify",
	"/rent/api/order/paid-claim",
	"/rent/api/order/request",
	"/rent/api/health",
	// 设备侧租约状态（?device= + Bearer 设备 token 自鉴权），代理/设备用来查租约是否
	// 仍有效。客户页不会 fetch 它，所以 public-paths.test.mjs 的「客户页比对」覆盖不到，
	// 白名单漏加会线上 404；测试里单独钉了一条。
	"/rent/api/lease",
	"/rent/api/promo",
	"/rent/api/stock",
	"/rent/api/receipt",
	"/rent/api/device/report",
	"/rent/api/device/delivery",
	"/rent/api/device/reset",
	"/rent/api/device/reset-review",
	// 换新凭据确认（到期 / 退租 / 退款后代理调完 assist reset-code 回来确认），
	// 只控制入口不 404；设备 token 鉴权在接口内部做。
	"/rent/api/device/rotate",
	// GUI 配置中心：入口只负责放行，密码哈希 / 短期会话 / 动作确认都由
	// config-api.js 内部校验，不依赖 ADMIN_TOKEN。漏加这些会先被外层挡成 404。
	"/rent/api/config/session",
	"/rent/api/config/overview",
	"/rent/api/config/settings",
	"/rent/api/config/actions",
	"/rent/api/config/actions/confirm",
	"/rent/api/config/actions/result",
	"/rent/api/config/actions/cancel",
	// 一键装机报名：入口只放行；必须 POST + x-enroll-code（不读 URL），
	// 一码一兑 / SN→deviceId 幂等 / 活跃订单拒绝 都在 enroll.js 内部校验。
	"/rent/api/enroll",
];
