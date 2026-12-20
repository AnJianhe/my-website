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

/// Outcome of a system-authorized fixed command (plan/apply/finalize/reinstall…).
/// `result` distinguishes cancelled/denied/error from an authorized inner run.
struct AuthorizedFactoryAttempt: Sendable {
    let result: PrivilegedAuthorizationResult
    let run: FactoryRun?
    let setupError: String?
}

struct AuthorizedReinstallAttempt: Sendable {
    let result: PrivilegedAuthorizationResult
    let run: ReinstallRun?
    let setupError: String?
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
    static let factoryAdminctlPath = "/Library/Application Support/RentAgent/bin/factory-adminctl"
    static let toolIds = ["dsh", "codex", "claude", "antigravity"]
    static let bundleMarkers = ["install-ai-tools.sh", "payload/manifest.env", "payload/SHA256SUMS"]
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
        candidates.append(contentsOf: [
            "/usr/bin/python3",
            trustedRoot + "/python/bin/python3",
            "/opt/homebrew/bin/python3",
            "/usr/local/bin/python3",
        ])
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

    static let daemonPlistPath = "/Library/LaunchDaemons/com.cathe.rentagent.factory-admin.plist"

    /// A deployment-package root from which the admin installer can run. It must
    /// contain rent-agent/install-factory-assistant.command + factory-install.py
    /// + payload markers. The installed root offline-bundle intentionally excludes
    /// rent-agent/install-factory-assistant.command, so it is not a valid source.
    static func isInstallerSource(_ url: URL) -> Bool {
        let fileManager = FileManager.default
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory), isDirectory.boolValue else { return false }
        let markers = [
            "rent-agent/install-factory-assistant.command",
            "rent-agent/factory-install.py",
            "rent-agent/factory-reset.py",
            "payload/SHA256SUMS",
            "install-ai-tools.sh",
        ]
        return markers.allSatisfy { fileManager.fileExists(atPath: url.appendingPathComponent($0).path) }
    }

    static func resolveInstallerSource(preferred: String) -> URL? {
        let fileManager = FileManager.default
        let home = fileManager.homeDirectoryForCurrentUser
        var candidates: [String] = []
        let trimmed = preferred.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { candidates.append(trimmed) }
        if let env = ProcessInfo.processInfo.environment["RENT_AGENT_SOURCE_DIR"], !env.isEmpty { candidates.append(env) }
        if let resources = Bundle.main.resourceURL {
            candidates.append(resources.path)
            candidates.append(resources.appendingPathComponent("deployment").path)
            candidates.append(resources.appendingPathComponent("offline-bundle").path)
            candidates.append(resources.appendingPathComponent("rent-agent").deletingLastPathComponent().path)
        }
        candidates.append(home.appendingPathComponent("Downloads/Mac一键部署-arm64-权限修复").path)
        candidates.append(home.appendingPathComponent("Desktop/Mac一键部署-arm64-权限修复").path)
        for base in [home.appendingPathComponent("Downloads"), home.appendingPathComponent("Desktop")] {
            if let entries = try? fileManager.contentsOfDirectory(at: base, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) {
                for entry in entries.prefix(80) {
                    if (try? entry.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true {
                        candidates.append(entry.path)
                    }
                }
            }
        }
        for raw in candidates where !raw.isEmpty {
            let expanded = (raw as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
            if isInstallerSource(url) { return url }
        }
        return nil
    }

    private static func installerSetupCommand(source: URL) -> String {
        let script = source.appendingPathComponent("rent-agent/install-factory-assistant.command").path
        return PrivilegedAuthorization.shellCommand(
            executable: "/bin/bash",
            arguments: [script, "--apply", "--source", source.path, "--allow-user-owned-source"]
        )
    }

    private static func daemonBootstrapCommand() -> String? {
        let plist = daemonPlistPath
        guard FileManager.default.isExecutableFile(atPath: "/bin/launchctl"),
              FileManager.default.fileExists(atPath: plist),
              isRootOwnedNotWritable(URL(fileURLWithPath: plist)) else { return nil }
        let launchctl = PrivilegedAuthorization.shellQuote("/bin/launchctl")
        let plistQuote = PrivilegedAuthorization.shellQuote(plist)
        return "\(launchctl) bootout system/com.cathe.rentagent.factory-admin >/dev/null 2>&1 || true; \(launchctl) bootstrap system \(plistQuote) && \(launchctl) enable system/com.cathe.rentagent.factory-admin"
    }

    /// Fixed-argv command string for an admin-authorized daemon action. If the
    /// daemon is not reachable, the SAME authorization prompt installs/upgrades
    /// the root assistant (installer source needed) or bootstraps the daemon
    /// (client+plist already installed), then runs the requested fixed action.
    static func authorizedClientActionCommand(arguments: [String], sourcePreferred: String, forceInstall: Bool = false) -> String? {
        let clientQuote = PrivilegedAuthorization.shellQuote(factoryAdminctlPath)
        let action = PrivilegedAuthorization.shellCommand(executable: factoryAdminctlPath, arguments: arguments)
        let recovery: String?
        if let source = resolveInstallerSource(preferred: sourcePreferred) {
            recovery = installerSetupCommand(source: source)
        } else {
            recovery = daemonBootstrapCommand()
        }
        if forceInstall {
            guard let recovery else { return nil }
            return recovery + " && /bin/sleep 1 && " + action
        }
        if let recovery {
            return "if [ -x \(clientQuote) ] && \(clientQuote) ping >/dev/null 2>&1; then \(action); else \(recovery) && /bin/sleep 1 && \(action); fi"
        }
        if FileManager.default.isExecutableFile(atPath: factoryAdminctlPath) {
            return action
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

    // MARK: From-zero orchestrator (fixed-action root daemon via factory-adminctl)

    /// The ONLY from-zero entry point is the installed root-owned fixed-action
    /// client. GUI never invokes factory-reset.py, never passes paths/commands/tokens
    /// and never self-elevates. A missing/untrusted client is reported as
    /// DAEMON_UNAVAILABLE (the fixed daemon contract); the client itself reports
    /// DAEMON_UNAVAILABLE when the LaunchDaemon/socket is not reachable.
    private static func factoryAdminctlProblem() -> String? {
        let fileManager = FileManager.default
        let homePath = fileManager.homeDirectoryForCurrentUser.standardizedFileURL.path
        let url = URL(fileURLWithPath: factoryAdminctlPath).resolvingSymlinksInPath().standardizedFileURL
        if url.path == homePath || url.path.hasPrefix(homePath + "/") { return "DAEMON_UNAVAILABLE" }
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue,
              fileManager.isExecutableFile(atPath: url.path),
              isRootOwnedNotWritable(url), isRootOwnedNotWritable(url.deletingLastPathComponent()) else {
            return "DAEMON_UNAVAILABLE"
        }
        return nil
    }

    static func factoryAdminctlReady() -> Bool { factoryAdminctlProblem() == nil }

    private static func factoryDependency(_ code: String) -> FactoryRun {
        FactoryRun(launchError: false, exitCode: 127, timedOut: false, parsed: false, ok: false, passed: false, awaitingConfiguration: false, planId: "", canApply: false, runId: "", stateDir: "", credentialStatusFile: "", stages: [:], stageDetails: [:], blockers: [code], reason: code, dependencyCode: code)
    }

    static func factoryErrorSummary(code: String, message: String, exitCode: Int) -> String {
        let c = code.uppercased()
        let base: String
        switch c {
        case "DAEMON_UNAVAILABLE":
            base = "root 管理调用层不可用（固定路径 /Library/Application Support/RentAgent/bin/factory-adminctl 未安装/不可执行，或 LaunchDaemon/socket 未运行）；未执行任何清理"
        case "UNAUTHORIZED_PEER":
            base = "root 调用层拒绝当前本地身份（仅安装时租客账户或 root 可调用）；请确认 GUI 以正确租客账户运行；未执行任何清理"
        case "PLAN_UNKNOWN":
            base = "计划不存在或已作废（daemon 重启会清空待执行 plan 表）；本次未执行，请重新“只读检测并生成计划”"
        case "PLAN_EXPIRED":
            base = "计划已过期；本次未执行，请重新只读检测生成新计划"
        case "PLAN_ALREADY_USED":
            base = "计划已被使用（一次性 plan 不可重放）；本次未执行，请重新检测申请"
        case "BUSY":
            base = "已有其他从零动作正在运行（单实例锁）；本次未执行，请等待当前 run 结束/超时后再试"
        case "TIMEOUT":
            base = "从零动作执行超时；结果未知，不会自动重试，请人工核对后使用 resume 或重新申请"
        case "RUN_UNKNOWN":
            base = "root 状态中找不到该 run；无法 resume/finalize，请核对后重新检测申请"
        case "WORKER_NO_JSON":
            base = "root worker 未返回有效 JSON；未视为成功，请查看 root 审计/日志"
        case "INVALID_FIELD", "UNKNOWN_ACTION", "INVALID_REQUEST", "INVALID_PLAN_ID", "INVALID_PLANID", "USAGE":
            base = "root 调用层拒绝了请求（GUI 不应传路径/命令/token 等参数）；请升级/核对 GUI"
        default:
            base = "从零调用层返回错误"
        }
        let detail = message.trimmingCharacters(in: .whitespacesAndNewlines)
        let safeDetail = detail.isEmpty ? "" : "；\(String(detail.prefix(220)))"
        let codeSuffix = exitCode != 0 ? "（\(c)，退出码 \(exitCode)）" : "（\(c)）"
        return base + codeSuffix + safeDetail + "。该结果不算完成。"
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
            return FactoryRun(launchError: true, exitCode: 126, timedOut: false, parsed: false, ok: false, passed: false, awaitingConfiguration: false, planId: "", canApply: false, runId: "", stateDir: "", credentialStatusFile: "", stages: [:], stageDetails: [:], blockers: [factoryErrorSummary(code: "DAEMON_UNAVAILABLE", message: "无法启动 factory-adminctl", exitCode: 126)], reason: "DAEMON_UNAVAILABLE", dependencyCode: "DAEMON_UNAVAILABLE")
        }
        guard let json = parseLastJSONObject(run.stdout) else {
            let code = run.timedOut ? "TIMEOUT" : "WORKER_NO_JSON"
            return FactoryRun(launchError: false, exitCode: run.exitCode, timedOut: run.timedOut, parsed: false, ok: false, passed: false, awaitingConfiguration: false, planId: "", canApply: false, runId: "", stateDir: "", credentialStatusFile: "", stages: [:], stageDetails: [:], blockers: [factoryErrorSummary(code: code, message: "factory-adminctl 未输出 JSON", exitCode: Int(run.exitCode))], reason: code, dependencyCode: "")
        }
        let errorObject = json["error"] as? [String: Any]
        var errorCode = stringValue(json["errorCode"])
        if errorCode.isEmpty { errorCode = stringValue(errorObject?["code"]) }
        let errorMessage = stringValue(errorObject?["message"])
        let effectiveExit = (json["exitCode"] != nil ? intValue(json["exitCode"]) : Int(run.exitCode))
        let effectiveExit32 = Int32(clamping: effectiveExit)
        let isOkErrorCode = errorCode.uppercased() == "OK"
        let hasError = !errorCode.isEmpty && !isOkErrorCode
        var blockers: [String] = []
        if hasError || !errorMessage.isEmpty {
            let summaryCode = errorCode.isEmpty ? "ERROR" : errorCode
            blockers.append(factoryErrorSummary(code: summaryCode, message: errorMessage, exitCode: effectiveExit))
        }
        let rawBlockers = messages(json["blockers"]) + messages(json["failures"])
        for item in rawBlockers where item != errorCode && !blockers.contains(item) {
            blockers.append(item)
        }
        let reasonText = hasError ? errorCode : stringValue(json["reason"])
        if blockers.isEmpty && !reasonText.isEmpty { blockers = [reasonText] }
        let timedOut = run.timedOut || errorCode.uppercased() == "TIMEOUT" || effectiveExit == 124
        return FactoryRun(
            launchError: false,
            exitCode: effectiveExit32,
            timedOut: timedOut,
            parsed: true,
            ok: boolValue(json["ok"]) && !hasError,
            passed: boolValue(json["passed"]) && !hasError,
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

    // Fixed argv only: no paths, no --home/--bundle/--layout, no commands, no token.
    static func runFactoryPlan(bundlePreferred: String) -> FactoryRun {
        _ = bundlePreferred
        let home = FileManager.default.homeDirectoryForCurrentUser
        if let problem = factoryAdminctlProblem() { return factoryDependency(problem) }
        return parseFactory(runHelper(executable: factoryAdminctlPath, arguments: ["plan"], cwd: home, timeout: 360))
    }

    static func runFactoryApply(planId: String, bundlePreferred: String) -> FactoryRun {
        _ = bundlePreferred
        let home = FileManager.default.homeDirectoryForCurrentUser
        if let problem = factoryAdminctlProblem() { return factoryDependency(problem) }
        return parseFactory(runHelper(executable: factoryAdminctlPath, arguments: ["apply", "--plan-id", planId, "--confirm-from-zero"], cwd: home, timeout: 3720))
    }

    static func runFactoryResume(runId: String, stateDir: String, bundlePreferred: String) -> FactoryRun {
        _ = stateDir
        _ = bundlePreferred
        let home = FileManager.default.homeDirectoryForCurrentUser
        if let problem = factoryAdminctlProblem() { return factoryDependency(problem) }
        return parseFactory(runHelper(executable: factoryAdminctlPath, arguments: ["resume", "--run-id", runId, "--confirm-from-zero"], cwd: home, timeout: 3720))
    }

    static func runFactoryFinalize(runId: String, stateDir: String, credentialStatus: String) -> FactoryRun {
        _ = stateDir
        _ = credentialStatus
        let home = FileManager.default.homeDirectoryForCurrentUser
        if let problem = factoryAdminctlProblem() { return factoryDependency(problem) }
        return parseFactory(runHelper(executable: factoryAdminctlPath, arguments: ["finalize", "--run-id", runId], cwd: home, timeout: 300))
    }

    // MARK: Privileged (native macOS administrator prompt) execution paths

    private static func isInstallerJSON(_ json: [String: Any]) -> Bool {
        if stringValue(json["command"]) == "install-factory-assistant" { return true }
        if json["installedRoot"] != nil || json["filesInstalled"] != nil || json["willWrite"] != nil { return true }
        if json["plan"] != nil && json["planId"] == nil && json["runId"] == nil && json["canApply"] == nil { return true }
        return false
    }

    private static func installerErrorText(_ json: [String: Any]) -> String {
        let errorObject = json["error"] as? [String: Any]
        var code = stringValue(json["code"])
        if code.isEmpty { code = stringValue(errorObject?["code"]) }
        var message = stringValue(errorObject?["message"])
        if message.isEmpty { message = stringValue(json["message"]) }
        let blockers = messages(json["blockers"]).filter { $0 != code }
        let warnings = messages(json["warnings"])
        var parts: [String] = []
        if !code.isEmpty { parts.append("错误码 \(code)") }
        if !message.isEmpty { parts.append(String(message.prefix(220))) }
        if !blockers.isEmpty { parts.append("阻塞：" + blockers.prefix(3).joined(separator: "；")) }
        if !warnings.isEmpty { parts.append("提示：" + warnings.prefix(2).joined(separator: "；")) }
        return "管理员组件安装未完成：" + (parts.isEmpty ? "安装器返回失败" : parts.joined(separator: "；"))
    }

    /// Run one fixed `factory-adminctl` action through the native admin prompt,
    /// auto-installing/restarting the root assistant inside the same grant when
    /// the daemon is not yet reachable. Never passes user paths/tokens.
    static func runAuthorizedClient(arguments: [String], sourcePreferred: String, forceInstall: Bool = false, timeout: TimeInterval) -> AuthorizedFactoryAttempt {
        guard let command = authorizedClientActionCommand(arguments: arguments, sourcePreferred: sourcePreferred, forceInstall: forceInstall) else {
            let message = "未找到管理员安装源（含 rent-agent/install-factory-assistant.command 的部署包），且当前无法启动 root 管理组件。请在从零面板点“选择部署包目录…”选择部署包后再试；未执行任何操作。"
            return AuthorizedFactoryAttempt(result: .error(message), run: nil, setupError: nil)
        }
        let result = PrivilegedAuthorization.run(command: command, timeout: timeout)
        guard case .authorized(let exitCode, let output) = result else {
            return AuthorizedFactoryAttempt(result: result, run: nil, setupError: nil)
        }
        guard let json = parseLastJSONObject(Data(output.utf8)) else {
            let tail = output.trimmingCharacters(in: .whitespacesAndNewlines)
            let snippet = String(tail.suffix(400))
            let message = "管理员授权命令未返回 JSON（退出码 \(exitCode)）" + (snippet.isEmpty ? "" : "：\(snippet)")
            return AuthorizedFactoryAttempt(result: result, run: nil, setupError: message)
        }
        if isInstallerJSON(json) {
            if boolValue(json["ok"]) && boolValue(json["passed"]) {
                return AuthorizedFactoryAttempt(result: result, run: nil, setupError: "管理员组件已安装/启动，但同一次命令未取得后续结果；请再点一次当前操作重试。")
            }
            return AuthorizedFactoryAttempt(result: result, run: nil, setupError: installerErrorText(json))
        }
        let run = parseFactory(HelperRun(exitCode: Int32(clamping: exitCode), timedOut: exitCode == 124, stdout: Data(output.utf8), launched: true))
        return AuthorizedFactoryAttempt(result: result, run: run, setupError: nil)
    }

    static func runFactoryPlanAuthorized(sourcePreferred: String, forceInstall: Bool = false) -> AuthorizedFactoryAttempt {
        runAuthorizedClient(arguments: ["plan"], sourcePreferred: sourcePreferred, forceInstall: forceInstall, timeout: 2400)
    }

    static func runFactoryApplyAuthorized(planId: String, sourcePreferred: String) -> AuthorizedFactoryAttempt {
        runAuthorizedClient(arguments: ["apply", "--plan-id", planId, "--confirm-from-zero"], sourcePreferred: sourcePreferred, timeout: 3720)
    }

    static func runFactoryResumeAuthorized(runId: String, sourcePreferred: String) -> AuthorizedFactoryAttempt {
        runAuthorizedClient(arguments: ["resume", "--run-id", runId, "--confirm-from-zero"], sourcePreferred: sourcePreferred, timeout: 3720)
    }

    static func runFactoryFinalizeAuthorized(runId: String, sourcePreferred: String) -> AuthorizedFactoryAttempt {
        runAuthorizedClient(arguments: ["finalize", "--run-id", runId], sourcePreferred: sourcePreferred, timeout: 2400)
    }

    /// Prompt the administrator to install/start the root assistant and verify
    /// daemon reachability (`factory-adminctl ping`). Used before creating a
    /// reinstall action so the root step is granted up front.
    static func runAuthorizedRootSetup(sourcePreferred: String) -> AuthorizedFactoryAttempt {
        runAuthorizedClient(arguments: ["ping"], sourcePreferred: sourcePreferred, timeout: 2400)
    }

    // MARK: Privileged managed-tool reinstall (root mode; no tenant admin-helper)

    static func parseReinstallOutput(_ output: String, exitCode: Int, timedOut: Bool = false) -> ReinstallRun {
        guard let json = parseLastJSONObject(Data(output.utf8)) else {
            return ReinstallRun(launchError: false, exitCode: Int32(clamping: exitCode), timedOut: timedOut, parsed: false, ok: false, status: "no_json", message: timedOut ? "timeout" : "no_json", installedCount: 0, dependencyCode: "")
        }
        var combined = (messages(json["blockers"]) + messages(json["failures"])).joined(separator: "；")
        if combined.isEmpty {
            let errorObject = json["error"] as? [String: Any]
            var code = stringValue(json["errorCode"])
            if code.isEmpty { code = stringValue(errorObject?["code"]) }
            let message = stringValue(errorObject?["message"])
            combined = [code, message].filter { !$0.isEmpty }.joined(separator: "：")
        }
        if combined.isEmpty { combined = stringValue(json["reason"]) }
        return ReinstallRun(
            launchError: false,
            exitCode: Int32(clamping: exitCode),
            timedOut: timedOut,
            parsed: true,
            ok: boolValue(json["ok"]),
            status: stringValue(json["status"]),
            message: combined,
            installedCount: (json["installed"] as? [Any])?.count ?? 0,
            dependencyCode: ""
        )
    }

    private static func rootReinstallReady() -> Bool {
        let fileManager = FileManager.default
        let assistant = trustedRoot + "/assistant"
        let helper = assistant + "/factory-reinstall.py"
        let bundle = trustedRoot + "/offline-bundle"
        let python = trustedRoot + "/python/bin/python3"
        guard isRootOwnedNotWritable(URL(fileURLWithPath: assistant)),
              isRootOwnedNotWritable(URL(fileURLWithPath: helper)),
              isRootOwnedNotWritable(URL(fileURLWithPath: bundle)),
              fileManager.isExecutableFile(atPath: bundle + "/install-ai-tools.sh"),
              isRootOwnedNotWritable(URL(fileURLWithPath: python)),
              fileManager.isExecutableFile(atPath: python) else { return false }
        return true
    }

    /// One native admin grant: if root-owned assistant/bundle/python are missing,
    /// the installer runs first; then the audited helper executes in root mode
    /// (euid 0, installers dropped to the tenant uid; no admin-helper needed).
    static func runReinstallAuthorized(selection: [String], runId: String, sourcePreferred: String) -> AuthorizedReinstallAttempt {
        let picked = toolIds.filter { selection.contains($0) }
        guard !picked.isEmpty else {
            return AuthorizedReinstallAttempt(result: .error("未选择任何工具"), run: nil, setupError: nil)
        }
        let helper = trustedRoot + "/assistant/factory-reinstall.py"
        let bundle = trustedRoot + "/offline-bundle"
        let python = trustedRoot + "/python/bin/python3"
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let reinstallCommand = PrivilegedAuthorization.shellCommand(executable: python, arguments: [
            helper, "apply", "--stage", "all", "--home", home, "--bundle", bundle,
            "--select", picked.joined(separator: ","), "--run-id", runId,
        ])
        let command: String
        if rootReinstallReady() {
            command = reinstallCommand
        } else if let source = resolveInstallerSource(preferred: sourcePreferred) {
            command = installerSetupCommand(source: source) + " && /bin/sleep 1 && " + reinstallCommand
        } else {
            let message = "未找到管理员安装源（含 rent-agent/install-factory-assistant.command 的部署包），无法安装 root-owned 重装助手/离线包。请在从零面板点“选择部署包目录…”选择部署包后再试；未执行重装。"
            return AuthorizedReinstallAttempt(result: .error(message), run: nil, setupError: nil)
        }
        let result = PrivilegedAuthorization.run(command: command, timeout: 4200)
        guard case .authorized(let exitCode, let output) = result else {
            return AuthorizedReinstallAttempt(result: result, run: nil, setupError: nil)
        }
        guard let json = parseLastJSONObject(Data(output.utf8)) else {
            let tail = output.trimmingCharacters(in: .whitespacesAndNewlines)
            let snippet = String(tail.suffix(400))
            let message = "管理员授权命令未返回 JSON（退出码 \(exitCode)）" + (snippet.isEmpty ? "" : "：\(snippet)")
            return AuthorizedReinstallAttempt(result: result, run: nil, setupError: message)
        }
        if isInstallerJSON(json) {
            if boolValue(json["ok"]) && boolValue(json["passed"]) {
                return AuthorizedReinstallAttempt(result: result, run: nil, setupError: "管理员组件已安装/启动，但同一次命令未完成重装；请重新点击执行本机动作。")
            }
            return AuthorizedReinstallAttempt(result: result, run: nil, setupError: installerErrorText(json))
        }
        return AuthorizedReinstallAttempt(result: result, run: parseReinstallOutput(output, exitCode: exitCode, timedOut: exitCode == 124), setupError: nil)
    }
}
