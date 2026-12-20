import SwiftUI
import Foundation
import Combine
import AppKit
import Darwin

// CATHE RENTAL · native status and configuration window.
// Tenant-visible surface (locked) shows only coarse report status, the last success
// time, and the configuration button. The configuration password is verified by the
// rental Worker over HTTPS and is never saved. Unlocked sessions stay in memory only.
// Launchd owns the process: closing the window keeps reporting; a crash/exit is
// relaunched; an administrator stops it with `launchctl bootout`.

// MARK: - Local configuration and helper processes

struct LocalConfig: Sendable {
    var deviceId: String = ""
    var apiBase: String = "https://mycathe.cn"
}

enum ReportState: Equatable, Sendable {
    case idle, reporting, healthy, authProblem, unreachable
}

struct ReportRun: Sendable {
    let status: Int32
    let ran: Bool
}

struct CleanupOutcome: Sendable {
    let exitCode: Int32
    let timedOut: Bool
    let helperMissing: Bool
    let parsed: Bool
    let passed: Bool
    let count: Int
}

final class DataBox: @unchecked Sendable {
    var data = Data()
}

enum ConsoleSupport {
    static func readConfig() -> LocalConfig {
        var result = LocalConfig()
        let home = FileManager.default.homeDirectoryForCurrentUser
        let path = home.appendingPathComponent(".rent-agent/rent-agent.env")
        guard let text = try? String(contentsOf: path, encoding: .utf8) else { return result }
        for line in text.split(whereSeparator: \.isNewline) {
            let bits = line.split(separator: "=", maxSplits: 1).map(String.init)
            guard bits.count == 2 else { continue }
            var key = bits[0].trimmingCharacters(in: .whitespaces)
            if key.hasPrefix("export ") { key = String(key.dropFirst(7)).trimmingCharacters(in: .whitespaces) }
            let value = bits[1].trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
                .trimmingCharacters(in: .whitespaces)
            if key == "RENT_DEVICE_ID" { result.deviceId = value }
            if key == "RENT_API_BASE" && !value.isEmpty {
                // 旧安装的 env 可能还是已 clientHold 的 mycathe.com；只迁移这个已知旧域名。
                result.apiBase = value.replacingOccurrences(of: "https://mycathe.com", with: "https://mycathe.cn")
            }
        }
        if let override = ProcessInfo.processInfo.environment["RENT_CONSOLE_API_BASE"], !override.isEmpty {
            result.apiBase = override
        }
        return result
    }

    static func processEnvironment(home: URL) -> [String: String] {
        var environment = ProcessInfo.processInfo.environment
        var parts = (environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
            .split(separator: ":").map(String.init)
        for extra in ["/opt/homebrew/bin", "/usr/local/bin"] where !parts.contains(extra) {
            parts.insert(extra, at: 0)
        }
        environment["PATH"] = parts.joined(separator: ":")
        environment["HOME"] = home.path
        return environment
    }

    /// Runs the existing per-cycle agent script once. All stdout/stderr is discarded:
    /// the script's log lines may contain delivery state or server responses, which
    /// must never be shown to the tenant or retained by this process.
    static func runReportProcess() -> ReportRun {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let script = home.appendingPathComponent(".rent-agent/rent-agent.sh")
        guard FileManager.default.isReadableFile(atPath: script.path) else {
            return ReportRun(status: 127, ran: false)
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/bash")
        process.arguments = [script.path]
        process.currentDirectoryURL = home.appendingPathComponent(".rent-agent")
        process.environment = processEnvironment(home: home)
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            return ReportRun(status: 126, ran: false)
        }
        process.waitUntilExit()
        return ReportRun(status: process.terminationStatus, ran: true)
    }

    /// Runs the packaged reset script. `apply == false` is a read-only dry-run.
    /// Only exit status and counts are returned; printed paths are dropped immediately.
    static func runCleanupHelper(apply: Bool) -> CleanupOutcome {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let script = home.appendingPathComponent(".rent-agent/reset-macos.sh")
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: script.path, isDirectory: &isDirectory), !isDirectory.boolValue else {
            return CleanupOutcome(exitCode: 127, timedOut: false, helperMissing: true, parsed: false, passed: false, count: 0)
        }
        let arguments = apply ? ["--apply", "--wipe-user-data"] : ["--dry-run", "--wipe-user-data"]
        let run = runProcessCollectingStdout(
            executable: "/bin/bash",
            arguments: [script.path] + arguments,
            cwd: script.deletingLastPathComponent(),
            timeout: apply ? 240 : 90,
            environment: processEnvironment(home: home)
        )
        let summary = parseResetOutput(run.stdout)
        return CleanupOutcome(
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            helperMissing: false,
            parsed: summary != nil,
            passed: summary?.passed ?? false,
            count: summary?.count ?? 0
        )
    }

    private struct ResetSummary: Decodable {
        let passed: Bool
        let items: [String]?
    }

    private static func parseResetOutput(_ data: Data) -> (passed: Bool, count: Int)? {
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        for line in text.split(whereSeparator: \.isNewline).reversed() {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.hasPrefix("{"), trimmed.hasSuffix("}"), let lineData = trimmed.data(using: .utf8) else { continue }
            if let summary = try? JSONDecoder().decode(ResetSummary.self, from: lineData) {
                return (summary.passed, summary.items?.count ?? 0)
            }
        }
        return nil
    }

    private static func runProcessCollectingStdout(
        executable: String,
        arguments: [String],
        cwd: URL,
        timeout: TimeInterval,
        environment: [String: String]
    ) -> (exitCode: Int32, timedOut: Bool, stdout: Data) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.currentDirectoryURL = cwd
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        let pipe = Pipe()
        process.standardOutput = pipe
        let exitSemaphore = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exitSemaphore.signal() }
        do {
            try process.run()
        } catch {
            return (126, false, Data())
        }
        let box = DataBox()
        let readSemaphore = DispatchSemaphore(value: 0)
        let handle = pipe.fileHandleForReading
        DispatchQueue.global(qos: .utility).async {
            box.data = handle.readDataToEndOfFile()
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
        }
        _ = readSemaphore.wait(timeout: .now() + 10)
        let stillRunning = process.isRunning
        let status: Int32 = stillRunning ? -1 : process.terminationStatus
        return (status, timedOut, box.data)
    }
}

// MARK: - Worker payloads

struct ErrorBody: Codable { let error: String? }
struct LoginBody: Encodable { let password: String; let deviceId: String }
struct LoginResponse: Codable {
    let ok: Bool
    let token: String?
    let expiresAt: Double?
    let serverTime: Double?
    let deviceId: String?
}
struct SettingsPayload: Codable, Sendable { let reportIntervalSeconds: Int; let displayName: String }
struct SettingsBody: Encodable { let deviceId: String; let settings: SettingsPayload; let revision: Int }
struct SavedResponse: Codable { let ok: Bool; let settings: SettingsPayload; let revision: Int }
struct DeviceInfo: Codable {
    let agentVersion: String?
    let heartbeatAt: Double?
    let heartbeatFresh: Bool?
    let hasActiveOrder: Bool?
    let rotatePending: Bool?
}
struct OverviewResponse: Codable {
    let ok: Bool
    let serverTime: Double?
    let device: DeviceInfo
    let settings: SettingsPayload
    let revision: Int
}
struct ActionResultPayload: Codable, Sendable, Equatable {
    let code: String?
    let exitCode: Int?
    let count: Int?
}
struct RemoteAction: Codable, Identifiable, Equatable, Sendable {
    let id: String
    let type: String
    let status: String
    let createdAt: Double
    let expiresAt: Double
    let sensitive: Bool
    let confirmedAt: Double?
    let finishedAt: Double?
    let confirmHint: String?
    let result: ActionResultPayload?
}
struct ActionsResponse: Codable { let ok: Bool; let serverTime: Double?; let actions: [RemoteAction] }
struct ActionEnvelope: Codable { let ok: Bool; let action: RemoteAction?; let duplicate: Bool? }
struct CreateActionBody: Encodable { let deviceId: String; let type: String }
struct ConfirmActionBody: Encodable { let deviceId: String; let actionId: String; let confirmation: String }
struct CancelActionBody: Encodable { let deviceId: String; let actionId: String }
struct ActionResultBody: Codable, Sendable, Equatable {
    let deviceId: String
    let actionId: String
    let status: String
    let code: String
    let exitCode: Int?
    let count: Int?
}
struct APIError: Error, Sendable {
    let status: Int
    let message: String
}

// MARK: - Single instance / window-close behaviour

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var lockFD: Int32 = -1

    func applicationWillFinishLaunching(_ notification: Notification) {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let directory = home.appendingPathComponent(".rent-agent", isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let path = directory.appendingPathComponent("console.lock").path
        let fd = open(path, O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else { return } // 家目录不可写时不因锁失败阻止上报
        if flock(fd, LOCK_EX | LOCK_NB) == 0 {
            lockFD = fd
        } else {
            close(fd)
            // 已有实例持有单实例锁：安静退出，避免两个 GUI 同时跑 rent-agent.sh。
            exit(0)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

// MARK: - View model

@MainActor
final class ConsoleModel: ObservableObject {
    @Published var reportState: ReportState = .idle
    @Published var lastAttempt: Date?
    @Published var lastSuccess: Date?
    @Published var reportIntervalSeconds: Int = 300
    @Published var showingLogin = false
    @Published var password = ""
    @Published var loginError: String?
    @Published var lockNotice: String?
    @Published var isLoggingIn = false
    @Published var unlocked = false
    @Published var overview: OverviewResponse?
    @Published var displayNameDraft = ""
    @Published var intervalDraft = "300"
    @Published var saveMessage: String?
    @Published var isSaving = false
    @Published var actions: [RemoteAction] = []
    @Published var actionMessage: String?
    @Published var confirmPhraseDrafts: [String: String] = [:]
    @Published var actionAwaitingLocalConfirm: RemoteAction?
    @Published var isActing = false
    @Published var isRefreshingActions = false
    @Published var isExecutingLocalAction = false

    private var token: String?
    private var sessionExpiresAt: Date?
    private var reportingTask: Task<Void, Never>?
    private var actionPollTask: Task<Void, Never>?
    private var sessionExpiryTask: Task<Void, Never>?
    private var runningReport = false
    private var loginAttemptID: UUID?
    private var handledActionIDs: Set<String> = []
    private var pendingResultPosts: [ActionResultBody] = []
    let config: LocalConfig

    init() {
        self.config = ConsoleSupport.readConfig()
        let defaults = UserDefaults.standard
        let storedInterval = defaults.integer(forKey: "reportIntervalSeconds")
        if (60...3600).contains(storedInterval) { self.reportIntervalSeconds = storedInterval }
        if let data = defaults.data(forKey: "consolePendingActionResults"),
           let saved = try? JSONDecoder().decode([ActionResultBody].self, from: data) {
            self.pendingResultPosts = saved.filter { $0.deviceId == self.config.deviceId }
        }
        if let ids = defaults.stringArray(forKey: "consoleHandledActionIDs") {
            self.handledActionIDs = Set(ids.prefix(60))
        }
    }

    // MARK: Derived action state

    var pendingConfirmationActions: [RemoteAction] {
        actions.filter { $0.status == "pending" && !handledActionIDs.contains($0.id) }
    }

    var cleanupActionsAwaitingLocalConfirm: [RemoteAction] {
        actions.filter { $0.status == "queued" && $0.type == "cleanup_user_data" && !handledActionIDs.contains($0.id) }
    }

    var recentFinishedActions: [RemoteAction] {
        Array(actions.filter { $0.status != "pending" && $0.status != "queued" }.prefix(3))
    }

    func hasActiveAction(_ type: String) -> Bool {
        actions.contains { ($0.status == "pending" || $0.status == "queued") && $0.type == type && !handledActionIDs.contains($0.id) }
    }

    // MARK: Scheduling / reporting

    func startReporting() {
        guard reportingTask == nil else { return }
        reportingTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                _ = await self.performReport()
                if Task.isCancelled { break }
                let delay = self.reportIntervalSeconds
                do {
                    try await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000)
                } catch { break }
            }
        }
    }

    @discardableResult
    func performReport() async -> ReportRun? {
        guard !runningReport else { return nil }
        runningReport = true
        reportState = .reporting
        lastAttempt = Date()
        let run = await Task.detached(priority: .utility) { ConsoleSupport.runReportProcess() }.value
        runningReport = false
        if run.status == 0 {
            reportState = .healthy
            lastSuccess = Date()
        } else if run.status == 2 {
            reportState = .authProblem
        } else {
            reportState = .unreachable
        }
        return run
    }

    func restartSchedule(seconds: Int) {
        let normalized = max(60, min(3600, seconds))
        reportIntervalSeconds = normalized
        reportingTask?.cancel()
        reportingTask = nil
        startReporting()
    }

    private func applyServerInterval(_ seconds: Int) {
        guard (60...3600).contains(seconds), seconds != reportIntervalSeconds else { return }
        UserDefaults.standard.set(seconds, forKey: "reportIntervalSeconds")
        restartSchedule(seconds: seconds)
    }

    // MARK: Networking

    private func endpoint(_ path: String, query: [URLQueryItem] = []) -> URL? {
        guard var components = URLComponents(string: config.apiBase),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty else { return nil }
        components.query = nil
        components.fragment = nil
        var basePath = components.path
        while basePath.hasSuffix("/") { basePath.removeLast() }
        components.path = basePath + "/rent/api/" + path
        if !query.isEmpty { components.queryItems = query }
        return components.url
    }

    private func apiRequest<T: Decodable>(
        _ method: String,
        path: String,
        query: [URLQueryItem] = [],
        token: String? = nil,
        body: Data? = nil
    ) async throws -> T {
        guard let url = endpoint(path, query: query) else {
            throw APIError(status: 0, message: "配置地址必须使用 HTTPS")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "accept")
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = body
        }
        let result: (Data, URLResponse)
        do {
            result = try await URLSession.shared.data(for: request)
        } catch {
            throw APIError(status: 0, message: "无法连接配置服务，请检查网络")
        }
        let data = result.0
        let response = result.1
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else {
            let serverMessage = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error ?? ""
            throw APIError(status: code, message: serverMessage.isEmpty ? "服务暂不可用（HTTP \(code)）" : serverMessage)
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIError(status: 0, message: "服务返回格式异常")
        }
    }

    // MARK: Login / lock

    func login() async {
        let submitted = password
        password = ""
        loginError = nil
        lockNotice = nil
        guard !submitted.isEmpty else { loginError = "请输入配置密码"; return }
        guard !config.deviceId.isEmpty else { loginError = "缺少设备编号，请先完成代理配置"; return }
        guard endpoint("config/session") != nil else { loginError = "配置地址必须使用 HTTPS"; return }
        let attempt = UUID()
        loginAttemptID = attempt
        isLoggingIn = true
        defer { isLoggingIn = false }
        do {
            let requestBody = try JSONEncoder().encode(LoginBody(password: submitted, deviceId: config.deviceId))
            let response: LoginResponse = try await apiRequest("POST", path: "config/session", body: requestBody)
            guard loginAttemptID == attempt, showingLogin else { return }
            guard response.ok, let received = response.token, response.deviceId == config.deviceId else {
                loginError = "登录响应无效"
                return
            }
            let ttl: TimeInterval
            if let expiresAt = response.expiresAt, let serverTime = response.serverTime {
                let seconds = (expiresAt - serverTime) / 1000
                guard seconds > 5, seconds <= 7200 else { loginError = "登录响应无效"; return }
                ttl = seconds
            } else if let expiresAt = response.expiresAt {
                let seconds = expiresAt / 1000 - Date().timeIntervalSince1970
                guard seconds > 1, seconds <= 7200 else { loginError = "登录响应无效"; return }
                ttl = seconds
            } else {
                loginError = "登录响应无效"
                return
            }
            token = received
            sessionExpiresAt = Date().addingTimeInterval(ttl)
            unlocked = true
            showingLogin = false
            lockNotice = nil
            loginAttemptID = nil
            actionMessage = nil
            confirmPhraseDrafts = [:]
            scheduleSessionExpiry()
            startActionPolling()
            _ = await loadOverview()
            await refreshActions()
        } catch let error as APIError {
            guard loginAttemptID == attempt else { return }
            loginError = error.message
        } catch {
            guard loginAttemptID == attempt else { return }
            loginError = "无法连接配置服务，请检查网络"
        }
    }

    func cancelLogin() {
        password = ""
        loginError = nil
        lockNotice = nil
        loginAttemptID = nil
        showingLogin = false
    }

    private func scheduleSessionExpiry() {
        sessionExpiryTask?.cancel()
        sessionExpiryTask = nil
        guard let expiresAt = sessionExpiresAt else { return }
        let remaining = expiresAt.timeIntervalSinceNow
        if remaining <= 0 {
            lock(reason: "配置会话已过期，已自动锁定")
            return
        }
        sessionExpiryTask = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: UInt64(max(1, remaining) * 1_000_000_000))
            } catch { return }
            guard !Task.isCancelled, let strongSelf = self, strongSelf.token != nil else { return }
            strongSelf.lock(reason: "配置会话已过期，已自动锁定")
        }
    }

    /// Drops the in-memory session and all unlocked UI. Reporting is intentionally
    /// untouched: closing the window or locking the console must not stop reporting.
    func lock(reason: String? = nil) {
        token = nil
        sessionExpiresAt = nil
        sessionExpiryTask?.cancel()
        sessionExpiryTask = nil
        actionPollTask?.cancel()
        actionPollTask = nil
        unlocked = false
        overview = nil
        actions = []
        actionAwaitingLocalConfirm = nil
        confirmPhraseDrafts = [:]
        actionMessage = nil
        password = ""
        loginError = nil
        loginAttemptID = nil
        displayNameDraft = ""
        intervalDraft = String(reportIntervalSeconds)
        saveMessage = nil
        showingLogin = false
        lockNotice = reason
    }

    // MARK: Overview / settings

    @discardableResult
    func loadOverview() async -> Bool {
        guard unlocked, let token = self.token else { return false }
        saveMessage = nil
        do {
            let body: OverviewResponse = try await apiRequest(
                "GET",
                path: "config/overview",
                query: [URLQueryItem(name: "deviceId", value: config.deviceId)],
                token: token
            )
            guard unlocked, self.token == token else { return false }
            guard body.ok else { saveMessage = "读取配置失败，请稍后重试"; return false }
            overview = body
            displayNameDraft = body.settings.displayName
            intervalDraft = String(body.settings.reportIntervalSeconds)
            applyServerInterval(body.settings.reportIntervalSeconds)
            return true
        } catch let error as APIError {
            guard unlocked, self.token == token else { return false }
            if error.status == 401 { lock(reason: "配置会话已过期，请重新验证"); return false }
            saveMessage = error.message
            return false
        } catch {
            guard unlocked, self.token == token else { return false }
            saveMessage = "读取配置失败，请稍后重试"
            return false
        }
    }

    func saveSettings() async {
        guard unlocked, let token = self.token, let current = overview else { return }
        guard let interval = Int(intervalDraft), (60...3600).contains(interval) else {
            saveMessage = "上报间隔需为 60–3600 秒整数"
            return
        }
        guard endpoint("config/settings") != nil else { saveMessage = "配置地址必须使用 HTTPS"; return }
        isSaving = true
        defer { isSaving = false }
        do {
            let payload = SettingsBody(
                deviceId: config.deviceId,
                settings: SettingsPayload(reportIntervalSeconds: interval, displayName: displayNameDraft),
                revision: current.revision
            )
            let data = try JSONEncoder().encode(payload)
            let saved: SavedResponse = try await apiRequest("POST", path: "config/settings", token: token, body: data)
            guard unlocked, self.token == token else { return }
            guard saved.ok else { saveMessage = "保存失败，请稍后重试"; return }
            UserDefaults.standard.set(saved.settings.reportIntervalSeconds, forKey: "reportIntervalSeconds")
            restartSchedule(seconds: saved.settings.reportIntervalSeconds)
            let refreshed = await loadOverview()
            guard unlocked, self.token == token else { return }
            saveMessage = refreshed ? "已保存" : (saveMessage ?? "配置已保存，但刷新概览失败，请稍后重试")
        } catch let error as APIError {
            guard unlocked, self.token == token else { return }
            if error.status == 401 { lock(reason: "配置会话已过期，请重新验证"); return }
            saveMessage = error.message
        } catch {
            guard unlocked, self.token == token else { return }
            saveMessage = "保存失败，请稍后重试"
        }
    }

    // MARK: Controlled action queue

    func createAction(type: String) async {
        guard unlocked, let token = self.token, !isActing else { return }
        guard !hasActiveAction(type) else { actionMessage = "已有同类待处理动作"; return }
        isActing = true
        defer { isActing = false }
        actionMessage = nil
        do {
            let data = try JSONEncoder().encode(CreateActionBody(deviceId: config.deviceId, type: type))
            let response: ActionEnvelope = try await apiRequest("POST", path: "config/actions", token: token, body: data)
            guard unlocked, self.token == token else { return }
            guard response.ok else { actionMessage = "动作请求未被接受"; return }
            switch type {
            case "cleanup_user_data":
                actionMessage = "已创建清理请求：需在下方输入服务端确认口令批准，批准后仍不会自动执行"
            default:
                actionMessage = "已提交动作请求"
            }
            await refreshActions()
        } catch let error as APIError {
            guard unlocked, self.token == token else { return }
            if error.status == 401 { lock(reason: "配置会话已过期，请重新验证"); return }
            actionMessage = error.message
        } catch {
            actionMessage = "动作请求失败，请稍后重试"
        }
    }

    func confirmAction(_ action: RemoteAction) async {
        guard unlocked, let token = self.token, !isActing else { return }
        let phrase = confirmPhraseDrafts[action.id] ?? ""
        guard !phrase.isEmpty else { actionMessage = "请输入服务端确认口令"; return }
        isActing = true
        defer { isActing = false }
        do {
            let data = try JSONEncoder().encode(ConfirmActionBody(deviceId: config.deviceId, actionId: action.id, confirmation: phrase))
            let response: ActionEnvelope = try await apiRequest("POST", path: "config/actions/confirm", token: token, body: data)
            guard unlocked, self.token == token else { return }
            guard response.ok else { actionMessage = "批准失败，请稍后重试"; return }
            confirmPhraseDrafts[action.id] = nil
            actionMessage = action.type == "cleanup_user_data"
                ? "已批准清理请求，仍不会自动执行；请在下方再次确认本地执行"
                : "已批准，等待本机处理"
            await refreshActions()
        } catch let error as APIError {
            guard unlocked, self.token == token else { return }
            if error.status == 401 { lock(reason: "配置会话已过期，请重新验证"); return }
            actionMessage = error.message
            if error.status == 404 || error.status == 409 { await refreshActions() }
        } catch {
            actionMessage = "网络异常，请稍后重试"
        }
    }

    func cancelAction(_ action: RemoteAction) async {
        guard unlocked, let token = self.token, !isActing else { return }
        isActing = true
        defer { isActing = false }
        do {
            let data = try JSONEncoder().encode(CancelActionBody(deviceId: config.deviceId, actionId: action.id))
            let _: ActionEnvelope = try await apiRequest("POST", path: "config/actions/cancel", token: token, body: data)
            guard unlocked, self.token == token else { return }
            confirmPhraseDrafts[action.id] = nil
            actionMessage = "已取消该动作"
            await refreshActions()
        } catch let error as APIError {
            guard unlocked, self.token == token else { return }
            if error.status == 401 { lock(reason: "配置会话已过期，请重新验证"); return }
            actionMessage = error.message
            await refreshActions()
        } catch {
            actionMessage = "网络异常，取消结果未确认"
        }
    }

    private func startActionPolling() {
        actionPollTask?.cancel()
        actionPollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.refreshActions()
                if Task.isCancelled { break }
                do {
                    try await Task.sleep(nanoseconds: 5_000_000_000)
                } catch { break }
            }
        }
    }

    private func fetchActions(token: String) async throws -> [RemoteAction] {
        let response: ActionsResponse = try await apiRequest(
            "GET",
            path: "config/actions",
            query: [URLQueryItem(name: "deviceId", value: config.deviceId)],
            token: token
        )
        guard response.ok else { throw APIError(status: 0, message: "动作列表读取失败") }
        return response.actions
    }

    private func refreshActions() async {
        guard unlocked, let token = self.token, !isRefreshingActions else { return }
        isRefreshingActions = true
        defer { isRefreshingActions = false }
        await flushPendingReports(using: token)
        guard unlocked, self.token == token else { return }
        do {
            let listed = try await fetchActions(token: token)
            guard unlocked, self.token == token else { return }
            actions = listed
            let changed = await handleQueuedActions(listed, token: token)
            guard unlocked, self.token == token else { return }
            if changed {
                let refreshed = try await fetchActions(token: token)
                guard unlocked, self.token == token else { return }
                actions = refreshed
            }
        } catch let error as APIError {
            guard unlocked, self.token == token else { return }
            if error.status == 401 { lock(reason: "配置会话已过期，请重新验证") }
        } catch { }
    }

    /// Safe actions are executed here. `cleanup_user_data` is deliberately skipped:
    /// it only runs from an explicit local confirmation in the unlocked UI.
    private func handleQueuedActions(_ listed: [RemoteAction], token: String) async -> Bool {
        var changed = false
        for action in listed where action.status == "queued" && !handledActionIDs.contains(action.id) {
            guard unlocked, self.token == token else { break }
            switch action.type {
            case "refresh_report":
                guard let run = await performReport() else { continue }
                let ok = run.status == 0
                let code = ok ? "report_ok" : (run.status == 2 ? "report_auth_failed" : "report_failed")
                await recordOutcome(action, status: ok ? "succeeded" : "failed", code: code, exitCode: Int(run.status), count: nil, using: token)
                actionMessage = ok ? "服务端请求的立即上报已完成" : "服务端请求的立即上报失败"
                changed = true
            case "cleanup_preview":
                let outcome = await Task.detached(priority: .utility) { ConsoleSupport.runCleanupHelper(apply: false) }.value
                guard unlocked, self.token == token else { return changed }
                let ok = !outcome.helperMissing && !outcome.timedOut && outcome.exitCode == 0 && outcome.parsed
                let code: String
                if outcome.helperMissing { code = "helper_missing" }
                else if outcome.timedOut { code = "preview_timeout" }
                else if ok { code = "preview_ok" }
                else { code = "preview_failed" }
                await recordOutcome(action, status: ok ? "succeeded" : "failed", code: code, exitCode: Int(outcome.exitCode), count: outcome.count, using: token)
                if ok { actionMessage = "清理预览完成：计划处理 \(outcome.count) 项（只读，未删除任何文件）" }
                else if outcome.helperMissing { actionMessage = "本机缺少 reset-macos.sh，未执行预览" }
                else { actionMessage = "清理预览失败，未删除任何文件" }
                changed = true
            case "reinstall_tools":
                // 本地受管重装助手尚未接入：明确失败，不执行任何命令、不弹管理员授权。
                await recordOutcome(action, status: "failed", code: "not_implemented", exitCode: nil, count: nil, using: token)
                actionMessage = "重装工具尚未接入本地受管助手，未执行任何操作"
                changed = true
            case "cleanup_user_data":
                continue
            default:
                continue
            }
            guard unlocked, self.token == token else { break }
        }
        return changed
    }

    /// User clicked the alert's destructive confirmation for an already approved
    /// cleanup action. Re-read the server first so a cancelled/expired action can
    /// never run from a stale UI. If the state cannot be confirmed, do not run.
    func confirmLocalCleanup() {
        guard let action = actionAwaitingLocalConfirm else { return }
        actionAwaitingLocalConfirm = nil
        guard unlocked, let token = self.token else {
            actionMessage = "配置已锁定，未执行本地清理"
            return
        }
        guard action.type == "cleanup_user_data" else { return }
        guard !isExecutingLocalAction, !handledActionIDs.contains(action.id) else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                let latest = try await self.fetchActions(token: token)
                guard self.unlocked, self.token == token else { return }
                self.actions = latest
                guard latest.contains(where: { $0.id == action.id && $0.status == "queued" }),
                      !self.handledActionIDs.contains(action.id) else {
                    self.actionMessage = "动作已过期、已取消或已处理，未执行本地清理"
                    return
                }
                await self.runLocalCleanup(action, token: token)
            } catch let error as APIError {
                if error.status == 401 {
                    self.lock(reason: "配置会话已过期，未执行本地清理")
                } else {
                    self.actionMessage = "无法确认动作状态，未执行本地清理"
                }
            } catch {
                self.actionMessage = "无法确认动作状态，未执行本地清理"
            }
        }
    }

    private func runLocalCleanup(_ action: RemoteAction, token: String) async {
        guard !isExecutingLocalAction, !handledActionIDs.contains(action.id) else { return }
        isExecutingLocalAction = true
        actionMessage = "正在执行本地清理…"
        defer { isExecutingLocalAction = false }
        let outcome = await Task.detached(priority: .utility) { ConsoleSupport.runCleanupHelper(apply: true) }.value
        let ok = outcome.exitCode == 0 && !outcome.timedOut && outcome.parsed && outcome.passed
        let code: String
        if outcome.helperMissing { code = "helper_missing" }
        else if outcome.timedOut { code = "cleanup_timeout" }
        else if ok { code = "cleanup_ok" }
        else { code = "cleanup_failed" }
        await recordOutcome(action, status: ok ? "succeeded" : "failed", code: code, exitCode: Int(outcome.exitCode), count: outcome.count, using: token)
        let finalMessage: String
        if outcome.helperMissing { finalMessage = "本机缺少 reset-macos.sh，未执行清理" }
        else if outcome.timedOut { finalMessage = "本地清理超时，结果未知；请人工核对，不要直接重复执行" }
        else if ok { finalMessage = "本地清理完成：已处理 \(outcome.count) 项" }
        else { finalMessage = "本地清理未完成或存在残留（\(code)），请人工核对" }
        actionMessage = finalMessage
        if unlocked, self.token == token { await refreshActions() }
    }

    private func recordOutcome(_ action: RemoteAction, status: String, code: String, exitCode: Int?, count: Int?, using token: String) async {
        guard !handledActionIDs.contains(action.id) else { return }
        handledActionIDs.insert(action.id)
        if handledActionIDs.count > 60 {
            handledActionIDs = Set(Array(handledActionIDs).suffix(60))
        }
        pendingResultPosts.append(ActionResultBody(deviceId: config.deviceId, actionId: action.id, status: status, code: code, exitCode: exitCode, count: count))
        persistActionState()
        await flushPendingReports(using: token)
    }

    private func persistActionState() {
        let defaults = UserDefaults.standard
        if pendingResultPosts.isEmpty {
            defaults.removeObject(forKey: "consolePendingActionResults")
        } else if let data = try? JSONEncoder().encode(pendingResultPosts) {
            defaults.set(data, forKey: "consolePendingActionResults")
        }
        defaults.set(Array(Array(handledActionIDs).suffix(60)), forKey: "consoleHandledActionIDs")
    }

    private func flushPendingReports(using explicitToken: String? = nil) async {
        guard let token = explicitToken ?? self.token else { return }
        if explicitToken == nil && !unlocked { return }
        guard !pendingResultPosts.isEmpty else { return }
        let snapshot = pendingResultPosts
        pendingResultPosts = []
        var retry: [ActionResultBody] = []
        for (index, report) in snapshot.enumerated() {
            do {
                let data = try JSONEncoder().encode(report)
                let _: ActionEnvelope = try await apiRequest("POST", path: "config/actions/result", token: token, body: data)
            } catch let error as APIError {
                if error.status == 401 {
                    retry.append(contentsOf: snapshot[index...])
                    pendingResultPosts = retry + pendingResultPosts
                    persistActionState()
                    if explicitToken == nil { lock(reason: "配置会话已过期，请重新验证") }
                    return
                }
                if error.status == 400 || error.status == 404 || error.status == 409 { continue }
                retry.append(report)
            } catch {
                retry.append(report)
            }
        }
        pendingResultPosts = retry + pendingResultPosts
        persistActionState()
    }
}

// MARK: - Text helpers

enum ActionText {
    static func label(_ type: String) -> String {
        switch type {
        case "refresh_report": return "立即上报"
        case "cleanup_preview": return "清理预览（只读）"
        case "cleanup_user_data": return "清理用户级数据"
        case "reinstall_tools": return "重装工具"
        default: return "未识别动作"
        }
    }

    static func resultText(_ action: RemoteAction) -> String {
        let code = action.result?.code ?? ""
        switch action.status {
        case "queued": return "已排队，等待本机处理"
        case "pending": return "等待服务端确认"
        case "cancelled": return "已取消"
        case "expired": return "已过期"
        case "succeeded":
            if code == "preview_ok", let count = action.result?.count { return "预览完成：计划 \(count) 项（未删除）" }
            if code == "cleanup_ok", let count = action.result?.count { return "清理完成：处理 \(count) 项" }
            if code == "report_ok" { return "上报成功" }
            return "已完成"
        case "failed":
            switch code {
            case "not_implemented": return "未执行：本机尚未接入受管重装助手"
            case "helper_missing": return "未执行：缺少本地脚本"
            case "cleanup_timeout", "preview_timeout": return "超时，结果未知"
            case "report_auth_failed": return "上报失败：设备认证异常"
            case "report_failed": return "上报失败"
            case "cleanup_failed": return "清理未完成或有残留，请人工核对"
            case "preview_failed": return "预览失败（未删除）"
            default: return "失败"
            }
        default: return action.status
        }
    }
}

enum ConsoleFormat {
    static func date(_ date: Date?) -> String {
        guard let date else { return "尚未完成" }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "MM月dd日 HH:mm:ss"
        return formatter.string(from: date)
    }

    static func heartbeat(_ milliseconds: Double?) -> String {
        guard let milliseconds else { return "尚未完成" }
        return date(Date(timeIntervalSince1970: milliseconds / 1000))
    }
}

// MARK: - App

@main
@MainActor
struct RentConsoleApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var model = ConsoleModel()

    var body: some Scene {
        WindowGroup("CATHE RENTAL · 租赁设备") {
            RootView(model: model)
        }
        .windowResizability(.contentSize)
    }
}

@MainActor
struct RootView: View {
    @ObservedObject var model: ConsoleModel

    var body: some View {
        Group {
            if model.unlocked {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        header
                        statusSection
                        Divider()
                        UnlockedPanel(model: model)
                    }
                    .padding(28)
                }
                .frame(width: 640, height: 720)
            } else {
                VStack(alignment: .leading, spacing: 18) {
                    header
                    Divider()
                    statusSection
                    minimalFooter
                }
                .padding(28)
                .frame(width: 560)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .onAppear { model.startReporting() }
        .onDisappear { model.lock(reason: nil) }
        .sheet(isPresented: $model.showingLogin) {
            LoginSheet(model: model)
        }
        .alert("确认清理用户级数据？", isPresented: localConfirmBinding) {
            Button("取消", role: .cancel) { model.actionAwaitingLocalConfirm = nil }
            Button("确认清理（不可撤销）", role: .destructive) { model.confirmLocalCleanup() }
        } message: {
            Text("将运行本机 reset-macos.sh --apply --wipe-user-data，删除当前租客账户的文稿、下载、桌面、影片、音乐、图片以及登录态等用户级数据。不会抹除整盘，也不会关闭正在运行的应用；请仅在已退租、下一次交付前执行。")
        }
    }

    private var localConfirmBinding: Binding<Bool> {
        Binding(
            get: { model.actionAwaitingLocalConfirm != nil },
            set: { if !$0 { model.actionAwaitingLocalConfirm = nil } }
        )
    }

    private var header: some View {
        HStack(spacing: 13) {
            Image(systemName: "desktopcomputer").font(.system(size: 30)).foregroundStyle(.cyan)
            VStack(alignment: .leading, spacing: 2) {
                Text("CATHE RENTAL").font(.headline)
                Text("Mac 租赁设备").font(.largeTitle.bold())
            }
            Spacer()
        }
    }

    private var statusSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Circle().fill(stateColor).frame(width: 11, height: 11)
                Text(stateText).font(.title2.weight(.semibold))
                Spacer()
                if model.reportState == .reporting { ProgressView().controlSize(.small) }
            }
            HStack {
                Text("最近成功上报").foregroundStyle(.secondary)
                Spacer()
                Text(ConsoleFormat.date(model.lastSuccess)).monospacedDigit()
            }
        }
    }

    private var minimalFooter: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("本页只显示运行状态。配置、指标和任务信息需要管理员验证后查看。")
                .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("进入配置") { model.showingLogin = true }.buttonStyle(.borderedProminent)
                Button("立即检查一次") { Task { _ = await model.performReport() } }.disabled(model.reportState == .reporting)
                Spacer()
            }
        }
    }

    private var stateText: String {
        switch model.reportState {
        case .idle: return "正在准备"
        case .reporting: return "正在上报"
        case .healthy: return "上报运行中"
        case .authProblem: return "设备认证异常，请联系管理员"
        case .unreachable: return "暂时无法连接服务器"
        }
    }

    private var stateColor: Color {
        switch model.reportState {
        case .healthy: return .green
        case .authProblem: return .orange
        case .unreachable: return .red
        default: return .gray
        }
    }
}

@MainActor
struct LoginSheet: View {
    @ObservedObject var model: ConsoleModel

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("管理员配置验证", systemImage: "lock.shield").font(.title2.bold())
            Text("请输入专用配置密码。密码提交到 Cloudflare 服务端验证，不保存到本机，也不会出现在日志中。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let notice = model.lockNotice, model.loginError == nil {
                Text(notice).font(.footnote).foregroundStyle(.secondary)
            }
            SecureField("配置密码", text: $model.password)
                .textFieldStyle(.roundedBorder)
                .onSubmit { Task { await model.login() } }
                .disabled(model.isLoggingIn)
            if let error = model.loginError {
                Text(error).font(.callout).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                if model.isLoggingIn { ProgressView().controlSize(.small) }
                Spacer()
                Button("取消") { model.cancelLogin() }.disabled(model.isLoggingIn)
                Button("验证并进入") { Task { await model.login() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.isLoggingIn || model.password.isEmpty)
            }
        }
        .padding(26)
        .frame(width: 450)
        .interactiveDismissDisabled(model.isLoggingIn)
    }
}

@MainActor
struct UnlockedPanel: View {
    @ObservedObject var model: ConsoleModel

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("已解锁 · 运维配置").font(.headline)
                Spacer()
                Button("锁定并清除会话") { model.lock() }.buttonStyle(.link)
            }
            if let info = model.overview {
                Text("代理版本 \(info.device.agentVersion ?? "未知") · 最近服务端心跳 \(ConsoleFormat.heartbeat(info.device.heartbeatAt))")
                    .font(.caption).foregroundStyle(.secondary)
                Text("设备在租：\(info.device.hasActiveOrder == true ? "是" : "否") · 换码待办：\(info.device.rotatePending == true ? "有" : "无")")
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                ProgressView().controlSize(.small)
            }
            VStack(alignment: .leading, spacing: 8) {
                Text("基础设置").font(.subheadline.weight(.semibold))
                TextField("设备名称（最多 64 字符）", text: $model.displayNameDraft)
                TextField("上报间隔（60–3600 秒）", text: $model.intervalDraft)
            }
            .textFieldStyle(.roundedBorder)
            HStack {
                if let message = model.saveMessage {
                    Text(message).font(.footnote).foregroundStyle(message == "已保存" ? Color.green : Color.orange)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Button("刷新") { Task { _ = await model.loadOverview() } }
                Button("保存配置") { Task { await model.saveSettings() } }.disabled(model.isSaving)
            }
            Divider()
            actionSection
        }
    }

    private var actionSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("受控动作").font(.subheadline.weight(.semibold))
            Text("动作由服务端记录；清理与重装不会自动执行，必须在本机再次确认。清理仅作用于当前租客账户的用户级数据，不是整盘抹除。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button("请求立即上报") { Task { await model.createAction(type: "refresh_report") } }
                    .disabled(model.isActing || model.hasActiveAction("refresh_report"))
                Button("清理预览（只读）") { Task { await model.createAction(type: "cleanup_preview") } }
                    .disabled(model.isActing || model.hasActiveAction("cleanup_preview"))
                Button("请求清理用户数据…") { Task { await model.createAction(type: "cleanup_user_data") } }
                    .disabled(model.isActing || model.hasActiveAction("cleanup_user_data"))
                Spacer()
                Text("重装工具：尚未接入").font(.caption).foregroundStyle(.secondary)
            }
            if let message = model.actionMessage {
                Text(message).font(.footnote).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            pendingConfirmationSection
            localCleanupSection
            recentSection
        }
    }

    @ViewBuilder
    private var pendingConfirmationSection: some View {
        let pending = model.pendingConfirmationActions
        if !pending.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("等待服务端确认口令").font(.subheadline.weight(.semibold))
                ForEach(pending) { action in
                    PendingActionRow(model: model, action: action)
                }
            }
        }
    }

    @ViewBuilder
    private var localCleanupSection: some View {
        let waiting = model.cleanupActionsAwaitingLocalConfirm
        if !waiting.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("等待本机确认（不会自动执行）").font(.subheadline.weight(.semibold)).foregroundStyle(.orange)
                ForEach(waiting) { action in
                    LocalCleanupRow(model: model, action: action)
                }
            }
        }
    }

    @ViewBuilder
    private var recentSection: some View {
        let recent = model.recentFinishedActions
        if !recent.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("最近动作").font(.subheadline.weight(.semibold))
                ForEach(recent) { action in
                    HStack(alignment: .firstTextBaseline) {
                        Text(ActionText.label(action.type)).font(.caption)
                        Spacer()
                        Text(ActionText.resultText(action)).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}

@MainActor
private struct PendingActionRow: View {
    @ObservedObject var model: ConsoleModel
    let action: RemoteAction

    private var hint: String { action.confirmHint ?? "" }
    private var draft: String { model.confirmPhraseDrafts[action.id] ?? "" }
    private var phraseBinding: Binding<String> {
        Binding(
            get: { model.confirmPhraseDrafts[action.id] ?? "" },
            set: { model.confirmPhraseDrafts[action.id] = $0 }
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("\(ActionText.label(action.type))：请输入 \(hint) 后批准").font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                TextField("确认口令", text: phraseBinding)
                    .textFieldStyle(.roundedBorder)
                    .disabled(model.isActing)
                Button("批准") { Task { await model.confirmAction(action) } }
                    .disabled(model.isActing || hint.isEmpty || draft != hint)
                Button("取消") { Task { await model.cancelAction(action) } }
                    .disabled(model.isActing)
            }
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor))
        .cornerRadius(8)
    }
}

@MainActor
private struct LocalCleanupRow: View {
    @ObservedObject var model: ConsoleModel
    let action: RemoteAction

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("清理用户级数据已获服务端批准。点击下方按钮后还会弹出二次确认；确认后才会在本机运行 reset-macos.sh --apply --wipe-user-data。")
                .font(.caption).fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("执行本地清理…") { model.actionAwaitingLocalConfirm = action }
                    .buttonStyle(.borderedProminent)
                    .tint(.red)
                    .disabled(model.isExecutingLocalAction || model.isRefreshingActions)
                Button("取消该动作") { Task { await model.cancelAction(action) } }
                    .disabled(model.isActing || model.isExecutingLocalAction)
                if model.isExecutingLocalAction { ProgressView().controlSize(.small) }
            }
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor))
        .cornerRadius(8)
    }
}
