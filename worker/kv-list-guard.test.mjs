import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// This is deliberately a naming-based guard, not type inference: the project's KV
// bindings are named kv, KV, or STATS. Arbitrary aliases and dynamic properties
// cannot reliably be identified without data-flow analysis; do not use them for KV.
// Tokenizing first avoids treating comments, string literals and template text as code.
function tokens(source) {
	const out = [];
	let i = 0;
	function code(inInterpolation = false) {
		let braces = 0;
		while (i < source.length) {
			const c = source[i];
			if (/\s/.test(c)) { i++; continue; }
			if (source.startsWith("//", i)) { i = source.indexOf("\n", i); if (i < 0) i = source.length; continue; }
			if (source.startsWith("/*", i)) { const end = source.indexOf("*/", i + 2); i = end < 0 ? source.length : end + 2; continue; }
			if (c === "'" || c === '"') {
				const start = ++i;
				while (i < source.length && source[i] !== c) { if (source[i] === "\\") i++; i++; }
				out.push({ value: source.slice(start, i), string: true, pos: start - 1 });
				i++; continue;
			}
			if (c === "`") {
				i++;
				while (i < source.length && source[i] !== "`") {
					if (source[i] === "\\") { i += 2; continue; }
					if (source.startsWith("${", i)) { i += 2; code(true); } else i++;
				}
				i++; continue;
			}
			if (inInterpolation && c === "}" && braces === 0) { i++; return; }
			if (c === "{") braces++;
			if (c === "}") braces--;
			const pos = i;
			const word = source.slice(i).match(/^[A-Za-z_$][\w$]*/);
			if (word) { i += word[0].length; out.push({ value: word[0], pos }); }
			else { i++; out.push({ value: c, pos }); }
		}
	}
	code();
	return out;
}

function bareKvLists(source) {
	const t = tokens(source);
	const hits = [];
	for (let i = 0; i < t.length; i++) {
		if (t[i].string || !["kv", "KV", "STATS"].includes(t[i].value)) continue;
		let j = i + 1;
		if (t[j]?.value === "?") j++;
		if (t[j]?.value === "." && t[j + 1]?.value === "list" && !t[j + 1].string) j += 2;
		else {
			if (t[j]?.value === ".") j++;
			if (t[j]?.value !== "[" || !t[j + 1]?.string || t[j + 1].value !== "list" || t[j + 2]?.value !== "]") continue;
			j += 3;
		}
		if (t[j]?.value === "?" && t[j + 1]?.value === ".") j += 2;
		if (t[j]?.value === "(") hits.push(source.slice(0, t[i].pos).split("\n").length);
	}
	return hits;
}

async function productionFiles(dir) {
	const result = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (entry.name !== "test" && entry.name !== "tests") result.push(...await productionFiles(join(dir, entry.name)));
		} else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name) && !/\.test\.(?:js|mjs|cjs)$/.test(entry.name) && entry.name !== "_selftest.mjs") {
			result.push(join(dir, entry.name));
		}
	}
	return result;
}

const worker = dirname(fileURLToPath(import.meta.url));
test("worker production code uses listKv instead of raw KV list", async () => {
	const violations = [];
	for (const file of await productionFiles(worker)) {
		const name = relative(worker, file).replaceAll("\\", "/");
		if (name === "kv-list.js") continue;
		for (const line of bareKvLists(await readFile(file, "utf8"))) violations.push(`${name}:${line}`);
	}
	assert.deepEqual(violations, [], `Use listKv from worker/kv-list.js: ${violations.join(", ")}`);
});

test("guard detects common KV receiver and call forms", () => {
	for (const source of ["kv.list({})", "env.STATS.list({})", "this.kv.list({})", "env.KV?.list({})", "kv['list']({})", 'kv["list"]?.({})', "kv /* comment */ .\n list({})", "`value ${kv.list({})}`"]) {
		assert.equal(bareKvLists(source).length, 1, source);
	}
});

test("guard ignores unrelated lists, comments, strings and template text", () => {
	for (const source of ["items.list()", "listKv(kv, source, {})", "// kv.list()\nitems.list()", "/* env.STATS.list() */", '"kv.list()"', "`kv.list()`", "kv.get('list')"]) {
		assert.deepEqual(bareKvLists(source), [], source);
	}
});
