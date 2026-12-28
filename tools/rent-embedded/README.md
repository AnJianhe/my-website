# CATHE 租赁远程（内置内核开发版）

该目录是 Windows x64 专用客户端的源码覆盖层，基于固定版本的 AGPL-3.0 RustDesk 内核。构建后是一个包含 Flutter 和原生 DLL 的独立程序目录，不依赖另行安装 RustDesk；不会启动此前的外部启动器。

## 构建

1. 检出 RustDesk 源码 `c8fcee54fa301850cbe22190e0c2dc38ba4f67bf`，递归初始化子模块。
2. 安装上游所需 Windows x64 编译环境：Visual Studio C++、Rust 1.75、Flutter 3.24.5、LLVM 15.0.6，以及上游 vcpkg 固定版本依赖；按上游流程生成 Flutter/Rust 桥接文件。
3. 运行 `./tools/rent-embedded/Build.ps1 -Engine <源码目录> -OutDir <输出目录>`。脚本校验源码版本及主仓库已跟踪文件是否修改、hbb_common 子模块版本及其已跟踪文件是否修改，并预检覆盖层锚点和目标文件，然后编译内核和 Flutter UI。为避免混入旧文件或覆盖已有数据，输出目录中若已有同名暂存目录或 ZIP，脚本会拒绝运行，请使用新的输出目录。打包前会比较 Cargo 实际目标目录和 Flutter 产物中的原生 DLL 哈希；若使用自定义 `CARGO_TARGET_DIR`，上游 `engine/target` 必须指向相同产物，否则构建会报错而不打包。
4. 输出 ZIP 是解压运行的多文件包，不是安装器。`.github/workflows/rent-embedded.yml` 记录可复现的 CI 尝试。

## 状态与限制

当前是开发版，未经过远程连接端到端验收。CATHE 的登录、订单号和远程界面由同一程序提供，RustDesk 的原生库作为程序组件加载。
Mac 被控端仍需兼容该协议；此改动不安装或修改任何 Mac。N1 中转和 IPv6 直连尚未接入，默认使用引擎现有的连接配置。
客户端源代码和修改以 AGPL-3.0 提供；上游内核源码与许可见 [对应版本](https://github.com/rustdesk/rustdesk/tree/c8fcee54fa301850cbe22190e0c2dc38ba4f67bf)。发布二进制时应一并提供对应完整源码和第三方许可。

## 本机隔离联调

Node.js 需支持 `node:sqlite`（建议 Node 24），RustDesk 源码目录需已应用覆盖层并完成 Flutter 依赖准备。执行 `./tools/rent-embedded/Test-Contract.ps1 -Engine <源码目录>`；测试仅绑定 127.0.0.1，使用内存数据库和虚构订单，不连接真实租赁服务或远程设备。覆盖有效订单、错误密码、错误订单和过期订单。此测试不验证远程桌面画面或输入。
