# 随包二进制（仅 macOS arm64）

这些文件随 `CATHE 一键装机.app` 内嵌；`build-oneclick-app.sh` 和 `provision-cathe.sh` 都会按固定 SHA-256 校验。请勿手工替换而不更新构建器/安装器里的 pin。

| 文件 | 版本 / 来源 | 大小 | SHA-256 |
|---|---|---:|---|
| `rustdesk-password-helper` | 由仓库 `scripts/rent-agent/rustdesk-password-helper.c` 在 macOS arm64 CI 构建的 setuid root 固定密码助手；本次从工作区现有 `CATHE-RENTAL-OneClick-arm64.zip` 的 `CATHE RENTAL.app/Contents/Resources/Installer/rustdesk-password-helper` 取出 | 34,104 | `7c1adda01e72b607b36466a8c35efd7d06bdd2d0200fb428fce5b6dc52be4c80` |
| `jq-macos-arm64` | 官方 [jq 1.7.1 release](https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-macos-arm64)，用于解析报名响应、UU 登录只读检查和 `rent-agent.sh`；官方 `sha256sum.txt` 给出同一哈希 | 807,984 | `0bbe619e663e0de2c550be2fe0d240d076799d6f8a652b70fa04aea8a8362e8a` |

说明：

- helper 必须是 arm64 Mach-O（`cffaedfe` / CPU type `0x0100000c`）。`provision-cathe.sh` 只在哈希匹配时安装；现成构建来自现有内嵌资源，源码哈希对应的 CI 验证见 `docs/rustdesk-auto-binding.md`。
- jq 只在系统没有 `jq` 时由安装器复制到 `~/.rent-agent/bin/jq`（0755，root 不需写系统目录），并把该目录加入 rent-agent LaunchAgent 的 `PATH`。系统已有 `jq` 时不覆盖。
- 这两个二进制只做各自声明的用途；不授予其他权限。`rustdesk-password-helper` 的安全边界见 `docs/rustdesk-auto-binding.md`。
- **许可**：`jq` 以 MIT 许可发布；完整许可文本随 App 内嵌在 `Resources/jq-LICENSE.txt`（来自 [jq-1.7.1 COPYING](https://raw.githubusercontent.com/jqlang/jq/jq-1.7.1/COPYING)），再分发时请保留。`rustdesk-password-helper` 来自本仓库 `scripts/rent-agent/rustdesk-password-helper.c`（项目自有源码），不含第三方组件。
- **RustDesk 本体不随本 App 分发**：安装时才从官方 GitHub release 下载 arm64 DMG 并校验哈希，由用户/设备直接按 RustDesk 自己的许可（AGPL-3.0）获取；公开包内不包含 RustDesk 源码或 app 二进制。UU Remote 同理不在包内、不自动安装。
- 可复现校验（在仓库根）：

```bash
shasum -a 256 scripts/rent-agent/vendor/rustdesk-password-helper scripts/rent-agent/vendor/jq-macos-arm64
file scripts/rent-agent/vendor/rustdesk-password-helper scripts/rent-agent/vendor/jq-macos-arm64
```
