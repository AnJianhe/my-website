import Foundation
import Darwin

/// Result of asking macOS (via `osascript ... with administrator privileges`)
/// to run one fixed command as administrator.
///
/// The administrator password is typed ONLY into the native macOS authorization
/// dialog. This process never sees, stores, logs or puts a password into argv.
/// `.authorized` means the system granted the request; the inner command may
/// still fail (`exitCode != 0`) and its JSON error must be shown truthfully.
enum PrivilegedAuthorizationResult: Sendable {
    case authorized(exitCode: Int, output: String)
    case cancelled
    case denied(String)
    case error(String)
}

final class PrivilegedDataBox: @unchecked Sendable {
    var data = Data()
}

/// Reusable bridge for every GUI action that needs administrator/root rights:
/// from-zero plan/apply/resume/finalize, installing/starting the root assistant
/// or daemon, and privileged managed-tool reinstall. Callers must pass only
/// fixed, root-owned commands with fixed arguments (no token/password/path
/// input from untrusted fields).
enum PrivilegedAuthorization {
    static let osascriptPath = "/usr/bin/osascript"
    static let errorMarker = "__CATHE_PRIV_ERROR__:"
    static let rcMarker = "__CATHE_PRIV_RC__="

    private static let appleScript = """
    on run argv
        try
            with timeout of 7200 seconds
                set shellCommand to item 1 of argv
                do shell script shellCommand with administrator privileges
            end timeout
        on error errMsg number errNum
            return "__CATHE_PRIV_ERROR__:" & errNum & ":" & errMsg
        end try
    end run
    """

    static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    static func shellCommand(executable: String, arguments: [String]) -> String {
        ([executable] + arguments).map(shellQuote).joined(separator: " ")
    }

    /// Run `command` under `/usr/bin/osascript` with administrator privileges.
    /// stdout+stderr are captured; a trailing marker carries the inner exit code.
    /// Cancel (-128 / "User canceled") → `.cancelled`; authorization errors →
    /// `.denied`; timeout or unexpected osascript failure → `.error`.
    static func run(command: String, timeout: TimeInterval = 1800) -> PrivilegedAuthorizationResult {
        let fileManager = FileManager.default
        guard fileManager.isExecutableFile(atPath: osascriptPath) else {
            return .error("未找到 /usr/bin/osascript，无法弹出 macOS 管理员授权框")
        }
        let wrapped = "{ " + command + " ; } 2>&1; __cathe_priv_rc=$?; printf '\\n__CATHE_PRIV_RC__=%s\\n' \"$__cathe_priv_rc\"; exit 0"
        let process = Process()
        process.executableURL = URL(fileURLWithPath: osascriptPath)
        process.arguments = ["-", wrapped]
        let outPipe = Pipe()
        let inPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = outPipe
        process.standardInput = inPipe
        let exitSemaphore = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exitSemaphore.signal() }
        do {
            try process.run()
        } catch {
            return .error("无法启动系统授权进程：\(error.localizedDescription)")
        }
        let scriptData = appleScript.data(using: .utf8) ?? Data()
        DispatchQueue.global(qos: .userInitiated).async {
            let handle = inPipe.fileHandleForWriting
            try? handle.write(contentsOf: scriptData)
            try? handle.close()
        }
        let outHandle = outPipe.fileHandleForReading
        let box = PrivilegedDataBox()
        let readSemaphore = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .utility).async {
            box.data = outHandle.readDataToEndOfFile()
            readSemaphore.signal()
        }
        let exited = exitSemaphore.wait(timeout: .now() + timeout) == .success
        if !exited {
            process.terminate()
            _ = exitSemaphore.wait(timeout: .now() + 2)
            _ = readSemaphore.wait(timeout: .now() + 3)
            return .error("等待 macOS 管理员授权/命令执行超时（\(Int(timeout)) 秒）；可能未执行或结果未知，请人工核对后再继续")
        }
        _ = readSemaphore.wait(timeout: .now() + 5)
        let raw = String(data: box.data, encoding: .utf8) ?? ""
        let lines = raw.components(separatedBy: .newlines)
        if let errorLine = lines.first(where: { $0.contains(errorMarker) }) {
            let rest = errorLine.components(separatedBy: errorMarker).last ?? ""
            let parts = rest.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
            let number = Int(parts.first ?? "") ?? 0
            let message = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
            let lower = message.lowercased()
            if number == -128 || lower.contains("user canceled") || lower.contains("user cancelled") || lower.contains("canceled") || lower.contains("cancelled") {
                return .cancelled
            }
            if [-60005, -60006, -60007, -60004].contains(number) || lower.contains("not authorized") || lower.contains("not permitted") || lower.contains("authorization") || lower.contains("password") || lower.contains("permission") {
                return .denied(message.isEmpty ? "系统拒绝管理员授权（\(number)）" : message)
            }
            return .error(message.isEmpty ? "macOS 管理员授权失败（\(number)）" : "macOS 管理员授权失败（\(number)）：\(message)")
        }
        var exitCode = Int(process.terminationStatus)
        var output = raw
        if let range = raw.range(of: rcMarker, options: .backwards) {
            let tail = raw[range.upperBound...]
            let firstLine = tail.split(whereSeparator: { $0 == "\n" || $0 == "\r" }).first.map { String($0) } ?? ""
            if let parsed = Int(firstLine.trimmingCharacters(in: .whitespaces)) { exitCode = parsed }
            output = String(raw[..<range.lowerBound]).trimmingCharacters(in: .newlines)
        } else if process.terminationStatus != 0 {
            let tail = String(output.suffix(300)).trimmingCharacters(in: .whitespacesAndNewlines)
            return .error("系统授权进程异常退出（\(process.terminationStatus)）" + (tail.isEmpty ? "" : "：\(tail)"))
        }
        return .authorized(exitCode: exitCode, output: output)
    }
}
