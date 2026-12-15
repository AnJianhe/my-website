'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'install-ai-tools.sh');
const PLIST = path.join(__dirname, 'com.cathe.rentagent.tools.plist');
const README = path.join(__dirname, 'README.md');
const AGENT = path.join(__dirname, 'rent-agent.sh');
const HOSTED_DIR = path.join(__dirname, '..', '..', 'public', 'rent', 'agent');
const HOSTED_SCRIPT = path.join(HOSTED_DIR, 'install-ai-tools.sh');
const HOSTED_PLIST = path.join(HOSTED_DIR, 'com.cathe.rentagent.tools.plist');
const HOSTED_README = path.join(HOSTED_DIR, 'README.md');
const HOSTED_COMMAND = path.join(HOSTED_DIR, 'install-ai-tools-offline.command');
const HOSTED_BUILDER = path.join(HOSTED_DIR, 'build-ai-tools-offline.ps1');
const HOSTED_BUILDER_CMD = path.join(HOSTED_DIR, 'build-ai-tools-offline.cmd');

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
function toMsys(file) {
  const posix = toPosix(file);
  const match = /^([A-Za-z]):\/(.*)$/.exec(posix);
  if (!match) return posix;
  return `/${match[1].toLowerCase()}/${match[2]}`;
}
function writeText(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function writeExecutable(file, content) {
  writeText(file, content);
  fs.chmodSync(file, 0o755);
}

// ---------- 所有外部命令都是 mock：不联网、不挂真实 DMG、不碰真实 /Applications ----------

const FAKE_CURL = String.raw`#!/bin/bash
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    https://*|http://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s\n' "$url" >> "$MOCK_LOG_DIR/curl-urls.log"
printf '%s\n' "$*" >> "$MOCK_LOG_DIR/curl-args.log"
if [ "$MOCK_CURL_FAIL" = "1" ]; then exit 22; fi
if [ -z "$out" ]; then exit 2; fi
mkdir -p "$(dirname "$out")"
case "$url" in
  *codex/install.sh) cp "$MOCK_FILES/codex-install.sh" "$out" ;;
  *claude.ai/install.sh) cp "$MOCK_FILES/claude-install.sh" "$out" ;;
  *RELEASES.json) cp "$MOCK_FILES/claude-releases.json" "$out" ;;
  *SHASUMS256.txt) cp "$MOCK_FILES/node-SHASUMS256.txt" "$out" ;;
  *node-v*-darwin-*.tar.gz) cp "$MOCK_FILES/node.tar.gz" "$out" ;;
  *) printf 'MOCK-DMG\n' > "$out" ;;
esac
exit 0
`;

const FAKE_HDIUTIL = String.raw`#!/bin/bash
printf '%s\n' "$*" >> "$MOCK_LOG_DIR/hdiutil.log"
cmd="$1"; shift
if [ "$cmd" = "attach" ]; then
  mount=""; prev=""; dmg=""
  for a in "$@"; do
    if [ "$prev" = "-mountpoint" ]; then mount="$a"; fi
    prev="$a"
    case "$a" in *.dmg) dmg="$a" ;; esac
  done
  if [ "$MOCK_HDIUTIL_FAIL" = "1" ]; then exit 1; fi
  mkdir -p "$mount"
  if [ "$MOCK_HDIUTIL_EMPTY" = "1" ]; then exit 0; fi
  case "$dmg" in
    *DSH*) app="DeepSeek Harness.app" ;;
    *Codex*) app="ChatGPT.app" ;;
    *Claude*) app="Claude.app" ;;
    *) app="Unknown.app" ;;
  esac
  mkdir -p "$mount/$app/Contents"
  printf 'mock info\n' > "$mount/$app/Contents/Info.plist"
  exit 0
fi
if [ "$cmd" = "detach" ]; then
  if [ "$MOCK_HDIUTIL_DETACH_FAIL" = "1" ]; then exit 1; fi
  last=""
  for a in "$@"; do
    case "$a" in -*) ;; *) last="$a" ;; esac
  done
  if [ -n "$last" ]; then rm -rf -- "$last" 2>/dev/null || true; fi
  exit 0
fi
exit 0
`;

const FAKE_DITTO = String.raw`#!/bin/bash
printf '%s\n' "$*" >> "$MOCK_LOG_DIR/ditto.log"
if [ "$MOCK_DITTO_FAIL" = "1" ]; then exit 1; fi
cp -R "$1" "$2"
`;

const FAKE_CODESIGN = String.raw`#!/bin/bash
printf '%s\n' "$*" >> "$MOCK_LOG_DIR/codesign.log"
mode=""; app=""
for a in "$@"; do
  case "$a" in
    --verify) mode="verify" ;;
    -dv|--display) mode="display" ;;
    -*) ;;
    *) app="$a" ;;
  esac
done
if [ "$mode" = "display" ]; then
  team="$MOCK_CODESIGN_TEAM"
  if [ -z "$team" ]; then
    case "$app" in
      *"DeepSeek Harness.app"*) team="NAN929V4UM" ;;
      *ChatGPT.app*|*Codex.app*) team="2DC432GLL2" ;;
      *Claude.app*) team="Q6L2SF6YDW" ;;
    esac
  fi
  printf 'Authority=Developer ID Application: Mock (TEAM)\nTeamIdentifier=%s\n' "$team" >&2
  exit 0
fi
if [ "$MOCK_CODESIGN_FAIL" = "1" ]; then
  printf 'mock codesign: a sealed resource is missing or invalid\n' >&2
  exit 1
fi
if [ "$MOCK_CODESIGN_FAIL_STAGED" = "1" ]; then
  case "$app" in *".installing."*) printf 'mock codesign: staged copy invalid\n' >&2; exit 1 ;; esac
fi
if [ "$MOCK_CODESIGN_FAIL_MOUNTED" = "1" ]; then
  case "$app" in *"/mount-"*) printf 'mock codesign: mounted app invalid\n' >&2; exit 1 ;; esac
fi
exit 0
`;

const FAKE_SHASUM = String.raw`#!/bin/bash
printf '%s\n' "$*" >> "$MOCK_LOG_DIR/shasum.log"
check_mode=0
for a in "$@"; do
  if [ "$a" = "-c" ]; then check_mode=1; fi
done
if [ "$check_mode" = "1" ]; then
  if [ "$MOCK_SHASUM_CHECK_FAIL" = "1" ]; then
    printf 'mock shasum: checksum mismatch\n' >&2
    exit 1
  fi
  exit 0
fi
printf '%s  %s\n' "$MOCK_SHA256_VALUE" "node.tar.gz"
`;

const FAKE_TAR = String.raw`#!/bin/bash
printf '%s\n' "$*" >> "$MOCK_LOG_DIR/tar.log"
if [ "$MOCK_TAR_FAIL" = "1" ]; then exit 1; fi
dest=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-C" ]; then dest="$a"; fi
  prev="$a"
done
if [ -z "$dest" ]; then exit 1; fi
if [ "$MOCK_TAR_OFFLINE_CACHE" = "1" ] || [[ "$*" == *"npm-cache.tar.gz"* ]]; then
  mkdir -p "$dest/npm-cache/_cacache"
  exit 0
fi
mkdir -p "$dest/bin"
cp "$MOCK_NODE_BIN_DIR/node" "$dest/bin/node"
cp "$MOCK_NODE_BIN_DIR/npm" "$dest/bin/npm"
chmod 700 "$dest/bin/node" "$dest/bin/npm"
`;

const FAKE_NODE = String.raw`#!/bin/bash
if [ "$1" = "-e" ]; then
  if [ "$MOCK_NODE_OK" = "0" ]; then exit 1; fi
  exit 0
fi
# 离线安装器会显式执行 Claude 包内的 install.cjs；mock 里用 /bin/bash 运行它。
if [ -f "$1" ]; then exec /bin/bash "$1"; fi
echo "v24.24.0"
`;

const FAKE_NPM = String.raw`#!/bin/bash
printf 'npm %s\n' "$*" >> "$MOCK_LOG_DIR/npm.log"
printf 'node=%s\n' "$(command -v node)" >> "$MOCK_LOG_DIR/npm.log"
if [ "$MOCK_NPM_FAIL" = "1" ]; then printf 'npm ERR! mock failure\n' >&2; exit 1; fi
prefix=""
for a in "$@"; do
  if [ "$a" = "--prefix" ]; then prefix="__next__"; continue; fi
  if [ "$prefix" = "__next__" ]; then prefix="$a"; fi
done
if [ -z "$prefix" ] || [ "$prefix" = "__next__" ]; then exit 1; fi
mkdir -p "$prefix/bin"
mode=""
for a in "$@"; do
  case "$a" in
    *@openai/codex@*) mode="codex" ;;
    *@anthropic-ai/claude-code@*) mode="claude" ;;
    *@deepseek-ai/dsh@*) mode="dsh" ;;
  esac
done
if [ "$mode" = "codex" ]; then
  printf '#!/bin/bash\necho "codex-cli 0.177.4"\n' > "$prefix/bin/codex"
  chmod 700 "$prefix/bin/codex"
elif [ "$mode" = "claude" ]; then
  # 模拟真实 npm 包：bin/claude 先是报错的占位脚本，install.cjs 负责放置原生二进制。
  pkg="$prefix/lib/node_modules/@anthropic-ai/claude-code"
  mkdir -p "$pkg"
  printf '#!/bin/bash\necho "Error: claude native binary not installed." >&2\nexit 1\n' > "$prefix/bin/claude"
  chmod 700 "$prefix/bin/claude"
  cat > "$pkg/install.cjs" <<'MOCK_CLAUDE_INSTALL'
#!/bin/bash
set -e
here="$(cd "$(dirname "$0")" && pwd)"
prefix="$(cd "$here/../../../.." && pwd)"
printf '#!/bin/bash\necho "2.1.347 (Claude Code)"\n' > "$prefix/bin/claude"
chmod 700 "$prefix/bin/claude"
printf 'install.cjs ran\n' >> "$MOCK_LOG_DIR/install-cjs.log"
MOCK_CLAUDE_INSTALL
else
  printf '#!/bin/bash\necho "dsh 0.3.0-rc.2"\n' > "$prefix/bin/dsh"
  chmod 700 "$prefix/bin/dsh"
fi
`;

const FAKE_CODEX_INSTALLER = String.raw`#!/bin/bash
printf 'args=%s\n' "$*" >> "$MOCK_LOG_DIR/codex-install.log"
printf 'NON_INTERACTIVE=%s\n' "$CODEX_NON_INTERACTIVE" >> "$MOCK_LOG_DIR/codex-install.log"
printf 'RELEASE=%s\n' "$CODEX_RELEASE" >> "$MOCK_LOG_DIR/codex-install.log"
printf 'INSTALL_DIR=%s\n' "$CODEX_INSTALL_DIR" >> "$MOCK_LOG_DIR/codex-install.log"
printf 'RENT_DEVICE_TOKEN=%s\n' "$RENT_DEVICE_TOKEN"
printf 'RESET_TARGET_PASSWORD=%s\n' "$RESET_TARGET_PASSWORD"
if [ "$RENT_DEVICE_TOKEN" != "" ]; then printf 'leaked device token\n' > "$MOCK_LOG_DIR/leak.log"; fi
if [ "$RESET_TARGET_PASSWORD" != "" ]; then printf 'leaked reset password\n' > "$MOCK_LOG_DIR/leak.log"; fi
if [ "$MOCK_CODEX_INSTALL_FAIL" = "1" ]; then
  echo "mock codex install failed" >&2
  echo "Authorization: Bearer sk-ant-api03-AbCdEfGhIjKlMnOp1234"
  echo "OPENAI_API_KEY=sk-proj-AbCdEfGhIjKlMnOp1234"
  echo "password=hunter2hunter2"
  echo "token=TOKENSECRETabc123"
  echo "https://user:PROXYSECRET@proxy.example:8080"
  echo "normal diagnostic line: network timeout"
  echo "ghp_GHPSECRET1234567890"
  echo "aws AKIAIOSFODNN7EXAMPLE"
  echo "slack xoxb-SLACKSECRET123456"
  echo "leaked key: sk-ant-api03-AbCdEfGhIjKlMnOp1234"
  exit 1
fi
if [ "$MOCK_CODEX_NO_BIN" = "1" ]; then exit 0; fi
mkdir -p "$CODEX_INSTALL_DIR"
printf '#!/bin/bash\necho "codex-cli 0.177.4"\n' > "$CODEX_INSTALL_DIR/codex"
chmod 700 "$CODEX_INSTALL_DIR/codex"
exit 0
`;

const FAKE_CLAUDE_INSTALLER = String.raw`#!/bin/bash
printf 'args=%s\n' "$*" >> "$MOCK_LOG_DIR/claude-install.log"
if [ "$MOCK_CLAUDE_INSTALL_FAIL" = "1" ]; then echo "mock claude install failed" >&2; exit 1; fi
mkdir -p "$HOME/.local/bin"
printf '#!/bin/bash\necho "2.1.347 (Claude Code)"\n' > "$HOME/.local/bin/claude"
chmod 700 "$HOME/.local/bin/claude"
exit 0
`;

const CLAUDE_RELEASES_JSON =
  '{"currentRelease":"19.9903.1","releases":[{"version":"19.9903.1","updateTo":{"name":"Claude 19.9903.1","version":"19.9903.1","pub_date":"2026-12-10T23:37:47.614Z","url":"https://downloads.claude.ai/releases/darwin/universal/19.9903.1/Claude-f254c3e77c997354f53c20415f7be138de1bcb8e.zip","notes":""}}]}\n';

const NODE_SHASUMS = 'goodhash  node-v24.24.0-darwin-arm64.tar.gz\ngoodhash  node-v24.24.0-darwin-x64.tar.gz\n';

const RENT_ENV_SENTINEL =
  'RENT_DEVICE_ID=mini-01\nRENT_DEVICE_TOKEN=ENV_FILE_TOKEN_SENTINEL\nRENT_API_BASE=https://mycathe.com\n';

const CLAUDE_DMG_URL = 'https://downloads.claude.ai/releases/darwin/universal/19.9903.1/Claude-f254c3e77c997354f53c20415f7be138de1bcb8e.dmg';
const DSH_DMG_URL = 'https://download.deepseek.com/desktop/dsh-latest-macos-arm64.dmg';
const CODEX_ARM64_DMG_URL = 'https://persistent.oaistatic.com/codex-app-prod/Codex.dmg';
const CODEX_X64_DMG_URL = 'https://persistent.oaistatic.com/codex-app-prod/Codex-latest-x64.dmg';

function createSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rent-ai-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const prefix = path.join(home, '.local');
  const binDir = path.join(prefix, 'bin');
  const stateDir = path.join(home, '.rent-agent');
  const cacheDir = path.join(stateDir, 'ai-tools-cache');
  const lockDir = path.join(stateDir, 'ai-tools.lock');
  const appsDir = path.join(home, 'Applications');
  const tmp = path.join(dir, 'tmp');
  const fakebin = path.join(dir, 'fakebin');
  const mocklog = path.join(dir, 'mocklog');
  const mockfiles = path.join(dir, 'mockfiles');
  const nodeBin = path.join(dir, 'node-bin');
  const systemApps = path.join(dir, 'system-apps');
  for (const d of [home, binDir, stateDir, tmp, fakebin, mocklog, mockfiles, nodeBin, systemApps]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const script = path.join(dir, 'install-ai-tools.sh');
  fs.copyFileSync(SCRIPT, script);

  writeExecutable(path.join(fakebin, 'curl'), FAKE_CURL);
  writeExecutable(path.join(fakebin, 'hdiutil'), FAKE_HDIUTIL);
  writeExecutable(path.join(fakebin, 'ditto'), FAKE_DITTO);
  writeExecutable(path.join(fakebin, 'codesign'), FAKE_CODESIGN);
  writeExecutable(path.join(fakebin, 'shasum'), FAKE_SHASUM);
  writeExecutable(path.join(fakebin, 'tar'), FAKE_TAR);

  writeText(path.join(mockfiles, 'codex-install.sh'), FAKE_CODEX_INSTALLER);
  writeText(path.join(mockfiles, 'claude-install.sh'), FAKE_CLAUDE_INSTALLER);
  writeText(path.join(mockfiles, 'claude-releases.json'), CLAUDE_RELEASES_JSON);
  writeText(path.join(mockfiles, 'node-SHASUMS256.txt'), NODE_SHASUMS);
  writeText(path.join(mockfiles, 'node.tar.gz'), 'MOCK-NODE-TARBALL\n');
  writeExecutable(path.join(nodeBin, 'node'), FAKE_NODE);
  writeExecutable(path.join(nodeBin, 'npm'), FAKE_NPM);
  writeText(path.join(stateDir, 'rent-agent.env'), RENT_ENV_SENTINEL);

  return { dir, home, prefix, binDir, stateDir, cacheDir, lockDir, appsDir, tmp, fakebin, mocklog, mockfiles, nodeBin, systemApps, script };
}

function baseEnv(ctx, overrides) {
  return {
    ...process.env,
    MSYS_NO_PATHCONV: '1',
    HOME: toMsys(ctx.home),
    TMPDIR: toMsys(ctx.tmp),
    // 只给 fakebin + 系统基础命令：不依赖宿主机 node/curl，也不会误用真实工具
    PATH: `${toMsys(ctx.fakebin)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    AI_TOOLS_PLATFORM: 'Darwin',
    AI_TOOLS_ARCH: 'arm64',
    AI_TOOLS_PREFIX: toMsys(ctx.prefix),
    AI_TOOLS_APPS_DIR: toMsys(ctx.appsDir),
    AI_TOOLS_STATE_DIR: toMsys(ctx.stateDir),
    AI_TOOLS_CACHE_DIR: toMsys(ctx.cacheDir),
    AI_TOOLS_LOCK_DIR: toMsys(ctx.lockDir),
    AI_TOOLS_SYSTEM_APPS_DIR: toMsys(ctx.systemApps),
    AI_TOOLS_SKIP_SYSTEM_PATHS: '1',
    AI_TOOLS_SKIP_PROFILE: '1',
    AI_TOOLS_ALLOW_ROOT: '1',
    AI_TOOLS_NODE_VERSION: '24.24.0',
    AI_TOOLS_DSH_VERSION: '0.3.0-rc.2',
    AI_TOOLS_CODEX_VERSION: 'latest',
    AI_TOOLS_CLAUDE_TARGET: '',
    AI_TOOLS_DOWNLOAD_TIMEOUT: '60',
    AI_TOOLS_KEEP_CACHE: '0',
    AI_TOOLS_DSH_DESKTOP_URL: '',
    AI_TOOLS_CODEX_DESKTOP_URL: '',
    AI_TOOLS_CLAUDE_DESKTOP_URL: '',
    HTTPS_PROXY: '',
    HTTP_PROXY: '',
    ALL_PROXY: '',
    MOCK_LOG_DIR: toMsys(ctx.mocklog),
    MOCK_FILES: toMsys(ctx.mockfiles),
    MOCK_NODE_BIN_DIR: toMsys(ctx.nodeBin),
    MOCK_CURL_FAIL: '0',
    MOCK_HDIUTIL_FAIL: '0',
    MOCK_HDIUTIL_EMPTY: '0',
    MOCK_HDIUTIL_DETACH_FAIL: '0',
    MOCK_DITTO_FAIL: '0',
    MOCK_CODESIGN_FAIL: '0',
    MOCK_CODESIGN_FAIL_STAGED: '0',
    MOCK_CODESIGN_FAIL_MOUNTED: '0',
    MOCK_CODESIGN_TEAM: '',
    MOCK_TAR_FAIL: '0',
    MOCK_SHASUM_CHECK_FAIL: '0',
    MOCK_NODE_OK: '1',
    MOCK_NPM_FAIL: '0',
    MOCK_SHA256_VALUE: 'goodhash',
    MOCK_CODEX_INSTALL_FAIL: '0',
    MOCK_CODEX_NO_BIN: '0',
    MOCK_CLAUDE_INSTALL_FAIL: '0',
    MOCK_PS_CMD: '',
    MOCK_KILL_ALIVE: '0',
    // 哨兵：脚本不该读取或传递这两个值
    RENT_DEVICE_TOKEN: 'PROCESS_TOKEN_SENTINEL_9c1b',
    RESET_TARGET_PASSWORD: 'PROCESS_PASSWORD_SENTINEL_7f3a',
    ...overrides,
  };
}

function run(ctx, args, overrides) {
  const result = spawnSync(BASH, [toPosix(ctx.script), ...(args || [])], {
    env: baseEnv(ctx, overrides),
    encoding: 'utf8',
    timeout: 120000,
  });
  const stdout = (result.stdout || '').replace(/\r\n/g, '\n');
  const stderr = (result.stderr || '').replace(/\r\n/g, '\n');
  return { result, status: result.status, stdout, stderr, output: stdout + stderr };
}

function readLog(ctx, name) {
  const file = path.join(ctx.mocklog, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
}
function hasLog(ctx, name) {
  return fs.existsSync(path.join(ctx.mocklog, name));
}
function failureLog(ctx) {
  const file = path.join(ctx.stateDir, 'ai-tools-last-failure.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function seedCli(ctx, name, version) {
  writeExecutable(path.join(ctx.binDir, name), `#!/bin/bash\necho "${version}"\n`);
}
function seedApp(ctx, appName) {
  writeText(path.join(ctx.appsDir, appName, 'Contents', 'Info.plist'), '<plist>mock</plist>\n');
}
function seedAll(ctx) {
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'DeepSeek Harness.app');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
}
function placeholderPlist(ctx, appName) {
  return fs.existsSync(path.join(ctx.appsDir, appName, 'Contents', 'Info.plist'));
}
function workDirs(ctx) {
  if (!fs.existsSync(ctx.tmp)) return [];
  return fs.readdirSync(ctx.tmp).filter((name) => name.startsWith('rent-ai-tools.'));
}

function lockEnv(ctx, psCmd, alive) {
  const file = path.join(ctx.dir, 'lock-env.sh');
  const lines = ['ps() { echo "$MOCK_PS_CMD"; }'];
  if (alive) lines.push('kill() { return 0; }');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return { BASH_ENV: toPosix(file), MOCK_PS_CMD: psCmd || '' };
}
function rootEnv(ctx) {
  const file = path.join(ctx.dir, 'root-env.sh');
  fs.writeFileSync(file, 'id() {\n  if [ "$1" = "-u" ]; then echo 0; else echo root; fi\n}\n');
  return { BASH_ENV: toPosix(file) };
}
function writeLock(ctx, pid) {
  fs.mkdirSync(ctx.lockDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.lockDir, 'pid'), `${pid}\n`);
}

// ---------- 静态守卫 ----------

test('install-ai-tools.sh 通过 bash -n 语法检查', { skip: skipNoBash }, () => {
  const syntax = spawnSync(BASH, ['-n', SCRIPT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `bash -n 失败：${syntax.stderr}`);
});

test('脚本保持 bash 3.2 兼容（不含 bash 4+ 专有语法）', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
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
  // macOS 自带 bash 3.2：`$VAR` 后面直接跟中文/全角标点时，会把多字节字符并进变量名，
  // 在 set -u 下报 `VAR?: unbound variable`；所有变量后接非 ASCII 的地方必须写成 ${VAR}。
  for (const [name, file] of [
    ['install-ai-tools.sh', SCRIPT],
    ['install-ai-tools-offline.command', path.join(__dirname, 'install-ai-tools-offline.command')],
  ]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('\r'), false, `${name} 含 CR/CRLF 换行（macOS bash 会把 \r 当命令内容，报 invalid option name）`);
    assert.doesNotMatch(text, /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/, `${name} 存在 $VAR 后紧跟非 ASCII 字符（bash 3.2 不兼容）`);
  }
});

test('站点托管副本与 scripts/rent-agent 逐字节一致（脚本 / plist / README / 离线构建器）', () => {
  for (const [name, a, b] of [
    ['install-ai-tools.sh', SCRIPT, HOSTED_SCRIPT],
    ['com.cathe.rentagent.tools.plist', PLIST, HOSTED_PLIST],
    ['README.md', README, HOSTED_README],
    ['install-ai-tools-offline.command', path.join(__dirname, 'install-ai-tools-offline.command'), HOSTED_COMMAND],
    ['build-ai-tools-offline.ps1', path.join(__dirname, 'build-ai-tools-offline.ps1'), HOSTED_BUILDER],
    ['build-ai-tools-offline.cmd', path.join(__dirname, 'build-ai-tools-offline.cmd'), HOSTED_BUILDER_CMD],
  ]) {
    assert.ok(fs.existsSync(b), `缺少站点托管副本：public/rent/agent/${name}`);
    const left = fs.readFileSync(a);
    const right = fs.readFileSync(b);
    assert.equal(right.length, left.length, `${name} 长度不同，重新复制一次`);
    assert.equal(right.toString('base64'), left.toString('base64'), `内容不一致：复制 scripts/rent-agent/${name} 覆盖 public/rent/agent/${name}`);
  }
});

test('plist：独立 tools LaunchAgent、每小时 + 登录、低优先级、注释合法且无凭据', () => {
  const text = fs.readFileSync(PLIST, 'utf8');
  assert.match(text, /<key>Label<\/key>\s*<string>com\.cathe\.rentagent\.tools<\/string>/);
  assert.equal(/<key>Label<\/key>\s*<string>com\.cathe\.rentagent<\/string>/.test(text), false, 'tools 不能复用心跳的 Label');
  assert.match(text, /<key>StartInterval<\/key>\s*<integer>3600<\/integer>/);
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(text, /<string>--apply<\/string>/);
  assert.match(text, /<string>--quiet<\/string>/);
  assert.ok(text.includes('/Users/REPLACE_ME/.rent-agent/install-ai-tools.sh'), '脚本路径模板应保留 REPLACE_ME');
  assert.ok(text.includes('/Users/REPLACE_ME/.rent-agent/ai-tools.log'), '日志路径模板应保留 REPLACE_ME');
  assert.ok(!text.includes('rent-agent.sh'), 'tools LaunchAgent 不能运行 rent-agent.sh（心跳必须独立）');
  assert.match(text, /<key>ProcessType<\/key>\s*<string>Background<\/string>/);
  assert.match(text, /<key>LowPriorityIO<\/key>\s*<true\/>/);
  assert.match(text, /<key>Nice<\/key>\s*<integer>10<\/integer>/);

  // XML 注释里不能出现 "--"（会破坏 plist）；命令参数只能出现在注释外。
  const comments = text.match(/<!--[\s\S]*?-->/g) || [];
  assert.ok(comments.length >= 1, 'plist 应保留安装说明注释');
  for (const comment of comments) {
    const body = comment.slice(4, -3);
    assert.equal(body.includes('--'), false, `plist 注释含非法的 --：${body.slice(0, 60)}`);
  }
  assert.equal(/RENT_DEVICE_TOKEN|RESET_TARGET_PASSWORD|Bearer\s+[A-Za-z0-9]|password\s*=/i.test(text), false, 'plist 不应包含凭据');
  assert.equal(/\/Users\/(?!REPLACE_ME)/.test(text), false, 'plist 不应写死真实用户名');
});

test('README 写清 AI 工具自动安装的安装 / 升级 / 卖点 / 限制与验证状态', () => {
  const readme = fs.readFileSync(README, 'utf8');
  const required = [
    'install-ai-tools.sh',
    'com.cathe.rentagent.tools.plist',
    '~/Library/LaunchAgents/com.cathe.rentagent.tools.plist',
    'launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.cathe.rentagent.tools.plist',
    'launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.cathe.rentagent.tools.plist',
    'https://mycathe.com/rent/agent/install-ai-tools.sh',
    'https://mycathe.com/rent/agent/com.cathe.rentagent.tools.plist',
    '--check',
    '--apply',
    '--cli-only',
    '--desktop-only',
    'DSH',
    'Codex',
    'Claude',
    '只补缺失项',
    '不升级已有工具',
    'Intel',
    'arm64',
    '不阻塞',
    '独立 LaunchAgent',
    'Team ID',
    'codesign',
    '已在真实 Mac mini（arm64）验证',
    '仍未验证',
    '升级 / 修复',
    '卸载',
    '登录态',
    'reset-macos.sh',
    '一键部署.command',
    '不会',
  ];
  for (const phrase of required) {
    assert.ok(readme.includes(phrase), `README 缺少关键说明：${phrase}`);
  }
  assert.ok(readme.includes('### 7. 预装 AI 工具（可选）'), 'README 安装章节应有可选入口');
  assert.ok(/Team ID[^\n]*(NAN929V4UM|2DC432GLL2|Q6L2SF6YDW)/.test(readme), 'README 应列出三个官方 Team ID');
  assert.ok(readme.includes('NAN929V4UM') && readme.includes('2DC432GLL2') && readme.includes('Q6L2SF6YDW'), 'README 应列出三个 Team ID');
  assert.ok(readme.includes('reset-macos.sh') && readme.includes('只清 AI 工具的登录态'), 'README 应说明重置只清登录态、工具本体保留');
  assert.ok(readme.includes('AI_TOOLS_KEEP_CACHE=1'), 'README 应说明缓存保留开关');
  assert.ok(readme.includes('HTTPS_PROXY'), 'README 应说明代理继承方式');
  assert.equal(readme.includes('（默认不清）'), false, '不得写与 reset 默认行为矛盾的「默认不清」');
});

test('工具安装不进入心跳：rent-agent.sh 不引用 install-ai-tools / tools LaunchAgent，脚本不读 rent-agent.env、不调 sudo', () => {
  const agent = fs.readFileSync(AGENT, 'utf8');
  assert.equal(agent.includes('install-ai-tools'), false, 'rent-agent.sh 不应调用 install-ai-tools.sh（避免阻塞心跳）');
  assert.equal(agent.includes('com.cathe.rentagent.tools'), false, 'rent-agent.sh 不应依赖 tools LaunchAgent');

  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.equal(source.includes('RENT_DEVICE_ID'), false, '脚本不应读取设备编号');
  assert.equal(/RENT_DEVICE_TOKEN\s*=/.test(source), false, '脚本不应给 RENT_DEVICE_TOKEN 赋值');
  const code = source
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  assert.equal(code.includes('rent-agent.env'), false, '脚本不应读取或改写 rent-agent.env');
  assert.equal(/(^|[;&|]\s*)sudo\b|\$\(sudo\b/.test(code), false, '脚本不应调用 sudo');
});

test('--help 打印用法；未知参数与冲突参数退出 3', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const help = run(ctx, ['--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('install-ai-tools.sh'));
  assert.ok(help.stdout.includes('--apply'));
  assert.ok(help.stdout.includes('AI_TOOLS_DSH_VERSION'));

  const bad = run(ctx, ['--bogus']);
  assert.equal(bad.status, 3);
  assert.ok(bad.stderr.includes('未知参数'));

  const conflict = run(ctx, ['--apply', '--cli-only', '--desktop-only']);
  assert.equal(conflict.status, 3);
  assert.ok(conflict.stderr.includes('不能同时指定'));

  assert.equal(hasLog(ctx, 'curl-urls.log'), false, '参数错误不应触发下载');
  assert.equal(hasLog(ctx, 'hdiutil.log'), false);
});

// ---------- --check ----------

test('--check：全部已装时退出 0，不联网、不建档、不写 shell 配置', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedAll(ctx);
  const r = run(ctx, ['--check']);
  assert.equal(r.status, 0, r.output);
  assert.ok(r.stdout.includes('DSH CLI 已安装：dsh 0.3.0-rc.2'));
  assert.ok(r.stdout.includes('Codex CLI 已安装：codex-cli 0.177.4'));
  assert.ok(r.stdout.includes('Claude Code CLI 已安装：2.1.347 (Claude Code)'));
  assert.ok(r.stdout.includes('DSH 桌面应用已存在'));
  assert.ok(r.stdout.includes('Codex 桌面应用已存在'));
  assert.ok(r.stdout.includes('Claude 桌面应用已存在'));
  assert.ok(r.stdout.includes('全部已安装'));
  assert.equal(hasLog(ctx, 'curl-urls.log'), false, 'check 不应下载');
  assert.equal(hasLog(ctx, 'hdiutil.log'), false);
  assert.equal(fs.existsSync(ctx.cacheDir), false, 'check 不应创建缓存目录');
  assert.equal(fs.existsSync(ctx.lockDir), false, 'check 不应加锁');
  assert.equal(fs.existsSync(path.join(ctx.home, '.zprofile')), false, 'check 不应写 shell 配置');
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'ai-tools-last-failure.log')), false);
  assert.deepEqual(workDirs(ctx), [], 'check 不应留下临时目录');
});

test('--check：全部缺失时退出 10，只报告不下载、不创建应用目录', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const r = run(ctx, ['--check']);
  assert.equal(r.status, 10, r.output);
  for (const label of ['DSH CLI', 'Codex CLI', 'Claude Code CLI', 'DSH 桌面应用', 'Codex 桌面应用', 'Claude 桌面应用']) {
    const expected = label.includes('桌面应用') ? `${label}未安装` : `${label} 未安装`;
    assert.ok(r.stdout.includes(expected), `应报告 ${expected}`);
  }
  assert.ok(r.stdout.includes('有工具或桌面应用未安装'));
  assert.equal(hasLog(ctx, 'curl-urls.log'), false, 'check 不应联网');
  assert.equal(hasLog(ctx, 'hdiutil.log'), false);
  assert.equal(fs.existsSync(ctx.appsDir), false, 'check 不应创建 ~/Applications');
  assert.deepEqual(fs.readdirSync(ctx.binDir), [], 'check 不应安装任何 CLI');
  assert.equal(fs.existsSync(ctx.cacheDir), false);
  assert.equal(fs.existsSync(ctx.lockDir), false);
  assert.equal(fs.existsSync(path.join(ctx.home, '.zprofile')), false);
  assert.deepEqual(workDirs(ctx), []);
});

test('--check：claude 占位脚本的 Error 输出不会被当成已安装', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  writeExecutable(path.join(ctx.binDir, 'claude'), '#!/bin/bash\necho "Error: claude native binary not installed." >&2\nexit 1\n');
  const r = run(ctx, ['--check']);
  assert.equal(r.status, 10, r.output);
  assert.ok(r.stdout.includes('Claude Code CLI 未安装'), r.output);
  assert.equal(r.stdout.includes('Claude Code CLI 已安装'), false, r.output);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false, 'check 不应联网');

  // 有些占位脚本可能 exit 0 但只打印错误；也不能被当成已安装。
  writeExecutable(path.join(ctx.binDir, 'claude'), '#!/bin/bash\necho "Error: claude native binary not installed." >&2\nexit 0\n');
  const r2 = run(ctx, ['--check']);
  assert.equal(r2.status, 10, r2.output);
  assert.ok(r2.stdout.includes('Claude Code CLI 未安装'), r2.output);
  assert.equal(r2.stdout.includes('Claude Code CLI 已安装'), false, r2.output);
});

test('--check：x64 机器不支持 DSH 桌面（退出 10 并提示不支持），其它工具正常识别', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const r = run(ctx, ['--check'], { AI_TOOLS_ARCH: 'x86_64' });
  assert.equal(r.status, 10, r.output);
  assert.ok(r.stdout.includes('DSH 桌面应用需 arm64，本机为 x86_64（不支持）'), r.stdout);
  assert.equal(r.stdout.includes('DSH 桌面应用未安装'), false, 'x64 上 DSH 应报不支持而不是未安装');
  assert.ok(r.stdout.includes('Codex 桌面应用已存在'));
  assert.ok(r.stdout.includes('Claude 桌面应用已存在'));
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
});

test('--check：~/.claude/local/claude 不会被误判成 dsh', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  writeExecutable(path.join(ctx.home, '.claude', 'local', 'claude'), '#!/bin/bash\necho "2.1.347 (Claude Code)"\n');
  const r = run(ctx, ['--check']);
  assert.equal(r.status, 10, r.output);
  assert.ok(r.stdout.includes('DSH CLI 未安装'), 'dsh 缺失，不能被旧版 claude 路径顶替');
  assert.ok(r.stdout.includes('Claude Code CLI 已安装：2.1.347 (Claude Code)'), 'claude 旧路径应被识别');
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
});

// ---------- --apply：CLI ----------

test('--apply：全部已装时只检查、不调用任何安装/下载命令', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedAll(ctx);
  const r = run(ctx, ['--apply']);
  assert.equal(r.status, 0, r.output);
  for (const name of ['curl-urls.log', 'hdiutil.log', 'codesign.log', 'ditto.log', 'tar.log', 'npm.log', 'shasum.log']) {
    assert.equal(hasLog(ctx, name), false, `全部已装时不应调用 ${name}`);
  }
  assert.equal(fs.existsSync(ctx.lockDir), false, '锁应释放');
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'ai-tools-last-failure.log')), false);
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), true);
  assert.equal(placeholderPlist(ctx, 'ChatGPT.app'), true);
  assert.equal(placeholderPlist(ctx, 'Claude.app'), true);
  assert.ok(r.stdout.includes('检查/安装完成'));
  assert.deepEqual(workDirs(ctx), []);
});

test('--apply --cli-only：只补缺失的 Codex CLI，环境变量正确、token/密码不外泄、rent-agent.env 不被碰', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'DeepSeek Harness.app');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const dshBefore = fs.readFileSync(path.join(ctx.binDir, 'dsh'), 'utf8');
  const claudeBefore = fs.readFileSync(path.join(ctx.binDir, 'claude'), 'utf8');

  const r = run(ctx, ['--apply', '--cli-only']);
  assert.equal(r.status, 0, r.output);
  assert.ok(r.stdout.includes('Codex CLI 已安装：codex-cli 0.177.4'), r.stdout);
  assert.ok(fs.existsSync(path.join(ctx.binDir, 'codex')));

  const log = readLog(ctx, 'codex-install.log');
  assert.ok(log.includes('NON_INTERACTIVE=1'), log);
  assert.ok(log.includes('RELEASE=latest'), log);
  assert.ok(log.includes(`INSTALL_DIR=${toMsys(ctx.binDir)}`), log);
  assert.equal(readLog(ctx, 'curl-urls.log').trim(), 'https://chatgpt.com/codex/install.sh');
  for (const name of ['hdiutil.log', 'codesign.log', 'ditto.log', 'tar.log', 'npm.log', 'shasum.log']) {
    assert.equal(hasLog(ctx, name), false, `cli-only 不应调用 ${name}`);
  }
  assert.equal(hasLog(ctx, 'leak.log'), false, '设备 token / 自动登录密码不应传给安装器');
  for (const secret of ['PROCESS_TOKEN_SENTINEL_9c1b', 'PROCESS_PASSWORD_SENTINEL_7f3a', 'ENV_FILE_TOKEN_SENTINEL']) {
    assert.equal(r.output.includes(secret), false, `输出泄漏了 ${secret}`);
    assert.equal(log.includes(secret), false, `安装器日志泄漏了 ${secret}`);
  }
  assert.equal(fs.readFileSync(path.join(ctx.stateDir, 'rent-agent.env'), 'utf8'), RENT_ENV_SENTINEL, 'rent-agent.env 不应被改写');
  assert.equal(fs.readFileSync(path.join(ctx.binDir, 'dsh'), 'utf8'), dshBefore, '已装 dsh 不应被覆盖');
  assert.equal(fs.readFileSync(path.join(ctx.binDir, 'claude'), 'utf8'), claudeBefore, '已装 claude 不应被覆盖');
  assert.equal(fs.existsSync(ctx.lockDir), false);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'ai-tools-last-failure.log')), false);
  assert.equal(fs.existsSync(path.join(ctx.home, '.zprofile')), false, 'AI_TOOLS_SKIP_PROFILE=1 不应写 shell 配置');
});

test('--apply --cli-only：DSH CLI 用私有 Node（下载 + SHA-256 + 解压 + npm --prefix），npm 的 node 指向私有 Node', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'DeepSeek Harness.app');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');

  const r = run(ctx, ['--apply', '--cli-only']);
  assert.equal(r.status, 0, r.output);
  const nodeDir = path.join(ctx.prefix, 'share', 'rent-agent-ai-tools', 'node');
  assert.ok(fs.existsSync(path.join(nodeDir, 'bin', 'node')), '应解压出私有 node');
  assert.ok(fs.existsSync(path.join(nodeDir, 'bin', 'npm')), '应解压出私有 npm');
  assert.ok(fs.existsSync(path.join(ctx.binDir, 'dsh')), '应安装 ~/.local/bin/dsh');
  assert.ok(r.stdout.includes('DSH CLI 已安装：dsh 0.3.0-rc.2'), r.stdout);

  const urls = readLog(ctx, 'curl-urls.log');
  assert.ok(urls.includes('https://nodejs.org/dist/v24.24.0/SHASUMS256.txt'), urls);
  assert.ok(urls.includes('https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz'), urls);
  assert.ok(readLog(ctx, 'shasum.log').includes('-a 256'), '应校验 Node 压缩包 SHA-256');
  assert.ok(readLog(ctx, 'tar.log').includes('--strip-components 1'), '应解压到私有 Node 目录');

  const npmLog = readLog(ctx, 'npm.log');
  assert.ok(npmLog.includes(`npm install --global --prefix ${toMsys(ctx.prefix)} @deepseek-ai/dsh@0.3.0-rc.2 --no-audit --no-fund`), npmLog);
  assert.ok(npmLog.includes(`node=${toMsys(nodeDir)}/bin/node`), `npm 的 node 必须解析到私有 Node：${npmLog}`);

  assert.equal(fs.existsSync(path.join(ctx.cacheDir, 'node-v24.24.0-darwin-arm64.tar.gz')), false, '成功后默认应删除 Node 压缩包缓存');
  assert.equal(hasLog(ctx, 'hdiutil.log'), false, 'cli-only 不应装桌面应用');
  assert.equal(fs.existsSync(ctx.lockDir), false);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'ai-tools-last-failure.log')), false);
});

test('--apply --cli-only：Node SHA-256 不匹配时失败，且不调用 npm、不落盘 dsh', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  const r = run(ctx, ['--apply', '--cli-only'], { MOCK_SHA256_VALUE: 'badhash' });
  assert.equal(r.status, 1, r.output);
  assert.ok(r.output.includes('SHA-256 不匹配'), r.output);
  assert.equal(hasLog(ctx, 'npm.log'), false, '校验失败不应继续 npm install');
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'dsh')), false);
  assert.equal(fs.existsSync(path.join(ctx.prefix, 'share', 'rent-agent-ai-tools', 'node', 'bin', 'node')), false);
  assert.equal(fs.existsSync(path.join(ctx.cacheDir, 'node-v24.24.0-darwin-arm64.tar.gz')), false, '坏包应删除');
  assert.equal(fs.existsSync(ctx.lockDir), false, '失败后也要释放锁');
});

test('--apply --cli-only：Claude 安装器默认不带 target；显式 AI_TOOLS_CLAUDE_TARGET 时透传', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedApp(ctx, 'DeepSeek Harness.app');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');

  const first = run(ctx, ['--apply', '--cli-only'], { AI_TOOLS_CLAUDE_TARGET: 'latest' });
  assert.equal(first.status, 0, first.output);
  assert.ok(fs.existsSync(path.join(ctx.binDir, 'claude')));
  let args = readLog(ctx, 'claude-install.log').split('\n').filter((line) => line.startsWith('args='));
  assert.deepEqual(args, ['args=latest'], '显式 target 应透传给官方安装器');

  fs.rmSync(path.join(ctx.binDir, 'claude'));
  const second = run(ctx, ['--apply', '--cli-only']);
  assert.equal(second.status, 0, second.output);
  args = readLog(ctx, 'claude-install.log').split('\n').filter((line) => line.startsWith('args='));
  assert.deepEqual(args, ['args=latest', 'args='], '默认不应传 target（官方安装器默认 latest）');
  assert.equal(readLog(ctx, 'curl-urls.log').trim().split('\n').filter((line) => line === 'https://claude.ai/install.sh').length, 2);
});

test('--apply --cli-only：安装器退出 0 但找不到命令时记为失败并写诊断', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'DeepSeek Harness.app');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const r = run(ctx, ['--apply', '--cli-only'], { MOCK_CODEX_NO_BIN: '1' });
  assert.equal(r.status, 1, r.output);
  assert.ok(r.output.includes('Codex 安装器完成，但 codex 无法运行'), r.output);
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'codex')), false);
  const log = failureLog(ctx);
  assert.ok(log.includes('Codex CLI 失败（exit 0）'), log);
  assert.ok(readLog(ctx, 'codex-install.log').includes('NON_INTERACTIVE=1'), '环境变量应在安装器日志中可核对');
  assert.equal(fs.existsSync(ctx.lockDir), false);
});

// ---------- --apply：桌面应用 ----------

test('--apply --desktop-only（arm64）：按官方 URL 下载完整 DMG，校验 codesign + Team ID 后安装', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const r = run(ctx, ['--apply', '--desktop-only']);
  assert.equal(r.status, 0, r.output);

  const urls = readLog(ctx, 'curl-urls.log');
  for (const url of [DSH_DMG_URL, CODEX_ARM64_DMG_URL, 'https://downloads.claude.ai/releases/darwin/universal/RELEASES.json', CLAUDE_DMG_URL]) {
    assert.ok(urls.includes(url), `缺少下载：${url}\n${urls}`);
  }
  assert.equal(urls.includes('https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect'), false, 'RELEASES.json 解析成功时不应走 redirect 兜底');

  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), true);
  assert.equal(placeholderPlist(ctx, 'ChatGPT.app'), true);
  assert.equal(placeholderPlist(ctx, 'Claude.app'), true);
  assert.ok(r.stdout.includes('DSH 桌面 已安装'));
  assert.ok(r.stdout.includes('Codex 桌面（ChatGPT） 已安装'));
  assert.ok(r.stdout.includes('Claude 桌面 已安装'));

  const hdi = readLog(ctx, 'hdiutil.log');
  const attachLines = hdi.split('\n').filter((line) => line.startsWith('attach '));
  assert.equal(attachLines.length, 3, `应挂载 3 个 DMG：\n${hdi}`);
  for (const line of attachLines) {
    assert.ok(line.includes('-readonly'), `挂载必须只读：${line}`);
    assert.ok(line.includes('-nobrowse'), `挂载应 -nobrowse：${line}`);
    assert.ok(line.includes('-noautoopen'), `挂载应 -noautoopen：${line}`);
    assert.ok(line.includes('-mountpoint'), `挂载应指定临时挂载点：${line}`);
  }

  const sign = readLog(ctx, 'codesign.log');
  const verifyLines = sign.split('\n').filter((line) => line.includes('--verify'));
  assert.equal(verifyLines.length, 6, `挂载后 + 复制后各校验一次，共 6 次：\n${sign}`);
  for (const line of verifyLines) {
    assert.ok(line.includes('--deep') && line.includes('--strict'), `codesign 必须 --deep --strict：${line}`);
  }
  const displayLines = sign.split('\n').filter((line) => line.startsWith('-dv '));
  assert.equal(displayLines.length, 6, `安装前、复制后各核对一次 TeamIdentifier，应 6 次：\n${sign}`);
  for (const appName of ['DeepSeek Harness.app', 'ChatGPT.app', 'Claude.app']) {
    const matches = displayLines.filter((line) => line.includes(appName));
    assert.equal(matches.length, 2, `应对 ${appName} 安装前、复制后各核对一次 TeamIdentifier：\n${sign}`);
  }

  assert.equal(fs.readdirSync(ctx.cacheDir).filter((name) => name.endsWith('.dmg')).length, 0, '成功后默认应清掉 DMG 缓存');
  assert.equal(fs.existsSync(ctx.lockDir), false);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'ai-tools-last-failure.log')), false);
  assert.deepEqual(workDirs(ctx), [], '挂载与临时目录应清理干净');
});

test('--apply --desktop-only（x64）：跳过 DSH 桌面、Codex 用 x64 包、Claude 用 universal，退出 0', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const r = run(ctx, ['--apply', '--desktop-only'], { AI_TOOLS_ARCH: 'x86_64' });
  assert.equal(r.status, 0, r.output);
  assert.ok(r.stdout.includes('DSH 跳过：官方桌面包只提供 arm64，本机为 x86_64（不会安装）'), r.stdout);

  const urls = readLog(ctx, 'curl-urls.log');
  assert.equal(urls.includes(DSH_DMG_URL), false, 'x64 不应下载 DSH 桌面');
  assert.ok(urls.includes(CODEX_X64_DMG_URL), 'x64 应下载 Codex-latest-x64.dmg');
  assert.ok(urls.includes(CLAUDE_DMG_URL), 'Claude 桌面是 universal 包');
  assert.equal(urls.includes(CODEX_ARM64_DMG_URL), false);

  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), false, 'x64 不应安装 DSH 桌面');
  assert.equal(placeholderPlist(ctx, 'ChatGPT.app'), true);
  assert.equal(placeholderPlist(ctx, 'Claude.app'), true);
  const attachLines = readLog(ctx, 'hdiutil.log').split('\n').filter((line) => line.startsWith('attach '));
  assert.equal(attachLines.length, 2, 'x64 只挂载 Codex 和 Claude 两个 DMG');
  assert.equal(fs.existsSync(ctx.lockDir), false);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'ai-tools-last-failure.log')), false);
});

test('--apply --desktop-only：codesign 校验失败不安装、写诊断、清理挂载与缓存', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const r = run(ctx, ['--apply', '--desktop-only'], { MOCK_CODESIGN_FAIL: '1' });
  assert.equal(r.status, 1, r.output);
  assert.ok(r.output.includes('应用代码签名/Team ID 校验失败，未安装'), r.output);
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), false);
  assert.deepEqual(fs.readdirSync(ctx.appsDir).filter((name) => name.includes('.installing.')), [], '不应残留暂存目录');
  const log = failureLog(ctx);
  assert.ok(log.includes('mock codesign: a sealed resource is missing or invalid'), log);
  assert.ok(readLog(ctx, 'hdiutil.log').includes('detach '), '失败后应卸载 DMG');
  assert.equal(fs.readdirSync(ctx.cacheDir).filter((name) => name.endsWith('.dmg')).length, 0, '校验失败的 DMG 不应留在缓存');
  assert.equal(fs.existsSync(ctx.lockDir), false, '失败后释放锁');
  assert.deepEqual(workDirs(ctx), []);
});

test('--apply --desktop-only：复制后的二次校验失败不安装、不留暂存目录', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const r = run(ctx, ['--apply', '--desktop-only'], { MOCK_CODESIGN_FAIL_STAGED: '1' });
  assert.equal(r.status, 1, r.output);
  assert.ok(r.output.includes('复制后的应用签名/Team ID 校验失败，未安装'), r.output);
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), false);
  assert.deepEqual(fs.readdirSync(ctx.appsDir).filter((name) => name.includes('.installing.')), [], '不应残留暂存目录');
  const log = failureLog(ctx);
  assert.ok(log.includes('mock codesign: staged copy invalid'), log);
  assert.deepEqual(workDirs(ctx), []);
});

test('--apply --desktop-only：Team ID 不匹配不安装（Claude 示例）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'DeepSeek Harness.app');
  seedApp(ctx, 'ChatGPT.app');
  const r = run(ctx, ['--apply', '--desktop-only'], { MOCK_CODESIGN_TEAM: 'EVILTEAM' });
  assert.equal(r.status, 1, r.output);
  assert.ok(r.output.includes('应用代码签名/Team ID 校验失败，未安装'), r.output);
  assert.equal(placeholderPlist(ctx, 'Claude.app'), false);
  const log = failureLog(ctx);
  assert.ok(log.includes('TeamIdentifier 不匹配：期望 Q6L2SF6YDW，实际 EVILTEAM'), log);
  assert.deepEqual(workDirs(ctx), []);
});

test('--apply --desktop-only：DMG 里找不到应用时不安装并写诊断', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const r = run(ctx, ['--apply', '--desktop-only'], { MOCK_HDIUTIL_EMPTY: '1' });
  assert.equal(r.status, 1, r.output);
  assert.ok(r.output.includes('DMG 中找不到应用'), r.output);
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), false);
  assert.ok(failureLog(ctx).includes('DSH 桌面 失败'), failureLog(ctx));
  assert.ok(readLog(ctx, 'hdiutil.log').includes('detach '), '找不到应用后应卸载 DMG');
  assert.deepEqual(workDirs(ctx), []);
});

test('--apply --desktop-only：非 HTTPS 的覆盖地址被拒绝，不调用 curl', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const r = run(ctx, ['--apply', '--desktop-only'], { AI_TOOLS_DSH_DESKTOP_URL: 'http://example.invalid/DSH.dmg' });
  assert.equal(r.status, 1, r.output);
  assert.ok(r.output.includes('拒绝非 HTTPS 下载地址'), r.output);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false, '拒绝的地址不应发起下载');
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), false);
  assert.deepEqual(workDirs(ctx), []);
});

test('--apply --desktop-only：挂载点卸不掉时保留挂载内容、绝不递归删除挂载点（清理安全）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'codex', 'codex-cli 0.177.4');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const r = run(ctx, ['--apply', '--desktop-only'], { MOCK_HDIUTIL_DETACH_FAIL: '1' });
  assert.equal(r.status, 0, r.output);
  assert.ok(r.output.includes('无法卸载 DMG'), r.output);
  const dirs = workDirs(ctx);
  assert.equal(dirs.length, 1, `卸载失败时应保留临时工作目录用于挂载点：${dirs}`);
  const work = path.join(ctx.tmp, dirs[0]);
  const mount = path.join(work, 'mount-DSH-arm64.dmg');
  assert.ok(fs.existsSync(path.join(mount, 'DeepSeek Harness.app', 'Contents', 'Info.plist')), '挂载点里的应用内容必须保留');
  assert.equal(fs.existsSync(path.join(work, 'download.log')), false, '挂载点以外的临时文件可以清理');
  assert.equal(fs.existsSync(path.join(work, 'DSH-arm64.dmg-hdiutil.log')), false, '挂载点以外的临时文件可以清理');
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), true, '应用本身应已安装到用户目录');
  assert.equal(fs.existsSync(ctx.lockDir), false, '锁应释放');
});

// ---------- 失败日志脱敏 ----------

test('失败日志脱敏：Bearer / API key / password / token / 代理账号 / AKIA / xoxb / ghp / sk- 不落盘', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedCli(ctx, 'dsh', 'dsh 0.3.0-rc.2');
  seedCli(ctx, 'claude', '2.1.347 (Claude Code)');
  seedApp(ctx, 'DeepSeek Harness.app');
  seedApp(ctx, 'ChatGPT.app');
  seedApp(ctx, 'Claude.app');
  const r = run(ctx, ['--apply', '--cli-only'], { MOCK_CODEX_INSTALL_FAIL: '1' });
  assert.equal(r.status, 1, r.output);
  const log = failureLog(ctx);
  assert.ok(log.includes('Codex CLI 失败（exit 1）'), log);
  const secrets = [
    'AbCdEfGhIjKlMnOp1234',
    'hunter2hunter2',
    'TOKENSECRETabc123',
    'PROXYSECRET',
    'GHPSECRET1234567890',
    'AKIAIOSFODNN7EXAMPLE',
    'SLACKSECRET123456',
    'PROCESS_TOKEN_SENTINEL_9c1b',
    'PROCESS_PASSWORD_SENTINEL_7f3a',
    'ENV_FILE_TOKEN_SENTINEL',
  ];
  for (const secret of secrets) {
    assert.equal(log.includes(secret), false, `失败日志泄漏了 ${secret}：\n${log}`);
    assert.equal(r.output.includes(secret), false, `脚本输出泄漏了 ${secret}`);
  }
  assert.ok(log.includes('normal diagnostic line: network timeout'), '应保留普通诊断行');
  assert.ok(log.includes('https://[REDACTED]@proxy.example:8080'), `代理账号应脱敏：\n${log}`);
  assert.ok(log.includes('leaked key: [REDACTED]'), `独立 sk- key 应脱敏：\n${log}`);
  assert.ok(log.includes('aws [REDACTED]'), `AKIA 应脱敏：\n${log}`);
  assert.ok(log.includes('slack [REDACTED]'), `xoxb 应脱敏：\n${log}`);
  assert.ok(log.includes('[REDACTED]'), '应出现脱敏标记');
  assert.equal(/Authorization:\s*Bearer|OPENAI_API_KEY|password=|token=/i.test(log), false, `凭据行应整行丢弃：\n${log}`);
  assert.equal(hasLog(ctx, 'leak.log'), false, 'token/密码不应被传给安装器');
  assert.equal(fs.existsSync(ctx.lockDir), false, '失败后释放锁');
});

// ---------- 锁 ----------

test('锁：已有安装任务在运行时跳过，且不删除别人的锁', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedAll(ctx);
  writeLock(ctx, 4242);
  const env = lockEnv(ctx, 'bash /Users/rent/.rent-agent/install-ai-tools.sh --apply --quiet', true);
  const r = run(ctx, ['--apply', '--cli-only'], env);
  assert.equal(r.status, 0, r.output);
  assert.ok(r.output.includes('已有安装任务在运行（PID 4242），跳过'), r.output);
  assert.equal(fs.existsSync(path.join(ctx.lockDir, 'pid')), true, '不应删除正在运行任务的锁');
  assert.equal(fs.readFileSync(path.join(ctx.lockDir, 'pid'), 'utf8').trim(), '4242');
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'ai-tools-last-failure.log')), false);
});

test('锁：PID 已死或已被无关进程复用时回收陈旧锁', { skip: skipNoBash }, (t) => {
  // 已死 PID
  const deadCtx = createSandbox(t);
  seedAll(deadCtx);
  writeLock(deadCtx, 999999);
  const dead = run(deadCtx, ['--apply', '--cli-only']);
  assert.equal(dead.status, 0, dead.output);
  assert.equal(dead.output.includes('已有安装任务在运行'), false, '死 PID 的锁应被回收');
  assert.equal(fs.existsSync(deadCtx.lockDir), false, '完成后锁应删除');
  assert.equal(hasLog(deadCtx, 'curl-urls.log'), false);

  // PID 被无关进程复用（ps 显示 sleep 30）
  const reuseCtx = createSandbox(t);
  seedAll(reuseCtx);
  writeLock(reuseCtx, 4242);
  const env = lockEnv(reuseCtx, 'sleep 30', true);
  const reuse = run(reuseCtx, ['--apply', '--cli-only'], env);
  assert.equal(reuse.status, 0, reuse.output);
  assert.equal(reuse.output.includes('已有安装任务在运行'), false, 'PID 被复用时按陈旧锁处理');
  assert.equal(fs.existsSync(reuseCtx.lockDir), false);
  assert.equal(hasLog(reuseCtx, 'curl-urls.log'), false);
});

test('锁：PID 存活但读不到命令行时保守跳过', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedAll(ctx);
  writeLock(ctx, 4242);
  const env = lockEnv(ctx, '', true);
  const r = run(ctx, ['--apply', '--cli-only'], env);
  assert.equal(r.status, 0, r.output);
  assert.ok(r.output.includes('已有安装任务在运行（PID 4242），跳过'), r.output);
  assert.equal(fs.existsSync(path.join(ctx.lockDir, 'pid')), true, '保守跳过时不能删锁');
  assert.equal(fs.readFileSync(path.join(ctx.lockDir, 'pid'), 'utf8').trim(), '4242');
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
});

// ---------- PATH / 平台 / root ----------

test('--apply --cli-only 会写 shell PATH（幂等）；--desktop-only 不写', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedAll(ctx);
  writeText(path.join(ctx.home, '.zshrc'), '# existing zshrc\n');
  const first = run(ctx, ['--apply', '--cli-only'], { AI_TOOLS_SKIP_PROFILE: '' });
  assert.equal(first.status, 0, first.output);
  const zshrc = fs.readFileSync(path.join(ctx.home, '.zshrc'), 'utf8');
  const zprofile = fs.readFileSync(path.join(ctx.home, '.zprofile'), 'utf8');
  const expectedLine = `export PATH="${toMsys(ctx.binDir)}:${toMsys(path.join(ctx.prefix, 'share', 'rent-agent-ai-tools', 'node'))}/bin:$PATH"`;
  for (const [name, text] of [['.zshrc', zshrc], ['.zprofile', zprofile]]) {
    assert.ok(text.includes('# >>> rent-agent AI tools >>>'), `${name} 缺少 PATH 标记`);
    assert.ok(text.includes(expectedLine), `${name} 缺少 PATH 行：${text}`);
    assert.equal(text.split('# >>> rent-agent AI tools >>>').length - 1, 1, `${name} 标记应只出现一次`);
  }
  assert.ok(zshrc.startsWith('# existing zshrc\n'), '不应破坏已有 shell 配置');

  const second = run(ctx, ['--apply', '--cli-only'], { AI_TOOLS_SKIP_PROFILE: '' });
  assert.equal(second.status, 0, second.output);
  assert.equal(fs.readFileSync(path.join(ctx.home, '.zshrc'), 'utf8').split('# >>> rent-agent AI tools >>>').length - 1, 1, '重复运行不应重复追加');

  const desktopCtx = createSandbox(t);
  seedAll(desktopCtx);
  writeText(path.join(desktopCtx.home, '.zshrc'), '# keep zshrc\n');
  const desktop = run(desktopCtx, ['--apply', '--desktop-only'], { AI_TOOLS_SKIP_PROFILE: '' });
  assert.equal(desktop.status, 0, desktop.output);
  assert.equal(fs.readFileSync(path.join(desktopCtx.home, '.zshrc'), 'utf8'), '# keep zshrc\n', '--desktop-only 不应改 shell 配置');
  assert.equal(fs.existsSync(path.join(desktopCtx.home, '.zprofile')), false, '--desktop-only 不应创建 .zprofile');
});

test('--apply 在非 macOS 上退出 3；root 运行被拒绝（AI_TOOLS_ALLOW_ROOT=0）', { skip: skipNoBash }, (t) => {
  const linuxCtx = createSandbox(t);
  const linux = run(linuxCtx, ['--apply', '--cli-only'], { AI_TOOLS_PLATFORM: 'Linux' });
  assert.equal(linux.status, 3, linux.output);
  assert.ok(linux.stderr.includes('只支持 macOS'), linux.stderr);
  assert.equal(hasLog(linuxCtx, 'curl-urls.log'), false);

  const rootCtx = createSandbox(t);
  const root = run(rootCtx, ['--apply', '--cli-only'], { ...rootEnv(rootCtx), AI_TOOLS_ALLOW_ROOT: '0' });
  assert.equal(root.status, 3, root.output);
  assert.ok(root.stderr.includes('请不要用 sudo'), root.stderr);
  assert.equal(hasLog(rootCtx, 'curl-urls.log'), false);
  assert.equal(fs.existsSync(rootCtx.lockDir), false);
});

// ---------- 离线自包含包 ----------

function seedOfflineBundle(ctx, opts) {
  const arch = (opts && opts.arch) || 'arm64';
  const payload = path.join(ctx.dir, 'payload');
  const nodeArch = arch === 'arm64' ? 'arm64' : 'x64';
  writeText(path.join(payload, 'manifest.env'), [
    'FORMAT=1',
    `ARCH=${arch}`,
    'NODE_VERSION=24.24.0',
    'DSH_VERSION=0.3.0-rc.2',
    'CODEX_CLI_VERSION=0.177.4',
    'CLAUDE_CLI_VERSION=2.1.347',
    `HAS_DSH_DESKTOP=${arch === 'arm64' ? '1' : '0'}`,
    'NPM_REGISTRY=https://registry.npmjs.org',
    'BUNDLE_ID=test-offline-bundle',
    '',
  ].join('\n'));
  writeText(path.join(payload, 'SHA256SUMS'), 'mock-sha256  manifest.env\n');
  writeText(path.join(payload, 'node', `node-v24.24.0-darwin-${nodeArch}.tar.gz`), 'MOCK-NODE-TARBALL\n');
  writeText(path.join(payload, 'npm-cache.tar.gz'), 'MOCK-NPM-CACHE\n');
  if (arch === 'arm64') writeText(path.join(payload, 'desktop', 'DSH-arm64.dmg'), 'MOCK-DSH-DMG\n');
  // 安装器用 uname -m 的 x86_64；不是构建器的 x64 简称。
  const dmgArch = arch === 'x64' ? 'x86_64' : 'arm64';
  writeText(path.join(payload, 'desktop', `Codex-${dmgArch}.dmg`), 'MOCK-CODEX-DMG\n');
  writeText(path.join(payload, 'desktop', 'Claude-Desktop.dmg'), 'MOCK-CLAUDE-DMG\n');
  return payload;
}

test('离线模式：--check 校验包、不联网、不安装，缺工具返回 10', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedOfflineBundle(ctx);
  const r = run(ctx, ['--check', '--offline']);
  assert.equal(r.status, 10, r.output);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false, '离线 check 不应调用 curl');
  assert.equal(hasLog(ctx, 'npm.log'), false, '离线 check 不应调用 npm');
  assert.equal(hasLog(ctx, 'hdiutil.log'), false);
  const shasumLog = readLog(ctx, 'shasum.log');
  assert.ok(shasumLog.includes('-c'), '应校验 payload/SHA256SUMS');
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'dsh')), false);
  assert.equal(fs.existsSync(ctx.appsDir), false, 'check 不应创建 ~/Applications');
});

test('离线模式：--apply 从 payload 安装 CLI 与桌面应用，全程不联网', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedOfflineBundle(ctx);
  const r = run(ctx, ['--apply', '--offline']);
  assert.equal(r.status, 0, r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false, '离线 apply 不应调用 curl');
  assert.equal(hasLog(ctx, 'curl-args.log'), false);
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'dsh')), true);
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'codex')), true);
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'claude')), true);
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), true);
  assert.equal(placeholderPlist(ctx, 'ChatGPT.app'), true);
  assert.equal(placeholderPlist(ctx, 'Claude.app'), true);

  const npmLog = readLog(ctx, 'npm.log');
  assert.ok(npmLog.includes('--offline'), '离线安装必须给 npm 传 --offline:\n' + npmLog);
  assert.ok(npmLog.includes('--cache'), '离线安装必须使用随包 npm 缓存');
  assert.ok(npmLog.includes('--registry https://registry.npmjs.org'), '离线安装必须固定 registry，否则与构建缓存 key 对不上');
  assert.ok(npmLog.includes('--ignore-scripts'), '离线安装必须禁用 npm 生命周期脚本，避免脚本再联网/需要 Xcode');
  assert.ok(npmLog.includes('--include=optional'), '离线安装必须显式包含平台可选包');
  assert.ok(npmLog.includes('--userconfig'), '离线安装必须隔离用户 .npmrc');
  assert.ok(npmLog.includes('--no-audit'));
  assert.ok(npmLog.includes('@deepseek-ai/dsh@0.3.0-rc.2'));
  assert.ok(npmLog.includes('@openai/codex@0.177.4'));
  assert.ok(npmLog.includes('@anthropic-ai/claude-code@2.1.347'));
  assert.ok(hasLog(ctx, 'install-cjs.log'), '离线安装必须显式执行 Claude 包内 install.cjs，否则只留下报错的占位 claude');
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'npm-cache', '_cacache')), true, '应解压 npm 离线缓存');
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'npm-cache', '.bundle-id')), true, '缓存应带 bundle 标记');
  assert.equal(fs.existsSync(ctx.lockDir), false, '完成后锁应释放');
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'ai-tools-last-failure.log')), false);
});

test('离线模式：--apply --desktop-only 没有 DSH 桌面也能装 Codex / Claude；不调用 npm/curl', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedOfflineBundle(ctx);
  const r = run(ctx, ['--apply', '--desktop-only', '--offline']);
  assert.equal(r.status, 0, r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(hasLog(ctx, 'npm.log'), false, '--desktop-only 不应安装 CLI');
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), true);
  assert.equal(placeholderPlist(ctx, 'ChatGPT.app'), true);
  assert.equal(placeholderPlist(ctx, 'Claude.app'), true);
});

test('离线模式：x64 用 Codex-x86_64.dmg，跳过 DSH 桌面，仍可完成安装', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedOfflineBundle(ctx, { arch: 'x64' });
  const r = run(ctx, ['--apply', '--offline'], { AI_TOOLS_ARCH: 'x86_64' });
  assert.equal(r.status, 0, r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'dsh')), true, 'x64 仍应安装 DSH CLI');
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), false, 'x64 不应安装 DSH 桌面');
  assert.equal(placeholderPlist(ctx, 'ChatGPT.app'), true);
  assert.equal(placeholderPlist(ctx, 'Claude.app'), true);
});

test('离线模式：HAS_DSH_DESKTOP=0 时 arm64 跳过 DSH 桌面，其余照装', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const payload = seedOfflineBundle(ctx);
  fs.rmSync(path.join(payload, 'desktop', 'DSH-arm64.dmg'));
  const manifestPath = path.join(payload, 'manifest.env');
  fs.writeFileSync(manifestPath, fs.readFileSync(manifestPath, 'utf8').replace('HAS_DSH_DESKTOP=1', 'HAS_DSH_DESKTOP=0'));
  const r = run(ctx, ['--apply', '--offline']);
  assert.equal(r.status, 0, r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(placeholderPlist(ctx, 'DeepSeek Harness.app'), false, 'manifest 标 0 时不应安装 DSH 桌面');
  assert.equal(placeholderPlist(ctx, 'ChatGPT.app'), true);
  assert.equal(placeholderPlist(ctx, 'Claude.app'), true);
});

test('离线模式：另一个安装任务在运行时退出 75，不误报成功', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedOfflineBundle(ctx);
  writeLock(ctx, 4242);
  const r = run(ctx, ['--apply', '--offline'], lockEnv(ctx, '/bin/bash install-ai-tools.sh --offline', true));
  assert.equal(r.status, 75, r.output + '\n' + r.stderr);
  assert.ok((r.stderr + r.stdout).includes('本次离线安装未执行'), r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(hasLog(ctx, 'npm.log'), false);
  assert.equal(fs.existsSync(ctx.lockDir), true, '不能删掉别人的锁');
});

test('离线模式：清单漏列必需文件（Node 包缺失）退出 3，不安装', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const payload = seedOfflineBundle(ctx);
  fs.rmSync(path.join(payload, 'node', 'node-v24.24.0-darwin-arm64.tar.gz'));
  const r = run(ctx, ['--apply', '--offline']);
  assert.equal(r.status, 3, r.output + '\n' + r.stderr);
  assert.ok((r.stderr + r.stdout).includes('缺少必需文件'), r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(hasLog(ctx, 'npm.log'), false);
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'dsh')), false);
});

test('离线模式：payload 校验失败时退出 3，不做任何安装/下载', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedOfflineBundle(ctx);
  const r = run(ctx, ['--apply', '--offline'], { MOCK_SHASUM_CHECK_FAIL: '1' });
  assert.equal(r.status, 3, r.output + '\n' + r.stderr);
  assert.ok((r.stderr + r.stdout).includes('SHA-256 校验失败'), r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(hasLog(ctx, 'npm.log'), false);
  assert.equal(hasLog(ctx, 'hdiutil.log'), false);
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'dsh')), false);
});

test('离线模式：payload 架构不匹配时退出 3，不联网', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  seedOfflineBundle(ctx, { arch: 'x64' });
  const r = run(ctx, ['--apply', '--offline']);
  assert.equal(r.status, 3, r.output + '\n' + r.stderr);
  assert.ok((r.stderr + r.stdout).includes('架构不匹配'), r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(hasLog(ctx, 'npm.log'), false);
});

test('离线模式：没有 payload 时退出 3，不联网', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const r = run(ctx, ['--apply', '--offline']);
  assert.equal(r.status, 3, r.output + '\n' + r.stderr);
  assert.ok((r.stderr + r.stdout).includes('找不到 payload'), r.output + '\n' + r.stderr);
  assert.equal(hasLog(ctx, 'curl-urls.log'), false);
  assert.equal(fs.existsSync(path.join(ctx.binDir, 'dsh')), false);
});

test('离线构建器文件带 UTF-8 BOM（Windows PowerShell 5.1 读取中文必需）', () => {
  for (const file of [path.join(__dirname, 'build-ai-tools-offline.ps1'), HOSTED_BUILDER]) {
    const bytes = fs.readFileSync(file);
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${path.basename(file)} 缺少 UTF-8 BOM`);
  }
});

test('离线构建器 PrepOnly：WorkRoot 与空 npmrc 的创建顺序正确', { skip: process.platform === 'win32' ? false : '只在 Windows 上验证构建器' }, () => {
  const builder = path.join(__dirname, 'build-ai-tools-offline.ps1');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', builder, '-PrepOnly'], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(r.status, 0, (r.stdout || '') + '\n' + (r.stderr || ''));
  assert.ok((r.stdout || '').includes('PREP_OK'), r.stdout || '');
});

test('离线构建器 DryRun：Windows 下能启动并报告构建计划', { skip: process.platform === 'win32' ? false : '只在 Windows 上验证构建器' }, () => {
  const builder = path.join(__dirname, 'build-ai-tools-offline.ps1');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', builder, '-Arch', 'arm64', '-DryRun'], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(r.status, 0, (r.stdout || '') + '\n' + (r.stderr || ''));
  const out = (r.stdout || '').replace(/\r\n/g, '\n');
  assert.ok(out.includes('DryRun'), out);
  assert.ok(out.includes('arm64'), out);
  assert.ok(out.includes('npm'), out);
  assert.ok(out.includes('ai-tools-offline-'), out);
  assert.ok(out.includes('网络路径'), out);
});

test('离线双击入口：bash -n 通过，且包含离线调用与 LaunchAgent 一次性安装', { skip: skipNoBash }, () => {
  const command = path.join(__dirname, 'install-ai-tools-offline.command');
  const syntax = spawnSync(BASH, ['-n', command], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr || syntax.stdout);
  const text = fs.readFileSync(command, 'utf8');
  assert.ok(text.includes('--offline'));
  assert.ok(text.includes('--bundle'));
  assert.ok(text.includes('launchctl bootstrap'));
  const plist = fs.readFileSync(path.join(__dirname, 'com.cathe.rentagent.tools.plist'), 'utf8');
  assert.ok(plist.includes('REPLACE_ME'), 'plist 模板应保留 REPLACE_ME 占位符供入口替换');
});
