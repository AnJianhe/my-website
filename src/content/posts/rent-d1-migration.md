---
title: 把租赁库存从 Cloudflare KV 搬进 D1
published: 2026-12-13
description: KV 没有事务也没有 CAS：两个客户同时下单，可能都判定有货，同一台机器被卖两次。今天我把抢设备、到期释放和对账都搬进了 D1。
tags: [Cloudflare, D1, KV, SQLite, 数据库, 租赁系统]
category: 开发记录
draft: false
---

租赁系统里最不能出错的一件事，是别把同一台机器卖两次。

库存一直放在 Cloudflare KV 上：写入快、读得也快，配一个 Worker 就能跑。但「没有事务」这四个字，今天变成了真实的代价——两个客户几乎同时下单，两边的 Worker 都读到「还有一台 ready」，都判定有货，都写下了自己的订单。没有报错，没有冲突，后台一看，同一台机器挂着两个订单。

## 为什么搬

KV 是最终一致的键值存储，没有事务，也没有 CAS。库存判断本质上是一次「读—判断—写」：先按条件找出空闲设备，挑一台，再把它标记成已占用。问题在于 KV 没有「按条件查」，只能先把键列出来再逐个读；等列表读完，数据可能早就变了。锁 key 也试过，但加锁和解锁本身还是读—判断—写，只是把竞态挪了个位置。

另一个更隐蔽的问题在失败路径。旧流程里，「占设备」「插订单」「回填订单的 device_id」「定 pending / reserved 状态」「写分配历史」这几步有一半在事务外。中途失败时，设备被占住了，订单却查不到设备号；而所有释放逻辑都靠 device_id 找设备——于是这台机器永远释放不掉，只能人工对账。

这就是搬家的理由：我需要一个能把这些步骤捆在一起、失败就整体回滚的存储。

## 怎么拆的

今天建了 8 张 D1 表：`orders`、`devices`、`device_assignments`、`deliveries`、`resets`、`deposits`、`queue`、`audit`。D1 是 SQLite，单主库，`db.batch()` 里的语句在同一个事务里执行。

第一件事是把「抢设备」压进去。现在下单走的是一次 batch：

```js
const [claimed] = await db.batch([
	// 1. 条件更新：占住一台 ready 的空闲设备
	db.prepare(`UPDATE devices SET order_id = ?1, claimed_at = ?2
		WHERE id = (SELECT id FROM devices
			WHERE order_id = '' AND deployment_status = 'ready'
			LIMIT 1)`).bind(orderId, now),
	// 2. 插订单，此时还不知道设备号，先留空
	db.prepare(`INSERT INTO orders (id, status, device_id, created_at)
		VALUES (?1, 'pending', '', ?2)`).bind(orderId, now),
	// 3. 回填 device_id：从第 1 条刚写下的占用关系里读回来
	db.prepare(`UPDATE orders
		SET device_id = (SELECT id FROM devices WHERE order_id = ?1)
		WHERE id = ?1`).bind(orderId),
	// 4. 定状态：抢到是待付款，没抢到是预定
	db.prepare(`UPDATE orders
		SET status = CASE WHEN device_id = '' THEN 'reserved' ELSE 'pending' END
		WHERE id = ?1`).bind(orderId),
	// 5. 写分配历史
	db.prepare(`INSERT INTO device_assignments (device_id, order_id, assigned_at)
		SELECT id, ?1, ?2 FROM devices WHERE order_id = ?1`).bind(orderId, now),
]);
const reserved = !claimed.meta.changes; // 没抢到设备，订单落成预定单
```

关键在第 3、5 条：它们没有「先查设备号再写」，而是直接用子查询，从第 1 条刚写入的 `devices.order_id` 把设备读回来。五步共享同一个事务，不会再有中间态漏出去；抢没抢到，看第 1 条返回的 `changes` 就够了。

为什么不是「先 SELECT 一台空闲设备，再 UPDATE 它」？因为查和写之间仍然有窗口，只是把问题从两条语句之间挪到了同一个请求里。条件更新把「判断」和「写」合并成一条 SQL，这个窗口才真正消失。

条件更新负责并发：第一个事务把设备 `order_id` 从空串改成这单的 id，第二个事务的子查询就选不到它，`changes` 为 0，订单自然变成预定。我还在 `device_assignments` 上加了一条 partial unique index 做最后防线：

```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_assignment_active
	ON device_assignments (device_id)
	WHERE released_at IS NULL;
```

同一台设备只能有一条未释放记录。就算上面的逻辑哪天退化，这里也会直接写失败，而不是静默超卖。

## 踩到的坑

**镜像不能照抄。** 设备台账以 KV 为准镜像进 D1。一开始我按「KV 是权威」整行覆盖，结果很快出问题：KV 有延迟，一台已经被订单占住的机器在 KV 里还是空闲，镜像一跑就把 D1 的占用清掉了。订单还在，机器却「空」了；后面再认领，又会撞上面那条唯一索引，一直失败。后来改成「只补空、不清空」：D1 里已经有占用就保留，只在 D1 为空时才把 KV 的占用补进来。KV 可以告诉我们「这台空着」，但不能告诉我们「这台不再被占」。这是「权威」和「镜像」的区别——镜像可以慢一点，但不能反过来覆盖比它更新的状态。

**释放的顺序。** 到期释放改成四步：D1 按过期时间查候选（留 24 小时宽限）→ 逐单回 KV 复核 → D1 批量事务释放 → 最后同步放开 KV。KV 读失败一律不动，这一轮直接跳过。

```js
for (const order of candidates) {
	const kv = await readKvOrder(order.id).catch(() => null);
	if (!kv) continue;               // 读不到就这轮不动
	if (kv.status !== "paid" || kv.expiresAt !== order.expires_at) continue;
	await releaseInD1(order);        // 一个 batch：放设备、释放订单、关分配记录
	await syncReleaseToKv(order);    // KV 最后动
}
```

顺序反过来，就会出现「KV 已经放了、D1 还占着」——用户看到有货，系统里却没货。

**假的 batch 骗了我。** 今天最值钱的一课是测试。早期 D1 相关测试里，我用一个假对象模拟 `db.batch()`，它返回我编好的 `changes`，测试全绿，缺陷却还在。真实 SQLite 的 `changes` 语义、唯一约束、事务回滚，假对象一个都模拟不出来。后来把所有 D1 测试都换成 `node:sqlite` 跑真实 schema，问题立刻暴露。测试数量从 122 条涨到 238 条，多出来的那些，才是真的在测数据库。

## 每天对一次账

每天 UTC 0 点跑一次 `auditDrift`。它只读、只报、不改，报四类偏差：订单找不到设备、设备被占但订单不存在、同一台设备挂着多个有效订单、KV 和 D1 的台账对不上。

第一次对真实生产数据：KV 4 项、D1 设备 2 台、D1 订单 0 条。两处偏差，都能解释——一台机器还没完成初始化，所以只在 KV 里；那笔预定单在 D1 上线前创建，所以也只在 KV 里。没有出现无法解释的占用冲突，这算第一天最好的消息。

为什么只报不改？因为自动修数据比不修更危险。四类偏差里，有的会影响还能不能租，有的只是两边同步没跟上；但不管哪一类，对账的第一职责都是让我知道哪里不对，而不是替我决定哪边才是对的。

## 现在的边界

老实说，没搬完，而且有些边界一时半会儿消不掉。

- 两个存储没有共同事务。D1 提交成功、KV 写失败时，仍然会有短暂不一致，可能持续到下一次对账。
- KV 写失败不会回滚 D1。释放流程只能靠对账兜底，不会自动重试。
- 自动分配还没在真实订单上验证过。目前只在小流量里跑，真正的并发下单还没压过。
- 对账只报不改，所以它发现问题，不等于问题被修好。

但至少，现在最坏的情况是「数据不一致，有人能看见」，而不是「两个客户都收到同一台机器」。对一个小生意来说，这两者的区别很大。

下一步是把读路径也切到 D1。KV 那边还有老路径在用，我不打算为了「统一」先把它关掉；等 D1 的读路径在真订单上跑稳，再决定 KV 是退成缓存，还是只留通知和统计。
