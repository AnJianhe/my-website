const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HANDOVER = path.join(__dirname, 'handover-macos.sh');
const HOSTED = path.join(__dirname, '..', '..', 'public', 'rent', 'agent', 'handover-macos.sh');
const README = path.join(__dirname, 'README.md');
const HOSTED_README = path.join(__dirname, '..', '..', 'public', 'rent', 'agent', 'README.md');
const ONE_CLICK_DEPLOY = path.join(__dirname, '一键部署.command');

function resolveBash() {
  const candidates = [process.env.TEST_BASH, 'bash', 'C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe', '/bin/bash'].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'printf ok'], { encoding: 'utf8' });
    if (probe.status === 0 && String(probe.stdout).trim() === 'ok') return candidate;
  }
  return null;
}
const BASH = resolveBash();
const skipNoBash = BASH ? false : '本机没有可用的 bash（Windows 的 bash 常是 WSL 存根）；这些用例在 Linux/CI 上跑';

function toPosix(file) {
  return file.replace(/\\/g, '/');
}

// Git Bash 里 HOME 必须是 /c/... 这种 POSIX 绝对路径（脚本会拒绝非绝对路径）。
function toMsysAbsolute(file) {
  const posix = toPosix(file);
  const match = /^([A-Za-z]):\/(.*)$/.exec(posix);
  if (!match) return posix;
  return `/${match[1].toLowerCase()}/${match[2]}`;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

// 用 BASH_ENV 注入 shell 函数替换会读真实机器/操作系统的命令（和 rent-agent.test.cjs 同一套路）。
// 注意：这里刻意不写 `${var}` 形式（String.raw 模板里会破坏插值），统一用 $VAR。
const FAKE_BASH_ENV = String.raw`# 交付收尾隔离测试：替换所有真机命令
# Git Bash 在 HOME 为空串时会自行补成 "$PWD/="，无法模拟 launchd 的无 HOME 场景；
# 测试需要时用 MOCK_CLEAR_HOME=1 在 BASH_ENV 里把 HOME 真正清空。
if [ "$MOCK_CLEAR_HOME" = "1" ]; then
  HOME=""
  export HOME
fi
uname() {
  if [ "$1" = "-s" ]; then printf '%s\n' "$MOCK_UNAME_S"; return 0; fi
  if [ "$1" = "-m" ]; then printf '%s\n' "$MOCK_UNAME_M"; return 0; fi
  printf '%s\n' "$MOCK_UNAME_S"
}
id() {
  if [ "$1" = "-un" ]; then printf '%s\n' "$MOCK_USER"; return 0; fi
  if [ "$1" = "-u" ]; then printf '%s\n' "$MOCK_UID"; return 0; fi
  printf '%s\n' "$MOCK_USER"
}
sw_vers() { printf '%s\n' "$MOCK_MACOS"; }
osascript() {
  printf 'osascript %s\n' "$*" >> "$MOCK_OSA_LOG"
  case "$*" in
    *'get name of every process'*)
      n=0
      if [ -f "$MOCK_OSA_ENUM_COUNT" ]; then n="$(cat "$MOCK_OSA_ENUM_COUNT")"; fi
      n=$((n + 1))
      printf '%s' "$n" > "$MOCK_OSA_ENUM_COUNT"
      line="$(sed -n "$n"p "$MOCK_OSA_ENUM" 2>/dev/null)"
      if [ -z "$line" ]; then line="$(tail -n 1 "$MOCK_OSA_ENUM" 2>/dev/null)"; fi
      printf '%s\n' "$line"
      ;;
    *quit*)
      seen=0
      for arg in "$@"; do
        if [ "$arg" = "--" ]; then seen=1; continue; fi
        if [ "$seen" = "1" ]; then
          printf 'quit %s\n' "$arg" >> "$MOCK_QUIT_LOG"
        fi
      done
      return 0
      ;;
    *)
      return 0
      ;;
  esac
}
killall() {
  printf 'killall %s\n' "$*" >> "$MOCK_KILL_LOG"
  case " $MOCK_KILL_FAIL_APPS " in
    *" $2 "*) return 1 ;;
  esac
  return 0
}
launchctl() {
  printf 'launchctl %s\n' "$*" >> "$MOCK_LAUNCH_LOG"
  case "$1" in
    print)
      if [ "$MOCK_LAUNCHCTL_PRINT_OK" = "0" ]; then return 1; fi
      printf 'gui/501/com.cathe.rentagent = { state = running }\n'
      return 0
      ;;
    list)
      printf 'PID\tStatus\tLabel\n'
      if [ "$MOCK_LAUNCHCTL_LIST_OK" != "0" ]; then
        printf -- '-\t0\tcom.cathe.rentagent\n'
      fi
      return 0
      ;;
  esac
  return 0
}
fdesetup() {
  printf 'fdesetup %s\n' "$*" >> "$MOCK_FDE_LOG"
  printf '%s\n' "$MOCK_FILEVAULT_STATUS"
  return 0
}
dscl() {
  printf 'dscl %s\n' "$*" >> "$MOCK_DSCL_LOG"
  case "$*" in
    *'-read'*'NFSHomeDirectory'*)
      dscl_user="$MOCK_DSCL_USER"
      [ -n "$dscl_user" ] || dscl_user="$MOCK_USER"
      [ -n "$dscl_user" ] || dscl_user="rent"
      printf 'NFSHomeDirectory: /Users/%s\n' "$dscl_user"
      return 0
      ;;
  esac
  return 1
}
defaults() {
  printf 'defaults %s\n' "$*" >> "$MOCK_DEFAULTS_LOG"
  case "$*" in
    *'read'*'autoLoginUser'*)
      if [ -n "$MOCK_AUTOLOGIN_USER" ]; then printf '%s\n' "$MOCK_AUTOLOGIN_USER"; return 0; fi
      printf 'The domain/default pair does not exist\n' >&2
      return 1
      ;;
    *'write'*'autoLoginUser'*)
      if [ "$MOCK_DEFAULTS_WRITE_OK" = "0" ]; then return 1; fi
      return 0
      ;;
    *'read'*'PlayStartupSound'*)
      if [ -n "$MOCK_PLAYSTARTUP_READBACK" ]; then printf '%s\n' "$MOCK_PLAYSTARTUP_READBACK"; return 0; fi
      return 1
      ;;
    *'write'*'PlayStartupSound'*)
      if [ "$MOCK_DEFAULTS_WRITE_OK" = "0" ]; then return 1; fi
      return 0
      ;;
  esac
  return 0
}
nvram() {
  printf 'nvram %s\n' "$*" >> "$MOCK_NVRAM_LOG"
  if [ "$MOCK_NVRAM_OK" = "0" ]; then return 1; fi
  case "$*" in
    *-p*) printf '%s\n' "$MOCK_NVRAM_DUMP"; return 0 ;;
  esac
  return 0
}
sudo() {
  printf 'sudo %s\n' "$*" >> "$MOCK_SUDO_LOG"
  if [ "$1" = "-n" ]; then
    if [ "$MOCK_SUDO_OK" = "0" ]; then return 1; fi
    return 0
  fi
  cmd="$1"
  shift
  case "$cmd" in
    /bin/cp)
      if [ "$2" = "/etc/kcpassword" ]; then
        /bin/cp "$1" "$MOCK_KCPASSWORD"
        return $?
      fi
      /bin/cp "$@"
      return $?
      ;;
    /usr/sbin/chown|/bin/chmod)
      return 0
      ;;
    /usr/bin/defaults)
      defaults "$@"
      return $?
      ;;
    /usr/sbin/nvram|/usr/bin/nvram)
      nvram "$@"
      return $?
      ;;
    /usr/bin/stat)
      printf '%s\n' "$MOCK_KCP_STAT"
      return 0
      ;;
    /sbin/shutdown)
      printf 'shutdown %s\n' "$*" >> "$MOCK_SHUTDOWN_LOG"
      if [ "$MOCK_SHUTDOWN_OK" = "0" ]; then return 1; fi
      return 0
      ;;
    /sbin/reboot)
      printf 'reboot %s\n' "$*" >> "$MOCK_REBOOT_LOG"
      if [ "$MOCK_REBOOT_OK" = "0" ]; then return 1; fi
      return 0
      ;;
  esac
  return 0
}
`;

// 假 reset-macos.sh：模拟真实脚本「先打人类可读计划、最后一行才是 JSON」。
const FAKE_RESET = String.raw`#!/bin/bash
printf 'mock reset plan: 只清理用户级数据\n'
cat "$MOCK_RESET_JSON_FILE" 2>/dev/null
printf '\n'
`;

function createSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rent-handover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const home = path.join(dir, 'home');
  const envHome = toMsysAbsolute(home);
  const agentDir = path.join(home, '.rent-agent');
  const tmpDir = path.join(dir, 'tmp');
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  writeFile(path.join(agentDir, 'rent-agent.sh'), '#!/bin/bash\nexit 0\n');

  const script = path.join(dir, 'handover-macos.sh');
  fs.copyFileSync(HANDOVER, script);

  const files = {
    home,
    envHome,
    tmpDir,
    script,
    bashEnv: path.join(dir, 'bash-env.sh'),
    resetScript: path.join(dir, 'reset-macos.sh'),
    resetJson: path.join(dir, 'reset-result.json'),
    resetJsonCopy: path.join(dir, 'reset-copy.json'),
    plist: path.join(home, 'Library', 'LaunchAgents', 'com.cathe.rentagent.plist'),
    kcp: path.join(dir, 'kcpassword.bin'),
    osaEnum: path.join(dir, 'osa-enum.txt'),
    osaEnumCount: path.join(dir, 'osa-enum.count'),
    osaLog: path.join(dir, 'osa.log'),
    quitLog: path.join(dir, 'quit.log'),
    killLog: path.join(dir, 'kill.log'),
    launchLog: path.join(dir, 'launchctl.log'),
    fdeLog: path.join(dir, 'fdesetup.log'),
    dsclLog: path.join(dir, 'dscl.log'),
    defaultsLog: path.join(dir, 'defaults.log'),
    nvramLog: path.join(dir, 'nvram.log'),
    sudoLog: path.join(dir, 'sudo.log'),
    shutdownLog: path.join(dir, 'shutdown.log'),
    rebootLog: path.join(dir, 'reboot.log'),
  };
  fs.writeFileSync(files.bashEnv, FAKE_BASH_ENV);
  fs.writeFileSync(files.resetScript, FAKE_RESET, { mode: 0o755 });

  return { dir, home, envHome, script, files };
}

// 默认重置结果：六个用户目录都在 items 里（表示已被 --wipe-user-data 清掉）。
function writeResetJson(ctx, value) {
  const items =
    typeof value === 'object' && value !== null && !Array.isArray(value) && Array.isArray(value.items)
      ? value.items
      : ['Documents', 'Downloads', 'Desktop', 'Movies', 'Music', 'Pictures'].map((dir) => `${ctx.envHome}/${dir}`);
  const payload = typeof value === 'string' ? value : { passed: true, items, reason: '清理完成', ...value, items: value.items === undefined ? items : value.items };
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  fs.writeFileSync(ctx.files.resetJson, `${text}\n`);
  fs.writeFileSync(ctx.files.resetJsonCopy, `${text}\n`);
}

function writePlist(ctx, overrides) {
  const options = { program: `${ctx.envHome}/.rent-agent/rent-agent.sh`, runAtLoad: true, startInterval: 300, label: true, ...overrides };
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">', '<plist version="1.0">', '<dict>'];
  if (options.label) {
    parts.push('\t<key>Label</key>', '\t<string>com.cathe.rentagent</string>');
  }
  parts.push('\t<key>ProgramArguments</key>', '\t<array>', '\t\t<string>/bin/bash</string>');
  if (options.program !== null) {
    parts.push(`\t\t<string>${options.program}</string>`);
  }
  parts.push('\t</array>');
  if (options.runAtLoad !== null) {
    parts.push('\t<key>RunAtLoad</key>', options.runAtLoad ? '\t<true/>' : '\t<false/>');
  }
  if (options.startInterval !== null) {
    parts.push('\t<key>StartInterval</key>', `\t<integer>${options.startInterval}</integer>`);
  }
  parts.push('</dict>', '</plist>', '');
  fs.writeFileSync(ctx.files.plist, parts.join('\n'));
}

function baseEnv(ctx, overrides) {
  return {
    ...process.env,
    MSYS_NO_PATHCONV: '1',
    BASH_ENV: toPosix(ctx.files.bashEnv),
    HOME: ctx.envHome,
    TMPDIR: toPosix(ctx.files.tmpDir),
    TERM_PROGRAM: 'Apple_Terminal',
    RESET_TARGET_USER: 'rent',
    RESET_SCRIPT: toPosix(ctx.files.resetScript),
    MOCK_RESET_JSON_FILE: toPosix(ctx.files.resetJson),
    // 默认清空：避免宿主环境变量干扰；需要 opt-in 的用例再显式设为 1。
    RESET_AUTOLOGIN: '',
    RESET_REBOOT_CONFIRM: '',
    HANDOVER_APP_WAIT_SECS: '0',
    HANDOVER_QUIT_TIMEOUT: '3',
    MOCK_UNAME_S: 'Darwin',
    MOCK_UNAME_M: 'arm64',
    MOCK_USER: 'rent',
    MOCK_UID: '501',
    MOCK_MACOS: '14.5',
    MOCK_FILEVAULT_STATUS: 'FileVault is Off.',
    MOCK_SUDO_OK: '1',
    MOCK_LAUNCHCTL_PRINT_OK: '1',
    MOCK_LAUNCHCTL_LIST_OK: '1',
    MOCK_DEFAULTS_WRITE_OK: '1',
    MOCK_NVRAM_OK: '1',
    MOCK_NVRAM_DUMP: 'SystemAudioVolume\t%00',
    MOCK_PLAYSTARTUP_READBACK: '0',
    MOCK_SHUTDOWN_OK: '1',
    MOCK_REBOOT_OK: '1',
    MOCK_AUTOLOGIN_USER: '',
    MOCK_QUIT_FAIL_APPS: '',
    MOCK_KILL_FAIL_APPS: '',
    MOCK_KCP_STAT: 'root wheel -rw-------',
    MOCK_KCPASSWORD: toPosix(ctx.files.kcp),
    MOCK_OSA_ENUM: toPosix(ctx.files.osaEnum),
    MOCK_OSA_ENUM_COUNT: toPosix(ctx.files.osaEnumCount),
    MOCK_OSA_LOG: toPosix(ctx.files.osaLog),
    MOCK_QUIT_LOG: toPosix(ctx.files.quitLog),
    MOCK_KILL_LOG: toPosix(ctx.files.killLog),
    MOCK_LAUNCH_LOG: toPosix(ctx.files.launchLog),
    MOCK_FDE_LOG: toPosix(ctx.files.fdeLog),
    MOCK_DSCL_LOG: toPosix(ctx.files.dsclLog),
    MOCK_DSCL_USER: 'rent',
    MOCK_CLEAR_HOME: '0',
    MOCK_DEFAULTS_LOG: toPosix(ctx.files.defaultsLog),
    MOCK_NVRAM_LOG: toPosix(ctx.files.nvramLog),
    MOCK_SUDO_LOG: toPosix(ctx.files.sudoLog),
    MOCK_SHUTDOWN_LOG: toPosix(ctx.files.shutdownLog),
    MOCK_REBOOT_LOG: toPosix(ctx.files.rebootLog),
    ...overrides,
  };
}

// 默认前台应用列表：Finder/Dock/loginwindow/Terminal 必须被排除，Safari/Chrome 会被关。
// 默认三行完全相同 = 「quit 与 killall 都关不掉」，用来验证 failed 记录。
function writeAppList(ctx, lines) {
  fs.writeFileSync(ctx.files.osaEnum, `${lines.join('\n')}\n`);
  fs.rmSync(ctx.files.osaEnumCount, { force: true });
}

const DEFAULT_APPS = ['Finder, Safari, Google Chrome, Dock, loginwindow, SystemUIServer, Terminal', 'Finder, Safari, Google Chrome, Dock, loginwindow, SystemUIServer, Terminal', 'Finder, Safari, Google Chrome, Dock, loginwindow, SystemUIServer, Terminal'];

function runHandover(ctx, args, envOverrides) {
  const result = spawnSync(BASH, [toPosix(ctx.script), ...(args || [])], {
    env: baseEnv(ctx, envOverrides),
    encoding: 'utf8',
    timeout: 120000,
  });
  const stdout = result.stdout || '';
  const lines = stdout.split('\n');
  const trimmed = lines.filter((line, index) => !(index === lines.length - 1 && line === ''));
  const lastLine = trimmed.length > 0 ? trimmed[trimmed.length - 1] : '';
  return { result, stdout, stderr: result.stderr || '', trimmed, lastLine, output: `${stdout}${result.stderr || ''}` };
}

function parseResult(run) {
  assert.ok(run.lastLine.trim() !== '', `stdout 最后一行不是 JSON：\n${run.output}`);
  return JSON.parse(run.lastLine);
}

function readLog(ctx, key) {
  return readLines(ctx.files[key]);
}

function assertNoShutdown(ctx) {
  assert.deepEqual(readLog(ctx, 'shutdownLog'), [], 'dry-run / 拒绝收尾时不应执行 shutdown');
  assert.deepEqual(readLog(ctx, 'rebootLog'), [], 'dry-run / 拒绝收尾时不应执行 reboot');
}

function kcpTempFiles(ctx) {
  if (!fs.existsSync(ctx.files.tmpDir)) return [];
  return fs.readdirSync(ctx.files.tmpDir).filter((name) => name.startsWith('handover-kcp.'));
}

function writeAgentEnv(ctx, content) {
  writeFile(path.join(ctx.home, '.rent-agent', 'rent-agent.env'), content);
}

// macOS kcpassword 正确算法：固定 11 字节 key；明文末尾补 0x00 到 12 的整数倍且至少补 1 个 0
// （len%12==0 时补 12 个 0），然后逐字节（含补的 0）与 key 循环 XOR。
// 已知识别向量："short" -> 0ee13d51a6bcddeaa3b91f7d。
const KCP_KEY = [0x7d, 0x89, 0x52, 0x23, 0xd2, 0xbc, 0xdd, 0xea, 0xa3, 0xb9, 0x1f];
const KNOWN_KCP_VECTOR = '0ee13d51a6bcddeaa3b91f7d';
function expectedKcpassword(password) {
  const input = Buffer.from(password, 'utf8');
  const padLen = 12 - (input.length % 12); // 1..12；len%12==0 时正好补 12 个 0
  const padded = Buffer.concat([input, Buffer.alloc(padLen)]);
  const out = Buffer.alloc(padded.length);
  for (let i = 0; i < padded.length; i += 1) out[i] = padded[i] ^ KCP_KEY[i % KCP_KEY.length];
  return out;
}

// ---------- 基础 ----------

test('handover-macos.sh 通过 bash -n 语法检查', { skip: skipNoBash }, () => {
  const syntax = spawnSync(BASH, ['-n', HANDOVER], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('脚本保持 bash 3.2 兼容（不含 bash 4+ 专有语法）', { skip: skipNoBash }, () => {
  const source = fs.readFileSync(HANDOVER, 'utf8');
  const forbidden = [
    [/declare\s+-A/, '关联数组 declare -A'],
    [/\b(mapfile|readarray)\b/, 'mapfile / readarray'],
    [/\$\{[A-Za-z_][A-Za-z0-9_]*\^\^/, '大写展开 ${var^^}'],
    [/\$\{[A-Za-z_][A-Za-z0-9_]*,,\}/, '小写展开 ${var,,}'],
    [/&>>/, '&>> 重定向'],
    [/;;&/, ';;& 分支'],
    [/\bcoproc\b/, 'coproc'],
    [/\bwait\s+-n\b/, 'wait -n'],
    [/\blocal\s+-n\b/, 'local -n'],
  ];
  for (const [pattern, label] of forbidden) {
    assert.doesNotMatch(source, pattern, `脚本用了 bash 4+ 语法：${label}`);
  }
});

test('站点托管的收尾脚本与 scripts/rent-agent 逐字节一致', () => {
  const a = fs.readFileSync(HANDOVER);
  const b = fs.readFileSync(HOSTED);
  assert.equal(b.length, a.length, '两个文件长度不同，重新复制一次');
  assert.equal(b.toString('base64'), a.toString('base64'), '内容不一致：复制 scripts/rent-agent/handover-macos.sh 覆盖 public/rent/agent/handover-macos.sh');
});

// ---------- dry-run ----------

test('dry-run：打印计划 + 最后一行合法 JSON，不关应用、不写偏好、不重启', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--reset-json', toPosix(ctx.files.resetJson)]);
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);

  assert.equal(parsed.mode, 'dry-run');
  assert.equal(parsed.dryRun, true, 'dry-run 必须带 dryRun:true');
  assert.equal(parsed.passed, true);
  assert.deepEqual(Object.keys(parsed.steps).sort(), ['appsClosed', 'autoLogin', 'autostart', 'dataClean', 'permissions', 'reboot', 'startupSound', 'sudo']);
  assert.equal(parsed.steps.dataClean.ok, true);
  assert.equal(parsed.steps.dataClean.source, 'file');
  assert.equal(parsed.steps.appsClosed.skipped, true);
  assert.ok(parsed.steps.appsClosed.wouldClose.includes('Safari'), 'Safari 应列入将关闭');
  assert.ok(parsed.steps.appsClosed.excluded.includes('Finder'), 'Finder 必须在排除名单');
  assert.equal(parsed.steps.appsClosed.excluded.includes('Safari'), false);
  assert.equal(parsed.steps.reboot.skipped, true);
  assert.equal(parsed.steps.reboot.initiated, false);
  assert.equal(parsed.steps.permissions.ok, false, '权限步骤只报告，不得声称已验证/已通过');
  assert.equal(parsed.steps.permissions.verified, false, 'ls 可读不等于 TCC 已授权，verified 必须为 false');
  assert.equal(parsed.steps.autoLogin.optIn, false);
  assert.equal(parsed.steps.autoLogin.skipped, true);
  assert.equal(parsed.steps.autoLogin.ok, false);
  assert.ok(parsed.manualActions.some((item) => /自动登录/.test(item)), '默认应提示人工配置自动登录');
  assert.ok(parsed.manualActions.some((item) => /TCC/.test(item)), '应提示人工确认 TCC 权限');

  assert.deepEqual(readLog(ctx, 'quitLog'), [], 'dry-run 不应 quit 任何应用');
  assert.deepEqual(readLog(ctx, 'killLog'), [], 'dry-run 不应 killall');
  assertNoShutdown(ctx);
  assert.deepEqual(readLog(ctx, 'defaultsLog'), [], 'dry-run 不应写任何 defaults');
  assert.equal(fs.existsSync(ctx.files.kcp), false, 'dry-run 不应写 /etc/kcpassword');
  assert.deepEqual(kcpTempFiles(ctx), [], 'dry-run 不应残留 kcpassword 临时文件');
  assert.match(run.stdout, /\[dry-run\]/);
});

test('dry-run 没有重置结果时只展示重置计划（不删数据、不重启）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, []);
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.steps.dataClean.skipped, true);
  assert.match(parsed.steps.dataClean.reason, /dry-run/);
  assert.equal(parsed.passed, true);
  assertNoShutdown(ctx);
  assert.equal(run.output.includes('mock reset plan'), true, '应展示 reset-macos.sh 的 dry-run 计划');
});

test('dry-run 硬前置失败（重置结果 passed:false）：passed:false 且 dryRun:true，不误导', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, { passed: false, items: [], reason: '残留校验失败' });
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--reset-json', toPosix(ctx.files.resetJson)]);
  assert.notEqual(run.result.status, 0, 'dry-run 硬前置失败也应非零退出');
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false, 'dry-run 硬前置失败时 passed 不得为 true');
  assert.equal(parsed.dryRun, true, 'dry-run 必须标 dryRun:true');
  assert.equal(parsed.steps.dataClean.ok, false);
  assert.equal(parsed.steps.appsClosed.skipped, true, '数据未确认清时不应继续关应用');
  assertNoShutdown(ctx);
});

test('dry-run 硬前置失败（自启动未注册）：passed:false 且 dryRun:true', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writeAppList(ctx, DEFAULT_APPS);
  // 不写 plist

  const run = runHandover(ctx, ['--reset-json', toPosix(ctx.files.resetJson)]);
  assert.notEqual(run.result.status, 0, 'dry-run 自启动硬前置失败也应非零退出');
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.steps.dataClean.ok, true);
  assert.equal(parsed.steps.autostart.ok, false);
  assert.match(parsed.steps.autostart.reason, /plist 不存在/);
  assert.equal(parsed.steps.autostart.plist, `${ctx.envHome}/Library/LaunchAgents/com.cathe.rentagent.plist`, 'autostart 检查的 plist 路径应在 ~/Library/LaunchAgents');
  assertNoShutdown(ctx);
});

test('dry-run 无 HOME 时用只读 dscl 补全主目录（launchd 场景）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const items = ['Documents', 'Downloads', 'Desktop', 'Movies', 'Music', 'Pictures'].map((dir) => `/Users/rent/${dir}`);
  writeResetJson(ctx, { items });
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--reset-json', toPosix(ctx.files.resetJson)], { HOME: '', MOCK_CLEAR_HOME: '1', MOCK_DSCL_USER: 'rent' });
  const parsed = parseResult(run);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.steps.dataClean.ok, true, `应能用 dscl 补全的 /Users/rent 校验 items：${run.output}`);
  assert.equal(parsed.steps.autostart.plist, '/Users/rent/Library/LaunchAgents/com.cathe.rentagent.plist', '应从 dscl 读回 /Users/rent 作为主目录');
  assert.match(run.stdout, /主目录：\/Users\/rent/);
  assert.ok(readLog(ctx, 'dsclLog').some((line) => line.includes('-read /Users/rent NFSHomeDirectory')), '应只读 dscl 查询主目录');
  assert.equal(readLog(ctx, 'dsclLog').some((line) => /create|delete|write|passwd/i.test(line)), false, '不得用 dscl 做任何写操作');
  assertNoShutdown(ctx);
});

test('dry-run sudo 不可用（且未 --no-reboot）也 fail closed：passed:false 且 dryRun:true', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--reset-json', toPosix(ctx.files.resetJson)], { MOCK_SUDO_OK: '0' });
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false, 'sudo 不可用时 dry-run 也不得报 passed:true');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.steps.sudo.ok, false);
  assert.equal(parsed.steps.reboot.ok, false);
  assert.equal(parsed.steps.reboot.initiated, false);
  assert.ok(parsed.sudoersSuggested.some((line) => line.includes('/usr/bin/true')), 'sudoers 建议应包含 /usr/bin/true');
  assertNoShutdown(ctx);
});

// ---------- 1. 数据未清则拒绝 ----------

test('--apply 重置结果 passed:false 时拒绝收尾：不关应用、不重启', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, { passed: false, items: [], reason: '残留校验失败' });
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.notEqual(run.result.status, 0, '数据未清必须非零退出');
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false);
  assert.equal(parsed.steps.dataClean.ok, false);
  assert.match(parsed.steps.dataClean.reason, /passed:true/);
  assert.equal(parsed.steps.appsClosed.skipped, true);
  assert.deepEqual(readLog(ctx, 'quitLog'), [], '拒绝收尾时不应关应用');
  assertNoShutdown(ctx);
});

test('--apply 用户目录还在且不在 items 里时拒绝收尾', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  fs.mkdirSync(path.join(ctx.home, 'Documents'), { recursive: true });
  writeFile(path.join(ctx.home, 'Documents', 'tenant.txt'), 'tenant data\n');
  writeResetJson(ctx, { passed: true, items: [], reason: '清理完成' });
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.dataClean.ok, false);
  assert.deepEqual(parsed.steps.dataClean.missing, ['Documents']);
  assertNoShutdown(ctx);
  assert.equal(fs.existsSync(path.join(ctx.home, 'Documents', 'tenant.txt')), true, 'handover 不能自己删数据');
});

// ---------- 2. 关闭应用与排除名单 ----------

test('--apply 关闭应用：排除 Finder/Dock/SystemUIServer/loginwindow/自己终端，其余先 quit 再 killall -TERM', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_QUIT_FAIL_APPS: 'Safari Google Chrome',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);

  const quits = readLog(ctx, 'quitLog');
  assert.ok(quits.includes('quit Safari'), `应尝试退出 Safari：${quits.join(',')}`);
  assert.ok(quits.includes('quit Google Chrome'), `应尝试退出 Google Chrome：${quits.join(',')}`);
  for (const excluded of ['Finder', 'Dock', 'SystemUIServer', 'loginwindow', 'Terminal']) {
    assert.equal(quits.includes(`quit ${excluded}`), false, `${excluded} 不允许被退出`);
    assert.equal(readLog(ctx, 'killLog').some((line) => line.includes(excluded)), false, `${excluded} 不允许被 killall`);
  }
  const kills = readLog(ctx, 'killLog');
  assert.ok(kills.some((line) => line.includes('Safari')), `quit 失败后应 killall -TERM：${kills.join(',')}`);
  assert.ok(kills.some((line) => line.includes('Google Chrome')), `quit 失败后应 killall -TERM：${kills.join(',')}`);
  assert.ok(kills.some((line) => line.startsWith('killall -TERM')), 'killall 应带 -TERM');
  assert.deepEqual(parsed.steps.appsClosed.failed.sort(), ['Google Chrome', 'Safari'].sort());
  assert.deepEqual(parsed.steps.appsClosed.closed, []);
  assert.ok(parsed.steps.appsClosed.excluded.includes('Terminal'));
  // 应用没关掉不阻塞重启（--no-reboot 所以这里只看步骤 ok）
  assert.equal(parsed.steps.appsClosed.ok, false);
});

test('--apply 正常退出应用后不 killall，closed 记录完整', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, [
    'Finder, Safari, Google Chrome, Dock, loginwindow, Terminal',
    'Finder, Dock, loginwindow, Terminal',
    'Finder, Dock, loginwindow, Terminal',
  ]);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.deepEqual(parsed.steps.appsClosed.closed.sort(), ['Google Chrome', 'Safari'].sort());
  assert.deepEqual(parsed.steps.appsClosed.failed, []);
  assert.deepEqual(readLog(ctx, 'killLog'), [], '都关掉了就不该再 killall');
});

// ---------- 3. 自启动 ----------

test('--apply 自启动项缺失时不重启并给出原因', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writeAppList(ctx, DEFAULT_APPS);
  // 不写 plist

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autostart.ok, false);
  assert.match(parsed.steps.autostart.reason, /plist 不存在/);
  assert.equal(parsed.passed, false);
  assertNoShutdown(ctx);
});

test('--apply plist 的 ProgramArguments 指向不存在的脚本时不重启', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writeAppList(ctx, DEFAULT_APPS);
  writePlist(ctx, { program: `${ctx.envHome}/.rent-agent/no-such-agent.sh` });

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autostart.ok, false);
  assert.match(parsed.steps.autostart.reason, /ProgramArguments/);
  assertNoShutdown(ctx);
});

test('--apply launchctl print 失败时用 launchctl list 兜底判断已注册', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_LAUNCHCTL_PRINT_OK: '0',
    MOCK_LAUNCHCTL_LIST_OK: '1',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autostart.ok, true);
  assert.equal(parsed.steps.autostart.registered, true);
  const log = readLog(ctx, 'launchLog');
  assert.ok(log.some((line) => line.startsWith('launchctl print')), '应尝试 launchctl print');
  assert.ok(log.some((line) => line.startsWith('launchctl list')), 'print 失败后应退回 launchctl list');
});

// ---------- 4. 权限检测 ----------

test('权限步骤只探测可读性并把结果写进 JSON，不尝试授权', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeFile(path.join(ctx.home, 'Library', 'Safari', 'History.db'), 'x\n');
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  const probes = parsed.steps.permissions.probes;
  assert.ok(Array.isArray(probes) && probes.length >= 3, '至少探测 3 个受保护路径');
  const safari = probes.find((probe) => probe.path.endsWith('/Library/Safari'));
  assert.ok(safari, '应探测 ~/Library/Safari');
  assert.equal(safari.readable, true);
  const mail = probes.find((probe) => probe.path.endsWith('/Library/Mail'));
  assert.ok(mail, '应探测 ~/Library/Mail');
  assert.equal(mail.exists, false);
  assert.equal(parsed.steps.permissions.ok, false, '权限步骤只报告，不得把 ls 可读算作已验证/ok');
  assert.equal(parsed.steps.permissions.verified, false, 'ls 可读不等于 TCC 已授权');
  assert.equal(parsed.steps.permissions.tccGranted, 'unknown');
  assert.ok(parsed.manualActions.some((item) => /TCC/.test(item) && /人工/.test(item)), '应提示人工确认 TCC 权限');
  assert.match(run.stdout, /TCC 权限只能人工授予|无法授予/, '必须说明 TCC 不能由脚本授予');
});

// ---------- 5. 开机提示音 ----------

test('提示音（Apple Silicon / macOS 14+）：尽力尝试并记录每一条，失败不阻塞收尾', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_UNAME_M: 'arm64',
    MOCK_MACOS: '14.5',
    MOCK_NVRAM_OK: '0',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  const attempts = parsed.steps.startupSound.attempts;
  assert.ok(attempts.length >= 1, '应记录尝试过的关闭方法');
  assert.ok(attempts.some((item) => item.includes('PlayStartupSound')), `应尝试 defaults 键：${attempts.join('；')}`);
  assert.ok(attempts.some((item) => item.includes('nvram')), `应尝试 nvram：${attempts.join('；')}`);
  assert.equal(parsed.steps.startupSound.reliable, false);
  // 提示音失败不影响收尾
  assert.equal(parsed.passed, true);
});

test('提示音（Intel 老机型）：走 nvram StartupMute/SystemAudioVolume', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_UNAME_M: 'x86_64',
    MOCK_MACOS: '12.6',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  const nvramLog = readLog(ctx, 'nvramLog');
  assert.ok(nvramLog.some((line) => line.includes('StartupMute=%01')), `应尝试 StartupMute：${nvramLog.join(',')}`);
  assert.ok(nvramLog.some((line) => line.includes('SystemAudioVolume=%00')), `应尝试 SystemAudioVolume：${nvramLog.join(',')}`);
  assert.equal(readLog(ctx, 'defaultsLog').some((line) => line.includes('PlayStartupSound')), false, 'Intel 不应走 defaults 键');
});

// ---------- 6. 自动登录（默认不写，RESET_AUTOLOGIN=1 才写） ----------

test('FileVault 开启：自动登录跳过、不自动关闭 FileVault、不写任何自动登录配置；人工确认后仍可重启', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_FILEVAULT_STATUS: 'FileVault is On.',
    RESET_TARGET_PASSWORD: 'test-pass-123',
    RESET_AUTOLOGIN: '1',
    RESET_REBOOT_CONFIRM: '1',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autoLogin.filevault, 'on');
  assert.equal(parsed.steps.autoLogin.skipped, true);
  assert.equal(parsed.steps.autoLogin.ok, false);
  assert.match(parsed.steps.autoLogin.reason, /FileVault/);
  assert.match(parsed.steps.autoLogin.reason, /不会自动关闭 FileVault|不自动关闭|不会自动关闭/);
  assert.deepEqual(readLog(ctx, 'shutdownLog'), ['shutdown -r +1'], 'FileVault 开着 + 人工确认后仍可继续重启');
  assert.equal(readLog(ctx, 'defaultsLog').some((line) => line.includes('autoLoginUser')), false, 'FileVault 开着不应写自动登录');
  assert.equal(fs.existsSync(ctx.files.kcp), false, 'FileVault 开着不应写 kcpassword');
  assert.deepEqual(readLog(ctx, 'fdeLog'), ['fdesetup status'], '绝不能调用 fdesetup disable 或改安全设置');
  assert.ok(parsed.manualActions.some((item) => /FileVault/.test(item)), '应提示人工处理 FileVault');
});

test('自动登录默认不写：即使有 RESET_TARGET_PASSWORD，未 opt-in 也不写 autoLoginUser/kcpassword', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_FILEVAULT_STATUS: 'FileVault is Off.',
    RESET_TARGET_PASSWORD: 'should-not-be-written',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autoLogin.ok, false);
  assert.equal(parsed.steps.autoLogin.skipped, true);
  assert.equal(parsed.steps.autoLogin.optIn, false);
  assert.match(parsed.steps.autoLogin.reason, /RESET_AUTOLOGIN|默认不写/);
  assert.equal(fs.existsSync(ctx.files.kcp), false, '默认不得写 kcpassword');
  assert.equal(readLog(ctx, 'defaultsLog').some((line) => line.includes('autoLoginUser')), false, '默认不得写 autoLoginUser');
  assert.deepEqual(kcpTempFiles(ctx), [], '默认不得残留 kcpassword 临时文件');
  assert.ok(parsed.manualActions.some((item) => /自动登录/.test(item)), '应提示人工在系统设置配置自动登录');
  assert.equal(run.output.includes('should-not-be-written'), false, '密码不得出现在输出里');
  assertNoShutdown(ctx);
});

test('dry-run + RESET_AUTOLOGIN=1：即使 opt-in 也只打印计划，不写 autoLoginUser/kcpassword', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_FILEVAULT_STATUS: 'FileVault is Off.',
    RESET_TARGET_PASSWORD: 'short',
    RESET_AUTOLOGIN: '1',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.steps.autoLogin.optIn, true);
  assert.equal(parsed.steps.autoLogin.skipped, true);
  assert.equal(parsed.steps.autoLogin.ok, true);
  assert.equal(fs.existsSync(ctx.files.kcp), false, 'dry-run 不得写 kcpassword');
  assert.equal(readLog(ctx, 'defaultsLog').some((line) => line.includes('autoLoginUser')), false, 'dry-run 不得写 autoLoginUser');
  assert.deepEqual(kcpTempFiles(ctx), [], 'dry-run 不得残留 kcpassword 临时文件');
  assert.equal(run.output.includes('short'), false, 'dry-run 输出不得泄露密码');
  assertNoShutdown(ctx);
});

test('kcpassword 已知识别向量：RESET_AUTOLOGIN=1 + "short" -> 0ee13d51a6bcddeaa3b91f7d（12 字节），密码不落输出', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const password = 'short';
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_FILEVAULT_STATUS: 'FileVault is Off.',
    RESET_TARGET_PASSWORD: password,
    RESET_AUTOLOGIN: '1',
    RESET_REBOOT_CONFIRM: '1',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autoLogin.ok, true, parsed.steps.autoLogin.reason);
  assert.equal(parsed.steps.autoLogin.filevault, 'off');
  assert.equal(parsed.steps.autoLogin.optIn, true);
  assert.equal(parsed.steps.reboot.confirmed, true);

  // 假 sudo 把 /etc/kcpassword 的写入重定向到临时文件，这里按正确算法校验字节
  assert.equal(fs.existsSync(ctx.files.kcp), true, '/etc/kcpassword 没有被写入');
  const actual = fs.readFileSync(ctx.files.kcp);
  assert.equal(actual.length, 12, 'short 应补 7 个 0 到 12 字节');
  assert.equal(actual.toString('hex'), KNOWN_KCP_VECTOR, 'kcpassword 必须匹配已知识别向量');
  assert.equal(expectedKcpassword('short').toString('hex'), KNOWN_KCP_VECTOR, '测试侧算法也应匹配已知向量');
  // 补的 0 也必须与 key 循环 XOR，而不是原样追加
  assert.notEqual(actual.subarray(5).toString('hex'), '00000000000000', '补的 0 必须参与 XOR');

  const sudoLog = readLog(ctx, 'sudoLog');
  assert.ok(sudoLog.some((line) => line.includes('/etc/kcpassword')), '应通过 sudo 写 /etc/kcpassword');
  const defaultsLog = readLog(ctx, 'defaultsLog');
  assert.ok(defaultsLog.some((line) => line.includes('autoLoginUser -string rent')), `应写 autoLoginUser：${defaultsLog.join(',')}`);
  assert.deepEqual(kcpTempFiles(ctx), [], '成功路径也不得残留 kcpassword 临时文件');

  // 密码只能进 /etc/kcpassword，不能出现在输出、JSON、异常信息里
  assert.equal(run.stdout.includes(password), false, 'stdout 出现了自动登录密码');
  assert.equal(run.stderr.includes(password), false, 'stderr 出现了自动登录密码');
  assert.equal(run.lastLine.includes(password), false, 'JSON 出现了自动登录密码');
  assert.equal(readLog(ctx, 'defaultsLog').some((line) => line.includes(password)), false, 'defaults 日志出现了密码');
});

test('kcpassword 12 字节密码 -> 24 字节（先补 12 个 0 再整体 XOR）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const password = 'abcdefghijkl'; // 12 字节
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_FILEVAULT_STATUS: 'FileVault is Off.',
    RESET_TARGET_PASSWORD: password,
    RESET_AUTOLOGIN: '1',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autoLogin.ok, true, parsed.steps.autoLogin.reason);
  const actual = fs.readFileSync(ctx.files.kcp);
  const expected = expectedKcpassword(password);
  assert.equal(actual.length, 24, '12 字节密码必须补 12 个 0 得到 24 字节');
  assert.equal(expected.length, 24);
  assert.deepEqual(Array.from(actual), Array.from(expected), '12 字节密码的 kcpassword 字节不正确');
  // 后 12 字节 = 0x00 与 11 字节 key 循环 XOR 的结果（第 13 个字节从 key[1] 开始）
  assert.equal(actual.subarray(12).toString('hex'), '895223d2bcddeaa3b91f7d89', '补零段也必须参与 key XOR');
  assert.deepEqual(kcpTempFiles(ctx), [], '不得残留 kcpassword 临时文件');
  assert.equal(run.output.includes(password), false);
});

test('rent-agent.env 里的 RESET_AUTOLOGIN=1 / RESET_REBOOT_CONFIRM=1 会被 handover 自己读到（不依赖 export）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);
  writeAgentEnv(
    ctx,
    'RENT_DEVICE_ID=mini-01\nRESET_TARGET_PASSWORD="file-pass-9"\nRESET_AUTOLOGIN=1\nRESET_REBOOT_CONFIRM=1\n',
  );

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_FILEVAULT_STATUS: 'FileVault is Off.',
    RESET_TARGET_PASSWORD: '',
    RESET_AUTOLOGIN: '',
    RESET_REBOOT_CONFIRM: '',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autoLogin.ok, true, parsed.steps.autoLogin.reason);
  assert.equal(parsed.steps.autoLogin.optIn, true);
  assert.equal(parsed.steps.reboot.confirmed, true);
  assert.equal(parsed.steps.reboot.initiated, true);
  assert.deepEqual(readLog(ctx, 'shutdownLog'), ['shutdown -r +1']);
  const actual = fs.readFileSync(ctx.files.kcp);
  assert.deepEqual(Array.from(actual), Array.from(expectedKcpassword('file-pass-9')));
  assert.equal(run.output.includes('file-pass-9'), false);
  assert.deepEqual(kcpTempFiles(ctx), [], '不得残留 kcpassword 临时文件');
});

test('缺少密码：已 opt-in 时记录失败原因，但不阻塞（人工确认后）重启', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_FILEVAULT_STATUS: 'FileVault is Off.',
    RESET_TARGET_PASSWORD: '',
    RESET_AUTOLOGIN: '1',
    RESET_REBOOT_CONFIRM: '1',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autoLogin.ok, false);
  assert.equal(parsed.steps.autoLogin.optIn, true);
  assert.match(parsed.steps.autoLogin.reason, /RESET_TARGET_PASSWORD/);
  assert.deepEqual(readLog(ctx, 'shutdownLog'), ['shutdown -r +1'], '缺密码也不应阻塞（已确认的）重启');
  assert.equal(parsed.passed, true);
  assert.equal(fs.existsSync(ctx.files.kcp), false);
});

test('kcpassword 写入失败时也清理临时文件（失败路径无残留）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)], {
    MOCK_FILEVAULT_STATUS: 'FileVault is Off.',
    RESET_TARGET_PASSWORD: 'short',
    RESET_AUTOLOGIN: '1',
    MOCK_KCP_STAT: 'root wheel -rw-r--r--',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autoLogin.ok, false);
  assert.match(parsed.steps.autoLogin.reason, /kcpassword/);
  assert.deepEqual(kcpTempFiles(ctx), [], '写入失败后不得残留 kcpassword 临时文件');
  assert.equal(run.output.includes('short'), false);
});

// ---------- 7. 重启 / sudo / 参数 ----------

test('--no-reboot：前置检查通过也不重启', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.reboot.skipped, true);
  assert.equal(parsed.steps.reboot.initiated, false);
  assert.equal(parsed.steps.reboot.confirmed, false);
  assert.equal(parsed.dryRun, false);
  assertNoShutdown(ctx);
});

test('--apply 前置检查通过 + RESET_REBOOT_CONFIRM=1 时发起 sudo shutdown -r +1', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)], {
    RESET_REBOOT_CONFIRM: '1',
  });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.reboot.ok, true);
  assert.equal(parsed.steps.reboot.confirmed, true);
  assert.equal(parsed.steps.reboot.initiated, true);
  assert.deepEqual(readLog(ctx, 'shutdownLog'), ['shutdown -r +1']);
  assert.match(run.stdout, /已发起重启/);
  assert.match(run.stdout, /RESET_REBOOT_CONFIRM=1/, '发起重启前应说明人工确认');
});

test('重启缺人工确认（无 RESET_REBOOT_CONFIRM=1）：一律不重启，passed:false 且非零退出', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false, '缺确认必须 fail closed');
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.steps.autostart.ok, true, '硬前置本身应已通过');
  assert.equal(parsed.steps.sudo.ok, true, 'sudo 可用');
  assert.equal(parsed.steps.reboot.ok, false);
  assert.equal(parsed.steps.reboot.skipped, true);
  assert.equal(parsed.steps.reboot.confirmed, false);
  assert.equal(parsed.steps.reboot.initiated, false);
  assert.match(parsed.steps.reboot.reason, /RESET_REBOOT_CONFIRM/);
  assert.ok(parsed.manualActions.some((item) => item.includes('RESET_REBOOT_CONFIRM=1')), '应提示如何提供人工确认');
  assertNoShutdown(ctx);
  // 缺确认时也不应偷偷写自动登录（默认未 opt-in）
  assert.equal(fs.existsSync(ctx.files.kcp), false);
  assert.equal(readLog(ctx, 'defaultsLog').some((line) => line.includes('autoLoginUser')), false);
});

test('sudo 不可用：探测用 /usr/bin/true，不重启，JSON 与 README 都给出含 /usr/bin/true 的 NOPASSWD 建议行', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)], { MOCK_SUDO_OK: '0' });
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.sudo.ok, false);
  assert.equal(parsed.steps.reboot.ok, false);
  assert.equal(parsed.steps.reboot.initiated, false);
  assert.ok(readLog(ctx, 'sudoLog').some((line) => line.includes('sudo -n /usr/bin/true')), '应使用建议行里的 /usr/bin/true 做 sudo 探测');
  assert.equal(readLog(ctx, 'sudoLog').some((line) => line === 'sudo -n true'), false, '不应再用未列入建议行的 sudo -n true 探测');
  assert.ok(Array.isArray(parsed.sudoersSuggested) && parsed.sudoersSuggested.length > 0, '应输出 sudoers 建议');
  assert.ok(parsed.sudoersSuggested.some((line) => line.includes('/sbin/shutdown -r +1')), 'sudoers 建议应包含 shutdown');
  assert.ok(parsed.sudoersSuggested.some((line) => line.includes('/usr/bin/true')), 'sudoers 建议必须包含 /usr/bin/true，否则按 README 配完仍探测失败');
  assertNoShutdown(ctx);
});

test('非 macOS 上 --apply fail closed：不关应用、不重启', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(ctx.files.resetJson)], { MOCK_UNAME_S: 'Linux' });
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false);
  assert.match(parsed.reason, /macOS|Darwin/);
  assert.deepEqual(readLog(ctx, 'quitLog'), []);
  assertNoShutdown(ctx);
});

test('--reset-json 文件不存在时拒绝收尾', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);
  const run = runHandover(ctx, ['--apply', '--reset-json', toPosix(path.join(ctx.dir, 'no-such.json'))]);
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.dataClean.ok, false);
  assert.match(parsed.steps.dataClean.reason, /找不到重置结果文件/);
  assertNoShutdown(ctx);
});

test('未知参数 fail closed：非零退出并输出 JSON', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const run = runHandover(ctx, ['--force-everything']);
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false);
  assert.match(parsed.reason, /未知参数/);
});

test('没有 --reset-json 时 --apply 会自己跑 reset-macos.sh，并从它的最后一行 JSON 校验', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writePlist(ctx);
  writeAppList(ctx, DEFAULT_APPS);

  const run = runHandover(ctx, ['--apply', '--no-reboot']);
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.dataClean.source, 'reset');
  assert.equal(parsed.steps.dataClean.ok, true);
  assert.match(run.stdout, /reset-macos\.sh --apply --wipe-user-data/, '应打印将要执行的重置命令');
});

test('plist 只放在 ~/.rent-agent 时 autostart 不通过（handover 只认 ~/Library/LaunchAgents）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeResetJson(ctx, {});
  writeAppList(ctx, DEFAULT_APPS);
  writePlist(ctx);
  // 模拟按旧文档把 plist 装进了 ~/.rent-agent：handover 不应把它当成已注册
  fs.copyFileSync(ctx.files.plist, path.join(ctx.home, '.rent-agent', 'com.cathe.rentagent.plist'));
  fs.rmSync(ctx.files.plist, { force: true });

  const run = runHandover(ctx, ['--apply', '--no-reboot', '--reset-json', toPosix(ctx.files.resetJson)]);
  assert.notEqual(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.equal(parsed.steps.autostart.ok, false);
  assert.equal(parsed.steps.autostart.plist, `${ctx.envHome}/Library/LaunchAgents/com.cathe.rentagent.plist`);
  assert.match(parsed.steps.autostart.reason, /plist 不存在/);
  assertNoShutdown(ctx);
});

// ---------- 8. 文档、副本与安全守卫 ----------

test('kcpassword 临时文件由 trap 清理（源码守卫）', () => {
  const source = fs.readFileSync(HANDOVER, 'utf8');
  assert.match(source, /cleanup_kcpassword_tmp/, '应有统一清理函数');
  assert.match(source, /trap 'cleanup_kcpassword_tmp; exit 130' INT/, 'INT 时应清理临时文件');
  assert.match(source, /trap 'cleanup_kcpassword_tmp; exit 143' TERM/, 'TERM 时应清理临时文件');
  assert.match(source, /trap on_exit EXIT/, 'EXIT 兜底应清理临时文件');
  assert.match(source, /KCP_TMP="\$tmp"/, 'mktemp 后应立即登记到 KCP_TMP 供 trap 清理');
});

test('站点托管的 README 与 scripts/rent-agent/README.md 逐字节一致', () => {
  const a = fs.readFileSync(README);
  const b = fs.readFileSync(HOSTED_README);
  assert.equal(b.length, a.length, '两个 README 长度不同，重新复制一次');
  assert.equal(b.toString('base64'), a.toString('base64'), '内容不一致：复制 scripts/rent-agent/README.md 覆盖 public/rent/agent/README.md');
});

test('plist 路径与 README 一致：安装到 ~/Library/LaunchAgents 并用 launchctl bootstrap/bootout', () => {
  const readme = fs.readFileSync(README, 'utf8');
  const source = fs.readFileSync(HANDOVER, 'utf8');
  assert.ok(source.includes('$HOME_NORM/Library/LaunchAgents/com.cathe.rentagent.plist'), 'handover 应检查 ~/Library/LaunchAgents');
  assert.ok(readme.includes('~/Library/LaunchAgents/com.cathe.rentagent.plist'), 'README 安装路径必须与 handover 一致');
  assert.ok(readme.includes('launchctl bootstrap gui/$(id -u)'), 'README 应使用 launchctl bootstrap 安装');
  assert.ok(readme.includes('launchctl bootout'), 'README 应说明用 launchctl bootout 卸载/重装');
  assert.ok(readme.includes('launchctl print gui/$(id -u)/com.cathe.rentagent'), 'README 应给出注册后的核对命令');
  // 不再把「plist 拷进 ~/.rent-agent + launchctl load」作为安装步骤
  assert.equal(/launchctl load ~\/\.rent-agent\/com\.cathe\.rentagent\.plist/.test(readme), false, '安装步骤不应再是 launchctl load ~/.rent-agent/...');
});

test('README 说明一键部署.command 的差异，且不编造（脚本存在、内容与描述一致）', () => {
  const readme = fs.readFileSync(README, 'utf8');
  assert.equal(fs.existsSync(ONE_CLICK_DEPLOY), true, '一键部署.command 应在副本中');
  const cmd = fs.readFileSync(ONE_CLICK_DEPLOY, 'utf8');
  assert.ok(cmd.includes('PLIST="$HOME/Library/LaunchAgents/com.cathe.rentagent.plist"'), '一键部署应把 plist 写到 Library/LaunchAgents');
  assert.ok(cmd.includes('launchctl bootstrap'), '一键部署应使用 launchctl bootstrap');
  assert.ok(cmd.includes('cp "$AGENT" "$DEST/rent-agent.sh"'), '一键部署只拷 rent-agent.sh');
  assert.equal(cmd.includes('reset-macos.sh'), false, '一键部署不安装 reset-macos.sh');
  assert.equal(cmd.includes('handover-macos.sh'), false, '一键部署不安装 handover-macos.sh');
  assert.ok(readme.includes('一键部署.command'), 'README 应说明一键部署入口');
  assert.ok(readme.includes('不会安装'), 'README 应明确一键部署不会安装 reset/handover');
  assert.ok(readme.includes('`reset-macos.sh`') && readme.includes('`handover-macos.sh`'), 'README 应点名这两个脚本');
  assert.ok(readme.includes('python3'), 'README 应说明一键部署依赖 python3');
});

test('README 的 wipe 默认与不可逆警告：代理交付默认清六个用户目录，手动 --apply 默认不清', () => {
  const readme = fs.readFileSync(README, 'utf8');
  assert.equal(readme.includes('（默认不清）'), false, '不得再写「默认不清」与代理默认行为矛盾');
  assert.ok(readme.includes('RESET_WIPE_USER_DATA=0'), '应说明设 0 退回只清登录态');
  assert.ok(readme.includes('RESET_WIPE_USER_DATA=1'), '应写明代理交付默认值 1');
  assert.ok(readme.includes('--apply --wipe-user-data'), '交付命令示例应包含 --apply --wipe-user-data');
  assert.ok(/~\/\.rent-agent\/reset-macos\.sh --apply --wipe-user-data/.test(readme), '交付流程示例应明确带上 --wipe-user-data');
  assert.ok(readme.includes('不可逆'), '应有醒目的不可逆数据警告');
  assert.ok(readme.includes('手动') && readme.includes('默认 dry-run'), '应区分手动 reset 默认 dry-run');
  assert.ok(readme.includes('Documents / Downloads / Desktop / Movies / Music / Pictures'), '应点名六个用户目录');
  assert.ok(readme.includes('代理交付'), '应明确代理交付的默认行为');
  assert.ok(readme.includes('RESET_HANDOVER=1'), '应说明交付收尾开关');
  assert.ok(/RESET_WIPE_USER_DATA=0[\s\S]{0,600}(数据未确认已清|拒绝|收尾)/.test(readme), '应提示关掉 wipe 与 handover 数据闸门冲突');
});

test('README 写清自动登录 opt-in、FileVault 不自动关闭、重启确认与权限只报告', () => {
  const readme = fs.readFileSync(README, 'utf8');
  assert.ok(readme.includes('RESET_AUTOLOGIN=1'), '应记录自动登录 opt-in 开关');
  assert.ok(readme.includes('RESET_REBOOT_CONFIRM=1'), '应记录重启人工确认开关');
  assert.ok(/默认不写|默认不自动写/.test(readme), '应写明自动登录默认不写');
  assert.ok(readme.includes('不会自动关闭 FileVault') || readme.includes('绝不自动关闭 FileVault'), '应写明不自动关闭 FileVault');
  assert.ok(readme.includes('/usr/bin/true'), 'sudoers 建议应包含 /usr/bin/true');
  assert.ok(readme.includes('verified:false'), '应说明权限步骤 verified:false，不等于已验证');
  assert.ok(/ls.*可读.*不等于|ls 可读不等于/.test(readme), '应说明 ls 可读不等于 TCC 已授权');
  assert.ok(readme.includes('缺确认') || readme.includes('缺任何一项都不重启'), '应说明缺确认不重启（fail closed）');
});

test('README 说明 rent-agent / reset-macos / handover 的 dry-run passed 语义与真机未验证', () => {
  const readme = fs.readFileSync(README, 'utf8');
  assert.ok(readme.includes('rent-agent.sh --dry-run'), '应说明代理 --dry-run 语义');
  assert.ok(readme.includes('dryRun'), '应说明 dryRun 字段');
  assert.ok(readme.includes('passed 恒为 false') || readme.includes('passed:false'), '应说明 reset-macos dry-run 的 passed 语义');
  assert.ok(readme.includes('真实 Mac') || readme.includes('真机'), '应如实注明真机未验证/需人工验证');
  assert.ok(readme.includes('5 次') || readme.includes('一键部署') || readme.includes('手动安装'), 'README 应保留安装说明');
});
