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
            return "将请求管理员授权并把所选工具（\(picked)）交给审计加固后的受管重装助手以 root 模式卸载/重装，正在运行的工具会被中断。点击后先弹 macOS 系统授权框；授权成功才继续（如缺 root-owned 助手/离线包会在同一授权内先安装再执行）。只卸载有 root-owned install record + 签名/Team ID 的工具；真实错误会如实显示，不会假成功。"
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

    private var installerSourceLabel: String {
        let saved = model.bundleDirSaved
        if !saved.isEmpty, ConsoleRuntime.isInstallerSource(URL(fileURLWithPath: saved)) {
            return saved
        }
        return "自动探测（~/Downloads / ~/Desktop / App Resources）；未找到请点右侧选择部署包"
    }

    private var trustedBundleFound: Bool { ConsoleRuntime.resolveTrustedBundleDir(preferred: model.bundleDirSaved) != nil }

    private var rootPythonFound: Bool {
        let path = ConsoleRuntime.trustedRoot + "/python/bin/python3"
        return FileManager.default.isExecutableFile(atPath: path) && ConsoleRuntime.isRootOwnedNotWritable(URL(fileURLWithPath: path))
    }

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
            Text("状态来自本机只读探测（标准受管路径）。勾选工具后点“重新安装所选工具…”会先弹 **macOS 原生管理员授权框**：授权成功则用同一授权安装/启动 root-owned assistant、可信离线包与 root 重装环境（部署包里的 `rent-agent/install-factory-assistant.command --apply`），再创建重装请求；然后仍需在动作队列输入 REINSTALL_TOOLS 并完成本机警告框确认，执行时再次弹系统授权，以 root 模式运行审计加固后的 `factory-reinstall.py`（安装器降权租客；只卸载有 root-owned install record + 签名/Team ID 的受管工具，无 record 的 App 不删）。取消/系统拒绝会显示未执行；缺部署包/可信 Python 等真实错误会如实显示，不假成功。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Text("root 可信助手：\(helperFound ? "已找到" : "未找到（点击重装会先弹管理员授权自动安装）") · root Python：\(rootPythonFound ? "已找到" : "未找到（安装器会校验/报告）") · root 可信离线包：\(trustedBundleFound ? "已找到" : "未找到（授权安装时一并部署）") · 界面填写的候选目录：\(bundleLabel)")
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
                Text("点击会先弹管理员授权→再在动作队列确认服务端口令→本机确认执行（执行时再弹授权）").font(.caption2).foregroundStyle(.secondary)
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
        ConsoleRuntime.factoryAdminctlReady()
    }

    private var credentialsFound: Bool {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let trusted = ConsoleRuntime.trustedRoot + "/assistant/factory-credentials.py"
        let user = home.appendingPathComponent(".rent-agent/factory-credentials.py").path
        return FileManager.default.isReadableFile(atPath: trusted) || FileManager.default.isReadableFile(atPath: user)
    }

    private var pythonFound: Bool { ConsoleRuntime.pythonPath() != nil }

    private var installerSourceLabel: String {
        let saved = model.bundleDirSaved
        if !saved.isEmpty, ConsoleRuntime.isInstallerSource(URL(fileURLWithPath: saved)) {
            return saved
        }
        return "自动探测（~/Downloads / ~/Desktop / App Resources）；未找到请点右侧选择部署包"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("从零开始（工厂级完整重建）").font(.subheadline.weight(.semibold))
            Text("高影响操作：会真正删除当前租客 HOME 中除运行助手、可信离线包、受保护状态与安装基线之外的全部用户数据——包括 Safari Cookies、DSH 用户文件/配置、浏览器登录态、Keychain 条目等；会卸载并重装受管 AI 工具、重建基线；UU 远程配置也会被删除，可能中断远程控制，建议现场执行。不会全盘抹除，不绕过 TCC；删不掉或未实机验证的项会列为 blocker，不会假称完成。")
                .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            Text("root 管理调用层（固定路径 /Library/Application Support/RentAgent/bin/factory-adminctl）：\(helperFound ? "已找到" : "未找到 / 不可执行 / 不可信（DAEMON_UNAVAILABLE）") · 凭据助手：\(credentialsFound ? "已找到" : "未找到") · 凭据助手 Python：\(pythonFound ? "已找到" : "未找到")")
                .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Text("当前调用方式（已改为系统授权流程）：每次点“只读检测 / 执行从零重建 / 重试最终验证”都会先弹出 **macOS 原生管理员授权框**（`osascript … with administrator privileges`），密码只在系统弹窗输入、绝不经过本 App 字段/日志/argv。授权成功后，在同一授权内按需安装/启动 root-owned assistant 与 LaunchDaemon（安装器为部署包里的 `rent-agent/install-factory-assistant.command --apply`），再经固定 `factory-adminctl` 动作继续；若已装且 daemon 正常，则直接执行该动作。取消/系统拒绝才中止并显示“未执行”。root daemon（PR #226 原型，未真机验收）负责以 root 运行；缺可信 Python 3.9+ 时安装器会返回真实错误（如 PYTHON_RUNTIME_MISSING）。当前 plan 仍会返回真实审计 blockers（停进程/FDA/Keychain/shared/tmp/账户重建/credential root trust/layout 未 mac-verified 等），所以 canApply 仍为 false；不会删除或假成功。")
                .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button("安装/启动管理员组件并继续（系统授权）") { model.authorizeRootComponentsAndPlan() }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.factoryPlanBusy || model.isFactoryWorking)
                Button("选择部署包目录…") { chooseDeploymentPackage() }
                    .disabled(model.factoryPlanBusy || model.isFactoryWorking)
                if model.factoryPlanBusy { ProgressView().controlSize(.small) }
                Spacer()
            }
            Text("管理员安装源（部署包根）：\(installerSourceLabel)")
                .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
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
                Button("① 只读检测并生成计划（弹系统授权）") { model.runFactoryPlanOnly() }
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
                Text("仅当只读检测通过且 canApply=true 时才允许请求服务端批准与执行；当前不允许。每次检测/执行都会先弹 macOS 管理员授权；未找到部署包时请点上方“选择部署包目录…”。真实审计 blockers 未解决前保持 canApply=false，不会清理。")
                    .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private var executeSection: some View {
        if let action = model.factoryQueuedAction {
            VStack(alignment: .leading, spacing: 8) {
                Text("服务端已批准（动作 \(action.id.prefix(8))…）。执行前还需：当前配置密码由服务端复核 + 本机确认词 + 警告框确认；随后点击执行会先弹 macOS 管理员授权框，授权成功才继续，取消/拒绝则不执行。任何一步失败都不会清理。")
                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                SecureField("当前配置密码（服务端二次验证；只存内存）", text: $model.factoryPassword)
                    .textFieldStyle(.roundedBorder)
                    .disabled(model.isFactoryWorking)
                TextField("本机确认词：输入「\(ConsoleRuntime.factoryPhrase)」", text: $model.factoryLocalPhrase)
                    .textFieldStyle(.roundedBorder)
                    .disabled(model.isFactoryWorking)
                HStack {
                    Button("③ 授权并执行从零重建…") { model.beginLocalConfirm(action) }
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

    private func chooseDeploymentPackage() {
        let panel = NSOpenPanel()
        panel.title = "选择解压后的部署包根目录"
        panel.message = "需包含 rent-agent/install-factory-assistant.command、rent-agent/factory-install.py、payload/、install-ai-tools.sh"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        if panel.runModal() == .OK, let url = panel.url {
            _ = model.adoptDeploymentPackage(url)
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
