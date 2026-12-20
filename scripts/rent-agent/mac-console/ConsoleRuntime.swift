import Foundation
import Darwin

// Runtime bridge between the native console and the local, user-owned helpers.
// - Helpers are invoked as child processes with argv only; secrets go through stdin
//   (credentials wizard) or stay in memory, never through arguments, logs or audit.
// - Every helper's stdout is expected to end with one JSON object; only the last
//   JSON line is parsed. Raw output is never displayed or written to a log.
// - Missing helpers / missing bundle / missing python / missing root-owned cleanup
//   stores fail closed with a stable code; the UI shows a readable message.

struct HelperRun: Sendable {
    let exitCode: Int32
    let timedOut: Bool
    let stdout: Data
    let launched: Bool
}

struct ManagedTool: Identifiable, Sendable, Equatable {
    let id: String
    let label: String
    let summary: String
    let installed: Bool
    let cliVersion: String?
}

struct ReinstallRun: Sendable {
    let launchError: Bool
    let exitCode: Int32
    let timedOut: Bool
    let parsed: Bool
    let ok: Bool
    let status: String
    let message: String
    let installedCount: Int
    let dependencyCode: String
}

struct CredentialsRun: Sendable {
    let launchError: Bool
    let exitCode: Int32
    let timedOut: Bool
    let parsed: Bool
    let ok: Bool
    let configured: Bool
    let verified: Bool
    let tokenAccepted: Bool
    let stage: String
    let reason: String
    let deviceId: String
    let envFile: String
    let dependencyCode: String
}

struct FactoryRun: Sendable {
    let launchError: Bool
    let exitCode: Int32
    let timedOut: Bool
    let parsed: Bool
    let ok: Bool
    let passed: Bool
    let awaitingConfiguration: Bool
    let planId: String
    let canApply: Bool
    let runId: String
    let stateDir: String
    let credentialStatusFile: String
    let stages: [String: String]
    let stageDetails: [String: String]
    let blockers: [String]
    let reason: String
    let dependencyCode: String
}

// Non-secret state kept only so a reset interrupted by lock/session expiry can
// continue collecting new credentials after the admin re-authenticates.
struct FactoryPendingRun: Codable, Sendable, Equatable {
    let runId: String
    let stateDir: String
    let credentialStatusFile: String
    let actionId: String
    let stages: [String: String]
}

struct HelperContext: Sendable {
    let home: URL
    let agentDir: URL
    let stateDir: URL
    let python: String?
    let bundleDir: URL?
    let assistantDir: URL?
    let assistantProblem: String?
    let factoryReset: URL?
    let factoryReinstall: URL?
    let factoryCredentials: URL?
}

struct FactoryStageItem: Identifiable, Sendable {
    let id: String
    let label: String
}

enum ConsoleRuntime {
    static let trustedRoot = "/Library/Application Support/RentAgent"
    static let trustedStateDir = "/Library/Application Support/RentAgent/factory-state"
    static let toolIds = ["dsh", "codex", "claude", "antigravity"]
    static let bundleMarkers = ["install-ai-tools.sh", "payload/manifest.env", "payload/SHA256SUMS"]
    static let factoryLayoutPath = "/Library/Application Support/RentAgent/extensions/layout.json"
    static let factoryBaselinePath = "/Library/Application Support/RentAgent/factory-baseline"
    static let factoryPhrase = "从零开始"
    static let stageItems: [FactoryStageItem] = [
        FactoryStageItem(id: "detection", label: "检测"),
        FactoryStageItem(id: "wipe", label: "清理用户数据"),
        FactoryStageItem(id: "uninstall", label: "卸载旧受管工具"),
        FactoryStageItem(id: "reinstall", label: "重装工具 / 重建基线"),
        FactoryStageItem(id: "verify", label: "验证安装与基线"),
        FactoryStageItem(id: "configure", label: "重新输入凭据并配置"),
        FactoryStageItem(id: "report", label: "上报与收尾"),
    ]

    private struct ToolSpec {
        let id: String
        let label: String
        let cliName: String?
        let apps: [String]
    }

    private static let toolSpecs: [ToolSpec] = [
        ToolSpec(id: "dsh", label: "DSH（DeepSeek Harness）", cliName: "dsh", apps: ["DeepSeek Harness.app"]),
        ToolSpec(id: "codex", label: "Codex（CLI + ChatGPT）", cliName: "codex", apps: ["ChatGPT.app", "Codex.app"]),
        ToolSpec(id: "claude", label: "Claude（CLI + Claude.app）", cliName: "claude", apps: ["Claude.app"]),
        ToolSpec(id: "antigravity", label: "Antigravity（IDE + 桌面端）", cliName: nil, apps: ["Antigravity IDE.app", "Antigravity.app"]),
    ]

    // MARK: Paths & environment

    /// General Python lookup for the non-privileged tools/credentials helpers.
    static func pythonPath() -> String? {
        var candidates: [String] = []
        if let configured = ProcessInfo.processInfo.environment["RENT_PYTHON"], !configured.isEmpty {
            candidates.append(configured)
        }
        candidates.append(contentsOf: ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"])
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    static func isRootOwnedNotWritable(_ url: URL) -> Bool {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path) else { return false }
        let owner = (attrs[.ownerAccountID] as? NSNumber)?.intValue ?? -1
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue ?? 0
        return owner == 0 && (perms & 0o022) == 0
    }

    /// Python for the from-zero executor: root-owned, not group/other writable and
    /// outside the tenant HOME. `/usr/bin/python3` is preferred.
    static func trustedPythonPath() -> String? {
        let homePath = FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL.path
        let candidates = [
            "/usr/bin/python3",
            trustedRoot + "/python/bin/python3",
            trustedRoot + "/assistant/python/bin/python3",
            "/usr/local/bin/python3",
            "/opt/homebrew/bin/python3",
        ]
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            let resolved = URL(fileURLWithPath: path).resolvingSymlinksInPath()
            if resolved.path == homePath || resolved.path.hasPrefix(homePath + "/") { continue }
            if isRootOwnedNotWritable(resolved) { return path }
        }
        return nil
    }

    /// From-zero helpers must live outside the tenant HOME in a root-owned,
    /// tenant-not-writable directory. Returns (dir, nil) or (nil, reason code).
    static func resolveTrustedAssistantDir() -> (URL?, String?) {
        let homeURL = FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL
        let homePath = homeURL.path
        var candidates: [String] = []
        if let env = ProcessInfo.processInfo.environment["RENT_FACTORY_ASSISTANT_DIR"], !env.isEmpty {
            candidates.append(env)
        }
        candidates.append(contentsOf: [
            trustedRoot + "/assistant",
            trustedRoot + "/bin",
            trustedRoot + "/scripts",
            trustedRoot + "/factory",
            trustedRoot,
            "/usr/local/lib/rent-agent-assistant",
            "/usr/local/lib/rent-agent-factory",
        ])
        if let resources = Bundle.main.resourceURL?.path {
            candidates.append(resources + "/assistant")
            candidates.append(resources)
        }
        var sawUntrusted = false
        for raw in candidates {
            let expanded = (raw as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
            let path = url.path
            if path == homePath || path.hasPrefix(homePath + "/") {
                sawUntrusted = true
                continue
            }
            let script = url.appendingPathComponent("factory-reset.py")
            guard FileManager.default.isReadableFile(atPath: script.path) else { continue }
            if isRootOwnedNotWritable(url) && isRootOwnedNotWritable(script) {
                return (url, nil)
            }
            sawUntrusted = true
        }
        if FileManager.default.isReadableFile(atPath: homePath + "/.rent-agent/factory-reset.py") {
            return (nil, "helper_untrusted")
        }
        return (nil, sawUntrusted ? "helper_untrusted" : "helper_missing")
    }

    /// Reinstall and credential helpers do not need root themselves; use the
    /// trusted assistant dir if present, otherwise the existing ~/.rent-agent copy.
    static func resolveNonPrivilegedHelper(_ name: String, assistantDir: URL?) -> URL? {
        if let dir = assistantDir {
            let trusted = dir.appendingPathComponent(name)
            if FileManager.default.isReadableFile(atPath: trusted.path) { return trusted }
        }
        let fallback = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".rent-agent/" + name)
        if FileManager.default.isReadableFile(atPath: fallback.path) { return fallback }
        return nil
    }

    static func isTrustedDir(_ url: URL) -> Bool {
        let homePath = FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL.path
        let resolved = url.resolvingSymlinksInPath().standardizedFileURL
        if resolved.path == homePath || resolved.path.hasPrefix(homePath + "/") { return false }
        return isRootOwnedNotWritable(resolved)
    }

    /// Audit-hardened factory-reinstall.py only accepts a root-owned bundle outside
    /// the tenant HOME with trusted marker files; user Downloads copies are rejected.
    static func resolveTrustedBundleDir(preferred: String) -> URL? {
        var candidates: [String] = []
        let trimmed = preferred.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { candidates.append(trimmed) }
        if let env = ProcessInfo.processInfo.environment["RENT_AGENT_BUNDLE_DIR"], !env.isEmpty { candidates.append(env) }
        candidates.append(contentsOf: [
            trustedRoot + "/offline-bundle",
            trustedRoot + "/bundle",
            "/usr/local/lib/rent-agent-offline-bundle",
        ])
        for raw in candidates where !raw.isEmpty {
            let expanded = (raw as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
            guard hasBundleMarkers(url), isTrustedDir(url) else { continue }
            if isRootOwnedNotWritable(url.appendingPathComponent("install-ai-tools.sh")),
               isRootOwnedNotWritable(url.appendingPathComponent("payload/manifest.env")),
               isRootOwnedNotWritable(url.appendingPathComponent("payload/SHA256SUMS")) {
                return url
            }
        }
        return nil
    }

    /// Root-owned admin helper required by the audited factory-reinstall.py.
    /// `RENT_ADMIN_HELPER` / optional `RENT_ADMIN_HELPER_SHA256` can pin an installed helper.
    static func resolveAdminHelper() -> (path: String, sha256: String?)? {
        let fileManager = FileManager.default
        let homePath = fileManager.homeDirectoryForCurrentUser.standardizedFileURL.path
        var candidates: [String] = []
        if let env = ProcessInfo.processInfo.environment["RENT_ADMIN_HELPER"], !env.isEmpty { candidates.append(env) }
        candidates.append(contentsOf: [
            trustedRoot + "/bin/rent-admin-helper",
            trustedRoot + "/bin/factory-admin-helper",
            trustedRoot + "/rent-admin-helper",
            "/usr/local/libexec/rent-agent-admin-helper",
        ])
        for raw in candidates {
            let expanded = (raw as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded).resolvingSymlinksInPath().standardizedFileURL
            if url.path == homePath || url.path.hasPrefix(homePath + "/") { continue }
            var isDirectory: ObjCBool = false
            guard fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue,
                  fileManager.isExecutableFile(atPath: url.path), isRootOwnedNotWritable(url) else { continue }
            var sha: String?
            if let expected = ProcessInfo.processInfo.environment["RENT_ADMIN_HELPER_SHA256"],
               expected.range(of: "^[A-Fa-f0-9]{64}$", options: .regularExpression) != nil {
                sha = expected.lowercased()
            }
            return (url.path, sha)
        }
        return nil
    }

    static func hasBundleMarkers(_ url: URL) -> Bool {
        let fileManager = FileManager.default
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory), isDirectory.boolValue else { return false }
        return bundleMarkers.allSatisfy { fileManager.fileExists(atPath: url.appendingPathComponent($0).path) }
    }

    /// Resolves a trusted offline bundle directory. Order: admin-saved value,
    /// `RENT_AGENT_BUNDLE_DIR`, `~/.rent-agent/bundle`, common staging folders, and
    /// one-level entries under ~/Downloads that carry the bundle markers.
    static func resolveBundleDir(preferred: String) -> URL? {
        let fileManager = FileManager.default
        let home = fileManager.homeDirectoryForCurrentUser
        var candidates: [String] = []
        let trimmed = preferred.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { candidates.append(trimmed) }
        if let configured = ProcessInfo.processInfo.environment["RENT_AGENT_BUNDLE_DIR"], !configured.isEmpty {
            candidates.append(configured)
        }
        candidates.append(trustedRoot + "/bundle")
        candidates.append(trustedRoot + "/offline-bundle")
        candidates.append(home.appendingPathComponent(".rent-agent/bundle").path)
        candidates.append(home.appendingPathComponent("Downloads/Mac一键部署-arm64-权限修复").path)
        candidates.append(home.appendingPathComponent("Desktop/Mac一键部署-arm64-权限修复").path)
        let downloads = home.appendingPathComponent("Downloads")
        if let entries = try? fileManager.contentsOfDirectory(at: downloads, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) {
            for entry in entries.prefix(80) {
                let values = try? entry.resourceValues(forKeys: [.isDirectoryKey])
                if values?.isDirectory == true { candidates.append(entry.path) }
            }
        }
        for raw in candidates where !raw.isEmpty {
            let expanded = (raw as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded, isDirectory: true)
            if hasBundleMarkers(url) { return url.standardizedFileURL }
        }
        return nil
    }

    static func makeContext(preferredBundle: String) -> HelperContext {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let agentDir = home.appendingPathComponent(".rent-agent")
        let trusted = resolveTrustedAssistantDir()
        return HelperContext(
            home: home,
            agentDir: agentDir,
            stateDir: URL(fileURLWithPath: trustedStateDir, isDirectory: true),
            python: pythonPath(),
            bundleDir: resolveBundleDir(preferred: preferredBundle),
            assistantDir: trusted.0,
            assistantProblem: trusted.1,
            factoryReset: trusted.0?.appendingPathComponent("factory-reset.py"),
            // 审计后的 factory-reinstall.py 只接受可信 root helper + root-owned bundle，不再走用户级 ~/.rent-agent 自提权。
            factoryReinstall: trusted.0?.appendingPathComponent("factory-reinstall.py"),
            factoryCredentials: resolveNonPrivilegedHelper("factory-credentials.py", assistantDir: trusted.0)
        )
    }

    // MARK: Process execution

    static func runHelper(
        executable: String,
        arguments: [String],
        cwd: URL,
        timeout: TimeInterval,
        input: Data? = nil,
        captureStderr: Bool = false
    ) -> HelperRun {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.currentDirectoryURL = cwd
        process.environment = ConsoleSupport.processEnvironment(home: FileManager.default.homeDirectoryForCurrentUser)
        let outPipe = Pipe()
        process.standardOutput = outPipe
        if captureStderr { process.standardError = outPipe } else { process.standardError = FileHandle.nullDevice }
        let inPipe = Pipe()
        process.standardInput = inPipe
        let exitSemaphore = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exitSemaphore.signal() }
        do {
            try process.run()
        } catch {
            return HelperRun(exitCode: 126, timedOut: false, stdout: Data(), launched: false)
        }
        let stdinHandle = inPipe.fileHandleForWriting
        if let input {
            DispatchQueue.global(qos: .utility).async {
                try? stdinHandle.write(contentsOf: input)
                try? stdinHandle.close()
            }
        } else {
            try? stdinHandle.close()
        }
        let box = DataBox()
        let readSemaphore = DispatchSemaphore(value: 0)
        let outHandle = outPipe.fileHandleForReading
        DispatchQueue.global(qos: .utility).async {
            box.data = outHandle.readDataToEndOfFile()
            readSemaphore.signal()
        }
        let exited = exitSemaphore.wait(timeout: .now() + timeout) == .success
        var timedOut = false
        if !exited {
            timedOut = true
            process.terminate()
            if exitSemaphore.wait(timeout: .now() + 5) == .timedOut {
                kill(process.processIdentifier, SIGKILL)
                _ = exitSemaphore.wait(timeout: .now() + 5)
            }
            try? stdinHandle.close()
        }
        _ = readSemaphore.wait(timeout: .now() + 20)
        let status: Int32 = process.isRunning ? -1 : process.terminationStatus
        return HelperRun(exitCode: status, timedOut: timedOut, stdout: box.data, launched: true)
    }

    // MARK: JSON helpers (helpers only; malformed output is treated as failure)

    static func parseLastJSONObject(_ data: Data) -> [String: Any]? {
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        for line in text.split(whereSeparator: \.isNewline).reversed() {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.hasPrefix("{"), trimmed.hasSuffix("}"), let lineData = trimmed.data(using: .utf8) else { continue }
            if let raw = try? JSONSerialization.jsonObject(with: lineData), let object = raw as? [String: Any] {
                return object
            }
        }
        return nil
    }

    static func stringValue(_ value: Any?) -> String {
        if let text = value as? String { return text }
        if let number = value as? NSNumber { return number.stringValue }
        return ""
    }

    static func boolValue(_ value: Any?) -> Bool {
        if let flag = value as? Bool { return flag }
        if let number = value as? NSNumber { return number.boolValue }
        return false
    }

    static func intValue(_ value: Any?) -> Int {
        if let number = value as? NSNumber { return number.intValue }
        if let text = value as? String, let parsed = Int(text) { return parsed }
        return 0
    }

    static func messages(_ value: Any?) -> [String] {
        guard let list = value as? [Any] else { return [] }
        var out: [String] = []
        for item in list {
            if let text = item as? String {
                if !text.isEmpty { out.append(text) }
            } else if let dict = item as? [String: Any] {
                let code = stringValue(dict["code"])
                let message = stringValue(dict["message"])
                if !code.isEmpty && !message.isEmpty { out.append("\(code): \(message)") }
                else if !message.isEmpty { out.append(message) }
                else if !code.isEmpty { out.append(code) }
                else {
                    let reason = stringValue(dict["reason"])
                    if !reason.isEmpty { out.append(reason) }
                }
            }
        }
        return out
    }

    static func stageMap(_ value: Any?) -> [String: String] {
        var out: [String: String] = [:]
        if let dict = value as? [String: Any] {
            for (key, item) in dict {
                if let status = item as? String { out[key] = status }
                else if let detail = item as? [String: Any] { out[key] = stringValue(detail["status"]) }
            }
        } else if let list = value as? [[String: Any]] {
            for detail in list {
                var key = stringValue(detail["id"])
                if key.isEmpty { key = stringValue(detail["name"]) }
                if !key.isEmpty { out[key] = stringValue(detail["status"]) }
            }
        }
        return out
    }

    private static func extractVersion(_ text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: "\\d+(?:\\.\\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?") else { return nil }
        let ns = text as NSString
        guard let match = regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return ns.substring(with: match.range)
    }

    // MARK: Read-only local tool inventory (never modifies anything)

    static func probeTools() -> [ManagedTool] {
        let fileManager = FileManager.default
        let home = fileManager.homeDirectoryForCurrentUser
        var result: [ManagedTool] = []
        for spec in toolSpecs {
            var cliPath: String?
            var managed = false
            if let name = spec.cliName {
                let candidates = ["/usr/local/bin/" + name, home.appendingPathComponent(".local/bin/" + name).path]
                for path in candidates where fileManager.isExecutableFile(atPath: path) {
                    cliPath = path
                    let head = (try? String(contentsOfFile: path, encoding: .utf8)) ?? ""
                    managed = head.contains("rent-agent-managed-cli")
                    break
                }
            }
            var cliVersion: String?
            if let cliPath {
                let run = runHelper(executable: cliPath, arguments: ["--version"], cwd: home, timeout: 5, captureStderr: true)
                let text = String(data: run.stdout, encoding: .utf8) ?? ""
                cliVersion = extractVersion(text)
            }
            var installedApps: [String] = []
            for app in spec.apps {
                let appURL = URL(fileURLWithPath: "/Applications/" + app)
                var isDirectory: ObjCBool = false
                if fileManager.fileExists(atPath: appURL.path, isDirectory: &isDirectory), isDirectory.boolValue {
                    let short = app.replacingOccurrences(of: ".app", with: "")
                    let version = (Bundle(path: appURL.path)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? ""
                    installedApps.append(version.isEmpty ? short : "\(short) \(version)")
                }
            }
            var parts: [String] = []
            if let name = spec.cliName {
                if cliPath != nil {
                    let versionText = cliVersion.map { " \($0)" } ?? ""
                    parts.append("CLI \(name)\(versionText)" + (managed ? "（受管）" : ""))
                } else {
                    parts.append("CLI \(name) 未安装")
                }
            }
            if !installedApps.isEmpty {
                parts.append("桌面 " + installedApps.joined(separator: " / "))
            } else if !spec.apps.isEmpty {
                parts.append("桌面端未安装")
            }
            result.append(ManagedTool(
                id: spec.id,
                label: spec.label,
                summary: parts.joined(separator: " · "),
                installed: cliPath != nil || !installedApps.isEmpty,
                cliVersion: cliVersion
            ))
        }
        return result
    }

    // MARK: Managed reinstall via factory-reinstall.py (wraps offline installers)

    static func runReinstallTools(selection: [String], runId: String, bundlePreferred: String) -> ReinstallRun {
        let ctx = makeContext(preferredBundle: bundlePreferred)
        func dependency(_ code: String) -> ReinstallRun {
            ReinstallRun(launchError: false, exitCode: 127, timedOut: false, parsed: false, ok: false, status: "failed", message: code, installedCount: 0, dependencyCode: code)
        }
        guard let python = trustedPythonPath() ?? ctx.python else { return dependency("python_missing") }
        guard let helper = ctx.factoryReinstall, FileManager.default.isReadableFile(atPath: helper.path), isRootOwnedNotWritable(helper) else {
            let userCopyExists = FileManager.default.isReadableFile(atPath: ctx.agentDir.appendingPathComponent("factory-reinstall.py").path)
            return dependency(userCopyExists ? "helper_untrusted" : "helper_missing")
        }
        guard let bundle = resolveTrustedBundleDir(preferred: bundlePreferred) else {
            return dependency(ctx.bundleDir != nil ? "untrusted_payload" : "bundle_missing")
        }
        guard let admin = resolveAdminHelper() else { return dependency("trusted_admin_helper_required") }
        let picked = toolIds.filter { selection.contains($0) }
        guard !picked.isEmpty else { return dependency("selection_empty") }
        var arguments = [
            helper.path, "apply", "--stage", "all",
            "--home", ctx.home.path, "--bundle", bundle.path,
            "--select", picked.joined(separator: ","), "--run-id", runId,
            "--admin-helper", admin.path,
        ]
        if let sha = admin.sha256 { arguments += ["--admin-helper-sha256", sha] }
        let run = runHelper(executable: python, arguments: arguments, cwd: ctx.home, timeout: 3600)
        guard run.launched else {
            return ReinstallRun(launchError: true, exitCode: run.exitCode, timedOut: false, parsed: false, ok: false, status: "launch_failed", message: "launch_failed", installedCount: 0, dependencyCode: "launch_failed")
        }
        guard let json = parseLastJSONObject(run.stdout) else {
            return ReinstallRun(launchError: false, exitCode: run.exitCode, timedOut: run.timedOut, parsed: false, ok: false, status: "no_json", message: run.timedOut ? "timeout" : "no_json", installedCount: 0, dependencyCode: "")
        }
        let combined = (messages(json["blockers"]) + messages(json["failures"])).joined(separator: "；")
        return ReinstallRun(
            launchError: false,
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            parsed: true,
            ok: boolValue(json["ok"]),
            status: stringValue(json["status"]),
            message: combined.isEmpty ? stringValue(json["reason"]) : combined,
            installedCount: (json["installed"] as? [Any])?.count ?? 0,
            dependencyCode: ""
        )
    }

    // MARK: Credentials wizard (token only over stdin, never argv/env/audit)

    static func runCredentials(deviceId: String, token: String, runId: String?, discardOld: Bool, statusFile: String?, timeout: TimeInterval = 700) -> CredentialsRun {
        let ctx = makeContext(preferredBundle: "")
        func dependency(_ code: String) -> CredentialsRun {
            CredentialsRun(launchError: false, exitCode: 127, timedOut: false, parsed: false, ok: false, configured: false, verified: false, tokenAccepted: false, stage: "preflight", reason: code, deviceId: "", envFile: "", dependencyCode: code)
        }
        guard let python = ctx.python else { return dependency("python_missing") }
        guard let helper = ctx.factoryCredentials, FileManager.default.isReadableFile(atPath: helper.path) else { return dependency("helper_missing") }
        var payload: [String: Any] = ["schemaVersion": 1, "deviceId": deviceId, "deviceToken": token]
        if let runId, !runId.isEmpty { payload["runId"] = runId }
        guard JSONSerialization.isValidJSONObject(payload), let input = try? JSONSerialization.data(withJSONObject: payload) else {
            return dependency("payload_invalid")
        }
        var arguments = [helper.path, "--from-stdin", "--report-check"]
        if let statusFile, !statusFile.isEmpty { arguments += ["--status-file", statusFile] }
        if let runId, !runId.isEmpty { arguments += ["--run-id", runId] }
        if discardOld { arguments.append("--discard-old") }
        let run = runHelper(executable: python, arguments: arguments, cwd: ctx.home, timeout: timeout, input: input)
        guard run.launched else {
            return CredentialsRun(launchError: true, exitCode: run.exitCode, timedOut: false, parsed: false, ok: false, configured: false, verified: false, tokenAccepted: false, stage: "launch_failed", reason: "launch_failed", deviceId: "", envFile: "", dependencyCode: "launch_failed")
        }
        guard let json = parseLastJSONObject(run.stdout) else {
            return CredentialsRun(launchError: false, exitCode: run.exitCode, timedOut: run.timedOut, parsed: false, ok: false, configured: false, verified: false, tokenAccepted: false, stage: "no_json", reason: run.timedOut ? "timeout" : "no_json", deviceId: "", envFile: "", dependencyCode: "")
        }
        return CredentialsRun(
            launchError: false,
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            parsed: true,
            ok: boolValue(json["ok"]),
            configured: boolValue(json["configured"]),
            verified: boolValue(json["verified"]),
            tokenAccepted: boolValue(json["tokenAccepted"]),
            stage: stringValue(json["stage"]),
            reason: stringValue(json["reason"]),
            deviceId: stringValue(json["deviceId"]),
            envFile: stringValue(json["envFile"]),
            dependencyCode: ""
        )
    }

    // MARK: From-zero orchestrator (factory-reset.py)

    private static func factoryContextArguments(_ ctx: HelperContext, assistant: URL, bundle: URL) -> [String] {
        var arguments = [
            "--home", ctx.home.path, "--bundle", bundle.path,
            "--assistant-dir", assistant.path, "--state-dir", ctx.stateDir.path,
        ]
        if FileManager.default.fileExists(atPath: factoryLayoutPath) {
            arguments += ["--layout", factoryLayoutPath]
        }
        if FileManager.default.fileExists(atPath: factoryBaselinePath) {
            arguments += ["--baseline-store", factoryBaselinePath]
        }
        return arguments
    }

    private static func factoryDependency(_ code: String) -> FactoryRun {
        FactoryRun(launchError: false, exitCode: 127, timedOut: false, parsed: false, ok: false, passed: false, awaitingConfiguration: false, planId: "", canApply: false, runId: "", stateDir: "", credentialStatusFile: "", stages: [:], stageDetails: [:], blockers: [code], reason: code, dependencyCode: code)
    }

    /// From-zero must run in a trusted root/admin executor. This prototype has no
    /// root helper/IPC yet; a tenant GUI must never self-elevate via osascript, so
    /// a non-root invocation stops here with a real blocker and does not run the
    /// helper at all.
    private static func factoryExecutorGuard(_ ctx: HelperContext) -> FactoryRun? {
        guard let assistant = ctx.assistantDir,
              let helper = ctx.factoryReset,
              FileManager.default.isReadableFile(atPath: helper.path) else {
            return factoryDependency(ctx.assistantProblem ?? "helper_missing")
        }
        if !isRootOwnedNotWritable(assistant) { return factoryDependency("helper_untrusted") }
        if geteuid() != 0 { return factoryDependency("root_executor_required") }
        if trustedPythonPath() == nil { return factoryDependency("trusted_python_missing") }
        return nil
    }

    private static func stageDetailMap(_ value: Any?) -> [String: String] {
        var out: [String: String] = [:]
        guard let dict = value as? [String: Any] else { return out }
        for (key, item) in dict {
            guard let detail = item as? [String: Any] else { continue }
            var parts: [String] = []
            let errorCode = stringValue(detail["errorCode"])
            if !errorCode.isEmpty { parts.append(errorCode) }
            let stageBlockers = messages(detail["blockers"])
            if !stageBlockers.isEmpty { parts.append(stageBlockers.prefix(2).joined(separator: "；")) }
            let reason = stringValue(detail["reason"])
            if parts.isEmpty && !reason.isEmpty { parts.append(reason) }
            if !parts.isEmpty { out[key] = parts.joined(separator: " · ") }
        }
        return out
    }

    private static func parseFactory(_ run: HelperRun) -> FactoryRun {
        guard run.launched else {
            return FactoryRun(launchError: true, exitCode: run.exitCode, timedOut: false, parsed: false, ok: false, passed: false, awaitingConfiguration: false, planId: "", canApply: false, runId: "", stateDir: "", credentialStatusFile: "", stages: [:], stageDetails: [:], blockers: [], reason: "launch_failed", dependencyCode: "launch_failed")
        }
        guard let json = parseLastJSONObject(run.stdout) else {
            return FactoryRun(launchError: false, exitCode: run.exitCode, timedOut: run.timedOut, parsed: false, ok: false, passed: false, awaitingConfiguration: false, planId: "", canApply: false, runId: "", stateDir: "", credentialStatusFile: "", stages: [:], stageDetails: [:], blockers: [], reason: run.timedOut ? "timeout" : "no_json", dependencyCode: "")
        }
        var blockers = messages(json["blockers"]) + messages(json["failures"])
        let errorText = stringValue(json["error"])
        if !errorText.isEmpty { blockers.insert(errorText, at: 0) }
        let reasonText = stringValue(json["reason"])
        if blockers.isEmpty && !reasonText.isEmpty { blockers = [reasonText] }
        return FactoryRun(
            launchError: false,
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            parsed: true,
            ok: boolValue(json["ok"]),
            passed: boolValue(json["passed"]),
            awaitingConfiguration: boolValue(json["awaitingConfiguration"]),
            planId: stringValue(json["planId"]),
            canApply: boolValue(json["canApply"]),
            runId: stringValue(json["runId"]),
            stateDir: stringValue(json["stateDir"]),
            credentialStatusFile: stringValue(json["credentialStatusFile"]),
            stages: stageMap(json["stages"]),
            stageDetails: stageDetailMap(json["stages"]),
            blockers: blockers,
            reason: reasonText,
            dependencyCode: ""
        )
    }

    static func runFactoryPlan(bundlePreferred: String) -> FactoryRun {
        let ctx = makeContext(preferredBundle: bundlePreferred)
        if let blocked = factoryExecutorGuard(ctx) { return blocked }
        guard let assistant = ctx.assistantDir, let helper = ctx.factoryReset, let python = trustedPythonPath() else { return factoryDependency("helper_missing") }
        guard let bundle = ctx.bundleDir else { return factoryDependency("bundle_missing") }
        let arguments = [helper.path, "plan"] + factoryContextArguments(ctx, assistant: assistant, bundle: bundle)
        return parseFactory(runHelper(executable: python, arguments: arguments, cwd: ctx.home, timeout: 240, captureStderr: true))
    }

    static func runFactoryApply(planId: String, bundlePreferred: String) -> FactoryRun {
        let ctx = makeContext(preferredBundle: bundlePreferred)
        if let blocked = factoryExecutorGuard(ctx) { return blocked }
        guard let assistant = ctx.assistantDir, let helper = ctx.factoryReset, let python = trustedPythonPath() else { return factoryDependency("helper_missing") }
        guard let bundle = ctx.bundleDir else { return factoryDependency("bundle_missing") }
        let arguments = [helper.path, "apply", "--plan-id", planId, "--confirm-from-zero"] + factoryContextArguments(ctx, assistant: assistant, bundle: bundle)
        return parseFactory(runHelper(executable: python, arguments: arguments, cwd: ctx.home, timeout: 3600, captureStderr: true))
    }

    static func runFactoryResume(runId: String, stateDir: String, bundlePreferred: String) -> FactoryRun {
        let ctx = makeContext(preferredBundle: bundlePreferred)
        if let blocked = factoryExecutorGuard(ctx) { return blocked }
        guard let helper = ctx.factoryReset, let python = trustedPythonPath() else { return factoryDependency("helper_missing") }
        let effectiveState = stateDir.isEmpty ? ctx.stateDir.path : stateDir
        let arguments = [helper.path, "resume", "--run-id", runId, "--state-dir", effectiveState, "--confirm-from-zero"]
        return parseFactory(runHelper(executable: python, arguments: arguments, cwd: ctx.home, timeout: 3600, captureStderr: true))
    }

    static func runFactoryFinalize(runId: String, stateDir: String, credentialStatus: String) -> FactoryRun {
        let ctx = makeContext(preferredBundle: "")
        if let blocked = factoryExecutorGuard(ctx) { return blocked }
        guard let helper = ctx.factoryReset, let python = trustedPythonPath() else { return factoryDependency("helper_missing") }
        let effectiveState = stateDir.isEmpty ? ctx.stateDir.path : stateDir
        let arguments = [helper.path, "finalize", "--state-dir", effectiveState, "--run-id", runId, "--credential-status", credentialStatus]
        return parseFactory(runHelper(executable: python, arguments: arguments, cwd: ctx.home, timeout: 180, captureStderr: true))
    }
}
