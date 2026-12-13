import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { audit } from "./rent-migration-audit.mjs";

const clean = () => ({
	kv: [
		{ key: "dev:d1", value: { orderId: "o1", tokenHash: "secret-token" } },
		{ key: "rent:inventory:d1", value: { deploymentStatus: "ready" } },
		{ key: "ord:o1", value: { status: "paid", deviceId: "d1", email: "private@example.test" } },
		{ key: "dev:index", value: {} },
	],
	d1: { devices: [{ id: "d1", order_id: "o1", deployment_status: "ready" }], orders: [{ id: "o1", status: "paid", device_id: "d1" }] },
});
const codes = (result) => result.findings.map((x) => x.code);

test("matching sources have no findings and do not expose values", () => {
	const s = clean();
	const result = audit(s);
	assert.deepEqual(result.findings, []);
	assert.equal(result.dryRun, true);
	assert.doesNotMatch(JSON.stringify(result), /private@example|secret-token|"o1"|"d1"/);
});

test("detects deployment and occupancy disagreements and missing required fields", () => {
	const s = clean();
	s.d1.devices[0].deployment_status = "pending_deployment";
	s.d1.devices[0].order_id = "";
	delete s.kv[2].value.status;
	const c = codes(audit(s));
	for (const code of ["deployment_conflict", "occupancy_conflict", "order_device_conflict", "missing_field"]) assert.ok(c.includes(code), code);
});

test("detects orphans, duplicate IDs and multiple current claims", () => {
	const s = clean();
	s.kv.push({ key: "dev:orphan", value: { orderId: "absent" } }, { key: "rent:inventory:absent", value: { deploymentStatus: "ready" } }, { key: "ord:o2", value: { status: "paid", deviceId: "d1" } });
	s.d1.devices.push({ id: "d1", order_id: "", deployment_status: "ready" }, { id: "d2", order_id: "missing", deployment_status: "ready" });
	const c = codes(audit(s));
	for (const code of ["orphan_kv_device", "missing_inventory", "orphan_device_order", "orphan_inventory", "duplicate_id", "orphan_d1_device", "multiple_orders_for_device"]) assert.ok(c.includes(code), code);
});

test("historical released orders do not claim devices", () => {
	const s = clean();
	s.kv.push({ key: "ord:old", value: { status: "paid", deviceId: "d1", releasedAt: 1 } });
	s.d1.orders.push({ id: "old", status: "paid", device_id: "d1", released_at: 1 });
	assert.deepEqual(audit(s).findings, []);
});

test("accepts JSON-encoded KV values and reports unpaired orders", () => {
	const s = clean();
	s.kv[0].value = JSON.stringify(s.kv[0].value);
	s.kv.push({ key: "ord:only-kv", value: JSON.stringify({ status: "pending", deviceId: "" }) });
	s.d1.orders.push({ id: "only-d1", status: "pending", device_id: "" });
	const c = codes(audit(s));
	assert.ok(c.includes("orphan_kv_order"));
	assert.ok(c.includes("orphan_d1_order"));
	assert.ok(!c.includes("invalid_record"));
});

test("malformed schema fails closed", () => {
	assert.throws(() => audit({ kv: [], d1: {} }), /invalid snapshot/);
	assert.ok(codes(audit({ kv: [null], d1: { devices: [], orders: [null] } })).includes("invalid_record"));
});

test("CLI reads local snapshot, never echoes sensitive input or error paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "rent-audit-test-"));
	try {
		const file = join(dir, "snapshot.json");
		writeFileSync(file, JSON.stringify(clean()));
		const script = fileURLToPath(new URL("./rent-migration-audit.mjs", import.meta.url));
		const ok = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
		assert.equal(ok.status, 0);
		assert.equal(JSON.parse(ok.stdout).counts.findings, 0);
		assert.doesNotMatch(ok.stdout + ok.stderr, /private@example|secret-token/);
		const fail = spawnSync(process.execPath, [script, "https://private.example/secret"], { encoding: "utf8" });
		assert.equal(fail.status, 2);
		assert.doesNotMatch(fail.stderr, /private|secret/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
