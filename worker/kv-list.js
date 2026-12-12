// Only pass fixed, code-defined source labels. Never log the KV options or response.
export async function listKv(kv, source, options) {
	const start = performance.now();
	let outcome = "error";
	try {
		const page = await kv.list(options);
		outcome = "ok";
		return page;
	} finally {
		console.log({
			event: "kv_list",
			source,
			outcome,
			durationMs: Math.round(performance.now() - start),
		});
	}
}
