#!/usr/bin/env python3
"""macOS rent 账户只读盘点；不读取文件内容或运行被盘点的程序。"""
import os
import platform
import subprocess
import sys


APP_PATHS = (
    "/Applications/UU远程.app/Contents/Resources/bin/uuyc-cli",
    "/Applications/NetEaseUU.app/Contents/Resources/bin/uuyc-cli",
    "/Applications/UU.app/Contents/Resources/bin/uuyc-cli",
    "/Applications/UURemote.app/Contents/Helpers/uuyc-cli",
    "/usr/local/bin/uuyc-cli",
    "/usr/local/bin/codex",
    "/opt/homebrew/bin/codex",
    "/usr/bin/codex",
)
HOME_ITEMS = (
    "Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music",
    "Library/Caches", "Library/Logs", ".codex", ".local/bin/codex", ".rent-agent",
    "Library/LaunchAgents/com.cathe.rentagent.plist",
)


def command(args):
    try:
        result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                text=True, timeout=5, check=False)
        return result.stdout if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired, UnicodeError):
        return None


def inventory(run=command, exists=os.path.lexists):
    print("只读盘点/计划：不删除、不注销、不执行应用，不读取文件内容或凭据。")
    print("可清理范围尚未审核；任何条目均不代表可删除。用户级 Codex 不保证保留。")
    record = run(["/usr/bin/dscl", ".", "-read", "/Users/rent", "NFSHomeDirectory"])
    home = None
    if record:
        lines = record.splitlines()
        if len(lines) == 1 and lines[0].startswith("NFSHomeDirectory: "):
            candidate = lines[0][len("NFSHomeDirectory: "):]
            # 不接受重定向到任意目录，避免意外探测其他账户。
            if candidate == "/Users/rent":
                home = candidate
    print("rent 主目录：" + (home if home else "未确认（不存在、不可访问或不是 /Users/rent）；跳过账户目录"))
    for path in APP_PATHS:
        print("应用可执行路径 {}：{}".format(path, "存在" if exists(path) else "不存在或不可访问"))
    if home:
        for item in HOME_ITEMS:
            path = home + "/" + item
            print("固定位置 {}：{}".format(path, "存在" if exists(path) else "不存在或不可访问"))
    print("代理位置：上述 .rent-agent 和 LaunchAgents 固定位置；不检查配置、日志或服务运行状态。")
    sessions = run(["/usr/bin/who"])
    if sessions is None:
        status = "未知（查询失败）"
    else:
        status = "有登录会话" if any(line.split()[:1] == ["rent"] for line in sessions.splitlines()) else "未见登录会话（不排除其他会话类型）"
    print("rent 登录状态：" + status)
    print("计划：由授权人员另行核实账户、应用、代理和数据归属后制定清理方案；本工具不实施方案。")


def main():
    if len(sys.argv) != 1 or platform.system() != "Darwin":
        print("仅支持在 macOS 上无参数运行；未执行盘点。", file=sys.stderr)
        return 2
    inventory()
    return 0


if __name__ == "__main__":
    sys.exit(main())
