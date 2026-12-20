import SwiftUI
import Foundation
import AppKit
import Darwin

// Unlocked-only management panels. Nothing in this file is reachable while the
// console is locked; the view model also clears all these drafts on lock/expiry.

// MARK: - Action queue panel

@MainActor
struct ActionQueuePanel: View {
    @ObservedObject var model: ConsoleModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("受控动作队列").font(.subheadline.weight(.semibold))
            Text("动作由服务端记录并需确认口令；重装与从零重置都不会自动执行，必须在本机解锁界面再次确认。点击按钮不代表已授权：每一步都会重新检查服务端会话与动作状态。常规交付前清理（cleanup_user_data / cleanup_preview）的新助手与正式策略尚未接入，旧 reset-macos.sh 白名单不再由 GUI 调用，本面板不提供假清理；真正的完整清理请用下方“从零开始”。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button("请求立即上报") { Task { await model.createAction(type: "refresh_report") } }
                    .disabled(model.isActing || model.hasActiveAction("refresh_report"))
                Spacer()
                Text("常规清理：尚未接入新助手").font(.caption2).foregroundStyle(.secondary)
            }
            if let message = model.actionMessage {
                Text(message).font(.footnote).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            if !model.pendingConfirmationActions.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("等待服务端确认口令").font(.subheadline.weight(.semibold))
                    ForEach(model.pendingConfirmationActions) { action in
                        PendingActionRow(model: model, action: action)
                    }
                }
            }
            let waiting = model.cleanupActionsAwaitingLocalConfirm + model.reinstallActionsAwaitingLocalConfirm
            if !waiting.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("等待本机确认（不会自动执行）").font(.subheadline.weight(.semibold)).foregroundStyle(.orange)
                    ForEach(waiting) { action in
                        LocalConfirmRow(model: model, action: action)
                    }
                }
            }
            if !model.recentFinishedActions.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("最近动作").font(.subheadline.weight(.semibold))
                    ForEach(model.recentFinishedActions) { action in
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
private struct LocalConfirmRow: View {
    @ObservedObject var model: ConsoleModel
    let action: RemoteAction

    private var title: String {
        switch action.type {
        case "cleanup_user_data": return "旧版常规清理（未接入）"
        case "reinstall_tools": return "重装所选受管工具"
        default: return ActionText.label(action.type)
        }
    }

    private var detail: String {
        switch action.type {
        case "cleanup_user_data":
            return "旧版 cleanup_user_data 动作不再由 GUI 执行旧 reset-macos.sh 白名单；新的常规清理助手与正式策略尚未接入、安装路径未定。请取消该动作，不要把它当作完整清理。需要真正的完整清理/重建请使用“从零开始”。"
        case "reinstall_tools":
            let picked = (action.selection ?? ConsoleRuntime.toolIds).joined(separator: "、")
            return "将调用审计加固后的受管重装助手卸载并重装所选工具（\(picked)），正在运行的工具会被中断。它要求 root-owned 可信助手/离线包/管理员 helper，且只删有 root-owned install record + 签名/Team ID 的工具；缺这些 root 组件会在执行前/由助手如实失败，不用 ~/.rent-agent 用户级脚本自提权，也不假成功。"
        default:
            return ""
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("\(title) · 已获服务端批准").font(.caption.weight(.semibold))
            Text(detail).font(.caption).fixedSize(horizontal: false, vertical: true)
            HStack {
                if action.type != "cleanup_user_data" {
                    Button("执行本机动作…") { model.beginLocalConfirm(action) }
                        .buttonStyle(.borderedProminent)
                        .tint(.red)
                        .disabled(model.isExecutingLocalAction || model.isFactoryWorking || model.isRefreshingActions || model.isActing)
                }
                Button("取消该动作") { Task { await model.cancelAction(action) } }
                    .disabled(model.isActing || model.isExecutingLocalAction || model.isFactoryWorking)
                if model.isExecutingLocalAction { ProgressView().controlSize(.small) }
            }
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor))
        .cornerRadius(8)
    }
}

// MARK: - Tools / offline bundle

@MainActor
struct ToolsPanel: View {
    @ObservedObject var model: ConsoleModel

    private var helperFound: Bool {
        let trusted = ConsoleRuntime.resolveTrustedAssistantDir().0?.appendingPathComponent("factory-reinstall.py")
        guard let trusted else { return false }
        return FileManager.default.isReadableFile(atPath: trusted.path) && ConsoleRuntime.isRootOwnedNotWritable(trusted)
    }

    private var pythonFound: Bool { ConsoleRuntime.pythonPath() != nil }

    private var trustedBundleFound: Bool { ConsoleRuntime.resolveTrustedBundleDir(preferred: model.bundleDirSaved) != nil }

    private var adminHelperFound: Bool { ConsoleRuntime.resolveAdminHelper() != nil }

    private var bundleLabel: String {
        model.bundleDirSaved.isEmpty ? "自动检测（未设置自定义）" : model.bundleDirSaved
    }

    private func toolBinding(_ id: String) -> Binding<Bool> {
        Binding(
            get: { model.toolSelection.contains(id) },
            set: { selected in model.setToolSelected(id, selected: selected) }
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("工具管理（DSH / Codex / Claude / Antigravity）").font(.subheadline.weight(.semibold))
                Spacer()
                Button("刷新状态") { Task { await model.refreshTools() } }
                    .disabled(model.toolsLoading)
            }
            Text("状态来自本机只读探测（标准受管路径）；勾选要安装/重装的工具后点“重新安装所选工具…”。审计加固后的 factory-reinstall.py 只接受 root-owned 可信助手、root-owned 可信离线包与 root-owned 管理员 helper（--admin-helper，安装器内部仍各自弹 macOS 管理员授权），并只卸载有 root-owned install record + 签名/Team ID 的受管工具；没有 record 的 App 不会删。缺这些 root 组件时会停在真实 blocker，不会用租客可写脚本自提权，也不会假成功。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Text("root 可信助手：\(helperFound ? "已找到" : "未找到") · root 管理员 helper：\(adminHelperFound ? "已找到" : "未找到") · root 可信离线包：\(trustedBundleFound ? "已找到" : "未找到") · Python：\(pythonFound ? "已找到" : "未找到") · 界面填写的候选目录：\(bundleLabel)")
                .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                TextField("离线安装包目录（含 install-ai-tools.sh、payload/、antigravity/）", text: $model.bundleDirDraft)
                    .textFieldStyle(.roundedBorder)
                Button("保存目录") { model.saveBundleDirectory() }
                Button("清除自定义") { model.bundleDirDraft = ""; model.saveBundleDirectory() }
            }
            if model.toolsLoading && model.tools.isEmpty {
                ProgressView().controlSize(.small)
            } else if model.tools.isEmpty {
                Text("尚未读取工具状态；点“刷新状态”或重新解锁后再试。").font(.caption).foregroundStyle(.secondary)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(model.tools) { tool in
                        HStack(alignment: .top, spacing: 8) {
                            Toggle("", isOn: toolBinding(tool.id)).labelsHidden().toggleStyle(.checkbox)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(tool.label).font(.callout.weight(.semibold))
                                Text(tool.summary).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer()
                        }
                    }
                }
            }
            HStack {
                Button("重新安装所选工具…") { model.requestReinstallTools() }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.isActing || model.isExecutingLocalAction || model.isFactoryWorking || model.hasActiveAction("reinstall_tools") || model.toolSelection.isEmpty)
                if model.isExecutingLocalAction { ProgressView().controlSize(.small) }
                Spacer()
                Text("需先在受控动作队列确认服务端口令，再在本机确认执行").font(.caption2).foregroundStyle(.secondary)
            }
            if let message = model.toolsMessage {
                Text(message).font(.footnote).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        }
        .onAppear {
            if model.tools.isEmpty && !model.toolsLoading {
                Task { await model.refreshTools() }
            }
        }
    }
}

// MARK: - Reconfigure / reassign credentials

@MainActor
struct ReconfigurePanel: View {
    @ObservedObject var model: ConsoleModel

    private var helperFound: Bool {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let trusted = ConsoleRuntime.trustedRoot + "/assistant/factory-credentials.py"
        let user = home.appendingPathComponent(".rent-agent/factory-credentials.py").path
        return FileManager.default.isReadableFile(atPath: trusted) || FileManager.default.isReadableFile(atPath: user)
    }

    private var pythonFound: Bool { ConsoleRuntime.pythonPath() != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("重新配置 / 重新分配（本机凭据）").font(.subheadline.weight(.semibold))
            Text("用于把本机安全改接到新的设备编号与设备 token（例如后台重新分配/换发 token 后）。服务端“改设备归属”必须在后台设备管理操作，本机不会伪造分配；本面板只负责原子写入当前 Mac 的 rent-agent.env、保留安全的非敏感配置，并立即运行 rent-agent.sh 验证上报。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Text("凭据助手：\(helperFound ? "已找到" : "未找到（可信助手目录或 ~/.rent-agent/factory-credentials.py）") · Python：\(pythonFound ? "已找到" : "未找到 python3")")
                    .font(.caption2).foregroundStyle(.secondary)
                Spacer()
                Button("打开后台设备管理（获取/重发 token）") {
                    if let url = URL(string: "https://mycathe.cn/rent/admin/") {
                        NSWorkspace.shared.open(url)
                    }
                }.buttonStyle(.link)
            }
            VStack(alignment: .leading, spacing: 8) {
                TextField("设备编号 RENT_DEVICE_ID", text: $model.reconfigureDeviceId)
                SecureField("设备 token（64 位 hex，只存内存）", text: $model.reconfigureToken)
                SecureField("当前配置密码（服务端二次验证）", text: $model.reconfigurePassword)
            }
            .textFieldStyle(.roundedBorder)
            .disabled(model.isReconfiguring || model.isExecutingLocalAction || model.isFactoryWorking)
            HStack {
                Button("写入本机凭据并验证上报…") { _ = model.prepareReconfigure() }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.isReconfiguring || model.isExecutingLocalAction || model.isFactoryWorking)
                if model.isReconfiguring { ProgressView().controlSize(.small) }
                Spacer()
                Text("API 基址固定规范为 https://mycathe.cn").font(.caption2).foregroundStyle(.secondary)
            }
            if let message = model.reconfigureMessage {
                Text(message).font(.footnote).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        }
        .alert("确认更新本机凭据？", isPresented: $model.showReconfigureConfirm) {
            Button("取消", role: .cancel) {
                model.reconfigurePassword = ""
                model.reconfigureToken = ""
            }
            Button("确认写入并验证", role: .destructive) {
                Task { await model.runReconfigure() }
            }
        } message: {
            Text("将通过本机凭据助手原子替换 ~/.rent-agent/rent-agent.env（权限 600，保留安全的非敏感配置，不保留持久旧 token 备份），并立即调用 rent-agent.sh 验证上报。token 只经 stdin 传入；新 token 被拒或上报失败时会回滚旧配置（没有旧配置或从零阶段则删除新 env）。")
        }
    }
}

// MARK: - From-zero reset

@MainActor
struct FactoryResetPanel: View {
    @ObservedObject var model: ConsoleModel

    private var helperFound: Bool {
        ConsoleRuntime.resolveTrustedAssistantDir().0 != nil
    }

    private var credentialsFound: Bool {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let trusted = ConsoleRuntime.trustedRoot + "/assistant/factory-credentials.py"
        let user = home.appendingPathComponent(".rent-agent/factory-credentials.py").path
        return FileManager.default.isReadableFile(atPath: trusted) || FileManager.default.isReadableFile(atPath: user)
    }

    private var pythonFound: Bool { ConsoleRuntime.trustedPythonPath() != nil }

    private var rootExecutorReady: Bool { geteuid() == 0 && helperFound }

    private var bundleLabel: String {
        model.bundleDirSaved.isEmpty ? "自动检测（未设置自定义）" : model.bundleDirSaved
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("从零开始（工厂级完整重建）").font(.subheadline.weight(.semibold))
            Text("高影响操作：会真正删除当前租客 HOME 中除运行助手、可信离线包、受保护状态与安装基线之外的全部用户数据——包括 Safari Cookies、DSH 用户文件/配置、浏览器登录态、Keychain 条目等；会卸载并重装受管 AI 工具、重建基线；UU 远程配置也会被删除，可能中断远程控制，建议现场执行。不会全盘抹除，不绕过 TCC；删不掉或未实机验证的项会列为 blocker，不会假称完成。")
                .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            Text("root 可信执行器：\(rootExecutorReady ? "当前进程为 root 且已找到可信助手" : "未就绪（当前 GUI 非 root；且尚未安装 root helper / 认证 IPC）") · 可信目录从零助手：\(helperFound ? "已找到" : "未找到（~/.rent-agent 副本不被信任）") · 凭据助手：\(credentialsFound ? "已找到" : "未找到") · root Python：\(pythonFound ? "已找到" : "未找到") · 离线包：\(bundleLabel)")
                .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Text("当前真实状态：从零生产流程要求由管理员安装的 root 可信执行器（root-owned 代码/策略/状态 + 认证 IPC）运行；该执行器/安装包尚未交付。租客 GUI 不会用 osascript 自提权，也不会调用租客可写的旧脚本。点“① 只读检测”会如实停在 root_executor_required blocker，不删除任何数据、不把未执行当成功。后续接入 root helper 后，GUI 只消费其经认证 IPC 回传的只读摘要。")
                .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            Text("流程：① 只读检测 → ② 服务端确认口令批准（FACTORY_RESET_FROM_ZERO） → ③ 配置密码服务端复核 + 本机确认词 + 不可撤销警告 → ④ 清理 → 卸载/重装 → 验证/基线 → ⑤ 输入新凭据并验证 → finalize 通过后才算完成。")
                .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            stageSection
            if model.factoryAwaitingCredentials {
                credentialSection
            } else {
                planSection
                executeSection
            }
            if let message = model.factoryMessage {
                Text(message).font(.footnote).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        }
        .onAppear {
            if model.tools.isEmpty && !model.toolsLoading {
                Task { await model.refreshTools() }
            }
        }
    }

    private var stageSection: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(ConsoleRuntime.stageItems) { item in
                StageRow(label: item.label, status: model.factoryStages[item.id] ?? "", detail: model.factoryStageDetails[item.id] ?? "")
            }
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor))
        .cornerRadius(8)
    }

    private var planSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Button("① 只读检测并生成计划") { model.runFactoryPlanOnly() }
                    .disabled(model.factoryPlanBusy || model.isFactoryWorking)
                Button("② 请求服务端批准从零重置") { model.requestFactoryReset() }
                    .disabled(model.isActing || model.isFactoryWorking || model.hasActiveAction("factory_reset") || !model.factoryPlanReady || !model.factoryCanApply)
                if model.factoryPlanBusy { ProgressView().controlSize(.small) }
                Spacer()
            }
            if !model.factoryPlanBlockers.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    Text("阻塞项（必须解决后才能执行）").font(.caption.weight(.semibold)).foregroundStyle(.orange)
                    ForEach(Array(model.factoryPlanBlockers.prefix(6)), id: \.self) { blocker in
                        Text("• \(blocker)").font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    if model.factoryPlanBlockers.count > 6 {
                        Text("… 另有 \(model.factoryPlanBlockers.count - 6) 项，详见本机助手日志/状态文件").font(.caption2).foregroundStyle(.secondary)
                    }
                }
            } else if model.factoryPlanReady {
                Text(model.factoryCanApply ? "检测通过：canApply=true。仍不会自动执行，请完成下方服务端/本机确认。" : "检测完成但不能执行（canApply=false）。")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if model.hasPendingFactoryAction {
                Text("已提交从零重置请求：请在上方“受控动作队列 → 等待服务端确认口令”输入 FACTORY_RESET_FROM_ZERO 并批准。")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if !model.factoryPlanReady || !model.factoryCanApply {
                Text("仅当只读检测通过且 canApply=true 时才允许请求服务端批准与执行；当前不允许。root 可信执行器/可信助手/root Python/可信离线包/layout/基线存储任一未就绪都会停在 blocker，不会清理。")
                    .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private var executeSection: some View {
        if let action = model.factoryQueuedAction {
            VStack(alignment: .leading, spacing: 8) {
                Text("服务端已批准（动作 \(action.id.prefix(8))…）。执行前还需：当前配置密码由服务端复核 + 本机确认词 + 警告框确认；任何一步失败都不会清理。")
                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                SecureField("当前配置密码（服务端二次验证；只存内存）", text: $model.factoryPassword)
                    .textFieldStyle(.roundedBorder)
                    .disabled(model.isFactoryWorking)
                TextField("本机确认词：输入「\(ConsoleRuntime.factoryPhrase)」", text: $model.factoryLocalPhrase)
                    .textFieldStyle(.roundedBorder)
                    .disabled(model.isFactoryWorking)
                HStack {
                    Button("③ 执行从零重建…") { model.beginLocalConfirm(action) }
                        .buttonStyle(.borderedProminent)
                        .tint(.red)
                        .disabled(model.isFactoryWorking || model.isRefreshingActions || model.isExecutingLocalAction || model.factoryPassword.isEmpty || model.factoryLocalPhrase != ConsoleRuntime.factoryPhrase || !model.factoryPlanReady || !model.factoryCanApply)
                    Button("取消该动作") { Task { await model.cancelAction(action) } }
                        .disabled(model.isActing || model.isFactoryWorking)
                    if model.isFactoryWorking { ProgressView().controlSize(.small) }
                    Spacer()
                }
                if !model.factoryPlanReady || !model.factoryCanApply {
                    Text("需先完成只读检测、canApply=true，才允许执行；当前不允许。").font(.caption2).foregroundStyle(.secondary)
                }
            }
        } else {
            Text("还没有已批准且等待本机确认的从零动作。先只读检测，再请求服务端批准并在上方输入确认口令。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private var credentialSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("⑤ 重新输入新凭据并验证（旧凭据已清除）").font(.caption.weight(.semibold)).foregroundStyle(.orange)
            Text("旧 rent-agent.env 已被从零阶段删除。请输入后台为这台设备登记/重新分配的新设备编号与 token；token 只经 stdin 传给本机凭据助手，不经过命令行、日志、审计或 Worker。助手验证上报成功后才会调用 finalize；只有 finalize 返回 passed=true 才显示完成。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            TextField("新设备编号 RENT_DEVICE_ID", text: $model.factoryCredentialDeviceId)
                .textFieldStyle(.roundedBorder)
                .disabled(model.isFactoryWorking)
            SecureField("新设备 token（64 位 hex，只存内存）", text: $model.factoryCredentialToken)
                .textFieldStyle(.roundedBorder)
                .disabled(model.isFactoryWorking)
            HStack {
                Button("写入新凭据并验证（finalize）") { model.submitFactoryCredentials() }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.isFactoryWorking || model.isExecutingLocalAction)
                Button("重试最终验证") { model.retryFactoryFinalize() }
                    .disabled(model.isFactoryWorking || model.isExecutingLocalAction)
                if model.isFactoryWorking { ProgressView().controlSize(.small) }
                Spacer()
            }
            Text("若上次凭据已写入但 finalize 未通过，可点“重试最终验证”而不重复输入 token。运行编号：\(model.factoryRunId.isEmpty ? "未知" : String(model.factoryRunId.prefix(12)) + "…")")
                .font(.caption2).foregroundStyle(.secondary)
        }
    }
}

@MainActor
private struct StageRow: View {
    let label: String
    let status: String
    let detail: String

    private var text: String {
        switch status {
        case "": return "待执行"
        case "pending": return "待执行"
        case "running": return "进行中"
        case "succeeded": return "已完成"
        case "failed": return "失败"
        case "blocked": return "阻塞"
        case "skipped": return "跳过"
        case "awaiting-secure-input": return "等待输入新凭据"
        default: return status
        }
    }

    private var color: Color {
        switch status {
        case "succeeded": return .green
        case "failed", "blocked": return .red
        case "running": return .orange
        default: return .gray
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(label).font(.caption)
                Spacer()
                Text(text).font(.caption).foregroundStyle(color)
            }
            if !detail.isEmpty {
                Text(detail).font(.caption2).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
