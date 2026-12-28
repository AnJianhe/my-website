"""Apply the CATHE Windows client overlay to the pinned engine checkout."""
import pathlib
import subprocess
import sys

PIN = "c8fcee54fa301850cbe22190e0c2dc38ba4f67bf"
root = pathlib.Path(sys.argv[1]).resolve()
if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip() != PIN:
    raise SystemExit("Unexpected RustDesk source revision")
root_dirty = subprocess.check_output(
    ["git", "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"],
    cwd=root, text=True,
).strip()
if root_dirty:
    raise SystemExit("RustDesk engine has modified tracked files; use a clean checkout")

# The pinned root commit alone does not prove the checked-out submodule contents.
SUBMODULE_PIN = "4aa4ed26519b15ede45ca3fa5b955c687b4cd3ae"
submodule = root / "libs/hbb_common"
try:
    sub_head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=submodule, text=True, stderr=subprocess.DEVNULL).strip()
    dirty = subprocess.check_output(["git", "status", "--porcelain", "--untracked-files=no"], cwd=submodule, text=True, stderr=subprocess.DEVNULL).strip()
except (OSError, subprocess.CalledProcessError):
    raise SystemExit("RustDesk hbb_common submodule is not initialized")
if sub_head != SUBMODULE_PIN or dirty:
    raise SystemExit("RustDesk hbb_common submodule is wrong or modified")

pending = {}

def change(name, old, new):
    path = root / name
    text = pending.get(path)
    if text is None:
        text = path.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if text.count(old) != 1:
        raise SystemExit(f"Overlay anchor mismatch: {name}: {old[:70]!r}")
    pending[path] = text.replace(old, new, 1)

change("src/core_main.rs", "pub fn core_main() -> Option<CoreMainAction> {",
       """pub fn core_main() -> Option<CoreMainAction> {
    #[cfg(all(windows, feature = "flutter"))]
    {
        *config::APP_NAME.write().unwrap() = "CatheRental".to_owned();
        config::HARD_SETTINGS.write().unwrap().insert("conn-type".to_owned(), "outgoing".to_owned());
        if !crate::common::global_init() || !crate::platform::windows::bootstrap() {
            return None;
        }
        hbb_common::init_log(false, "");
        base::platform::windows::start_cpu_performance_monitor();
        crate::common::test_nat_type();
        return Some(CoreMainAction::StartUi(Vec::new()));
    }""")
change("flutter/windows/runner/main.cpp", """  if (auto result = service_control::HandleCommand(command_line)) {
    return static_cast<int>(*result);
  }
  HINSTANCE hInstance = LoadLibraryA("librustdesk.dll");""",
       """  HINSTANCE hInstance = LoadLibraryExW(L"librustdesk.dll", nullptr, LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);""")
change("flutter/windows/runner/main.cpp", """  std::vector<std::string> command_line_arguments =
      GetCommandLineArguments();""", "  std::vector<std::string> command_line_arguments;")
change("flutter/windows/runner/win32_window.cpp", "FLUTTER_RUNNER_WIN32_WINDOW", "CATHE_RENTAL_WIN32_WINDOW")
change("flutter/windows/CMakeLists.txt", 'set(BINARY_NAME "rustdesk")', 'set(BINARY_NAME "CatheRental")')
for old, new in [("RustDesk Remote Desktop", "CATHE Rental Remote"), ('"rustdesk"', '"CatheRental"'), ("rustdesk.exe", "CatheRental.exe"), ('"RustDesk"', '"CATHE Rental Remote"')]:
    change("flutter/windows/runner/Runner.rc", old, new)
change("flutter/lib/main.dart", "import 'common.dart';", "import 'cathe_rental.dart';\nimport 'common.dart';")
change("flutter/lib/main.dart", '  debugPrint("launch args: $args");', '  if (!isWindows) debugPrint("launch args: $args");')
change("flutter/lib/main.dart", "  // main window\n", """  if (isWindows && (args.isEmpty || args.first != 'multi_window')) {
    desktopType = DesktopType.main;
    await windowManager.ensureInitialized();
    await initEnv(kAppTypeMain);
    await bind.mainCheckConnectStatus();
    _runApp('CATHE 租赁远程', CatheRentalPage(openDesktop: (target) async {
      await rustDeskWinManager.newRemoteDesktop(target.id, password: target.password);
    }), MyTheme.currentThemeMode());
    await windowManager.waitUntilReadyToShow(
      const WindowOptions(size: Size(520, 500), center: true, title: 'CATHE 租赁远程'),
      () async {
        await windowManager.show();
        await windowManager.focus();
        rustDeskWinManager.registerActiveWindow(kWindowMainId);
      },
    );
    return;
  }
  // main window
""")
change("flutter/lib/main.dart", "    int type = argument['type'] ?? -1;",
       "    int type = argument['type'] ?? -1;\n    if (isWindows && type.windowType != WindowType.RemoteDesktop) return;")
target = root / "flutter/lib/cathe_rental.dart"
if target.exists():
    raise SystemExit("CATHE client source already exists; use a clean engine checkout")
client = pathlib.Path(__file__).with_name("cathe_rental.dart").read_bytes()
for path, text in pending.items():
    path.write_bytes(text.encode("utf-8"))
target.write_bytes(client)
