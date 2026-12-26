# CATHE 新 Mac 一键装机 MVP（macOS arm64）

状态：**MVP 源码与 Windows 结构打包已实现；尚未在真实 Mac 上跑过安装，也未在真机验证签名/权限/UU 登录。** 本工具当前只做「新机装机」，不执行客户隔离 reset/wipe、不调用交付或换码接口、不写订单、不重启机器。

当前修复版本：**0.1.2**（build 20261226）。同步线上 rent-agent v5.6.2 / reset-2026-12-24-preserveremote 的版本与固定哈希；安装器确认 `ONECLICK_VERSION`，并取消用随机密码调用 RustDesk helper 的自检，避免覆盖永久密码。

## 入口与产物

| 路径 | 用途 |
|---|---|
| `scripts/rent-agent/provision-cathe.sh` | 真正安装器（bash 3.2 兼容，macOS 自带工具 + 随包 jq） |
| `scripts/rent-agent/build-oneclick-app.sh` | 构建 `CATHE 一键装机.app` + 单 zip + SHA-256 |
| `scripts/rent-agent/oneclick-zip.py` | 无 `zip` 的宿主（如 Windows Git Bash）的 stdlib 打包器 |
| `scripts/rent-agent/vendor/rustdesk-password-helper` | 已验证的 arm64 root helper 二进制（固定 SHA-256） |
| `scripts/rent-agent/vendor/jq-macos-arm64` | 官方 jq 1.7.1 arm64（固定 SHA-256），仅系统无 jq 时安装到 `~/.rent-agent/bin/jq` |
| `scripts/rent-agent/provision-cathe.test.cjs` | 模拟 macOS/curl 的离线自动化测试 |
| `scripts/rent-agent/build-oneclick-app.test.cjs` | 构建产物结构与哈希测试 |
| `docs/mac-oneclick-enroll-backend.md` | 报名后端接口/幂等/故障语义 |

生成后的 zip 包含：

```text
CATHE 一键装机.app/
  Contents/
    Info.plist
    PkgInfo
    MacOS/cathe-oneclick                 # bash 主入口；Finder 无 TTY 时用 Terminal 打开安装器
    Resources/
      provision-cathe.sh
      provision-cathe.command             # 同一安装器的 .command 副本（Finder 拉起 Terminal 用）
      rent-agent.sh                     # v5.4
      reset-macos.sh                    # reset-2026-12-24-preserveremote
      com.cathe.rentagent.plist
      rustdesk-password-helper
      jq-macos-arm64
      VERSION
      BUILD-INFO.txt
      SHA256SUMS                        # 内嵌文件哈希
      VENDOR-NOTICES.md
      jq-LICENSE.txt                    # jq 1.7.1 的 MIT 许可文本（再分发保留）
      README.md
BUILD-INFO.txt                          # 版本、源码 commit、实际签名结果、固定哈希
SHA256SUMS                              # 整个 app 内文件 + BUILD-INFO.txt
```

zip 旁边写有 `CATHE-OneClick-arm64-0.1.2.zip.sha256`。签名结果只按实际记录：macOS 上尝试 `codesign --force --sign -` 并 `codesign --verify --strict`，成功也只写 **ad-hoc、无 Developer ID、未 notarize**；Windows/Linux 上明确写 `unsigned (built on non-macOS; codesign was NOT run)`，绝不宣称已签名。macOS 上用 ad-hoc 前仍建议先在本机跑构建脚本；从网络下载的未签名/ad-hoc 包可能需右键打开或去掉 quarantine。

## 在真实 Mac 上构建与运行

在 Arm64 Mac 上（Mac 自带 `/usr/bin/zip`；无需 Xcode，构建主入口是 bash 而非 Swift）：

```bash
git fetch origin
git switch feat/mac-oneclick-installer-20261222
bash scripts/rent-agent/build-oneclick-app.sh
# 产出：dist/CATHE-OneClick-arm64-0.1.2.zip 与同名 .sha256
```

查看本机构建结果里的 `signing=` 行或脚本输出；若 `codesign` 失败会如实标记 `unsigned`，不会阻止结构产物生成，但请先查明原因。只在本机生成/验签，不安装到 `/Applications`，也不请求管理员权限（构建阶段）。

安装（在 `dist/` 解压后）：

```bash
unzip CATHE-OneClick-arm64-0.1.2.zip
open "CATHE 一键装机.app"
# 若 Finder 不自动弹 Terminal，可手动：
/bin/bash "CATHE 一键装机.app/Contents/Resources/provision-cathe.sh"
```

安装器是终端交互式脚本。Finder 直接双击 `.app` 时，主入口检测无 TTY 会执行 `open -a Terminal .../provision-cathe.command`；请把弹出来的 Terminal 窗口留到结束。**安装前请先在真实 Mac 上验收；不要在没有确认数据的情况下运行 reset/wipe（本安装器不会运行它）。**

### 需要你准备/操作的内容

1. 一台 Apple Silicon Mac、macOS 11+、当前用户属于 `admin` 组且知道管理员密码（`sudo -v` 会请求授权）。
2. 管理员在后台签发的一次性装机码（`enr_` + 64 hex）。通过隐藏输入或 `CATHE_ENROLL_CODE`（自动化测试用）提供；不写入 env/日志/curl argv。
3. 空闲/新机、可联网（下载 RustDesk 30 MB；`--offline` 仅跳过 agent/reset 下载，不跳过 RustDesk）。
4. UU Remote 若需要：在本机图形界面手动安装/登录（见下）。
5. TCC 权限在系统设置里人工授予（见下）。
6. 若要将管理员初始密码设为 `123456`：见下。

## 安装器做了什么

1. **预检**：Darwin / arm64 / macOS ≥ 11 / 当前非 root 且在 admin 组；准备 jq（系统 jq 或校验随包 jq）；`sudo -v` 管理员授权。
2. **硬件 SN**：`ioreg -c IOPlatformExpertDevice -d 2` 取 `IOPlatformSerialNumber`（及 `IOPlatformUUID`）；显示原始 SN 与客户端规范化预览，必须确认（`--yes` 供自动化）。**发送原文，最终规范化/去重以服务端为准**；序列号不是凭据，不能单独换 token。
3. **报名**：`POST https://mycathe.cn/rent/api/enroll`，`Content-Type: application/json`，`x-enroll-code` 头；JSON `{serial, model?, label?, hardwareUuid?}`（UUID 只上传，服务端仅存哈希）。curl 配置 `-K` 文件 0600（目录 0700）包含 URL/header/body 文件引用；**argv 不含装机码、token 或请求体**，不使用 URL query。仅 `--yes` + `CATHE_ENROLL_CODE` 可非交互测试。
4. **响应校验**：必须 HTTP 200、`ok=true`、`deviceId` 合法、`token` 为 64 位小写 hex、`tokenUpdated` bool、`credentialDelivery=="server-only"`；否则视为失败，绝不写 env。错误只显示后端 `error`（截断/单行），不转储原始 body。
5. **失败/重试语义（按报名后端文档）**：
   - 同码只可能核销一次；**不会自动签发/换用新码**。
   - 仅网络错误（curl 非 0）与 HTTP 429/502/503/504 用**同一码**最多 3 次（初始 + 2 次，间隔 2 秒）；401/409/400/403 等不重试。
   - 503 可能「D1 未提交、码仍可用」或「D1 已核销但 KV 失败、码已用且无 token」。同码重试遇到 409 会明确提示「旧码可能已核销，请管理员重新签码」，不会假装成功。
   - 成功后不会重复请求报名。重复同一 SN 由服务端保证同 `deviceId` 并轮换 token；本安装器不自行生成设备号。
6. **env 原子写**：只有报名响应通过校验后才写 `~/.rent-agent/rent-agent.env`（0600，目录 0700）；先备份旧 env 为 `rent-agent.env.bak-<时间>-<pid>`（若存在），同目录临时文件 + `mv` 原子替换。保留所有非受管行/自定义设置（如 `UUYC_CLI`、`RESET_WIPE_USER_DATA` 等），移除受管旧 key（含 `REMOTE_PROVIDER=uu`），追加：
   ```dotenv
   RENT_DEVICE_ID=<服务端返回>
   RENT_DEVICE_TOKEN=<服务端返回，仅写 env>
   RENT_API_BASE=https://mycathe.cn
   RUSTDESK_ADMIN_HELPER=/usr/local/libexec/cathe-rustdesk-password
   ```
   不写 `REMOTE_PROVIDER=uu`（也不写其他 `REMOTE_PROVIDER`；v5.6.2 默认 rustdesk）。不复制 mac601 token；不读取/回传管理员密码密文。
7. **agent/reset 脚本**：默认从 `https://mycathe.cn/rent/agent/{rent-agent.sh,reset-macos.sh}` 下载到临时目录，核对 `AGENT_VERSION="5.6.2"` / `RESET_VERSION="reset-2026-12-24-preserveremote"` / 固定 SHA-256 / `bash -n`，再原子替换 `~/.rent-agent/` 下 0700 文件。失败不替换现有脚本。`--offline` 使用 App 内嵌、同样哈希校验的副本。
8. **RustDesk**：官方 1.5.5 arm64 DMG（`https://github.com/rustdesk/rustdesk/releases/download/1.5.5/rustdesk-1.5.5-aarch64.dmg`）SHA-256 `9ba7e31579d205f8e45aa2701f476f0bd42800f816a98167adec51202c98eb0a`；挂载→复制→安装到 `/Applications/RustDesk.app`→启动→等待 `/tmp/RustDesk-service/ipc_service`（生产要求 Unix socket；测试模式允许普通文件）。若已是 1.5.5 则跳过下载/复制，仍检查 IPC。支持 `CATHE_RUSTDESK_DMG` 本地文件但同样验哈希。
9. **root helper**：从内嵌资源读 `rustdesk-password-helper`，校验 SHA-256 `7c1adda01e72b607b36466a8c35efd7d06bdd2d0200fb428fce5b6dc52be4c80`；`sudo install` 到 `/usr/local/libexec/cathe-rustdesk-password`，root:wheel 4755，原子替换；非测试模式校验 `root:wheel:-rwsr-xr-x`。随后不运行用随机密码调用 helper 的自检（`RustDesk --password` 会立即覆盖永久密码，随机值又未保存）；只核对 helper 的属主/权限和 RustDesk IPC。实际写入密码留给管理员在已知密码时验证。
10. **UU Remote**：只读检测（见下），不安装、不登录、不抓密钥。
11. **LaunchAgent**：渲染内嵌 `com.cathe.rentagent.plist`（label 固定 `com.cathe.rentagent`，`ProgramArguments=/bin/bash <HOME>/.rent-agent/rent-agent.sh`，`WorkingDirectory/StandardOutPath` 为 `<HOME>/.rent-agent`，`StartInterval=300`/`RunAtLoad=true`），PATH 注入 `<HOME>/.rent-agent/bin`；写入 `~/.rent-agent/com.cathe.rentagent.plist` 和 `~/Library/LaunchAgents/com.cathe.rentagent.plist`；`launchctl bootout`→`enable`→`bootstrap`→`kickstart -k`→`print` 核验。**不执行 shutdown/reboot**。安装器自身不调用 reset/交付/换码；但 launchd 的 RunAtLoad 会启动 v5.4 正常心跳，若服务端该设备恰好有待办，代理自身行为不在安装器控制内（新报名设备为 `pending_deployment`）。
12. **结果汇总**：逐项列出 `passed` / `manual_required` / `FAILED`；必需自动步骤失败则退出码 2；报名失败退出码 4；预检/中止退出码 3。`manual_required` 不计为自动完成，但不会阻止其他步骤继续执行。

## manual_required 的真实边界（不伪装完成）

### UU Remote 自动安装/登录

调研结论：工作区 `.tmp/uuyc_app/Applications/UURemote.app` 是官方 UU Remote 4.51.0（签名 app）；`.tmp/uuyc_mac/UURemote.pkg` 是 4.51.0 的官方 pkg（postinstall 只注册 LaunchAgent/Daemon、CLI 链接，不登录）。app 内 `uuyc-cli` 的命令是 `assist` / `term` / `version` 等，**没有合法 CLI 登录接口**；工作区的 `install-ai-tools.sh`、factory 脚本和 README 也没有 UU 自动安装/登录实现。官方安装包当前版本会滚动更新（现在是 4.52.0），登录必须在本机图形界面完成，可能涉及验证码/2FA。因此本 MVP **不实现也不伪造 UU 自动安装/登录**。

只读检测（不打印协助 ID、不读 keychain、不抓 key、不绕过验证码/2FA）：

- 找不到 `/Applications/UURemote.app` 或 `uuyc-cli` → `manual_required`，提示从官方 `https://uuyc.163.com/download/` 手动安装、打开、登录。
- 已安装：运行与 `rent-agent.sh --uu-check` 相同的 `uuyc-cli assist id --json`；`code==0` 且 `data.assistId` 非空 → `passed`「已安装且登录态可用」；否则 → `manual_required`，提示在本机界面手动登录后再检查。
- 不执行 `assist reset-code`、不保存 UU 协助 ID/验证码。

### TCC（FDA / ScreenCapture / Accessibility）

脚本**不会**调用 `tccutil` 写入、不会修改 TCC.db、不会静默授权。只做只读探测：

- FDA：对 `~/Library/Safari`、`~/Library/Mail`、`~/Library/Messages`、`~/Library/Application Support/com.apple.TCC` 做 `ls` 可读性探测，结果分 `readable_not_proof` / `blocked` / `inconclusive`；`ls` 可读**不等于** TCC 已授权证明。
- ScreenCapture / Accessibility：若 `sqlite3` 可读 `~/Library/Application Support/com.apple.TCC/TCC.db`，查询 RustDesk/UU/Terminal/iTerm 的相关行；读不到则明确 `unreadable` / `query_failed` / `unknown`，不推断为已授权。
- 整体固定 `manual_required`。需要在「系统设置 → 隐私与安全性」人工处理：完全磁盘访问给 `/bin/bash` 与 Terminal/iTerm（手动跑 reset 时），屏幕录制与辅助功能给 RustDesk.app（以及 UU 若用），然后再确认。脚本不会自动打开设置或声称已授权。

### 管理员初始密码 `123456`

后端报名成功时会为该设备保存初始密码密文；安装器不读取、不下载、不回传密文或明文。默认把本机管理员改密列为 `manual_required`，不自动执行。只有显式 `--new-machine`（或 `CATHE_NEW_MACHINE=1`）且处于交互 Terminal、操作者确认「这是全新 Mac」时，才调用官方：

```bash
sudo /usr/sbin/sysadminctl -resetPasswordFor "$USER" -newPassword -
```

`-newPassword -` 由系统直接向终端提示输入，操作者按需求输入 `123456` 并确认；密码不会出现在脚本 argv、shell history 或日志中（脚本也关闭自身 history）。`sysadminctl` 的退出码只说明命令是否成功返回；**安装器不验证密码值是否为 `123456`**，所以即使调用成功仍记为 `manual_required`，需操作者自行用新密码验证 sudo/登录。不要在不属于你的机器上运行 `--new-machine`。若想完全手工设置，保持默认模式即可。

## 自动化测试（离线、无真实装机码、不写生产）

```powershell
# 本机（从仓库根）：
node --test scripts/rent-agent/provision-cathe.test.cjs scripts/rent-agent/build-oneclick-app.test.cjs
# 静态检查（Git Bash / macOS / Linux）：
bash -n scripts/rent-agent/provision-cathe.sh scripts/rent-agent/build-oneclick-app.sh scripts/rent-agent/rent-agent.sh scripts/rent-agent/reset-macos.sh
python -m py_compile scripts/rent-agent/oneclick-zip.py
```

测试用临时 `HOME`、假 `uname/sw_vers/ioreg/id/dscl/curl/sudo/hdiutil/ditto/open/defaults/launchctl/plutil/openssl/sqlite3/...`，并校验：

- SN 从 `ioreg` 读取并进入请求体（`hardwareUuid` 也正确）；缺少 SN 中止；
- 200 成功：env 0600、备份旧 env、保留 `UUYC_CLI` 等自定义项、清除 `REMOTE_PROVIDER=uu`、受管 key 正确；
- 401 / 409 / 503：不写/不改 env、不写 token、不残留临时文件；503 重试使用同一码；错误显示后端 `error`；
- 503→200：同码重试成功，curl 配置/请求体不含在 argv；不泄漏 token 到 stdout/stderr/调用日志；
- 200 字段非法（错 token/deviceId）不写 env；
- 脚本下载/摘要失败不覆盖旧脚本；bootstrap 失败如实记录；
- 全流程：helper 校验/安装命令参数（不触发随机改密自检）、RustDesk DMG 哈希/挂载/复制/IPC、UU 缺失 `manual_required`、TCC `manual_required`、管理员密码默认 `manual_required`、LaunchAgent 渲染 label/path；
- 构建：`CATHE 一键装机.app` 结构、Info.plist、主入口可执行、内嵌文件哈希、`BUILD-INFO.txt`、`SHA256SUMS`、zip 与 `.sha256`；非 macOS 明确 unsigned。

**2026-12-22 真机构建/测试记录（Mac601）**：macOS 27.3 / arm64 / `/bin/bash` 3.2.57；从分支 `feat/mac-oneclick-installer-20261222` 拉取构建，`node --test` 17/17 通过（本次使用 Node 24；仅 mock 测试，未执行真实报名/安装）。`build-oneclick-app.sh` 产出 `CATHE-OneClick-arm64-0.1.1.zip`，`BUILD-INFO` 记录 `signing=ad-hoc (codesign --sign -; no Developer ID, not notarized)`；解压后 `codesign --verify --strict` 输出 `valid on disk` / `satisfies its Designated Requirement`（`flags=0x2(adhoc)`，TeamIdentifier 未设置）。**安装器端到端安装流程仍未在真机执行**。

## 残余风险 / 尚未验证

1. **未在真实 Mac 执行完整安装流程**：真机构建、ad-hoc 签名/验签和 17 项 mock 测试（含 bash 3.2）已通过；但真实 `sudo/install/hdiutil/ditto/open/launchctl/plutil`、RustDesk 启动/助手 `Done!`、LaunchAgent 加载、报名与 env 写入均待真机端到端验收。真机第一步建议先检查 `signing`，再在有备份/可重装的环境跑安装器；不要拿生产租用机首次试。
2. **bash 入口 .app 不是原生 Mach-O**：Finder 启动后依赖 `open -a Terminal` 弹出交互终端；不同 macOS 版本 LaunchServices/Terminal 行为需真机确认。若未弹出，按上文手动在 Terminal 运行内嵌脚本。没有被 Apple notarize，Gatekeeper 可能拦截。
3. **ad-hoc 签名只在本机 macOS 构建时尝试**；Windows 生成的 zip 是 unsigned。即使 ad-hoc 成功，也不等于 Developer ID 公证、不能保证跨机无警告。
4. **安装器不验证设备上线/库存 ready**：设计草稿的「等待成功后确认库存 ready」未实现；需管理员按现有后台流程验收/同步。报名后设备为 `pending_deployment`。
5. **同码重试的固有限制**：若服务端已成功核销但响应丢失/超时，同码重试只能得到 409；旧 token 可能仍有效但新 token 无法取回，需要管理员重新签发新码。安装器不会自动获取新码。
6. **env 写入时机**：报名成功后即原子落盘新 env（旧 token 可能已轮换，必须先保存新 token）；若后续 RustDesk/helper 失败，env 仍指向新设备/token，需用新码重跑安装器。helper 失败不会把 env 里的 `RUSTDESK_ADMIN_HELPER` 撤掉，但汇总会明确 FAILED。
7. **jq 随包与 PATH**：系统没有 jq 时安装到 `~/.rent-agent/bin/jq`，只有渲染后的 LaunchAgent PATH 保证能找到；手动在终端跑 `~/.rent-agent/rent-agent.sh` 需自行把该目录加 PATH。归档二进制只针对 macOS arm64，不能在其他架构运行。
8. **UU/TCC/管理员密码均为人工步骤**；安装器不会绕过验证码/2FA，也不把人工步骤标成 passed。UU 的登录态检测依赖 UU app 已启动/local IPC；CLI 失败可能是服务未就绪，不等同于一定未登录。
9. **TCC 探测可能不准确**：无 FDA 时 TCC.db 不可读是预期情况；`ls` 可读只是线索，不是授权证明。
10. **管理员改密**：`--new-machine` 只对交互终端；`sysadminctl` 的实际提示/是否要求当前密码、FileVault/secure token 行为未在真机验证。不要对生产/在租机器使用 `--new-machine`；若失败，按系统设置人工处理。密码 `123456` 是需求指定弱口令，建议装机后尽快修改并限制管理员读取接口。
11. **LaunchAgent 启动即心跳**：安装器只重载服务，不重启机器；v5.4 自更新可能在后续心跳中替换脚本。若服务端存在该设备待办（交付/换码），正常代理可能执行其既定行为；这与安装器主动调用无关，但真机应先确认设备无待办。
12. **RustDesk 替换**：已有旧版会先退出并整体替换 `/Applications/RustDesk.app`；若旧版正在被远控，连接会短暂中断。`sudo chown` 失败只 warn，不阻断。DMG 安装/启动/权限（屏幕录制/辅助功能）仍需真机确认。
13. **helper 二进制来源**：取自工作区旧 `CATHE-RENTAL-OneClick-arm64.zip` 的内嵌资源（固定哈希），不是现场从源码重新编译；如需最高保证，可在 Mac 上从 `rustdesk-password-helper.c` 复建并对照/更新 pin。
14. **单 zip 可在 Windows 结构生成，但完整真机验收未完成**；不得把本 PR 描述成「已上线/已验收」。未合并、未部署、未写生产订单/设备。
15. **许可清单**：包内只随附项目自有的 `rustdesk-password-helper`（来自 `rustdesk-password-helper.c`）与官方 jq 1.7.1 arm64（MIT，`jq-LICENSE.txt` 随包）；**不内嵌 RustDesk 源码、RustDesk.app 或 DMG**，安装时从官方 release 下载，由设备/用户按 RustDesk 自身许可获取。UU Remote 也不随包分发、不自动安装。不要把 RustDesk 产物合入本仓库或对外发布包，除非先单独核对 AGPL-3.0 义务。
