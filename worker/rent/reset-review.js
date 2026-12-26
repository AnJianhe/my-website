// Advisory review only: never executes commands, modifies the deletion plan or gates delivery.
// Only coarse path categories and counts leave the service; no file contents, paths or device identifiers.
const TTL = 30 * 86400;
function categorize(item) {
  const s = String(item).toLowerCase();
  if (s.startsWith("blocked:")) return "blocked";
  if (s.startsWith("shared:")) return "preserved_shared";
  if (/keychains/.test(s)) return "keychain";
  if (/rustdesk|uuremote|uuyc|uu远程/.test(s)) return "remote_software";
  if (/safari|chrome|firefox|webkit|cookies|browser|chromium|edge/.test(s)) return "browser_data";
  if (/documents|downloads|desktop|movies|music|pictures/.test(s)) return "user_files";
  if (/\.ssh|\.aws|\.config|credentials|auth/.test(s)) return "credentials_or_config";
  return "other";
}
export function summarizeReset(payload) {
  const counts = {}, classifiedItems = [];
  for (const item of Array.isArray(payload.items) ? payload.items.slice(0, 64) : []) {
    if (typeof item !== "string") continue;
    const key = categorize(item); counts[key] = (counts[key] || 0) + 1;
    const components = item.replace(/^(blocked|shared):\s*/i, "").split(/[\\/]+/).filter(Boolean);
    const leaf = (components.at(-1) || "").toLowerCase();
    const safeLeaf = /^(keychains|cookies|webkit|safari|chromium|firefox|google|microsoft edge|bravesoftware|arc|opera|vivaldi|\.ssh|\.aws|\.config|auth\.json|\.credentials\.json|\.credentials\.yaml|sessions|archived_sessions|history\.jsonl|session_index\.jsonl)$/.test(leaf) ? leaf : "redacted";
    classifiedItems.push({ category: key, target: safeLeaf });
  }
  return { phase: payload.phase === "pre_reset" ? "pre_reset" : "post_reset", passed: payload.phase === "pre_reset" ? null : payload.passed === true, categories: counts, classifiedItems,
    truncated: Array.isArray(payload.items) && payload.items.some(x => typeof x === "string" && /其余.*项省略/.test(x)),
    knownLimitations: payload.scriptVersion === "reset-2026-12-24-preserveremote"
      ? ["keychain_preserved", "browser_sessions_preserved", "remote_software_preserved", "unreported_paths_unknown"]
      : ["legacy_or_unknown_reset_policy", "unreported_paths_unknown"] };
}
function validResult(x) {
  return x && !Array.isArray(x) && typeof x === "object" &&
    ["low", "medium", "high", "unknown"].includes(x.risk) &&
    Array.isArray(x.findings) && x.findings.length <= 8 &&
    x.findings.every(v => typeof v === "string" && v.length > 0 && v.length <= 300) &&
    Array.isArray(x.suggestedChecks) && x.suggestedChecks.length <= 8 &&
    x.suggestedChecks.every(v => typeof v === "string" && v.length > 0 && v.length <= 300);
}
export async function reviewReset(kv, apiKey, deviceId, deliveryId, payload, fetcher = fetch) {
  const summary = summarizeReset(payload);
  const audit = { at: Date.now(), deliveryId, summary, status: "unavailable" };
  if (typeof apiKey === "string" && apiKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetcher("https://api.deepseek.com/chat/completions", {
        method: "POST", signal: controller.signal,
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek-chat", temperature: 0, max_tokens: 700,
          response_format: { type: "json_object" }, messages: [
            { role: "system", content: "你是只读的 macOS 交付清理审查员。输入仅是脱敏类别计数和已知系统目标，不含完整计划或文件内容。审查可能误删和可能遗漏的类别；未知信息明确说明，不能断言有漏删或已彻底清洁。若限制中包含 keychain_preserved，指出其隔离风险。不要执行命令、不要要求删除。只输出 JSON：risk 为 low/medium/high/unknown；findings 和 suggestedChecks 为字符串数组，每项不超过300字，最多8项。" },
            { role: "user", content: JSON.stringify(summary) } ] })
      });
      if (!response.ok) { audit.status = "provider_error"; audit.providerStatus = response.status; }
      else {
        const data = await response.json();
        const text = data?.choices?.[0]?.message?.content;
        if (typeof text !== "string" || text.length > 12000) audit.status = "invalid_json";
        else {
          let result; try { result = JSON.parse(text); } catch { /* invalid JSON */ }
          if (validResult(result) && !JSON.stringify(result).includes(apiKey)) {
            audit.status = "ok";
            audit.review = { risk: result.risk, findings: result.findings, suggestedChecks: result.suggestedChecks };
          } else audit.status = "invalid_json";
        }
      }
    } catch { audit.status = "request_failed"; }
    finally { clearTimeout(timer); }
  }
  const id = crypto.randomUUID();
  await kv.put(`resetreview:${deviceId}:${audit.at}:${id}`, JSON.stringify(audit), { expirationTtl: TTL });
  return { status: audit.status };
}
