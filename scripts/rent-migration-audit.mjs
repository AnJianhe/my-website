#!/usr/bin/env node
// Offline only. Input: {"kv": [{"key":"dev:<id>","value":{...}}, ...],
// "d1": {"devices": [...], "orders": [...]}}. Values must already be redacted.
// Identifiers are used only for matching and never included in the report.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const present = (x) => typeof x === "string" && x.trim() !== "";
const object = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

export function audit(snapshot) {
	if (!object(snapshot) || !Array.isArray(snapshot.kv) || !object(snapshot.d1) ||
		!Array.isArray(snapshot.d1.devices) || !Array.isArray(snapshot.d1.orders)) {
		throw new Error("invalid snapshot");
	}
	const findings = [];
	const add = (code, source, row, field) => findings.push({ code, source, row, ...(field ? { field } : {}) });
	const maps = { kvDevices: new Map(), kvInventory: new Map(), kvOrders: new Map(), d1Devices: new Map(), d1Orders: new Map() };
	const put = (map, id, entry, source, row) => {
		if (!present(id)) { add("missing_field", source, row, "id"); return; }
		if (map.has(id)) { add("duplicate_id", source, row); return; }
		map.set(id, entry);
	};
	for (const [i, rec] of snapshot.kv.entries()) {
		if (!object(rec) || !present(rec.key)) { add("invalid_record", "kv", i); continue; }
		if (rec.key === "dev:index" || !["dev:", "rent:inventory:", "ord:"].some((prefix) => rec.key.startsWith(prefix))) continue;
		let value = rec.value;
		if (typeof value === "string") { try { value = JSON.parse(value); } catch { add("invalid_record", "kv", i); continue; } }
		if (!object(value)) { if (rec.key !== "dev:index") add("invalid_record", "kv", i); continue; }
		let map, prefix;
		if (rec.key.startsWith("dev:") && rec.key !== "dev:index") { map = maps.kvDevices; prefix = "dev:"; }
		else if (rec.key.startsWith("rent:inventory:")) { map = maps.kvInventory; prefix = "rent:inventory:"; }
		else if (rec.key.startsWith("ord:")) { map = maps.kvOrders; prefix = "ord:"; }
		else continue;
		put(map, rec.key.slice(prefix.length), { value, row: i }, "kv", i);
	}
	for (const [name, map] of [["devices", maps.d1Devices], ["orders", maps.d1Orders]]) {
		for (const [i, value] of snapshot.d1[name].entries()) {
			if (!object(value)) { add("invalid_record", `d1.${name}`, i); continue; }
			put(map, value.id, { value, row: i }, `d1.${name}`, i);
		}
	}
	const required = (entry, source, fields) => {
		for (const field of fields) if (!(field in entry.value) || entry.value[field] === null || entry.value[field] === undefined || (field !== "order_id" && field !== "orderId" && field !== "device_id" && field !== "deviceId" && !present(entry.value[field]))) add("missing_field", source, entry.row, field);
	};
	for (const [id, e] of maps.kvDevices) {
		required(e, "kv", ["orderId"]);
		if (!maps.d1Devices.has(id)) add("orphan_kv_device", "kv", e.row);
		if (!maps.kvInventory.has(id)) add("missing_inventory", "kv", e.row);
		const orderId = e.value.orderId;
		if (present(orderId) && !maps.kvOrders.has(orderId)) add("orphan_device_order", "kv", e.row);
	}
	for (const [id, e] of maps.kvInventory) {
		required(e, "kv", ["deploymentStatus"]);
		if (!maps.kvDevices.has(id)) add("orphan_inventory", "kv", e.row);
		const d = maps.d1Devices.get(id);
		if (d && present(e.value.deploymentStatus) && present(d.value.deployment_status) && e.value.deploymentStatus !== d.value.deployment_status) add("deployment_conflict", "kv", e.row);
		if (present(e.value.deploymentStatus) && !["ready", "pending_deployment"].includes(e.value.deploymentStatus)) add("invalid_deployment_status", "kv", e.row);
	}
	for (const [id, e] of maps.d1Devices) {
		required(e, "d1.devices", ["deployment_status", "order_id"]);
		if (!maps.kvDevices.has(id) && !maps.kvInventory.has(id)) add("orphan_d1_device", "d1.devices", e.row);
		const kv = maps.kvDevices.get(id);
		if (kv && typeof kv.value.orderId === "string" && typeof e.value.order_id === "string" && kv.value.orderId !== e.value.order_id) add("occupancy_conflict", "d1.devices", e.row);
		if (present(e.value.order_id) && !maps.d1Orders.has(e.value.order_id)) add("orphan_device_order", "d1.devices", e.row);
		if (present(e.value.deployment_status) && !["ready", "pending_deployment"].includes(e.value.deployment_status)) add("invalid_deployment_status", "d1.devices", e.row);
	}
	for (const [id, e] of maps.kvOrders) if (!maps.d1Orders.has(id)) add("orphan_kv_order", "kv", e.row);
	for (const [id, e] of maps.d1Orders) if (!maps.kvOrders.has(id)) add("orphan_d1_order", "d1.orders", e.row);
	for (const [source, orders, devices, deviceField, orderField] of [["kv", maps.kvOrders, maps.kvDevices, "deviceId", "orderId"], ["d1.orders", maps.d1Orders, maps.d1Devices, "device_id", "order_id"]]) {
		const claimed = new Map();
		for (const [id, e] of orders) {
			required(e, source, ["status", deviceField]);
			const deviceId = e.value[deviceField];
			// Released orders retain historical device references and do not claim occupancy.
			const released = source === "kv" ? e.value.releasedAt : e.value.released_at;
			if (!present(deviceId) || Number(released) > 0 || ["cancelled", "refunded"].includes(e.value.status)) continue;
			if (claimed.has(deviceId)) add("multiple_orders_for_device", source, e.row); else claimed.set(deviceId, id);
			const device = devices.get(deviceId);
			if (!device) add("orphan_order_device", source, e.row);
			else if (typeof device.value[orderField] === "string" && device.value[orderField] !== id) add("order_device_conflict", source, e.row);
		}
	}
	return { version: 1, dryRun: true, counts: { kv: snapshot.kv.length, d1Devices: snapshot.d1.devices.length, d1Orders: snapshot.d1.orders.length, findings: findings.length }, findings };
}

function main() {
	try {
		const args = process.argv.slice(2);
		if (args.length !== 1 || /^(?:[a-z][a-z\d+.-]*:\/\/|\\\\|\/\/)/i.test(args[0])) throw new Error("invalid input");
		const snapshot = JSON.parse(readFileSync(args[0], "utf8"));
		process.stdout.write(`${JSON.stringify(audit(snapshot), null, 2)}\n`);
	} catch {
		// Never echo paths, parser errors, input values, or operating-system messages.
		process.stderr.write("Audit failed: expected one local redacted JSON snapshot with kv, d1.devices and d1.orders.\n");
		process.exitCode = 2;
	}
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
