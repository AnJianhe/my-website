# macOS rent 账户只读盘点与计划

本工具只提供人工审查前的线索，**不是清理授权，也不是清理程序**。不会删除、移动、更改文件、注销账户、停用服务、运行被盘点的应用、读取应用配置或日志、连接网络。可清理范围尚未审核；**用户级 Codex 不保证保留**，不要把 `.codex` 视为可删除或受到保护的保证。实际清理须另行确认身份、所有权、备份与服务依赖，并获得明确授权。

由有权限的操作人员在目标 macOS 手动运行（需要系统自带或预装的 Python 3）：

```sh
python3 scripts/rent-agent/rent-inventory.py
```

不接受参数，也没有执行模式；非 macOS 直接退出。没有自动运行或安装，不写报告文件。输出到终端，转发前请自行审核环境信息。

工具通过 `dscl` 查询 `rent` 的主目录，仅当结果精确为 `/Users/rent` 时探测其下固定常见位置的存在性；其他情况跳过。只检查固定的 UU CLI、Codex 可执行文件候选路径和代理常见位置，不运行 CLI、不读取设备码、验证码、token、文件内容或目录下的个人文件名；不统计数量和大小。固定位置存在并不证明路径有效或可访问；符号链接也视为存在，不解析其内容。`who` 登录会话只输出汇总结论，不输出用户名列表；未见会话不等于账户一定离线，查询失败为未知。受权限、系统配置或不同部署方式影响，结果可能不完整，特别是代理的实际运行状态和应用其他安装路径需要人工核验。此工具不检查代理进程或 launchd 状态，也不执行应用的登录检查。

开发验证（使用 mock，不需要访问目标 Mac）：

```sh
python3 -B -m unittest discover -s scripts/rent-agent -p 'test_rent_inventory.py'
python3 -B -c "import ast; ast.parse(open('scripts/rent-agent/rent-inventory.py', encoding='utf-8').read())"
```
