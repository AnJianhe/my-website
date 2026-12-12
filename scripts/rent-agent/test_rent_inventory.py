import contextlib
import importlib.util
import io
from pathlib import Path
import unittest
from unittest.mock import patch

MODULE = Path(__file__).with_name("rent-inventory.py")
spec = importlib.util.spec_from_file_location("rent_inventory", MODULE)
subject = importlib.util.module_from_spec(spec)
spec.loader.exec_module(subject)


class InventoryTests(unittest.TestCase):
    def test_known_home_and_login_without_private_names(self):
        commands = []
        paths = []
        def run(args):
            commands.append(args)
            if args[0] == "/usr/bin/dscl":
                return "NFSHomeDirectory: /Users/rent\n"
            return "rent console Dec 12 10:00\nother private-filename\n"
        def exists(path):
            paths.append(path)
            return path.endswith("/.rent-agent")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            subject.inventory(run, exists)
        text = out.getvalue()
        self.assertIn("rent 登录状态：有登录会话", text)
        self.assertIn("/Users/rent/.rent-agent：存在", text)
        self.assertIn("用户级 Codex 不保证保留", text)
        self.assertNotIn("private-filename", text)
        self.assertEqual(len(paths), len(subject.APP_PATHS) + len(subject.HOME_ITEMS))
        for path in ("/Applications/UURemote.app/Contents/Helpers/uuyc-cli",
                     "/usr/local/bin/uuyc-cli", "/usr/local/bin/codex",
                     "/opt/homebrew/bin/codex", "/usr/bin/codex",
                     "/Users/rent/.local/bin/codex"):
            self.assertIn(path, paths)
        self.assertEqual(len(commands), 2)

    def test_unexpected_home_is_never_probed(self):
        paths = []
        def run(args):
            return "NFSHomeDirectory: /Users/other\n" if "dscl" in args[0] else None
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            subject.inventory(run, lambda path: paths.append(path) or False)
        self.assertEqual(paths, list(subject.APP_PATHS))
        self.assertIn("查询失败", out.getvalue())
        self.assertNotIn("/Users/other", out.getvalue())

    def test_unknown_arguments_or_platform_fail_closed(self):
        with patch.object(subject.sys, "argv", ["inventory", "--delete"]), patch.object(subject.platform, "system", return_value="Darwin"), patch.object(subject, "inventory") as inventory, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(subject.main(), 2)
            inventory.assert_not_called()
        with patch.object(subject.sys, "argv", ["inventory"]), patch.object(subject.platform, "system", return_value="Windows"), patch.object(subject, "inventory") as inventory, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(subject.main(), 2)
            inventory.assert_not_called()

    def test_failed_account_and_empty_sessions(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            subject.inventory(lambda args: None if "dscl" in args[0] else "", lambda _: False)
        self.assertIn("跳过账户目录", output.getvalue())
        self.assertIn("未见登录会话", output.getvalue())


if __name__ == "__main__":
    unittest.main()
