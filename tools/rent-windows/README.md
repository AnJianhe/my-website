# CatHe 租赁远程（Windows x64）

仅供已有租赁订单的客户试用。Windows 10/11 x64，自带 .NET Framework 4.8/4.8.1 的系统可直接运行。

1. 从 [RustDesk 官方发布页](https://github.com/rustdesk/rustdesk/releases/tag/1.5.5) 安装 Windows x64 版。引擎单独安装，本工具不捆绑、不修改 RustDesk。
2. 打开 `CatHe-Rental-Remote-x64.exe`，输入租赁邮箱、密码和 16 位订单号，再点「登录并连接」。
3. 租赁服务器确认归属、付款、交付和有效期，客户端才会唤起 RustDesk。连接是否成功以 RustDesk 窗口为准。

构建：在 Windows x64 上运行 `./tools/rent-windows/Build.ps1`。脚本编译并自动执行无界面自检。

这是未签名试用版。连接沿用 RustDesk 本机的现有服务器设置；本工具不会改 RustDesk 配置，不会安装服务。N1 中转和 IPv6 直连还没接入。

租赁账号密码不会保存到磁盘，也不会传给 RustDesk。RustDesk 的远程密码通过其 CLI 参数传入，在本机短时间可能被有权限的进程观察到；它不是一次性票据。固定远程密码不会因租约到期自动失效。生产批量发放前应轮换远程密码，并考虑用专用内核避免命令行传递凭据。
