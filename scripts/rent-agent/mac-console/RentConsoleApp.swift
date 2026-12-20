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
    let selection: [String]?
    let result: ActionResultPayload?
}
struct ActionsResponse: Codable { let ok: Bool; let serverTime: Double?; let actions: [RemoteAction] }
struct ActionEnvelope: Codable { let ok: Bool; let action: RemoteAction?; let duplicate: Bool? }
struct CreateActionBody: Encodable { let deviceId: String; let type: String; let selection: [String]? }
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
    @Published var localActionToConfirm: RemoteAction?
    @Published var isActing = false
    @Published var isRefreshingActions = false
    @Published var isExecutingLocalAction = false
    // Tools / reconfigure / factory-reset management surface (unlocked admin only).
    @Published var tools: [ManagedTool] = []
    @Published var toolSelection: Set<String> = Set(ConsoleRuntime.toolIds)
    @Published var toolsLoading = false
    @Published var toolsMessage: String?
    @Published var bundleDirDraft = ""
    @Published var bundleDirSaved = ""
    @Published var reconfigureDeviceId = ""
    @Published var reconfigureToken = ""
    @Published var reconfigurePassword = ""
    @Published var reconfigureMessage: String?
    @Published var isReconfiguring = false
    @Published var showReconfigureConfirm = false
    @Published var factoryPlanReady = false
    @Published var factoryPlanId = ""
    @Published var factoryCanApply = false
    @Published var factoryPlanBlockers: [String] = []
    @Published var factoryStages: [String: String] = [:]
    @Published var factoryStageDetails: [String: String] = [:]
    @Published var factoryMessage: String?
    @Published var factoryPlanBusy = false
    @Published var factoryAwaitingCredentials = false
    @Published var factoryRunId = ""
    @Published var factoryStateDir = ""
    @Published var factoryCredentialStatusFile = ""
    @Published var factoryCredentialActionId = ""
    @Published var factoryCredentialDeviceId = ""
    @Published var factoryCredentialToken = ""
    @Published var factoryPassword = ""
    @Published var factoryLocalPhrase = ""
    @Published var isFactoryWorking = false

    private var token: String?
    private var sessionExpiresAt: Date?
    private var reportingTask: Task<Void, Never>?
    private var actionPollTask: Task<Void, Never>?
    private var sessionExpiryTask: Task<Void, Never>?
    private var runningReport = false
    private var loginAttemptID: UUID?
    private var handledActionIDs: Set<String> = []
    private var pendingResultPosts: [ActionResultBody] = []
    private var lastKnownDeviceId = ""
    private(set) var config: LocalConfig

    init() {
        let defaults = UserDefaults.standard
        var loaded = ConsoleSupport.readConfig()
        let savedLastDevice = defaults.string(forKey: "consoleLastDeviceId") ?? ""
        if loaded.deviceId.isEmpty && !savedLastDevice.isEmpty {
            // env 被从零清理删除后仍允许用上次设备编号重新解锁，以继续输入新凭据。
            loaded.deviceId = savedLastDevice
        }
        self.config = loaded
        self.lastKnownDeviceId = loaded.deviceId
        if !loaded.deviceId.isEmpty { defaults.set(loaded.deviceId, forKey: "consoleLastDeviceId") }
        self.reconfigureDeviceId = loaded.deviceId
        self.bundleDirSaved = defaults.string(forKey: "consoleBundleDir") ?? ""
        self.bundleDirDraft = self.bundleDirSaved
        let storedInterval = defaults.integer(forKey: "reportIntervalSeconds")
        if (60...3600).contains(storedInterval) { self.reportIntervalSeconds = storedInterval }
        if let data = defaults.data(forKey: "consolePendingActionResults"),
           let saved = try? JSONDecoder().decode([ActionResultBody].self, from: data) {
            self.pendingResultPosts = saved.filter { $0.deviceId == loaded.deviceId }
        }
        if let ids = defaults.stringArray(forKey: "consoleHandledActionIDs") {
            self.handledActionIDs = Set(ids.prefix(60))
        }
        if let data = defaults.data(forKey: "consoleFactoryPending"),
           let pending = try? JSONDecoder().decode(FactoryPendingRun.self, from: data) {
            self.factoryAwaitingCredentials = true
            self.factoryRunId = pending.runId
            self.factoryStateDir = pending.stateDir
            self.factoryCredentialStatusFile = pending.credentialStatusFile
            self.factoryCredentialActionId = pending.actionId
            self.factoryStages = pending.stages
        }
    }

    // MARK: Derived action state

    var pendingConfirmationActions: [RemoteAction] {
        actions.filter { $0.status == "pending" && !handledActionIDs.contains($0.id) }
    }

    var cleanupActionsAwaitingLocalConfirm: [RemoteAction] {
        actions.filter { $0.status == "queued" && $0.type == "cleanup_user_data" && !handledActionIDs.contains($0.id) }
    }

    var reinstallActionsAwaitingLocalConfirm: [RemoteAction] {
        actions.filter { $0.status == "queued" && $0.type == "reinstall_tools" && !handledActionIDs.contains($0.id) }
    }

    var factoryActionsAwaitingLocalConfirm: [RemoteAction] {
        actions.filter { $0.status == "queued" && $0.type == "factory_reset" && !handledActionIDs.contains($0.id) }
    }

    var factoryQueuedAction: RemoteAction? { factoryActionsAwaitingLocalConfirm.first }

    var hasPendingFactoryAction: Bool {
        actions.contains { $0.type == "factory_reset" && $0.status == "pending" }
    }

    var localConfirmTitle: String {
        switch localActionToConfirm?.type ?? "" {
        case "cleanup_user_data": return "确认执行完整清理？"
        case "reinstall_tools": return "确认重装所选受管工具？"
        case "factory_reset": return "确认执行「从零开始」完整重建？"
        default: return "确认执行本机管理动作？"
        }
    }

    var localConfirmMessage: String {
        switch localActionToConfirm?.type ?? "" {
        case "cleanup_user_data":
            return "旧版常规交付前清理动作：新的完整清理助手与正式策略尚未接入，不会执行旧的 reset-macos.sh 白名单；请取消该动作。真正的完整清理/重建请使用“从零开始”。"
        case "reinstall_tools":
            return "将请求管理员授权并把所选工具交给审计加固后的受管重装助手以 root 模式卸载/重装。点击后先弹 macOS 原生授权框；授权成功才继续（如缺 root-owned 助手/离线包会在同一授权内先安装再执行）；只认 root-owned install record + 签名/Team ID。取消/拒绝才停止；真实错误会如实显示，不会假成功。正在运行的工具会被中断。"
        case "factory_reset":
            return "将真正删除当前租客 HOME 中除运行助手、可信离线包、受保护状态与安装基线之外的全部用户数据——包括 Safari Cookies、DSH 用户文件/配置、浏览器登录态、Keychain 条目等；会卸载并重装受管 AI 工具、重建基线；UU 远程配置也会被删除，可能中断远程控制，建议现场执行。不会全盘抹除，不绕过 TCC；删不掉项会列为 blocker。完成后旧凭据删除，需输入新的设备编号/token 并验证。"
        default:
            return "该操作只在本机管理员再次确认后执行。"
        }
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
            lastKnownDeviceId = config.deviceId
            UserDefaults.standard.set(config.deviceId, forKey: "consoleLastDeviceId")
            resetManagementForSession()
            scheduleSessionExpiry()
            startActionPolling()
            _ = await loadOverview()
            await refreshActions()
            Task { [weak self] in await self?.refreshTools() }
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
        localActionToConfirm = nil
        confirmPhraseDrafts = [:]
        actionMessage = nil
        tools = []
        toolsMessage = nil
        bundleDirDraft = bundleDirSaved
        reconfigureDeviceId = config.deviceId
        reconfigureToken = ""
        reconfigurePassword = ""
        reconfigureMessage = nil
        showReconfigureConfirm = false
        toolsLoading = false
        factoryPlanReady = false
        factoryPlanId = ""
        factoryCanApply = false
        factoryPlanBlockers = []
        factoryStages = [:]
        factoryStageDetails = [:]
        factoryMessage = nil
        factoryPlanBusy = false
        factoryAwaitingCredentials = false
        factoryRunId = ""
        factoryStateDir = ""
        factoryCredentialStatusFile = ""
        factoryCredentialActionId = ""
        factoryCredentialDeviceId = ""
        factoryCredentialToken = ""
        factoryPassword = ""
        factoryLocalPhrase = ""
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

    func createAction(type: String, selection: [String]? = nil) async {
        guard unlocked, let token = self.token, !isActing else { return }
        guard !hasActiveAction(type) else { actionMessage = "已有同类待处理动作"; return }
        isActing = true
        defer { isActing = false }
        actionMessage = nil
        do {
            let data = try JSONEncoder().encode(CreateActionBody(deviceId: config.deviceId, type: type, selection: selection))
            let response: ActionEnvelope = try await apiRequest("POST", path: "config/actions", token: token, body: data)
            guard unlocked, self.token == token else { return }
            guard response.ok else { actionMessage = "动作请求未被接受"; return }
            switch type {
            case "cleanup_user_data":
                actionMessage = "已创建完整清理请求：需在下方输入服务端确认口令批准；批准后仍需本机二次确认才会执行"
            case "reinstall_tools":
                actionMessage = "已创建重装请求：需在下方输入服务端确认口令批准；批准后仍需本机确认，才会调用受管重装助手"
            case "factory_reset":
                actionMessage = "已创建从零重置请求：需在下方输入服务端确认口令批准；批准后仍需配置密码复核、本机确认词与警告框确认"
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
            switch action.type {
            case "cleanup_user_data":
                actionMessage = "已批准完整清理请求，仍不会自动执行；请在下方再次确认本地执行"
            case "reinstall_tools":
                actionMessage = "已批准重装请求，仍不会自动执行；请在下方再次确认本地执行"
            case "factory_reset":
                actionMessage = "已批准从零重置请求，仍不会自动执行；请在“从零开始”区域完成配置密码复核、本机确认词与警告框确认"
            default:
                actionMessage = "已批准，等待本机处理"
            }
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
                await recordOutcome(actionId: action.id, status: ok ? "succeeded" : "failed", code: code, exitCode: Int(run.status), count: nil, using: token)
                actionMessage = ok ? "服务端请求的立即上报已完成" : "服务端请求的立即上报失败"
                changed = true
            case "cleanup_preview":
                // 常规交付前清理的新助手/正式策略尚未接入；不再用旧 reset-macos.sh 白名单冒充完整预览。
                await recordOutcome(actionId: action.id, status: "failed", code: "cleanup_not_wired", exitCode: nil, count: nil, using: token)
                actionMessage = "常规交付前清理尚未接入新的完整清理助手/正式策略；旧 reset-macos.sh 白名单不再由 GUI 调用，本次未执行任何删除。真正从零清理请使用下方“从零开始”（当前需 root 可信执行器）。"
                changed = true
            case "reinstall_tools":
                continue // 敏感动作：必须由本机管理员在解锁界面再次确认后才执行
            case "factory_reset":
                continue // 敏感动作：必须由本机管理员再次确认后才执行
            case "cleanup_user_data":
                continue
            default:
                continue
            }
            guard unlocked, self.token == token else { break }
        }
        return changed
    }

    /// Called from the single generic warning alert. Only an explicit click in the
    /// unlocked UI reaches this; each handler re-reads the server action first.
    func confirmLocalAction() {
        guard let action = localActionToConfirm else { return }
        localActionToConfirm = nil
        guard unlocked, let token = self.token else {
            actionMessage = "配置已锁定，未执行本机管理动作"
            return
        }
        guard !isExecutingLocalAction, !isFactoryWorking, !handledActionIDs.contains(action.id) else { return }
        switch action.type {
        case "cleanup_user_data":
            actionMessage = "常规交付前清理尚未接入新的完整清理助手/正式策略，未执行任何删除；请取消该旧动作。"
        case "reinstall_tools":
            Task { [weak self] in await self?.executeReinstallAction(action, token: token) }
        case "factory_reset":
            Task { [weak self] in await self?.runFactoryResetWorkflow(action, token: token) }
        default:
            break
        }
    }

    /// Re-read server state right before a local side effect; a cancelled/expired
    /// action, a changed session or a lost unlock must stop execution.
    private func ensureActionStillQueued(_ action: RemoteAction, token: String) async -> Bool {
        do {
            let latest = try await fetchActions(token: token)
            guard unlocked, self.token == token else { return false }
            actions = latest
            return latest.contains(where: { $0.id == action.id && $0.status == "queued" }) && !handledActionIDs.contains(action.id)
        } catch let error as APIError {
            if error.status == 401 { lock(reason: "配置会话已过期，请重新验证") }
            return false
        } catch {
            return false
        }
    }

    private func reinstallDependencyText(_ code: String) -> String {
        switch code {
        case "python_missing": return "未找到受信任的 Python 3，未执行重装"
        case "helper_missing": return "未找到 root-owned 可信受管重装助手（/Library/Application Support/RentAgent/assistant/factory-reinstall.py 等，尚未安装）；未执行重装"
        case "helper_untrusted": return "只在 ~/.rent-agent 或非 root 目录找到重装助手；审计加固后的助手不再由租客可写脚本自提权，未执行重装。需要管理员安装 root-owned assistant。"
        case "bundle_missing": return "未找到可信离线包（需要 root-owned 目录且含 install-ai-tools.sh、payload/manifest.env、payload/SHA256SUMS；例如 /Library/Application Support/RentAgent/offline-bundle）"
        case "untrusted_payload": return "离线包不是 root 拥有/不在 HOME 外/不可信（untrusted_payload）；未执行重装。需要管理员把可信离线包装到 root-owned 路径。"
        case "trusted_admin_helper_required": return "重装需要 root-owned 管理员 helper（--admin-helper，例如 /Library/Application Support/RentAgent/bin/rent-admin-helper，可选 RENT_ADMIN_HELPER_SHA256 固定哈希）；当前尚未安装，未执行重装。"
        case "admin_helper_untrusted": return "管理员 helper 不是 root 拥有/可被租客改写，未执行重装。"
        case "selection_empty": return "未勾选任何工具，未执行重装"
        case "launch_failed": return "无法启动受管重装助手，未执行重装"
        default: return "重装未执行（\(code)）"
        }
    }

    private func executeReinstallAction(_ action: RemoteAction, token: String) async {
        guard !isExecutingLocalAction, !handledActionIDs.contains(action.id) else { return }
        isExecutingLocalAction = true
        actionMessage = "正在请求管理员授权并重装所选工具（macOS 系统弹窗；耗时较长）…"
        toolsMessage = actionMessage
        defer { isExecutingLocalAction = false }
        guard await ensureActionStillQueued(action, token: token) else {
            actionMessage = "动作已过期、已取消或无法确认，未执行重装"
            return
        }
        let selection = action.selection ?? ConsoleRuntime.toolIds
        let runId = UUID().uuidString.lowercased()
        let bundle = bundleDirSaved
        let attempt = await Task.detached(priority: .utility) {
            ConsoleRuntime.runReinstallAuthorized(selection: selection, runId: runId, sourcePreferred: bundle)
        }.value
        if let failure = privilegeFailureMessage(attempt.result, running: "重装") {
            actionMessage = failure
            toolsMessage = failure
            return
        }
        if let setupError = attempt.setupError {
            actionMessage = setupError
            toolsMessage = setupError
            await recordOutcome(actionId: action.id, status: "failed", code: "admin_setup_failed", exitCode: 1, count: nil, using: token)
            if unlocked, self.token == token { await refreshActions() }
            return
        }
        guard let outcome = attempt.run else {
            let message = "管理员授权命令未返回有效结果，未完成重装；可再次点击执行重试"
            actionMessage = message
            toolsMessage = message
            return
        }
        let ok = outcome.dependencyCode.isEmpty && !outcome.timedOut && outcome.exitCode == 0 && outcome.parsed && outcome.ok && outcome.status != "blocked" && outcome.status != "failed"
        let code: String
        if !outcome.dependencyCode.isEmpty { code = outcome.dependencyCode }
        else if outcome.timedOut { code = "reinstall_timeout" }
        else if ok { code = "reinstall_ok" }
        else if outcome.status == "blocked" { code = "reinstall_blocked" }
        else { code = "reinstall_failed" }
        await recordOutcome(actionId: action.id, status: ok ? "succeeded" : "failed", code: code, exitCode: Int(outcome.exitCode), count: outcome.installedCount, using: token)
        let message: String
        if ok { message = "重装完成：已安装/恢复 \(outcome.installedCount) 个组件" }
        else if !outcome.dependencyCode.isEmpty { message = reinstallDependencyText(outcome.dependencyCode) }
        else if outcome.timedOut { message = "重装超时或被中断，结果未知；请刷新工具状态并人工核对" }
        else if !outcome.message.isEmpty { message = "重装未完成：\(String(outcome.message.prefix(180)))" }
        else { message = "重装未完成（\(code)）" }
        actionMessage = message
        toolsMessage = message
        if unlocked, self.token == token { await refreshActions() }
        await refreshTools()
    }

    private func recordOutcome(actionId: String, status: String, code: String, exitCode: Int?, count: Int?, using token: String) async {
        guard !handledActionIDs.contains(actionId) else { return }
        handledActionIDs.insert(actionId)
        if handledActionIDs.count > 60 {
            handledActionIDs = Set(Array(handledActionIDs).suffix(60))
        }
        pendingResultPosts.append(ActionResultBody(deviceId: config.deviceId, actionId: actionId, status: status, code: code, exitCode: exitCode, count: count))
        persistActionState()
        await flushPendingReports(using: token)
    }

    // MARK: Unlock-scoped management state

    private func resetManagementForSession() {
        actionMessage = nil
        confirmPhraseDrafts = [:]
        localActionToConfirm = nil
        tools = []
        toolsMessage = nil
        toolsLoading = false
        bundleDirDraft = bundleDirSaved
        reconfigureDeviceId = config.deviceId
        reconfigureToken = ""
        reconfigurePassword = ""
        reconfigureMessage = nil
        showReconfigureConfirm = false
        factoryPassword = ""
        factoryLocalPhrase = ""
        factoryCredentialToken = ""
        factoryCredentialDeviceId = ""
        factoryMessage = nil
        factoryPlanReady = false
        factoryPlanId = ""
        factoryCanApply = false
        factoryPlanBlockers = []
        factoryStages = [:]
        factoryStageDetails = [:]
        factoryPlanBusy = false
        restoreFactoryPending()
    }

    private func restoreFactoryPending() {
        if let data = UserDefaults.standard.data(forKey: "consoleFactoryPending"),
           let pending = try? JSONDecoder().decode(FactoryPendingRun.self, from: data) {
            factoryAwaitingCredentials = true
            factoryRunId = pending.runId
            factoryStateDir = pending.stateDir
            factoryCredentialStatusFile = pending.credentialStatusFile
            factoryCredentialActionId = pending.actionId
            factoryStages = pending.stages
            factoryStageDetails = [:]
            factoryCredentialDeviceId = ""
            factoryCredentialToken = ""
            if factoryMessage == nil {
                factoryMessage = "检测到上次未完成的从零重置：旧凭据已清除，请输入新的设备编号和 token 完成验证。"
            }
        } else {
            factoryAwaitingCredentials = false
            factoryRunId = ""
            factoryStateDir = ""
            factoryCredentialStatusFile = ""
            factoryCredentialActionId = ""
        }
    }

    private func persistFactoryPending(_ pending: FactoryPendingRun?) {
        if let pending, let data = try? JSONEncoder().encode(pending) {
            UserDefaults.standard.set(data, forKey: "consoleFactoryPending")
        } else {
            UserDefaults.standard.removeObject(forKey: "consoleFactoryPending")
        }
    }

    private func reloadConfigFromEnv() {
        let fresh = ConsoleSupport.readConfig()
        if !fresh.deviceId.isEmpty {
            config.deviceId = fresh.deviceId
            lastKnownDeviceId = fresh.deviceId
            UserDefaults.standard.set(fresh.deviceId, forKey: "consoleLastDeviceId")
        }
        if !fresh.apiBase.isEmpty { config.apiBase = fresh.apiBase }
        reconfigureDeviceId = config.deviceId
    }

    private func reauthenticate(password: String) async throws {
        let deviceId = config.deviceId
        guard !deviceId.isEmpty else { throw APIError(status: 0, message: "缺少设备编号，无法二次验证配置密码") }
        let requestBody = try JSONEncoder().encode(LoginBody(password: password, deviceId: deviceId))
        let response: LoginResponse = try await apiRequest("POST", path: "config/session", body: requestBody)
        guard response.ok, let received = response.token, response.deviceId == deviceId else {
            throw APIError(status: 0, message: "登录响应无效")
        }
        let ttl: TimeInterval
        if let expiresAt = response.expiresAt, let serverTime = response.serverTime {
            let seconds = (expiresAt - serverTime) / 1000
            guard seconds > 5, seconds <= 7200 else { throw APIError(status: 0, message: "登录响应无效") }
            ttl = seconds
        } else if let expiresAt = response.expiresAt {
            let seconds = expiresAt / 1000 - Date().timeIntervalSince1970
            guard seconds > 1, seconds <= 7200 else { throw APIError(status: 0, message: "登录响应无效") }
            ttl = seconds
        } else {
            throw APIError(status: 0, message: "登录响应无效")
        }
        token = received
        sessionExpiresAt = Date().addingTimeInterval(ttl)
        scheduleSessionExpiry()
    }

    // MARK: Tools / offline bundle

    func refreshTools() async {
        guard !toolsLoading else { return }
        toolsLoading = true
        defer { toolsLoading = false }
        let discovered = await Task.detached(priority: .utility) { ConsoleRuntime.probeTools() }.value
        guard unlocked else { return }
        tools = discovered
        let valid = Set(ConsoleRuntime.toolIds)
        toolSelection = toolSelection.intersection(valid)
        if toolSelection.isEmpty { toolSelection = valid }
    }

    func saveBundleDirectory() {
        let trimmed = bundleDirDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            UserDefaults.standard.removeObject(forKey: "consoleBundleDir")
            bundleDirSaved = ""
            bundleDirDraft = ""
            if let auto = ConsoleRuntime.resolveBundleDir(preferred: "") {
                bundleDirSaved = auto.path
                bundleDirDraft = auto.path
                toolsMessage = "已清除自定义目录，自动检测到可信离线包：\(auto.path)"
            } else {
                toolsMessage = "已清除自定义目录；未自动找到可信离线包（需要 install-ai-tools.sh、payload/manifest.env、payload/SHA256SUMS）"
            }
            return
        }
        let expanded = (trimmed as NSString).expandingTildeInPath
        let url = URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
        guard ConsoleRuntime.hasBundleMarkers(url) else {
            toolsMessage = "该目录不是可信离线包：需要包含 install-ai-tools.sh、payload/manifest.env、payload/SHA256SUMS"
            return
        }
        UserDefaults.standard.set(url.path, forKey: "consoleBundleDir")
        bundleDirSaved = url.path
        bundleDirDraft = url.path
        toolsMessage = "已保存可信离线包目录：\(url.path)"
    }

    /// Admin installer source chosen by the user (deployment package root).
    func adoptDeploymentPackage(_ url: URL) -> Bool {
        let normalized = url.standardizedFileURL
        guard ConsoleRuntime.isInstallerSource(normalized) else {
            toolsMessage = "该目录不是完整部署包：需要 rent-agent/install-factory-assistant.command、rent-agent/factory-install.py、payload/…、install-ai-tools.sh"
            factoryMessage = toolsMessage
            return false
        }
        UserDefaults.standard.set(normalized.path, forKey: "consoleBundleDir")
        bundleDirSaved = normalized.path
        bundleDirDraft = normalized.path
        toolsMessage = "已保存部署包目录（管理员授权安装源）：\(normalized.path)"
        factoryMessage = "已选择部署包：\(normalized.path)"
        return true
    }

    func requestReinstallTools() {
        guard unlocked, !isActing, !isExecutingLocalAction else { return }
        guard !toolSelection.isEmpty else {
            toolsMessage = "请先勾选要安装/重装的工具"
            return
        }
        // Root is needed for the reinstall: ask macOS for administrator approval
        // up front (and install/start the root-owned assistant if missing) before
        // creating the server-confirmed action.
        isExecutingLocalAction = true
        toolsMessage = "正在请求管理员授权以准备 root 重装环境（macOS 系统弹窗）…"
        actionMessage = toolsMessage
        let selection = ConsoleRuntime.toolIds.filter { toolSelection.contains($0) }
        let bundle = bundleDirSaved
        Task { [weak self] in
            guard let self else { return }
            let attempt = await Task.detached(priority: .utility) {
                ConsoleRuntime.runAuthorizedRootSetup(sourcePreferred: bundle)
            }.value
            if let failure = self.privilegeFailureMessage(attempt.result, running: "准备重装环境") {
                self.toolsMessage = failure
                self.actionMessage = failure
                self.isExecutingLocalAction = false
                return
            }
            if let setupError = attempt.setupError {
                self.toolsMessage = setupError
                self.actionMessage = setupError
                self.isExecutingLocalAction = false
                return
            }
            guard let ping = attempt.run, ping.ok else {
                let reason = (attempt.run?.blockers.prefix(2).joined(separator: "；")) ?? ""
                let message = "管理员组件未就绪，未创建重装请求" + (reason.isEmpty ? "" : "：\(reason)")
                self.toolsMessage = message
                self.actionMessage = message
                self.isExecutingLocalAction = false
                return
            }
            self.isExecutingLocalAction = false
            await self.createAction(type: "reinstall_tools", selection: selection)
            if self.hasActiveAction("reinstall_tools") {
                self.toolsMessage = "已完成管理员授权并确认 root 环境；重装请求已创建。请在上方动作队列输入 REINSTALL_TOOLS 并批准，随后在本机警告框确认执行（执行时会再次请求管理员授权）。"
            } else {
                self.toolsMessage = self.actionMessage ?? "管理员授权已完成，但重装请求未创建；请查看动作队列提示后重试"
            }
        }
    }

    func setToolSelected(_ id: String, selected: Bool) {
        var next = toolSelection
        if selected { next.insert(id) } else { next.remove(id) }
        toolSelection = next
    }

    func requestFactoryReset() {
        guard unlocked, !isActing else { return }
        guard !hasActiveAction("factory_reset") else {
            actionMessage = "已有待处理的从零重置请求"
            return
        }
        Task { [weak self] in await self?.createAction(type: "factory_reset") }
    }

    func beginLocalConfirm(_ action: RemoteAction) {
        guard unlocked, !isExecutingLocalAction, !isFactoryWorking else { return }
        localActionToConfirm = action
    }

    // MARK: Reconfigure credentials (password re-verified by Worker; token only via stdin)

    func prepareReconfigure() -> Bool {
        guard unlocked, !isExecutingLocalAction, !isReconfiguring else { return false }
        reconfigureMessage = nil
        let deviceId = reconfigureDeviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard deviceId.range(of: "^[A-Za-z0-9_-]{6,64}$", options: .regularExpression) != nil else {
            reconfigureMessage = "设备编号需为 6–64 位字母、数字、下划线或横线"
            return false
        }
        guard reconfigureToken.range(of: "^[A-Fa-f0-9]{64}$", options: .regularExpression) != nil else {
            reconfigureMessage = "设备 token 需为 64 位十六进制字符"
            return false
        }
        guard !reconfigurePassword.isEmpty else {
            reconfigureMessage = "请输入当前配置密码进行二次验证"
            return false
        }
        reconfigureDeviceId = deviceId
        showReconfigureConfirm = true
        return true
    }

    func runReconfigure() async {
        showReconfigureConfirm = false
        guard unlocked, !isReconfiguring else { return }
        let deviceId = reconfigureDeviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        let newToken = reconfigureToken
        let password = reconfigurePassword
        reconfigurePassword = ""
        reconfigureToken = ""
        reconfigureMessage = nil
        isReconfiguring = true
        defer { isReconfiguring = false }
        guard deviceId.range(of: "^[A-Za-z0-9_-]{6,64}$", options: .regularExpression) != nil else {
            reconfigureMessage = "设备编号格式不合法，未写入任何配置"
            return
        }
        guard newToken.range(of: "^[A-Fa-f0-9]{64}$", options: .regularExpression) != nil else {
            reconfigureMessage = "设备 token 格式不合法，未写入任何配置"
            return
        }
        guard !password.isEmpty else { reconfigureMessage = "缺少配置密码复核，未写入任何配置"; return }
        do {
            try await reauthenticate(password: password)
        } catch let error as APIError {
            reconfigureMessage = error.status == 401 ? "配置密码不正确，未修改本机凭据" : error.message
            return
        } catch {
            reconfigureMessage = "无法连接配置服务，未修改本机凭据"
            return
        }
        reconfigureMessage = "正在通过本机凭据助手写入并验证上报（token 只经 stdin）…"
        let run = await Task.detached(priority: .utility) {
            ConsoleRuntime.runCredentials(deviceId: deviceId, token: newToken, runId: nil, discardOld: false, statusFile: nil)
        }.value
        let ok = run.dependencyCode.isEmpty && run.exitCode == 0 && run.parsed && run.ok && run.configured && run.verified && run.tokenAccepted
        if ok {
            let oldDevice = config.deviceId
            reloadConfigFromEnv()
            reconfigureMessage = "凭据已原子写入 ~/.rent-agent/rent-agent.env 并验证上报成功（设备编号 \(run.deviceId.isEmpty ? deviceId : run.deviceId)）"
            if config.deviceId != oldDevice {
                let notice = reconfigureMessage ?? "凭据已更新"
                lock(reason: notice + "；设备编号已变化，请用新设备重新验证配置密码")
                return
            }
            _ = await loadOverview()
            await refreshActions()
        } else {
            reloadConfigFromEnv()
            reconfigureMessage = credentialsFailureText(run, discardOld: false)
        }
    }

    private func credentialsFailureText(_ run: CredentialsRun, discardOld: Bool) -> String {
        if !run.dependencyCode.isEmpty {
            switch run.dependencyCode {
            case "python_missing": return "凭据助手缺少 python3，未写入凭据"
            case "helper_missing": return "凭据助手尚未安装（可信助手目录未装，且 ~/.rent-agent/factory-credentials.py 不存在），未写入凭据"
            case "launch_failed": return "无法启动凭据助手，未写入凭据"
            default: return "凭据未写入（\(run.dependencyCode)）"
            }
        }
        let reason = run.reason.isEmpty ? run.stage : run.reason
        switch reason {
        case "token_rejected":
            return discardOld ? "服务器拒绝了新设备 token；旧凭据已清除，新 env 已删除，请核对后台设备编号/token 后重试" : "服务器拒绝了新设备 token，已回滚到旧配置"
        case "report_timeout": return "使用新凭据验证上报超时；助手已尝试回滚/清理，请核对当前状态"
        case "busy": return "另一个凭据写入正在进行，本次未修改配置"
        case "interrupted": return "凭据写入被中断，助手已尝试回滚/清理；请核对当前状态"
        case "invalid_device_id": return "设备编号格式不合法，未写入"
        case "invalid_device_token": return "设备 token 格式不合法，未写入"
        case "script_missing": return "~/.rent-agent/rent-agent.sh 缺失，未写入凭据"
        case "timeout": return "凭据助手超时，未确认写入结果；请核对当前状态"
        default:
            if run.stage == "rolled_back" { return "凭据写入或上报失败（\(reason)），已回滚到旧配置" }
            return "凭据未写入或验证失败（\(run.stage)/\(reason)）"
        }
    }

    // MARK: From-zero reset (factory-reset.py orchestrator + credentials wizard)

    private func factoryDependencyText(_ code: String) -> String {
        switch code {
        case "DAEMON_UNAVAILABLE": return "root 管理调用层不可用（DAEMON_UNAVAILABLE）：未找到可执行的 root-owned /Library/Application Support/RentAgent/bin/factory-adminctl，或 root daemon 未运行。请管理员按 FACTORY-ROOT-EXECUTOR.md 安装/启动（需可信 Python 3.9+）；未执行任何清理。"
        default: return "从零调用层依赖不可用（\(code)），未执行任何清理"
        }
    }

    /// Worker result codes are lower-case stable tokens; daemon errors are
    /// UPPER_SNAKE (e.g. PLAN_UNKNOWN / BUSY / TIMEOUT / RUN_UNKNOWN).
    private func actionOutcomeCode(_ raw: String, fallback: String) -> String {
        let lowered = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowered.range(of: "^[a-z0-9_]{1,48}$", options: .regularExpression) != nil { return lowered }
        return fallback
    }

    private var defaultCredentialStatusFile: String {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".rent-agent/factory/credentials-status.json").path
    }

    /// Daemon/client error JSON carries an UPPER_SNAKE `errorCode` in `reason`.
    /// A blocked plan (ok=false, canApply=false) has audit blocker strings instead.
    private func isFactoryDaemonError(_ run: FactoryRun) -> Bool {
        run.reason.range(of: "^[A-Z][A-Z0-9_]+$", options: .regularExpression) != nil && run.reason != "OK"
    }

    private func privilegeFailureMessage(_ result: PrivilegedAuthorizationResult, running what: String) -> String? {
        switch result {
        case .cancelled:
            return "已取消管理员授权，未执行\(what)。"
        case .denied(let message):
            return "系统拒绝管理员授权：\(message)；未执行\(what)。"
        case .error(let message):
            return "无法完成管理员授权：\(message)"
        case .authorized:
            return nil
        }
    }

    private func applyFactoryPlanResult(_ run: FactoryRun) {
        let daemonError = isFactoryDaemonError(run)
        factoryPlanReady = run.dependencyCode.isEmpty && run.parsed && !daemonError
        factoryPlanId = run.planId
        factoryCanApply = run.canApply
        factoryStages = run.stages
        factoryStageDetails = run.stageDetails
        var blockers = run.blockers
        if !run.dependencyCode.isEmpty {
            blockers = [factoryDependencyText(run.dependencyCode)]
        } else if !run.parsed {
            blockers = run.blockers.isEmpty ? [run.timedOut ? "检测调用超时，结果未知；未执行任何清理" : "从零调用层返回不可解析结果；未执行任何清理"] : run.blockers
        } else if daemonError && blockers.isEmpty {
            blockers = ["从零调用失败（\(run.reason)），未执行任何清理"]
        } else if !run.canApply && blockers.isEmpty {
            blockers = ["检测未通过：存在未列明的阻塞项"]
        }
        factoryPlanBlockers = blockers
    }

    func runFactoryPlanOnly() {
        guard unlocked, !factoryPlanBusy, !isFactoryWorking else { return }
        factoryPlanBusy = true
        factoryMessage = "正在请求管理员授权并只读检测（macOS 系统弹窗；不改动用户数据）…"
        Task { [weak self] in
            guard let self else { return }
            await self.performFactoryPlanAuthorized(forceInstall: false)
        }
    }

    /// Explicit "install/start admin components and continue" button: always asks
    /// macOS for administrator authorization, installs/upgrades the root assistant
    /// (or bootstraps the daemon), then runs the read-only plan in the same grant.
    func authorizeRootComponentsAndPlan() {
        guard unlocked, !factoryPlanBusy, !isFactoryWorking else { return }
        factoryPlanBusy = true
        factoryMessage = "正在请求管理员授权以安装/启动 root 管理组件并只读检测（macOS 系统弹窗）…"
        Task { [weak self] in
            guard let self else { return }
            await self.performFactoryPlanAuthorized(forceInstall: true)
        }
    }

    private func performFactoryPlanAuthorized(forceInstall: Bool) async {
        defer { factoryPlanBusy = false }
        let bundle = bundleDirSaved
        let attempt = await Task.detached(priority: .utility) {
            ConsoleRuntime.runFactoryPlanAuthorized(sourcePreferred: bundle, forceInstall: forceInstall)
        }.value
        guard unlocked else { return }
        if let failure = privilegeFailureMessage(attempt.result, running: "任何操作") {
            factoryMessage = failure
            if forceInstall {
                factoryPlanReady = false
                factoryCanApply = false
                factoryPlanBlockers = [failure]
            }
            return
        }
        if let setupError = attempt.setupError {
            factoryPlanReady = false
            factoryPlanId = ""
            factoryCanApply = false
            factoryPlanBlockers = [setupError]
            factoryMessage = setupError
            return
        }
        guard let run = attempt.run else {
            factoryMessage = "管理员授权命令未返回有效结果，未执行任何清理"
            return
        }
        applyFactoryPlanResult(run)
        if !run.dependencyCode.isEmpty {
            factoryMessage = factoryDependencyText(run.dependencyCode)
        } else if !run.parsed {
            let reason = run.blockers.prefix(2).joined(separator: "；")
            factoryMessage = "从零检测未得到有效结果，未执行任何清理" + (reason.isEmpty ? "（\(run.timedOut ? "超时" : "不可解析")）" : "：\(reason)")
        } else if isFactoryDaemonError(run) {
            let reason = factoryPlanBlockers.prefix(2).joined(separator: "；")
            factoryMessage = "从零检测调用失败，未执行任何清理" + (reason.isEmpty ? "（\(run.reason)）" : "：\(reason)")
        } else if run.canApply {
            factoryMessage = "检测完成：计划可执行。仍需服务端批准、配置密码复核、本机确认词与警告框确认（每步执行会再次请求管理员授权），才会真正清理。"
        } else {
            factoryMessage = "检测完成：存在 \(factoryPlanBlockers.count) 个阻塞项，不能执行；未删除任何文件。"
        }
    }

    private func runFactoryResetWorkflow(_ action: RemoteAction, token: String) async {
        guard !isFactoryWorking, !handledActionIDs.contains(action.id) else { return }
        let password = factoryPassword
        let phrase = factoryLocalPhrase
        factoryPassword = ""
        factoryLocalPhrase = ""
        guard phrase == ConsoleRuntime.factoryPhrase else {
            factoryMessage = "请输入本机确认词「\(ConsoleRuntime.factoryPhrase)」后再执行"
            return
        }
        guard !password.isEmpty else {
            factoryMessage = "请输入当前配置密码进行二次验证"
            return
        }
        isFactoryWorking = true
        factoryMessage = "正在重新验证配置密码（服务端）…"
        defer { isFactoryWorking = false }
        do {
            try await reauthenticate(password: password)
        } catch let error as APIError {
            factoryMessage = error.status == 401 ? "配置密码不正确，未执行任何清理" : "配置密码验证失败：\(error.message)；未执行任何清理"
            return
        } catch {
            factoryMessage = "无法连接配置服务，未执行任何清理"
            return
        }
        let liveToken = self.token ?? token
        guard await ensureActionStillQueued(action, token: liveToken) else {
            factoryMessage = "动作已过期、已取消或无法确认，未执行从零重置"
            return
        }
        let bundle = bundleDirSaved
        factoryMessage = "① 正在请求管理员授权并只读检测（macOS 系统弹窗）…"
        let planAttempt = await Task.detached(priority: .utility) {
            ConsoleRuntime.runFactoryPlanAuthorized(sourcePreferred: bundle, forceInstall: false)
        }.value
        if let failure = privilegeFailureMessage(planAttempt.result, running: "任何操作") {
            factoryMessage = failure
            return
        }
        if let setupError = planAttempt.setupError {
            factoryPlanReady = false
            factoryPlanId = ""
            factoryCanApply = false
            factoryPlanBlockers = [setupError]
            factoryMessage = setupError
            return
        }
        guard let plan = planAttempt.run else {
            factoryMessage = "管理员授权命令未返回有效结果，未执行任何清理"
            return
        }
        applyFactoryPlanResult(plan)
        if !plan.dependencyCode.isEmpty {
            factoryMessage = factoryDependencyText(plan.dependencyCode)
            await recordOutcome(actionId: action.id, status: "failed", code: actionOutcomeCode(plan.dependencyCode, fallback: "daemon_unavailable"), exitCode: Int(plan.exitCode), count: nil, using: liveToken)
            if unlocked, self.token == liveToken { await refreshActions() }
            return
        }
        guard plan.parsed else {
            let code = plan.timedOut ? "plan_timeout" : "plan_failed"
            let reason = plan.blockers.prefix(3).joined(separator: "；")
            factoryMessage = "从零检测未得到有效结果，未执行任何清理" + (reason.isEmpty ? "（\(plan.timedOut ? "超时" : "不可解析")）" : "：\(reason)")
            await recordOutcome(actionId: action.id, status: "failed", code: code, exitCode: Int(plan.exitCode), count: nil, using: liveToken)
            if unlocked, self.token == liveToken { await refreshActions() }
            return
        }
        guard plan.ok, plan.canApply, !plan.planId.isEmpty else {
            let reason = factoryPlanBlockers.prefix(3).joined(separator: "；")
            factoryMessage = "检测未通过，未执行任何清理：\(reason.isEmpty ? "canApply=false" : reason)"
            let planCode: String
            if isFactoryDaemonError(plan) {
                planCode = actionOutcomeCode(plan.reason, fallback: "plan_failed")
            } else {
                planCode = "plan_blocked"
            }
            await recordOutcome(actionId: action.id, status: "failed", code: planCode, exitCode: Int(plan.exitCode), count: nil, using: liveToken)
            if unlocked, self.token == liveToken { await refreshActions() }
            return
        }
        factoryMessage = "②③④ 正在请求管理员授权并执行从零重置：清理 → 卸载/重装 → 验证 → 重建基线（macOS 系统弹窗；耗时较长，请勿关闭窗口；如会话过期将自动锁定并需要重新验证）…"
        let applyAttempt = await Task.detached(priority: .utility) {
            ConsoleRuntime.runFactoryApplyAuthorized(planId: plan.planId, sourcePreferred: bundle)
        }.value
        if let failure = privilegeFailureMessage(applyAttempt.result, running: "从零重置") {
            factoryMessage = failure
            return
        }
        if let setupError = applyAttempt.setupError {
            factoryMessage = setupError
            return
        }
        guard let applied = applyAttempt.run else {
            factoryMessage = "管理员授权命令未返回有效结果，未执行任何清理"
            return
        }
        factoryStages = applied.stages
        factoryStageDetails = applied.stageDetails
        if applied.parsed && applied.awaitingConfiguration && !applied.runId.isEmpty {
            // daemon fixes the root state; credential status stays at the tenant-home
            // path returned by root (fallback per FACTORY-ROOT-EXECUTOR.md).
            let stateDir = applied.stateDir
            let statusFile = applied.credentialStatusFile.isEmpty ? defaultCredentialStatusFile : applied.credentialStatusFile
            let pending = FactoryPendingRun(runId: applied.runId, stateDir: stateDir, credentialStatusFile: statusFile, actionId: action.id, stages: applied.stages)
            persistFactoryPending(pending)
            factoryRunId = pending.runId
            factoryStateDir = pending.stateDir
            factoryCredentialStatusFile = pending.credentialStatusFile
            factoryCredentialActionId = pending.actionId
            factoryCredentialDeviceId = ""
            factoryCredentialToken = ""
            factoryAwaitingCredentials = true
            factoryMessage = "自动阶段完成，旧凭据已清除。请重新输入新的设备编号和 token；写入并验证通过后才算完成。"
            return
        }
        let failCode: String
        if !applied.dependencyCode.isEmpty { failCode = actionOutcomeCode(applied.dependencyCode, fallback: "daemon_unavailable") }
        else if !applied.parsed { failCode = applied.timedOut ? "factory_timeout" : "factory_apply_failed" }
        else { failCode = actionOutcomeCode(applied.reason, fallback: applied.timedOut ? "factory_timeout" : "factory_apply_failed") }
        await recordOutcome(actionId: action.id, status: "failed", code: failCode, exitCode: Int(applied.exitCode), count: nil, using: liveToken)
        let reason = applied.blockers.prefix(3).joined(separator: "；")
        factoryMessage = "从零重置未完成（\(failCode)）\(reason.isEmpty ? "" : "：\(reason)")。请按阻塞项处理后重新发起；未把未完成阶段当作成功。"
        if unlocked, self.token == liveToken { await refreshActions() }
    }

    func submitFactoryCredentials() {
        guard unlocked, let token = self.token, !isFactoryWorking, factoryAwaitingCredentials else { return }
        guard !isExecutingLocalAction else { return }
        let deviceId = factoryCredentialDeviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        let deviceToken = factoryCredentialToken
        factoryCredentialToken = ""
        let runId = factoryRunId
        let stateDir = factoryStateDir
        let statusFile = factoryCredentialStatusFile.isEmpty ? defaultCredentialStatusFile : factoryCredentialStatusFile
        let actionId = factoryCredentialActionId
        guard runId.range(of: "^[A-Za-z0-9_.-]{4,160}$", options: .regularExpression) != nil else {
            factoryMessage = "缺少有效的重置运行编号，无法继续"
            return
        }
        guard deviceId.range(of: "^[A-Za-z0-9_-]{6,64}$", options: .regularExpression) != nil else {
            factoryMessage = "设备编号需为 6–64 位字母、数字、下划线或横线"
            return
        }
        guard deviceToken.range(of: "^[A-Fa-f0-9]{64}$", options: .regularExpression) != nil else {
            factoryMessage = "设备 token 需为 64 位十六进制字符"
            return
        }
        guard !statusFile.isEmpty else {
            factoryMessage = "缺少凭据状态文件路径，无法继续"
            return
        }
        isFactoryWorking = true
        factoryMessage = "正在写入新凭据并验证上报（token 只经 stdin 传给本机助手）…"
        Task { [weak self] in
            guard let self else { return }
            let run = await Task.detached(priority: .utility) {
                ConsoleRuntime.runCredentials(deviceId: deviceId, token: deviceToken, runId: runId, discardOld: true, statusFile: statusFile)
            }.value
            let ok = run.dependencyCode.isEmpty && run.exitCode == 0 && run.parsed && run.ok && run.configured && run.verified && run.tokenAccepted
            if !ok {
                self.factoryMessage = self.credentialsFailureText(run, discardOld: true)
                self.isFactoryWorking = false
                return
            }
            await self.finalizeFactoryRun(runId: runId, stateDir: stateDir, statusFile: statusFile, actionId: actionId, token: token)
        }
    }

    func retryFactoryFinalize() {
        guard unlocked, let token = self.token, !isFactoryWorking, factoryAwaitingCredentials,
              !factoryRunId.isEmpty else { return }
        isFactoryWorking = true
        let runId = factoryRunId
        let stateDir = factoryStateDir
        let statusFile = factoryCredentialStatusFile
        let actionId = factoryCredentialActionId
        Task { [weak self] in
            guard let self else { return }
            await self.finalizeFactoryRun(runId: runId, stateDir: stateDir, statusFile: statusFile, actionId: actionId, token: token)
        }
    }

    private func finalizeFactoryRun(runId: String, stateDir: String, statusFile: String, actionId: String, token: String) async {
        defer { isFactoryWorking = false }
        factoryMessage = "凭据已接受，正在请求管理员授权并执行最终验证（finalize；macOS 系统弹窗）…"
        let bundle = bundleDirSaved
        let attempt = await Task.detached(priority: .utility) {
            ConsoleRuntime.runFactoryFinalizeAuthorized(runId: runId, sourcePreferred: bundle)
        }.value
        if let failure = privilegeFailureMessage(attempt.result, running: "最终验证") {
            factoryMessage = failure + " 新凭据已写入，可点“重试最终验证”。"
            return
        }
        if let setupError = attempt.setupError {
            factoryMessage = setupError + " 新凭据已写入但未完成最终验证；可点“重试最终验证”。"
            return
        }
        guard let run = attempt.run else {
            factoryMessage = "管理员授权命令未返回有效结果；新凭据已写入但未完成最终验证，可点“重试最终验证”。"
            return
        }
        factoryStages = run.stages
        factoryStageDetails = run.stageDetails
        let ok = run.parsed && run.passed && !run.timedOut
        if ok {
            // 先在旧会话/旧设备编号下把成功结果上报（若会话已过期会进入待重试；换设备后不匹配的旧结果会被丢弃）。
            if !actionId.isEmpty {
                await recordOutcome(actionId: actionId, status: "succeeded", code: "factory_reset_ok", exitCode: Int(run.exitCode), count: nil, using: token)
            }
            persistFactoryPending(nil)
            let oldDevice = config.deviceId
            reloadConfigFromEnv()
            factoryAwaitingCredentials = false
            factoryRunId = ""
            factoryStateDir = ""
            factoryCredentialStatusFile = ""
            factoryCredentialActionId = ""
            factoryCredentialDeviceId = ""
            factoryCredentialToken = ""
            factoryPassword = ""
            factoryLocalPhrase = ""
            factoryPlanReady = false
            factoryCanApply = false
            factoryMessage = "从零重建完成：清理、重装、基线与新凭据验证均已通过。"
            if unlocked, self.token == token {
                if config.deviceId != oldDevice {
                    let done = factoryMessage ?? "从零重建完成"
                    lock(reason: done + "；设备编号已更新，请用新设备重新验证配置密码。")
                    return
                }
                _ = await loadOverview()
                await refreshActions()
                Task { [weak self] in await self?.refreshTools() }
            }
            return
        }
        let code: String
        if !run.dependencyCode.isEmpty {
            code = actionOutcomeCode(run.dependencyCode, fallback: "daemon_unavailable")
        } else if !run.parsed {
            code = run.timedOut ? "finalize_timeout" : "factory_finalize_failed"
        } else {
            code = actionOutcomeCode(run.reason, fallback: run.timedOut ? "finalize_timeout" : "factory_finalize_failed")
        }
        let reason = run.blockers.prefix(3).joined(separator: "；")
        factoryMessage = "最终验证未通过（\(code)）\(reason.isEmpty ? "" : "：\(reason)")。新凭据可能已写入但未确认上报；请核对后点“重试最终验证”，或重新发起。"
        if !actionId.isEmpty {
            await recordOutcome(actionId: actionId, status: "failed", code: code, exitCode: Int(run.exitCode), count: nil, using: token)
        }
        if unlocked, self.token == token { await refreshActions() }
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
        var snapshot = pendingResultPosts
        if explicitToken == nil {
            // 已完成从零重置并换了设备编号时，旧设备的未送达结果不能再用新会话重试，避免 401 锁定循环。
            snapshot = snapshot.filter { $0.deviceId == config.deviceId }
        }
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
        case "cleanup_preview": return "旧版清理预览（未接入）"
        case "cleanup_user_data": return "旧版常规清理（未接入）"
        case "reinstall_tools": return "重装所选受管工具"
        case "factory_reset": return "从零开始（完整重建）"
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
            if code == "cleanup_ok", let count = action.result?.count { return "完整清理完成：删除 \(count) 项" }
            if code == "reinstall_ok", let count = action.result?.count { return "重装完成：\(count) 个组件" }
            if code == "factory_reset_ok" { return "从零重建完成并验证通过" }
            if code == "report_ok" { return "上报成功" }
            return "已完成"
        case "failed":
            switch code {
            case "not_implemented": return "未执行（旧版占位结果）"
            case "helper_missing": return "未执行：缺少本地脚本"
            case "helper_untrusted": return "未执行：缺少 root-owned 可信助手"
            case "trusted_admin_helper_required": return "未执行：缺少 root-owned 管理员 helper"
            case "untrusted_payload": return "未执行：离线包不可信（须 root-owned）"
            case "bundle_missing": return "未执行：未找到可信离线包"
            case "python_missing": return "未执行：缺少 python3"
            case "cleanup_store_missing": return "未执行：缺少 root 拥有的清理策略/基线存储"
            case "cleanup_not_wired": return "未执行：常规清理新助手/正式策略尚未接入"
            case "cleanup_timeout", "preview_timeout", "reinstall_timeout", "factory_timeout", "plan_timeout", "finalize_timeout": return "超时，结果未知"
            case "report_auth_failed": return "上报失败：设备认证异常"
            case "report_failed": return "上报失败"
            case "cleanup_failed", "cleanup_incomplete": return "完整清理未完成或有待人工/残留项，请人工核对"
            case "preview_failed": return "预览失败（未删除）"
            case "reinstall_blocked": return "重装被阻塞（见本机提示）"
            case "reinstall_failed": return "重装未完成，请人工核对"
            case "plan_blocked": return "从零检测未通过，未执行清理"
            case "plan_failed": return "从零检测失败，未执行清理"
            case "factory_apply_failed": return "从零重置未完成，请人工核对"
            case "factory_finalize_failed": return "从零最终验证未通过"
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
                .frame(width: 720, height: 800)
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
        .alert(model.localConfirmTitle, isPresented: localConfirmBinding) {
            Button("取消", role: .cancel) { model.localActionToConfirm = nil }
            Button("确认执行（不可撤销）", role: .destructive) { model.confirmLocalAction() }
        } message: {
            Text(model.localConfirmMessage)
        }
    }

    private var localConfirmBinding: Binding<Bool> {
        Binding(
            get: { model.localActionToConfirm != nil },
            set: { if !$0 { model.localActionToConfirm = nil } }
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
                Text("已解锁 · 完整运维配置").font(.headline)
                Spacer()
                Button("锁定并清除会话") { model.lock() }.buttonStyle(.link)
            }
            if let info = model.overview {
                Text("代理版本 \(info.device.agentVersion ?? "未知") · 最近服务端心跳 \(ConsoleFormat.heartbeat(info.device.heartbeatAt))")
                    .font(.caption).foregroundStyle(.secondary)
                Text("设备在租：\(info.device.hasActiveOrder == true ? "是" : "否") · 换码待办：\(info.device.rotatePending == true ? "有" : "无")（换码仍由后台到期/退租流程触发，这里不重复执行危险动作）")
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
            ActionQueuePanel(model: model)
            Divider()
            ToolsPanel(model: model)
            Divider()
            ReconfigurePanel(model: model)
            Divider()
            FactoryResetPanel(model: model)
        }
    }
}
