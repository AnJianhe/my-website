# 自有 RustDesk 自动绑定（v1）

## 目标

交付不再由服务端凭空生成一个和设备无关的验证码。Mac 代理必须在本机真实设置 RustDesk
固定密码后，才把真实 ID 和新验证码回传；到期、退租、退款后必须真实轮换本机密码。

## 已实现

- `scripts/rent-agent/rent-agent.sh` v5.3 默认 `REMOTE_PROVIDER=rustdesk`：
  - `--get-id` 读取真实 RustDesk ID；
  - `openssl rand -hex 8` 取前 12 位作为一次性固定密码；
  - 调 RustDesk `--password`，只有输出 `Done!` 才算成功；
  - 成功后回传 `{provider:"rustdesk", rustdeskId, rustdeskPassword, deliveryId, deviceId}`；
  - 心跳下发 `rotate` 时，重新生成并写入本机 RustDesk 密码，旧客户密码随即失效；
  - 旧 UU 代码保留为显式 `REMOTE_PROVIDER=uu` 回退，不再是默认主路径。
- `worker/rent/delivery.js` / `worker/rent/index.js`：
  - `completeDelivery` 支持 `provider:"rustdesk"`，校验真实回传的 ID/密码后写入订单
    `rustdeskId/rustdeskPassword/rustdeskUpdatedAt/rustdeskPasswordUpdatedAt`；
  - 成功的自有远控交付不会写入 UU 字段，交付邮件直接使用 RustDesk 凭据。
- `scripts/rent-agent/rustdesk-password-helper.c`：最小 root 助手。只接受 stdin 的
  12 位小写十六进制验证码，固定 exec `/Applications/RustDesk.app/Contents/MacOS/rustdesk --password`；
  不接受参数、路径或任意命令。
- `scripts/rent-agent/install-rustdesk-password-helper.command`：管理员一次性安装助手并设
  root:wheel 4755。安装后在 `rent-agent.env` 设
  `RUSTDESK_ADMIN_HELPER="/usr/local/libexec/cathe-rustdesk-password"`。

## 部署前置条件

1. 目标 Mac 已安装 RustDesk，并已在系统设置授予屏幕录制/辅助控制权限，能够被另一台机器连接。
2. 用云端产物里的安装器一次性安装 root 助手；检查属主/权限为 root:wheel 且 setuid。
3. `rent-agent.env` 配置 `RUSTDESK_ADMIN_HELPER`，不要配置 `REMOTE_PROVIDER=uu`。
4. 先拿测试订单验收，不要把“代码合并”当成“真机已通过”。

## 根助手安全边界

- 固定 RustDesk 路径，不能传任意路径或命令。
- 仅接受正好 12 位 `[0-9a-f]`；多余参数/行长直接拒绝。
- 清除 `DYLD_INSERT_LIBRARIES` / `DYLD_LIBRARY_PATH` / `DYLD_FRAMEWORK_PATH`。
- 租客本来就控制该 macOS 账户及 RustDesk 会话；助手不额外授予任意 root 命令。
- setuid 二进制不能放在租客可写目录；安装器会放到 root-owned `/usr/local/libexec`。

## 验证状态

- 代理脚本测试 38 项通过（含新增自有远控交付成功、写码失败阻断、到期轮换）。
- 交付 / RustDesk 服务端测试通过。
- 云端 macOS 构建 `Rust Console Build` 已产出 arm64 App、arm64 helper 和带正确 bundle root 的分发 zip。
- **未做**：真实 Mac 上的 root 助手安装、实际 RustDesk 连接、旧密码失效验证。完成这些之前，
  此功能只能算代码与构建就绪，不能宣称全自主上线验收通过。
