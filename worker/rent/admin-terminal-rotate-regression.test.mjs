import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRentApi } from "./index.js";
import { handleRentAdmin } from "./admin.js";
import { releaseExpiredRentals } from "./expiry-d1.js";
import { PUBLIC_RENT_PATHS } from "./public-paths.js";
import { rotateTask, withRotatePending } from "./uu-rotate.js";

// 到期 / 退租 / 退款后，服务端清空 uuCode/uuPass 只是「不再展示」，UU 那边的旧验证码仍可能有效。
// 这里验证完整闭环：释放时给 dev:<设备号> 挂 uuRotatePending + 订单留痕 → 心跳下发 rotate →
// 代理调 reset-code 换新码后 POST /device/rotate → 清待办、写 uuRotatedAt / uuCredentialsRotatedAt。
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const ORDER = "abcdef0123456789";
const NEXT_ORDER = "fedcba9876543210";
const DEVICE = "mac601";
const EMAIL = "buyer@example.test";
const TICKET = "a1b2c3d4".repeat(4); // verifyTicket 要求 32 位十六进制
const TOKEN = "b".repeat(64);
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");
const HOUR = 3600 * 1000;

function makeD1({ status = "paid", deliveredAt = 1797000000000, expiresAt = 1797025920000 } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(SCHEMA);
	sqlite.prepare("INSERT INTO devices (id, deployment_status, order_id, claimed_at, updated_at) VALUES (?, 'ready', ?, ?, ?)")
		.run(DEVICE, ORDER, 1797000000000, 1797000000000);
	sqlite.prepare("INSERT INTO orders (id, status, created_at, device_id, delivered_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(ORDER, status, 1797000000000, DEVICE, deliveredAt, expiresAt);
	sqlite.prepare("INSERT INTO device_assignments (device_id, order_id, assigned_at) VALUES (?, ?, ?)")
		.run(DEVICE, ORDER, 1797000000000);
	return {
		sqlite,
		prepare(sql) {
			const stmt = {
				sql,
				params: [],
				bind(...params) { stmt.params = params; return stmt; },
				async run() {
					const info = sqlite.prepare(sql).run(...stmt.params);
					return { success: true, meta: { changes: Number(info.changes) } };
				},
				async first() { return sqlite.prepare(sql).get(...stmt.params) ?? null; },
				async all() { return { results: sqlite.prepare(sql).all(...stmt.params) }; },
			};
			return stmt;
		},
		async batch(statements) {
			sqlite.exec("BEGIN");
			try {
				const out = [];
				for (const statement of statements) out.push(await statement.run());
				sqlite.exec("COMMIT");
				return out;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

function makeKv(entries = {}) {
	const data = new Map(Object.entries(entries));
	return {
		data,
		async get(key) { return data.has(key) ? data.get(key) : null; },
		async put(key, value) { data.set(key, value); },
		async delete(key) { data.delete(key); },
		async list({ prefix = "", cursor, limit = 100 } = {}) {
			const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
			const start = cursor ? Number(cursor) : 0;
			const end = Math.min(start + limit, keys.length);
			return { keys: keys.slice(start, end).map((name) => ({ name })), list_complete: end === keys.length, cursor: String(end) };
		},
	};
}

// 设备记录刻意带齐监控/交付历史字段：轮换只能「读改写」，不能整条重建。
function deviceRec(extra = {}) {
	return {
		tokenHash: sha256(TOKEN),
		orderId: ORDER,
		claimedAt: 1797000000000,
		lastSeenAt: 1797000000000,
		agentVersion: "5",
		metrics: { cpu: 3, mem: 20 },
		assignments: [{ orderId: ORDER, at: 1797000000000 }],
		...extra,
	};
}

function orderRec(extra = {}) {
	return {
		id: ORDER, name: "客户", contact: "微信", email: EMAIL, status: "paid",
		amount: 1460, months: 1, deviceId: DEVICE, deviceTokenHash: sha256(TOKEN),
		deliveredAt: 1797000000000, expiresAt: 1797025920000,
		deliveryState: "done", deliveryId: "d1",
		uuCode: "assist-1", uuPass: "888888", uuAssistId: "assist-1",
		...extra,
	};
}

function rotateRequest(token, payload) {
	return new Request("https://x.test/rent/api/device/rotate", {
		method: "POST",
		headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
		body: JSON.stringify(payload),
	});
}

function reportRequest(token, payload) {
	return new Request("https://x.test/rent/api/device/report", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer " + token },
		body: JSON.stringify(payload),
	});
}


function post(path, body) {
 return new Request("https://x.test/api/admin/rent/" + path, { method:"POST", headers:{cookie:"sid=test",origin:"https://x.test","content-type":"application/json"}, body:JSON.stringify(body) });
}
function adminKv(order, role = "admin") { return makeKv({"s:test":JSON.stringify({user:"test",exp:Date.now()+60000}), "u:test":JSON.stringify({name:"test",role}), ["ord:"+ORDER]:JSON.stringify(order) }); }
test("terminal orders cannot be reactivated by paid or bind", async () => {
 for (const terminal of [{status:"refunded"},{status:"cancelled"},{status:"paid",finishedAt:12},{status:"paid",releasedAt:22},{status:"paid",holdReleasedAt:10,holdReleaseClearedAt:11,releasedAt:22}]) {
  const kv=adminKv(orderRec(terminal)); const before=kv.data.get("ord:"+ORDER);
  for (const [path,body] of [["paid",{id:ORDER,status:"paid"}],["bind",{id:ORDER,deviceId:DEVICE,deliveredAt:"2020-01-01T00:00:00Z"}]]) {
   const r=await handleRentAdmin(post(path,body),{STATS:kv}); assert.equal(r.status,409,JSON.stringify(terminal)); assert.equal(kv.data.get("ord:"+ORDER),before);
  }
 }
});
test("hold-release payment save failure retries without leftover releasedAt", async () => {
 const kv=adminKv(orderRec({status:"reserved",deviceId:"",deviceTokenHash:"",holdReleasedAt:123,releasedAt:123})); const put=kv.put.bind(kv); let fail=true;
 kv.put=async(k,v)=>{if(k==="ord:"+ORDER && fail){fail=false;throw Error("injected");}return put(k,v)};
 let r=await handleRentAdmin(post("paid",{id:ORDER,status:"paid"}),{STATS:kv}); assert.notEqual(r.status,200);
 assert.equal(JSON.parse(kv.data.get("ord:"+ORDER)).releasedAt,123);
 r=await handleRentAdmin(post("paid",{id:ORDER,status:"paid"}),{STATS:kv}); assert.equal(r.status,200); const o=JSON.parse(kv.data.get("ord:"+ORDER)); assert.equal(o.releasedAt,0);assert.equal(o.status,"paid");
});
test("old rotation is not sent to the new owner or confirmed", async () => {
 const kv=makeKv({["dev:"+DEVICE]:JSON.stringify(deviceRec({orderId:NEXT_ORDER,uuRotatePending:{orderId:ORDER,reason:"expired",at:123}}))});
 const env={KV:kv}; const res=await handleRentApi(reportRequest(TOKEN,{deviceId:DEVICE}),env); assert.equal((await res.json()).rotate,undefined);
 const ack=await handleRentApi(rotateRequest(TOKEN,{deviceId:DEVICE,rotated:true}),env);assert.equal(ack.status,409);assert.equal(JSON.parse(kv.data.get("dev:"+DEVICE)).uuRotatePending.orderId,ORDER);
});
test("anonymize requires admin and deposit refund requires confirmation and note", async () => {
 const kv=adminKv(orderRec(),"rent_admin"); const env={STATS:kv};
 assert.equal((await handleRentAdmin(post("anonymize",{id:ORDER,confirmOrderId:ORDER}),env)).status,403);
 for (const body of [{id:ORDER,reference:"ok"},{id:ORDER,confirmOrderId:ORDER,reference:"  "}]) assert.equal((await handleRentAdmin(post("deposit-refund",body),env)).status,409);
});
