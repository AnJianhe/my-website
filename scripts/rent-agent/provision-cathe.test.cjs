const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const AGENT_DIR = __dirname;
const PROVISION = path.join(AGENT_DIR, 'provision-cathe.sh');
const REAL_RENT_AGENT = path.join(AGENT_DIR, 'rent-agent.sh');
const REAL_RESET = path.join(AGENT_DIR, 'reset-macos.sh');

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
const skipNoNode = (() => {
  if (!BASH) return skipNoBash;
  const probe = spawnSync('node', ['--version'], { encoding: 'utf8' });
  return probe.status === 0 ? false : '需要 node 作为测试 mock 的 JSON/SHA 解析器';
})();

const SN_RAW = 'C07X-1234 AB';
const SN_NORM = 'C07X1234AB';
const DEVICE_ID = 'sn-0123456789abcdef0123456789abcdef';
const TOKEN = 'deadbeef'.repeat(8);
const OLD_TOKEN = 'OLD_TOKEN_SHOULD_NOT_LEAK_1234567890';
const CODE = 'enr_' + 'ab'.repeat(32);
const BACKEND_ERROR = 'mock-backend-error-9f3a7c';
const ASSIST_ID = 'ASSIST_SECRET_4b8e';
const UUID = '11111111-2222-3333-4444-555555555555';
const WIN = process.platform === 'win32';

function toPosix(file) {
  return file.replace(/\\/g, '/');
}

// Git Bash 的 HOME/TMPDIR 与路径参数必须用 /c/... 形式，而不带盘符的 toPosix('C:/...') 会被
// `[[ "$HOME" != /* ]]` 判为非绝对路径。Node 等原生 Windows 工具则仍接收 C:/...，所以分开。
function toBash(file) {
  const p = toPosix(file);
  const m = /^([A-Za-z]):\/(.*)$/.exec(p);
  if (m) return '/' + m[1].toLowerCase() + '/' + m[2];
  return p;
}

function writeExec(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
}

const FAKE_JQ = String.raw`
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
let raw = false;
let filter = '.';
let file = '';
for (const a of args) {
  if (a === '-r') raw = true;
  else if (a === '-e') raw = true;
  else if (a.startsWith('-')) { /* ignore */ }
  else if (!file && (a.startsWith('.') || a.includes('//'))) filter = a;
  else file = a;
}
if (!file) { process.stderr.write('fake jq: missing file\n'); process.exit(2); }
let obj;
try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); }
catch (e) { process.stderr.write('fake jq: invalid json\n'); process.exit(5); }
const m = /^\.([A-Za-z0-9_.]+)(?:\s*\/\/\s*empty)?\s*$/.exec(filter);
if (!m) { process.stderr.write('fake jq: unsupported filter ' + filter + '\n'); process.exit(3); }
let val = obj;
for (const key of m[1].split('.')) {
  if (val === null || typeof val !== 'object' || !(key in val)) { val = undefined; break; }
  val = val[key];
}
if (val === null || val === undefined) { process.exit(0); }
if (raw) {
  if (typeof val === 'object') process.stdout.write(JSON.stringify(val) + '\n');
  else process.stdout.write(String(val) + '\n');
} else {
  process.stdout.write(JSON.stringify(val) + '\n');
}
`;

const FAKE_SHA = String.raw`
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const files = process.argv.slice(2).filter((a) => !a.startsWith('-'));
for (const f of files) {
  let h;
  if (path.basename(f) === 'rustdesk-1.5.5-aarch64.dmg') {
    h = process.env.MOCK_RUSTDESK_REPORTED_SHA || '9ba7e31579d205f8e45aa2701f476f0bd42800f816a98167adec51202c98eb0a';
  } else {
    try { h = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); }
    catch (e) { process.stderr.write('fake sha256: cannot read ' + f + '\n'); process.exit(1); }
  }
  process.stdout.write(h + '  ' + f + '\n');
}
`;

// 所有外部/系统命令都放在 BASH_ENV 的 shell function 里：Git Bash 会把 /usr/bin 排在 Windows PATH 前面，
// 同名可执行文件 mock 不可靠；函数则总在外部命令之前解析。测试只调用真实 bash + mock，不碰真机/网络。
const FAKE_BASH_ENV = fs.readFileSync(path.join(__dirname, 'provision-cathe.test-env.sh'), 'utf8');
const FAKE_HELPER_SRC = fs.readFileSync(path.join(__dirname, 'provision-cathe.test-helper.sh'), 'utf8');

function makeCtx(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cathe-oneclick-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const tmp = path.join(dir, 'tmp');
  const files = {
    bashEnv: path.join(dir, 'bash-env.sh'),
    jqTool: path.join(dir, 'fake-jq.cjs'),
    shaTool: path.join(dir, 'fake-sha.cjs'),
    ioreg: path.join(dir, 'ioreg.txt'),
    success: path.join(dir, 'enroll-success.json'),
    error: path.join(dir, 'enroll-error.json'),
    enrollCount: path.join(dir, 'enroll-count.txt'),
    callLog: path.join(dir, 'calls.log'),
    fakeHelper: path.join(dir, 'fake-helper.sh'),
    rentAgentSrc: path.join(dir, 'rent-agent-source.sh'),
    resetSrc: path.join(dir, 'reset-source.sh'),
  };
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(files.bashEnv, FAKE_BASH_ENV);
  fs.writeFileSync(files.jqTool, FAKE_JQ);
  fs.writeFileSync(files.shaTool, FAKE_SHA);
  fs.writeFileSync(files.fakeHelper, FAKE_HELPER_SRC);
  fs.writeFileSync(files.ioreg, [
    '  | {',
    `    "IOPlatformSerialNumber" = "${opts.serial || SN_RAW}"`,
    `    "IOPlatformUUID" = "${UUID}"`,
    '  }',
    '',
  ].join('\n'));
  fs.writeFileSync(files.success, JSON.stringify({
    ok: true,
    deviceId: DEVICE_ID,
    token: TOKEN,
    tokenUpdated: false,
    credentialDelivery: 'server-only',
  }));
  fs.writeFileSync(files.error, JSON.stringify({ ok: false, error: BACKEND_ERROR }));
  fs.copyFileSync(REAL_RENT_AGENT, files.rentAgentSrc);
  fs.copyFileSync(REAL_RESET, files.resetSrc);
  writeExec(path.join(home, 'Library/LaunchAgents/.keep'), '');
  const appDir = path.join(dir, 'Applications');
  const helperDest = path.join(dir, 'usr/local/libexec/cathe-rustdesk-password');
  const ipcPath = path.join(dir, 'tmp/RustDesk-service/ipc_service');
  const homeBash = toBash(home);

  const ctx = {
    dir, home, homeBash, tmp, files, appDir, helperDest, ipcPath,
    env(overrides = {}) {
      return {
        ...process.env,
        MSYS_NO_PATHCONV: '1',
        BASH_ENV: toBash(files.bashEnv),
        HOME: homeBash,
        TMPDIR: toBash(tmp),
        CATHE_ASSUME_YES: '1',
        CATHE_ENROLL_CODE: CODE,
        CATHE_ENROLL_MAX_ATTEMPTS: '3',
        CATHE_RETRY_DELAY: '0',
        CATHE_IPC_TIMEOUT: '5',
        CATHE_HELPER_TEST_ATTEMPTS: '2',
        CATHE_TEST_MODE: '1',
        CATHE_TEST_ALLOW_WINDOWS_FS: process.platform === 'win32' ? '1' : '0',
        CATHE_DEVICE_LABEL: '机房 A-01',
        CATHE_APPLICATIONS_DIR: toBash(appDir),
        CATHE_HELPER_DEST: toBash(helperDest),
        CATHE_IPC_PATH: toBash(ipcPath),
        CATHE_LAUNCH_AGENTS_DIR: toBash(path.join(home, 'Library/LaunchAgents')),
        CATHE_UU_APP: toBash(path.join(appDir, 'UURemote.app')),
        CATHE_UU_CLI: '',
        MOCK_JQ_TOOL: toPosix(files.jqTool),
        MOCK_SHA_TOOL: toPosix(files.shaTool),
        MOCK_IOREG_FILE: toBash(files.ioreg),
        MOCK_ENROLL_SUCCESS_FILE: toBash(files.success),
        MOCK_ENROLL_ERROR_FILE: toBash(files.error),
        MOCK_ENROLL_COUNT: toBash(files.enrollCount),
        MOCK_ENROLL_MODE: opts.enrollMode || 'success',
        MOCK_CALL_LOG: toBash(files.callLog),
        MOCK_RENT_AGENT_SRC: toBash(files.rentAgentSrc),
        MOCK_RESET_SRC: toBash(files.resetSrc),
        MOCK_FAKE_HELPER_SRC: toBash(files.fakeHelper),
        MOCK_RUSTDESK_REPORTED_SHA: '9ba7e31579d205f8e45aa2701f476f0bd42800f816a98167adec51202c98eb0a',
        MOCK_TCC_ROWS: '',
        ...overrides,
      };
    },
  };
  return ctx;
}

function run(ctx, args = [], overrides = {}) {
  const result = spawnSync(BASH, [PROVISION, ...args], {
    cwd: ctx.dir,
    env: ctx.env(overrides),
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (process.env.CATHE_TEST_DEBUG === '1') {
    console.error('--- DEBUG STDOUT ---\n' + result.stdout);
    console.error('--- DEBUG STDERR ---\n' + result.stderr);
    console.error('--- DEBUG CALLS ---\n' + readCalls(ctx));
    console.error('--- DEBUG ENV ---\n' + (fs.existsSync(envPath(ctx)) ? readEnv(ctx) : '<no env>'));
  }
  return result;
}

function readCalls(ctx) {
  try { return fs.readFileSync(ctx.files.callLog, 'utf8'); }
  catch (e) { return ''; }
}

function envPath(ctx) { return path.join(ctx.home, '.rent-agent/rent-agent.env'); }
function readEnv(ctx) { return fs.readFileSync(envPath(ctx), 'utf8'); }
function writeOldEnv(ctx) {
  fs.mkdirSync(path.join(ctx.home, '.rent-agent'), { recursive: true });
  fs.writeFileSync(envPath(ctx), [
    '# user comment kept',
    'RENT_DEVICE_ID=old-device',
    `RENT_DEVICE_TOKEN=${OLD_TOKEN}`,
    'RENT_API_BASE=https://old.invalid',
    'REMOTE_PROVIDER=uu',
    'UUYC_CLI=/custom/uuyc-cli',
    'RESET_WIPE_USER_DATA=0',
    'CUSTOM_KEEP=hello=world',
    '',
  ].join('\n'), { mode: 0o600 });
}

function enrollConfig(ctx) {
  const log = readCalls(ctx);
  const get = (key) => {
    const m = new RegExp('^' + key + ' (.*)$', 'm').exec(log);
    return m ? m[1] : null;
  };
  return {
    log,
    url: get('ENROLL_URL'),
    header: get('ENROLL_HEADER'),
    bodyFile: get('ENROLL_BODYFILE'),
    cfgMode: get('ENROLL_CFG_MODE'),
    dirMode: get('ENROLL_CFG_DIR_MODE'),
    bodyLine: get('ENROLL_BODY'),
    attempts: (log.match(/^ENROLL_ATTEMPT /gm) || []).length,
    argvLines: (log.match(/^CURL_ARGV.*$/gm) || []),
  };
}

function assertMode(actual, expected, label) {
  if (WIN && (expected === '600' || expected === '700')) {
    assert.ok(actual === expected || actual === '644' || actual === '666', `${label}: 实际 ${actual}（Git Bash/NTFS 仅能模拟权限位）`);
    return;
  }
  assert.equal(actual, expected, label);
}

function assertNodeMode(file, expected, label) {
  if (WIN) return; // Node 在 Windows 上不反映 chmod 600/700；Linux/macOS 严格断言。
  assert.equal(fs.statSync(file).mode & 0o777, expected, label);
}

function assertNoTokenLeak(result, extra = '') {
  assert.ok(!result.stdout.includes(TOKEN), 'stdout 不应出现 token');
  assert.ok(!result.stderr.includes(TOKEN), 'stderr 不应出现 token');
  assert.ok(!extra.includes(TOKEN), '日志/调用记录不应出现 token');
}

test('preflight: 非 macOS 明确拒绝，不发请求、不写 env', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t);
  const r = run(ctx, [], { MOCK_UNAME_S: 'Linux' });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /仅支持 macOS/);
  assert.equal(fs.existsSync(envPath(ctx)), false);
  assert.equal(readCalls(ctx), '');
});

test('完整成功流程（含 SN 读取/旧 env 保留/helper 安装/LaunchAgent/UU 与 TCC manual）', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t);
  writeOldEnv(ctx);
  // 让 TCC.db 可读并返回两条模拟授权，验证探测是只读的、不会调用 tccutil。
  const tccDir = path.join(ctx.home, 'Library/Application Support/com.apple.TCC');
  fs.mkdirSync(path.join(ctx.home, 'Library/Safari'), { recursive: true });
  fs.mkdirSync(tccDir, { recursive: true });
  fs.writeFileSync(path.join(tccDir, 'TCC.db'), 'fake sqlite file');
  const tccRows = 'kTCCServiceScreenCapture=com.rustdesk.rustdesk:2\nkTCCServiceAccessibility=com.rustdesk.rustdesk:2';
  const r = run(ctx, [], { MOCK_TCC_ROWS: tccRows });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  assert.equal(r.error, undefined);

  // SN 读取、规范化预览、请求体、报名 URL/header 均正确。
  assert.match(r.stdout, /C07X-1234 AB/);
  assert.match(r.stdout, /C07X1234AB/);
  const enroll = enrollConfig(ctx);
  assert.match(enroll.url, /^https:\/\/mycathe\.cn\/rent\/api\/enroll$/);
  assert.equal(enroll.url.includes('?'), false);
  assert.equal(enroll.header, CODE);
  assertMode(enroll.cfgMode, '600', 'enroll curl config');
  assertMode(enroll.dirMode, '700', 'enroll curl temp dir');
  assert.ok(enroll.bodyLine, '应记录到报名请求体');
  const body = JSON.parse(enroll.bodyLine);
  assert.equal(body.serial, SN_RAW, '发送原始 SN，由服务端规范化');
  assert.equal(body.model, 'Mac16,10');
  assert.equal(body.label, '机房 A-01');
  assert.equal(body.hardwareUuid, UUID);
  assert.equal(enroll.attempts, 1);

  // 报名配置和安全传出：argv 不含 code/token/body；token 不出现在输出/调用日志。
  for (const line of enroll.argvLines) {
    assert.ok(!line.includes(CODE), 'curl argv 泄漏了装机码');
    assert.ok(!line.includes(TOKEN), 'curl argv 泄漏了 token');
    assert.ok(!line.includes('serial'), 'curl argv 泄漏了请求体');
  }
  assertNoTokenLeak(r, readCalls(ctx));
  assert.ok(!out.includes(CODE), 'stdout/stderr 不应出现装机码');
  assert.ok(!out.includes(ASSIST_ID), '不应打印协助 ID');
  assert.ok(!out.includes(BACKEND_ERROR), '成功流程不应打印 error');

  // 旧 env 被备份且保留自定义项；新受管项正确；REMOTE_PROVIDER=uu 被移除。
  const envText = readEnv(ctx);
  assert.match(envText, new RegExp('^RENT_DEVICE_ID=' + DEVICE_ID + '$', 'm'));
  assert.match(envText, new RegExp('^RENT_DEVICE_TOKEN=' + TOKEN + '$', 'm'));
  assert.match(envText, /^RENT_API_BASE=https:\/\/mycathe\.cn$/m);
  // 生产默认是 /usr/local/libexec/cathe-rustdesk-password；本测试用沙箱前缀，避免写真实系统路径。
  assert.ok(envText.includes(`RUSTDESK_ADMIN_HELPER=${toBash(ctx.helperDest)}\n`), 'env 应写入本次实际安装的 helper 路径');
  assert.match(envText, /^UUYC_CLI=\/custom\/uuyc-cli$/m);
  assert.match(envText, /^RESET_WIPE_USER_DATA=0$/m);
  assert.match(envText, /^CUSTOM_KEEP=hello=world$/m);
  assert.match(envText, /^# user comment kept$/m);
  assert.ok(!/^RENT_DEVICE_ID=old-device$/m.test(envText));
  assert.ok(!/^RENT_DEVICE_TOKEN=OLD_TOKEN/m.test(envText));
  assert.ok(!/^REMOTE_PROVIDER=/m.test(envText), '不应保留/写入 REMOTE_PROVIDER=uu');
  assert.ok(!envText.includes('oldtoken_do_not_keep'), '不应复制旧 token');
  assertNodeMode(envPath(ctx), 0o600, 'rent-agent.env mode');
  const backups = fs.readdirSync(path.join(ctx.home, '.rent-agent')).filter((n) => n.startsWith('rent-agent.env.bak-'));
  assert.equal(backups.length, 1);
  assertNodeMode(path.join(ctx.home, '.rent-agent', backups[0]), 0o600, 'env backup mode');
  assert.ok(fs.readFileSync(path.join(ctx.home, '.rent-agent', backups[0]), 'utf8').includes(OLD_TOKEN));
  assert.match(out, /备份：/);

  // 脚本从固定 URL 获取、哈希校验并原子安装（0700）。
  assert.match(readCalls(ctx), /DOWNLOAD_URL https:\/\/mycathe\.cn\/rent\/agent\/rent-agent\.sh/);
  assert.match(readCalls(ctx), /DOWNLOAD_URL https:\/\/mycathe\.cn\/rent\/agent\/reset-macos\.sh/);
  for (const name of ['rent-agent.sh', 'reset-macos.sh']) {
    const p = path.join(ctx.home, '.rent-agent', name);
    assertNodeMode(p, 0o700, name + ' mode');
    const real = name === 'rent-agent.sh' ? REAL_RENT_AGENT : REAL_RESET;
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'), crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex'));
  }

  // RustDesk DMG 校验/挂载/复制/启动/IPC/卸载。
  const calls = readCalls(ctx);
  assert.match(calls, /DOWNLOAD_URL https:\/\/github\.com\/rustdesk\/rustdesk\/releases\/download\/1\.5\.5\/rustdesk-1\.5\.5-aarch64\.dmg/);
  assert.match(calls, /HDIUTIL attach .*rustdesk-1\.5\.5-aarch64\.dmg/);
  assert.match(calls, /HDIUTIL detach /);
  assert.match(calls, /OPEN -a /);
  assert.equal(fs.existsSync(ctx.ipcPath), true);
  assert.equal(fs.existsSync(path.join(ctx.appDir, 'RustDesk.app/Contents/MacOS/rustdesk')), true);
  assert.ok(!calls.includes('codesign'), '安装器不应声称/执行签名');

  // 根 helper：安装 root:wheel 4755；不得用随机密码自检，否则会覆盖 RustDesk 永久密码。
  assert.match(calls, /SUDO install -o root -g wheel -m 4755 .*rustdesk-password-helper/);
  assert.match(calls, /SUDO chown root:wheel /);
  assert.match(calls, /SUDO chmod 4755 /);
  assert.equal(fs.existsSync(ctx.helperDest), true);
  if (!WIN) assert.ok((fs.statSync(ctx.helperDest).mode & 0o111) !== 0);
  assert.match(out, /未运行会覆盖永久密码的自检/);
  assert.equal(out.includes('自检输出 Done!'), false);
  assert.ok(!out.includes('a1b2c3d4e5f6'), 'helper 随机密码不应出现在输出');
  assert.ok(!readCalls(ctx).includes('a1b2c3d4e5f6'), 'helper 随机密码不应进入调用记录');

  // LaunchAgent：固定 label/路径；bootstrap + kickstart + print；不重启机器。
  const plistPath = path.join(ctx.home, 'Library/LaunchAgents/com.cathe.rentagent.plist');
  const plist = fs.readFileSync(plistPath, 'utf8');
  assert.match(plist, /<string>com\.cathe\.rentagent<\/string>/);
  assert.ok(plist.includes(`<string>${ctx.homeBash}/.rent-agent/rent-agent.sh</string>`), 'LaunchAgent 应指向当前 HOME 的 rent-agent.sh');
  assert.ok(plist.includes('StartInterval'));
  assert.ok(plist.includes(`${ctx.homeBash}/.rent-agent/bin:`), 'LaunchAgent PATH 应包含随包 jq 目录');
  assert.ok(!plist.includes('REPLACE_ME'));
  assert.match(calls, new RegExp('LAUNCHCTL bootout gui/501 '));
  assert.match(calls, /LAUNCHCTL enable gui\/501\/com\.cathe\.rentagent/);
  assert.match(calls, /LAUNCHCTL bootstrap gui\/501 /);
  assert.match(calls, /LAUNCHCTL kickstart -k gui\/501\/com\.cathe\.rentagent/);
  assert.match(calls, /LAUNCHCTL print gui\/501\/com\.cathe\.rentagent/);
  assert.ok(!/LAUNCHCTL .*(reboot|shutdown)/.test(calls));
  assert.ok(!/shutdown|reboot|restart/i.test(calls), '不应执行机器重启');
  assert.equal(fs.existsSync(path.join(ctx.home, '.rent-agent/com.cathe.rentagent.plist')), true);

  // UU 缺失：manual_required，不伪造安装/登录。
  assert.match(out, /uu_remote\s+manual_required/);
  assert.match(out, /不会绕过验证码\/2FA/);
  assert.ok(!fs.existsSync(path.join(ctx.appDir, 'UURemote.app')));

  // TCC 只读探测：手动标记、显示可读线索与 TCC.db 查询结果，绝不调用 tccutil。
  assert.match(out, /tcc\s+manual_required/);
  assert.match(out, /readable_not_proof/);
  assert.match(out, /TCC\.db=queried/);
  assert.match(out, /kTCCServiceScreenCapture=com\.rustdesk\.rustdesk:2/);
  assert.ok(!calls.includes('TCCUTIL'), '不得调用 tccutil 修改授权');

  // 管理员初始密码默认 manual_required，不调用 sysadminctl。
  assert.match(out, /admin_password\s+manual_required/);
  assert.ok(!calls.includes('/usr/sbin/sysadminctl'));

  // 汇总与调用边界：不触发 reset/wipe、交付、轮换或订单接口。
  assert.match(out, /自动步骤完成/);
  assert.ok(!/\/rent\/api\/(device|delivery|rotate|order)/.test(calls));
  assert.ok(!/reset-macos\.sh\s+--apply/.test(calls));
});

test('401：显示后端 error，不写/不改 env、不落 token、不重试', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t, { enrollMode: '401' });
  writeOldEnv(ctx);
  const before = fs.readFileSync(envPath(ctx), 'utf8');
  const r = run(ctx);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 4, out);
  assert.match(out, /HTTP 401/);
  assert.ok(out.includes(BACKEND_ERROR), '错误应显示后端 error');
  assert.equal(fs.readFileSync(envPath(ctx), 'utf8'), before, '旧 env 必须保持不变');
  assert.equal(fs.readdirSync(path.join(ctx.home, '.rent-agent')).filter((n) => n.startsWith('rent-agent.env.bak-')).length, 0, '失败不应创建备份');
  assert.equal(enrollConfig(ctx).attempts, 1);
  assertNoTokenLeak(r, readCalls(ctx));
  const calls = readCalls(ctx);
  assert.ok(!calls.includes('DOWNLOAD_URL'), '报名失败后不应继续下载脚本');
  assert.ok(!calls.includes('HDIUTIL'));
});

test('409：显示后端 error，不覆盖旧 env，不消耗其他码', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t, { enrollMode: '409' });
  writeOldEnv(ctx);
  const before = fs.readFileSync(envPath(ctx), 'utf8');
  const r = run(ctx);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 4, out);
  assert.match(out, /HTTP 409/);
  assert.ok(out.includes(BACKEND_ERROR));
  assert.match(out, /新码/);
  assert.equal(fs.readFileSync(envPath(ctx), 'utf8'), before);
  assert.equal(enrollConfig(ctx).attempts, 1);
  assertNoTokenLeak(r, readCalls(ctx));
  assert.equal(fs.readdirSync(path.join(ctx.home, '.rent-agent')).filter((n) => n.startsWith('rent-agent.env.bak-')).length, 0);
});

test('503：同码有限重试、显示 error、不写 env/token', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t, { enrollMode: '503' });
  writeOldEnv(ctx);
  const before = fs.readFileSync(envPath(ctx), 'utf8');
  const r = run(ctx);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 4, out);
  assert.ok(out.includes(BACKEND_ERROR));
  assert.match(out, /HTTP 503/);
  const e = enrollConfig(ctx);
  assert.equal(e.attempts, 3, '应总共尝试 3 次');
  assert.equal(e.header, CODE, '重试必须使用同一装机码');
  const headers = (readCalls(ctx).match(/^ENROLL_HEADER .*$/gm) || []);
  assert.equal(headers.length, 3);
  assert.ok(headers.every((h) => h === 'ENROLL_HEADER ' + CODE));
  assert.equal(fs.readFileSync(envPath(ctx), 'utf8'), before);
  assert.equal(enrollConfig(ctx).attempts, 3);
  assertNoTokenLeak(r, readCalls(ctx));
  assert.ok(!readCalls(ctx).includes('DOWNLOAD_URL'));
  const tmpLeft = fs.readdirSync(ctx.tmp).filter((n) => n.startsWith('cathe-oneclick.'));
  assert.deepEqual(tmpLeft, [], '退出后应清理临时目录（含 curl 配置/响应）');
});

test('503→200：同一码重试一次成功，旧 env 仍保留设置，token 只写 env', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t, { enrollMode: '503-then-success' });
  writeOldEnv(ctx);
  const r = run(ctx);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  const e = enrollConfig(ctx);
  assert.equal(e.attempts, 2);
  assert.equal(e.header, CODE);
  assert.match(out, /使用同一装机码重试/);
  assert.match(readEnv(ctx), new RegExp('^RENT_DEVICE_TOKEN=' + TOKEN + '$', 'm'));
  assert.match(readEnv(ctx), /^CUSTOM_KEEP=hello=world$/m);
  assert.ok(!/^REMOTE_PROVIDER=uu$/m.test(readEnv(ctx)));
  assertNoTokenLeak(r, readCalls(ctx));
});

test('网络失败→成功：同一码重试，curl argv 不含 code/token', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t, { enrollMode: 'transport-then-success' });
  const r = run(ctx);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  const e = enrollConfig(ctx);
  assert.equal(e.attempts, 2);
  assert.equal(e.header, CODE);
  for (const line of e.argvLines) {
    assert.ok(!line.includes(CODE));
    assert.ok(!line.includes(TOKEN));
  }
  assertNoTokenLeak(r, readCalls(ctx));
});

test('503→409：停止重试并提示旧码可能已核销，不写 env', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t, { enrollMode: '503-then-409' });
  writeOldEnv(ctx);
  const before = fs.readFileSync(envPath(ctx), 'utf8');
  const r = run(ctx);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 4, out);
  assert.equal(enrollConfig(ctx).attempts, 2);
  assert.match(out, /HTTP 409/);
  assert.match(out, /旧码可能已核销/);
  assert.equal(fs.readFileSync(envPath(ctx), 'utf8'), before);
  assertNoTokenLeak(r, readCalls(ctx));
});

test('200 但响应字段非法（bad token/deviceId/delivery）：不写 env，显示失败', { skip: skipNoNode }, (t) => {
  const cases = [
    { name: 'bad token', mutate: (o) => { o.token = 'abc'; } },
    { name: 'bad deviceId', mutate: (o) => { o.deviceId = 'x'; } },
    { name: 'bad delivery', mutate: (o) => { o.credentialDelivery = 'client'; } },
    { name: 'bad tokenUpdated', mutate: (o) => { o.tokenUpdated = 'yes'; } },
    { name: 'ok false', mutate: (o) => { o.ok = false; } },
  ];
  for (const c of cases) {
    const ctx = makeCtx(t);
    const success = JSON.parse(fs.readFileSync(ctx.files.success, 'utf8'));
    c.mutate(success);
    fs.writeFileSync(ctx.files.success, JSON.stringify(success));
    const r = run(ctx);
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 4, c.name + ': ' + out);
    assert.match(out, /响应字段不符合约定/, c.name);
    assert.equal(fs.existsSync(envPath(ctx)), false, c.name + ' 不应写 env');
    assert.equal(readCalls(ctx).includes('DOWNLOAD_URL'), false, c.name + ' 不应继续下载');
    assert.ok(!out.includes(TOKEN), c.name + ' 不应输出 token');
    assert.ok(!readCalls(ctx).includes(TOKEN), c.name + ' 调用日志不应出现 token');
  }
});

test('脚本下载/哈希失败不覆盖旧脚本；LaunchAgent 不加载、报告真实 FAILED', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t);
  fs.mkdirSync(path.join(ctx.home, '.rent-agent'), { recursive: true });
  fs.writeFileSync(path.join(ctx.home, '.rent-agent/rent-agent.sh'), '#!/bin/bash\necho old-agent\n', { mode: 0o700 });
  fs.writeFileSync(path.join(ctx.home, '.rent-agent/reset-macos.sh'), '#!/bin/bash\necho old-reset\n', { mode: 0o700 });
  const oldAgent = fs.readFileSync(path.join(ctx.home, '.rent-agent/rent-agent.sh'), 'utf8');
  const r = run(ctx, [], { MOCK_AGENT_DOWNLOAD_FAIL: 'rent' });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 2, out);
  assert.match(out, /agent_scripts\s+FAILED/);
  assert.match(out, /launch_agent\s+FAILED/);
  assert.equal(fs.readFileSync(path.join(ctx.home, '.rent-agent/rent-agent.sh'), 'utf8'), oldAgent);
  assert.equal(fs.existsSync(path.join(ctx.home, 'Library/LaunchAgents/com.cathe.rentagent.plist')), false);
  assert.equal(fs.existsSync(envPath(ctx)), true, '报名成功后的新 env 应保留');
  assertNoTokenLeak(r, readCalls(ctx));
});

test('在线脚本内容被篡改（sha 不符）→ 拒绝替换旧脚本', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t);
  fs.mkdirSync(path.join(ctx.home, '.rent-agent'), { recursive: true });
  fs.writeFileSync(path.join(ctx.home, '.rent-agent/rent-agent.sh'), 'old-agent', { mode: 0o700 });
  fs.writeFileSync(path.join(ctx.home, '.rent-agent/reset-macos.sh'), 'old-reset', { mode: 0o700 });
  fs.appendFileSync(ctx.files.rentAgentSrc, '\n# tampered\n');
  const r = run(ctx);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 2, out);
  assert.match(out, /SHA-256 校验失败/);
  assert.equal(fs.readFileSync(path.join(ctx.home, '.rent-agent/rent-agent.sh'), 'utf8'), 'old-agent');
  assert.equal(fs.readFileSync(path.join(ctx.home, '.rent-agent/reset-macos.sh'), 'utf8'), 'old-reset');
  assert.equal(enrollConfig(ctx).attempts, 1);
  assertNoTokenLeak(r, readCalls(ctx));
});

test('RustDesk DMG 哈希不符：不挂载、不安装，helpers 仍可独立安装/或失败如实报告', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t);
  const r = run(ctx, [], { MOCK_RUSTDESK_REPORTED_SHA: '0'.repeat(64) });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 2, out);
  assert.match(out, /RustDesk DMG 哈希校验失败/);
  assert.match(out, /rustdesk\s+FAILED/);
  assert.ok(!readCalls(ctx).includes('HDIUTIL attach'), '哈希失败后不应挂载');
  assert.equal(fs.existsSync(path.join(ctx.appDir, 'RustDesk.app')), false);
  assert.equal(fs.existsSync(envPath(ctx)), true);
  assertNoTokenLeak(r, readCalls(ctx));
});

test('helper 自检不会随机改 RustDesk 永久密码，旧 mock 输出不影响安装结果', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t);
  const r = run(ctx, [], { MOCK_HELPER_OUTPUT: 'Done! extra' });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  assert.match(out, /helper\s+passed/);
  assert.match(out, /未运行会覆盖永久密码的自检/);
  assert.equal(out.includes('自检输出 Done!'), false);
  assert.match(out, /launch_agent\s+passed/);
  assertNoTokenLeak(r, readCalls(ctx));
});

test('UU 登录态只读检查：成功不打印协助 ID；失败为 manual_required', { skip: skipNoNode }, (t) => {
  for (const ok of [true, false]) {
    const ctx = makeCtx(t);
    const uuApp = path.join(ctx.appDir, 'UURemote.app');
    const cli = path.join(uuApp, 'Contents/Helpers/uuyc-cli');
    fs.mkdirSync(path.join(uuApp, 'Contents/Helpers'), { recursive: true });
    const cliScript = [
      '#!/bin/bash',
      'if [[ "$1 $2" == "assist id" ]]; then',
      ok ? '  printf \'%s\\n\' \'{"code":0,"data":{"assistId":"ASSIST_SECRET_4b8e"}}\'' : '  printf \'{"code":1}\' >&2; exit 1',
      'else exit 64; fi',
      '',
    ].join('\n');
    writeExec(cli, cliScript);
    const r = run(ctx, [], { CATHE_UU_APP: toBash(uuApp), CATHE_UU_CLI: toBash(cli) });
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 0, out);
    if (ok) {
      assert.match(out, /uu_remote\s+passed/);
      assert.match(out, /登录态可用/);
      assert.ok(!out.includes(ASSIST_ID), '不应打印协助 ID');
    } else {
      assert.match(out, /uu_remote\s+manual_required/);
      assert.match(out, /不会绕过验证码\/2FA/);
    }
    const calls = readCalls(ctx);
    assert.ok(!calls.includes('assist reset-code'), '不得调用换码');
    assert.ok(!calls.includes('assist login'), '不得伪造登录');
  }
});

test('脚本下载失败 + --offline 回退：使用内嵌同哈希副本安装成功', { skip: skipNoNode }, (t) => {
  const ctx = makeCtx(t);
  const r = run(ctx, ['--offline'], { MOCK_AGENT_DOWNLOAD_FAIL: 'rent' });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  assert.match(out, /内嵌副本/);
  const calls = readCalls(ctx);
  assert.ok(!calls.includes('mycathe.cn/rent/agent/rent-agent.sh'), '离线模式不应请求 agent 下载');
  for (const name of ['rent-agent.sh', 'reset-macos.sh']) {
    assertNodeMode(path.join(ctx.home, '.rent-agent', name), 0o700, name + ' mode');
  }
  assertNoTokenLeak(r, readCalls(ctx));
});
