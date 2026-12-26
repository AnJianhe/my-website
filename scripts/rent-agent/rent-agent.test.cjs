const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const AGENT = path.join(__dirname, 'rent-agent.sh');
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
const BASE = 'https://example.invalid';

// 假的凭据：故意做得不像真值，方便断言它们没有出现在任何输出里。
const DEVICE_ID = 'test-device';
const TOKEN = 'TOKEN_SECRET';
const ASSIST_SECRET = 'ASSTID_SECRET_7f3a';
const CODE_SECRET = 'CODE_SECRET_9c1b';
const RESPONSE_SECRET = 'HEARTBEAT_RESPONSE_SECRET_7c1e';

// 假重置脚本的默认结果：重置通过，带一个可断言的路径。
const RESET_ITEMS = ['/Users/rent/.ssh'];
const RESET_REASON_OK = '清理完成';

function toPosix(file) {
  return file.replace(/\\/g, '/');
}

function writeExecutable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
}

// 假 jq：只实现脚本实际用到的最小 jq 子集（-n --arg/--argjson、-R、-s、-c 取字段、
// -r ".a.b // empty"、"."），这样测试不需要安装 jq，也不依赖真实系统。
const FAKE_JQ = String.raw`
'use strict';
const fs = require('node:fs');
const argv = process.argv.slice(2);
const flags = argv.filter((a) => a.startsWith('-'));
const has = (f) => flags.includes(f);
let program = '.';
for (let i = argv.length - 1; i >= 0; i -= 1) {
  if (!argv[i].startsWith('-')) { program = argv[i]; break; }
}
const readStdin = () => fs.readFileSync(0, 'utf8');
function field(value, dotted) {
  let current = value;
  for (const key of dotted.replace(/^\./, '').split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = current[key];
  }
  return current;
}
if (has('-n')) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--arg' || argv[i] === '--argjson') {
      const key = argv[i + 1];
      const raw = argv[i + 2];
      out[key] = argv[i] === '--argjson' ? JSON.parse(raw) : raw;
      i += 2;
    }
  }
  process.stdout.write(JSON.stringify(out) + '\n');
} else if (has('-c')) {
  const match = /^\.([A-Za-z0-9_.]+)$/.exec(program);
  if (!match) { process.stderr.write('fake jq: unsupported program ' + program + '\n'); process.exit(3); }
  const value = field(JSON.parse(readStdin()), '.' + match[1]);
  process.stdout.write(JSON.stringify(value === undefined ? null : value) + '\n');
} else if (has('-R') && has('-s')) {
  process.stdout.write(JSON.stringify(readStdin()));
} else if (has('-R')) {
  const text = readStdin();
  if (text !== '') {
    process.stdout.write(text.replace(/\n$/, '').split('\n').map((line) => JSON.stringify(line)).join('\n') + '\n');
  }
} else if (has('-s')) {
  const text = readStdin().trim();
  process.stdout.write(JSON.stringify(text ? text.split('\n').map((line) => JSON.parse(line)) : []) + '\n');
} else if (has('-r')) {
  const match = /^\.([A-Za-z0-9_.]+)\s*(?:\/\/\s*empty)?\s*$/.exec(program);
  if (!match) { process.stderr.write('fake jq: unsupported program ' + program + '\n'); process.exit(3); }
  const value = field(JSON.parse(readStdin()), '.' + match[1]);
  if (value !== undefined && value !== null) process.stdout.write(String(value) + '\n');
} else if (program === '.') {
  process.stdout.write(JSON.stringify(JSON.parse(readStdin()), null, 2) + '\n');
} else {
  process.stderr.write('fake jq: unsupported invocation\n');
  process.exit(3);
}
`;

// 假 uuyc-cli：记录被调用的子命令，返回预置 JSON；失败用 UUYC_*_FAIL 注入。
const FAKE_UUYC = String.raw`#!/bin/bash
printf '%s\n' "$*" >> "$UUYC_LOG"
printf 'uuyc %s\n' "$*" >> "$ORDER_LOG"
case "$1 $2" in
  'assist id')
    if [[ -n "$UUYC_ASSIST_FAIL" ]]; then
      printf 'mock assist id failure\n' >&2
      exit 1
    fi
    cat "$UUYC_ASSIST_FILE"
    ;;
  'assist reset-code')
    if [[ -n "$UUYC_RESET_FAIL" ]]; then
      printf 'mock reset-code failure\n' >&2
      exit 1
    fi
    cat "$UUYC_RESET_FILE"
    ;;
  *)
    printf 'mock uuyc-cli: unexpected args: %s\n' "$*" >&2
    exit 64
    ;;
esac
`;

// 假 RustDesk：--get-id 返回固定ID；--password 记录收到的验证码并返回 Done!；可注入失败。
const FAKE_RUSTDESK = String.raw`#!/bin/bash
printf '%s\n' "$*" >> "$RUSTDESK_LOG"
printf 'rustdesk %s\n' "$1" >> "$ORDER_LOG"
if [[ "$1" == "--get-id" ]]; then
  if [[ -n "$RUSTDESK_GET_FAIL" ]]; then exit 1; fi
  printf '%s\n' "$RUSTDESK_REAL_ID"
elif [[ "$1" == "--password" ]]; then
  if [[ -n "$RUSTDESK_SET_FAIL" ]]; then printf 'Installation and administrative privileges required!\n'; exit 0; fi
  printf '%s\n' "$2" >> "$RUSTDESK_PASSWORD_LOG"
  printf 'Done!\n'
else
  exit 64
fi
`;

const FAKE_OPENSSL = String.raw`#!/bin/bash
printf 'a1b2c3d4e5f60718\n'
`;

// 假 reset-macos.sh：记录被执行过一次，并输出可配置的 JSON（最后一行）。
// 真实脚本会先打人类可读计划、最后一行才是 JSON，这里也保留一行计划，验证脚本取最后一行。
const FAKE_RESET = String.raw`#!/bin/bash
printf 'reset-script %s\n' "$*" >> "$ORDER_LOG"
printf 'mock reset plan: 只清理用户级数据\n'
cat "$MOCK_RESET_JSON_FILE"
printf '\n'
`;

// 用 BASH_ENV 注入 shell 函数来替换会读真实机器的命令。必须用函数而不是 PATH 里的脚本：
// Git Bash 会把自己的 /usr/bin 排到 Windows PATH 前面，同名的真实 df/ps/curl 会先命中。
const FAKE_BASH_ENV = String.raw`# 隔离回归测试：替换会读真实机器/网络的命令
top() { echo "CPU usage: 1% user, 2% sys"; }
memory_pressure() { echo "System-wide memory free percentage: 75%"; }
df() { echo "Filesystem 1024-blocks Used Available Capacity Mounted"; echo "disk 1000 250 750 25% /"; }
netstat() { echo "en0 1 2 3 4 5 100 7 8 200"; }
lsof() { return 0; }
ps() { echo /usr/bin/example; }
jq() { node "$JQ_JS" "$@"; }
curl() {
  local calls="$MOCK_CALLS" url="" body="" auth="" config="" mode="" dirmode=""
  local want_body=0 want_config=0 arg count line
  {
    printf 'CALL\n'
    printf '%s\n' "$@"
    printf 'END_ARGS\n'
  } >> "$calls"
  for arg in "$@"; do
    if [[ $want_body -eq 1 ]]; then
      if [[ "$arg" == '@-' ]]; then body="$(cat)"; else body="$arg"; fi
      want_body=0
      continue
    fi
    if [[ $want_config -eq 1 ]]; then config="$arg"; want_config=0; continue; fi
    case "$arg" in
      --data-binary) want_body=1 ;;
      -K|--config) want_config=1 ;;
      http://*|https://*) url="$arg" ;;
    esac
  done
  if [[ -n "$config" && -f "$config" ]]; then
    auth="$(sed -n 's/^[[:space:]]*header[[:space:]]*=[[:space:]]*"\(.*\)"[[:space:]]*$/\1/p' "$config" | head -n 1)"
    mode="$(stat -c '%a' "$config" 2>/dev/null || echo unknown)"
    dirmode="$(stat -c '%a' "$(dirname "$config")" 2>/dev/null || echo unknown)"
  fi
  printf 'AUTH %s\n' "$auth" >> "$calls"
  printf 'CFG %s\n' "$config" >> "$calls"
  printf 'CFG_MODE %s\n' "$mode" >> "$calls"
  printf 'CFG_DIR_MODE %s\n' "$dirmode" >> "$calls"
  printf 'URL %s\n' "$url" >> "$calls"
  printf 'BODY %s\n' "$body" >> "$calls"
  printf 'END_CALL\n' >> "$calls"
  printf 'curl %s\n' "$url" >> "$ORDER_LOG"
  case "$url" in
    */rent/api/device/report)
      cat "$MOCK_REPORT_FILE"
      ;;
    */rent/api/device/reset)
      count=0
      [[ -f "$MOCK_RESET_COUNT" ]] && count="$(cat "$MOCK_RESET_COUNT")"
      count=$((count + 1))
      printf '%s' "$count" > "$MOCK_RESET_COUNT"
      line="$(sed -n "$count"p "$MOCK_RESET_FILE")"
      if [[ "$line" == '__CURL_FAIL__' ]]; then
        printf 'curl: (7) mock connection refused\n' >&2
        exit 7
      fi
      printf '%s' "$line"
      ;;
    */rent/api/device/delivery)
      count=0
      [[ -f "$MOCK_DELIVERY_COUNT" ]] && count="$(cat "$MOCK_DELIVERY_COUNT")"
      count=$((count + 1))
      printf '%s' "$count" > "$MOCK_DELIVERY_COUNT"
      line="$(sed -n "$count"p "$MOCK_DELIVERY_FILE")"
      if [[ "$line" == '__CURL_FAIL__' ]]; then
        printf 'curl: (7) mock connection refused\n' >&2
        exit 7
      fi
      printf '%s' "$line"
      ;;
    */rent/api/device/rotate)
      count=0
      [[ -f "$MOCK_ROTATE_COUNT" ]] && count="$(cat "$MOCK_ROTATE_COUNT")"
      count=$((count + 1))
      printf '%s' "$count" > "$MOCK_ROTATE_COUNT"
      line="$(sed -n "$count"p "$MOCK_ROTATE_FILE")"
      if [[ "$line" == '__CURL_FAIL__' ]]; then
        printf 'curl: (7) mock connection refused\n' >&2
        exit 7
      fi
      printf '%s' "$line"
      ;;
    *)
      printf '{"ok":false,"error":"unexpected url"}'
      ;;
  esac
}
`;

// 假 handover-macos.sh：记录调用参数，校验 --reset-json 文件内容，输出可配置 JSON。
// 只有带 --apply 才报告 initiated:true，用来区分真执行和 dry-run。
const FAKE_HANDOVER = String.raw`#!/bin/bash
printf 'handover %s\n' "$*" >> "$ORDER_LOG"
printf '%s\n' "$*" >> "$HANDOVER_LOG"
prev=""
for arg in "$@"; do
  if [ "$prev" = "--reset-json" ]; then
    if grep -q '"passed":true' "$arg"; then printf 'reset-json-ok\n' >> "$HANDOVER_LOG"; else printf 'reset-json-bad\n' >> "$HANDOVER_LOG"; fi
  fi
  prev="$arg"
done
for arg in "$@"; do
  if [ "$arg" = "--apply" ]; then
    cat "$MOCK_HANDOVER_JSON_APPLY"
    exit 0
  fi
done
cat "$MOCK_HANDOVER_JSON_DRYRUN"
`;

// 每个用例都在独立临时目录里跑：脚本副本、mock、记录文件都只属于这个用例。
function createSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rent-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const script = path.join(dir, 'rent-agent.sh');
  fs.copyFileSync(AGENT, script);

  const files = {
    report: path.join(dir, 'report.json'),
    delivery: path.join(dir, 'delivery.responses'),
    deliveryCount: path.join(dir, 'delivery.count'),
    calls: path.join(dir, 'calls.log'),
    order: path.join(dir, 'order.log'),
    uuycLog: path.join(dir, 'uuyc.log'),
    assist: path.join(dir, 'assist.json'),
    reset: path.join(dir, 'reset.json'),
    resetScript: path.join(dir, 'reset-macos.sh'),
    resetResult: path.join(dir, 'reset-result.json'),
    resetResponses: path.join(dir, 'reset.responses'),
    resetCount: path.join(dir, 'reset.count'),
    rotateResponses: path.join(dir, 'rotate.responses'),
    rotateCount: path.join(dir, 'rotate.count'),
    jq: path.join(dir, 'jq.cjs'),
    uuyc: path.join(dir, 'uuyc-cli'),
    rustdesk: path.join(dir, 'rustdesk'),
    rustdeskLog: path.join(dir, 'rustdesk.log'),
    rustdeskPasswordLog: path.join(dir, 'rustdesk-password.log'),
    fakeOpenssl: path.join(dir, 'openssl'),
    bashEnv: path.join(dir, 'bash-env.sh'),
    handover: path.join(dir, 'handover-macos.sh'),
    handoverLog: path.join(dir, 'handover.log'),
    handoverApplyJson: path.join(dir, 'handover-apply.json'),
    handoverDryJson: path.join(dir, 'handover-dry.json'),
  };
  fs.writeFileSync(files.report, '{"ok":true,"risk":{"level":"ok"}}');
  fs.writeFileSync(files.delivery, '{"ok":true,"deliveryState":"done"}\n');
  fs.writeFileSync(files.assist, JSON.stringify({ code: 0, data: { assistId: ASSIST_SECRET } }));
  fs.writeFileSync(files.reset, JSON.stringify({ code: 0, data: { code: CODE_SECRET } }));
  fs.writeFileSync(files.resetResult, JSON.stringify({ passed: true, items: RESET_ITEMS, reason: RESET_REASON_OK }));
  fs.writeFileSync(files.resetResponses, '{"ok":true}\n');
  fs.writeFileSync(files.rotateResponses, '{"ok":true}\n');
  fs.writeFileSync(files.jq, FAKE_JQ);
  fs.writeFileSync(files.bashEnv, FAKE_BASH_ENV);
  fs.writeFileSync(files.handoverApplyJson, '{"passed":true,"mode":"apply","steps":{"reboot":{"ok":true,"skipped":false,"initiated":true}},"reason":"收尾完成"}\n');
  fs.writeFileSync(files.handoverDryJson, '{"passed":true,"mode":"dry-run","steps":{"reboot":{"ok":true,"skipped":true,"initiated":false}},"reason":"收尾检查完成"}\n');
  writeExecutable(files.uuyc, FAKE_UUYC);
  writeExecutable(files.rustdesk, FAKE_RUSTDESK);
  writeExecutable(files.fakeOpenssl, FAKE_OPENSSL);
  writeExecutable(files.resetScript, FAKE_RESET);
  writeExecutable(files.handover, FAKE_HANDOVER);

  return { dir, script, files };
}

function baseEnv(ctx, overrides) {
  return {
    ...process.env,
    MSYS_NO_PATHCONV: '1',
    BASH_ENV: toPosix(ctx.files.bashEnv),
    RENT_DEVICE_ID: DEVICE_ID,
    RENT_DEVICE_TOKEN: TOKEN,
    RENT_API_BASE: BASE,
    RENT_AGENT_AUTO_UPDATE: '0',
    REMOTE_PROVIDER: 'uu',
    UUYC_CLI: toPosix(ctx.files.uuyc),
    RUSTDESK_BIN: toPosix(ctx.files.rustdesk),
    RUSTDESK_REAL_ID: '123456789',
    RUSTDESK_LOG: toPosix(ctx.files.rustdeskLog),
    RUSTDESK_PASSWORD_LOG: toPosix(ctx.files.rustdeskPasswordLog),
    OPENSSL_BIN: toPosix(ctx.files.fakeOpenssl),
    RESET_SCRIPT: toPosix(ctx.files.resetScript),
    JQ_JS: toPosix(ctx.files.jq),
    MOCK_REPORT_FILE: toPosix(ctx.files.report),
    MOCK_DELIVERY_FILE: toPosix(ctx.files.delivery),
    MOCK_DELIVERY_COUNT: toPosix(ctx.files.deliveryCount),
    MOCK_RESET_FILE: toPosix(ctx.files.resetResponses),
    MOCK_RESET_COUNT: toPosix(ctx.files.resetCount),
    MOCK_ROTATE_FILE: toPosix(ctx.files.rotateResponses),
    MOCK_ROTATE_COUNT: toPosix(ctx.files.rotateCount),
    MOCK_RESET_JSON_FILE: toPosix(ctx.files.resetResult),
    MOCK_CALLS: toPosix(ctx.files.calls),
    ORDER_LOG: toPosix(ctx.files.order),
    UUYC_LOG: toPosix(ctx.files.uuycLog),
    UUYC_ASSIST_FILE: toPosix(ctx.files.assist),
    UUYC_RESET_FILE: toPosix(ctx.files.reset),
    HANDOVER_SCRIPT: toPosix(ctx.files.handover),
    HANDOVER_LOG: toPosix(ctx.files.handoverLog),
    MOCK_HANDOVER_JSON_APPLY: toPosix(ctx.files.handoverApplyJson),
    MOCK_HANDOVER_JSON_DRYRUN: toPosix(ctx.files.handoverDryJson),
    ...overrides,
  };
}

function runAgent(ctx, args, envOverrides) {
  const env = baseEnv(ctx, envOverrides);
  const result = spawnSync(BASH, [ctx.script, ...(args || [])], {
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
  return {
    result,
    output: `${result.stdout || ''}${result.stderr || ''}`,
  };
}

function setReport(ctx, value) {
  fs.writeFileSync(ctx.files.report, typeof value === 'string' ? value : JSON.stringify(value));
}

function setDeliverySequence(ctx, responses) {
  const lines = responses.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
  fs.writeFileSync(ctx.files.delivery, `${lines.join('\n')}\n`);
  fs.rmSync(ctx.files.deliveryCount, { force: true });
}

// 假重置脚本最后一次输出完整重置 JSON（passed/items/reason 可配置）。
function setResetResult(ctx, value) {
  fs.writeFileSync(ctx.files.resetResult, typeof value === 'string' ? value : JSON.stringify(value));
}

// mock curl 对 /rent/api/device/reset 的响应序列；'__CURL_FAIL__' 模拟 curl 失败。
function setResetSequence(ctx, responses) {
  const lines = responses.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
  fs.writeFileSync(ctx.files.resetResponses, `${lines.join('\n')}\n`);
  fs.rmSync(ctx.files.resetCount, { force: true });
}

// 跨 mock（重置脚本 / uuyc-cli / curl）的执行顺序记录。
function orderLines(ctx) {
  if (!fs.existsSync(ctx.files.order)) return [];
  return fs
    .readFileSync(ctx.files.order, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function uuycInvocations(ctx) {
  if (!fs.existsSync(ctx.files.uuycLog)) return [];
  return fs
    .readFileSync(ctx.files.uuycLog, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

// mock curl 的记录格式：CALL / 参数行 / END_ARGS / URL / BODY / END_CALL
function curlCalls(ctx) {
  if (!fs.existsSync(ctx.files.calls)) return [];
  const calls = [];
  let current = null;
  let section = 'args';
  for (const line of fs.readFileSync(ctx.files.calls, 'utf8').split('\n')) {
    if (line === 'CALL') {
      current = {
        args: [],
        url: '',
        body: '',
        auth: '',
        configPath: '',
        configMode: '',
        configDirMode: '',
      };
      section = 'args';
      continue;
    }
    if (!current) continue;
    if (line === 'END_ARGS') {
      section = 'other';
      continue;
    }
    if (line.startsWith('AUTH ')) {
      current.auth = line.slice(5);
      section = 'other';
      continue;
    }
    if (line.startsWith('CFG_DIR_MODE ')) {
      current.configDirMode = line.slice(13);
      section = 'other';
      continue;
    }
    if (line.startsWith('CFG_MODE ')) {
      current.configMode = line.slice(9);
      section = 'other';
      continue;
    }
    if (line.startsWith('CFG ')) {
      current.configPath = line.slice(4);
      section = 'other';
      continue;
    }
    if (line.startsWith('URL ')) {
      current.url = line.slice(4);
      section = 'other';
      continue;
    }
    if (line.startsWith('BODY ')) {
      current.body = line.slice(5);
      section = 'other';
      continue;
    }
    if (line === 'END_CALL') {
      calls.push(current);
      current = null;
      continue;
    }
    if (section === 'args') current.args.push(line);
  }
  return calls;
}

function callsTo(calls, suffix) {
  return calls.filter((call) => call.url.endsWith(suffix));
}

function reportCalls(ctx) {
  return callsTo(curlCalls(ctx), '/rent/api/device/report');
}

function deliveryCalls(ctx) {
  return callsTo(curlCalls(ctx), '/rent/api/device/delivery');
}

function resetCalls(ctx) {
  return callsTo(curlCalls(ctx), '/rent/api/device/reset');
}

function rotateCalls(ctx) {
  return callsTo(curlCalls(ctx), '/rent/api/device/rotate');
}

// mock curl 对 /rent/api/device/rotate 的响应序列；'__CURL_FAIL__' 模拟 curl 失败。
function setRotateSequence(ctx, responses) {
  const lines = responses.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
  fs.writeFileSync(ctx.files.rotateResponses, `${lines.join('\n')}\n`);
  fs.rmSync(ctx.files.rotateCount, { force: true });
}

function assertNoSecrets(value, label) {
  assert.equal(value.includes(ASSIST_SECRET), false, `${label} 里出现了协助 ID`);
  assert.equal(value.includes(CODE_SECRET), false, `${label} 里出现了验证码`);
}

const EXPECTED_AUTH = `Authorization: Bearer ${TOKEN}`;

// 每个请求都必须通过 -K 配置文件带认证头；token/Authorization 不能出现在任何 curl 参数里。
function assertCurlAuth(call, label) {
  assert.equal(call.auth, EXPECTED_AUTH, `${label} 缺少经 0600 -K 配置传递的认证头`);
  assert.ok(call.args.includes('-K'), `${label} 的 curl 未使用 -K 读取认证配置`);
  for (const arg of call.args) {
    assert.equal(arg.includes(TOKEN), false, `${label} 的 curl 参数里出现了设备 token：${arg}`);
    assert.equal(/authorization/i.test(arg), false, `${label} 的 curl 参数里出现了 Authorization`);
    assert.equal(arg.includes('Bearer'), false, `${label} 的 curl 参数里出现了 Bearer`);
  }
}

// 认证临时文件/目录在脚本退出后不得残留（正常、认证失败、curl 失败都要覆盖）。
function assertAuthFilesCleaned(calls, label) {
  for (const call of calls) {
    assert.ok(call.configPath, `${label}：没有记录到 -K 认证配置路径`);
    assert.equal(
      fs.existsSync(call.configPath),
      false,
      `${label}：认证临时文件未清理：${call.configPath}`,
    );
    assert.equal(
      fs.existsSync(path.dirname(call.configPath)),
      false,
      `${label}：认证临时目录未清理`,
    );
  }
}

// Git Bash/Windows 的 NTFS 不保留 POSIX 0600/0700；Linux CI 与 macOS 必须严格断言。
function assertAuthConfigModes(calls, label) {
  if (process.platform === 'win32') return;
  for (const call of calls) {
    assert.equal(call.configMode, '600', `${label}：认证配置应为 0600`);
    assert.equal(call.configDirMode, '700', `${label}：认证临时目录应为 0700`);
  }
}

test('dry-run 只打印指标：不发请求、不读 UU 凭据、不输出 token', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const { result, output } = runAgent(ctx, ['--dry-run']);

  assert.equal(result.status, 0, output);
  assert.equal(output.includes(TOKEN), false, '输出里出现了设备 token');
  assertNoSecrets(output, 'dry-run 输出');
  assert.deepEqual(Object.keys(JSON.parse(result.stdout)).sort(), ['agentVersion', 'deviceId', 'metrics']);

  assert.deepEqual(uuycInvocations(ctx), [], 'dry-run 不应调用 uuyc-cli');
  assert.deepEqual(curlCalls(ctx), [], 'dry-run 不应发请求');
  assert.deepEqual(orderLines(ctx), [], 'dry-run 不应执行重置脚本');
});

test('心跳没有 delivery 时只上报指标，不调用 uuyc-cli、不跑重置', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assert.equal(output.includes(TOKEN), false, '输出里出现了设备 token');
  assertNoSecrets(output, '心跳输出');

  assert.deepEqual(uuycInvocations(ctx), [], '没有 delivery 不应调用 uuyc-cli');
  const reports = reportCalls(ctx);
  assert.equal(reports.length, 1, '应只发一次心跳');
  assert.equal(deliveryCalls(ctx).length, 0, '没有 delivery 不应回传凭据');
  assert.equal(resetCalls(ctx).length, 0, '没有 delivery 不应上报重置结果');
  assert.deepEqual(orderLines(ctx), [`curl ${BASE}/rent/api/device/report`], '没有 delivery 不应执行重置脚本');

  const body = JSON.parse(reports[0].body);
  assert.deepEqual(Object.keys(body).sort(), ['agentVersion', 'deviceId', 'metrics']);
  assert.equal(body.agentVersion, '5.6.2');
  assert.equal(body.deviceId, DEVICE_ID);
  assert.deepEqual(
    Object.keys(body.metrics).sort(),
    ['connOut', 'cpu', 'diskTotal', 'diskUsed', 'mailPorts', 'mem', 'netRx', 'netTx', 'procs'].sort(),
  );
  assert.equal(body.metrics.cpu, 3);
  assertCurlAuth(reports[0], '心跳请求');
});

test('有 delivery 时按顺序刷新一次验证码并回传凭据', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const delivery = { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' };
  setReport(ctx, { ok: true, risk: { level: 'ok' }, delivery });

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：客户隔离重置已通过，继续交付'), true, '缺少重置通过事件');
  assert.equal(output.includes('交付：凭据已回传，后台会发给客户'), true, '缺少交付成功事件');

  // 顺序：重置脚本 → 重置上报 → assist id → reset-code，且各一次
  assert.deepEqual(uuycInvocations(ctx), ['assist id --json', 'assist reset-code --json']);
  assert.equal(resetCalls(ctx).length, 1, '交付前应上报一次重置结果');

  const reports = reportCalls(ctx);
  const sent = deliveryCalls(ctx);
  assert.equal(reports.length, 1);
  assert.equal(sent.length, 1, '成功上报后不应重试');

  const body = JSON.parse(sent[0].body);
  assert.deepEqual(body, {
    deviceId: DEVICE_ID,
    deliveryId: delivery.deliveryId,
    assistId: ASSIST_SECRET,
    code: CODE_SECRET,
  });
  assertCurlAuth(sent[0], '回传请求');
});

test('回传失败重试用同一份凭据，不重复执行 reset-code', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });
  setDeliverySequence(ctx, [
    { ok: false, error: '临时失败' },
    { ok: false, error: '还失败' },
    { ok: true, deliveryState: 'done' },
  ]);

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：凭据回传失败，重试'), true, '缺少重试事件');
  assert.equal(output.includes('交付：凭据已回传，后台会发给客户'), true, '最终成功事件缺失');

  // reset-code 只在最开始执行一次，重试只重复 POST
  assert.deepEqual(uuycInvocations(ctx), ['assist id --json', 'assist reset-code --json']);

  const sent = deliveryCalls(ctx);
  assert.equal(sent.length, 3, '应回传 1 次 + 重试 2 次');
  const bodies = sent.map((call) => JSON.parse(call.body));
  assert.deepEqual(bodies[0], bodies[1], '重试必须用同一份凭据');
  assert.deepEqual(bodies[1], bodies[2], '重试必须用同一份凭据');
  assert.equal(bodies[0].assistId, ASSIST_SECRET);
  assert.equal(bodies[0].code, CODE_SECRET);
});

test('回传 3 次都失败时输出固定人工提示，且不打印验证码', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });
  setDeliverySequence(ctx, [
    { ok: false, error: '失败 1' },
    { ok: false, error: '失败 2' },
    { ok: false, error: '失败 3' },
  ]);

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, '交付失败不应影响心跳退出码');
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付凭据未能上报，请到后台人工处理'), true, '缺少固定人工提示');
  assert.equal(output.includes('交付：凭据已回传'), false, '失败时不应报告成功');

  assert.deepEqual(uuycInvocations(ctx), ['assist id --json', 'assist reset-code --json'], 'reset-code 只能执行一次');
  assert.equal(deliveryCalls(ctx).length, 3, '应回传 1 次 + 重试 2 次');
});

test('reset-code 失败时不重试、不回传凭据，也不影响心跳', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });

  const { result, output } = runAgent(ctx, [], { UUYC_RESET_FAIL: '1' });

  assert.equal(result.status, 0, 'CLI 失败不应影响心跳退出码');
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：刷新验证码失败，跳过本次交付'), true, '缺少固定失败事件');
  assert.equal(output.includes('交付凭据未能上报'), false, 'reset-code 失败时不应提示人工处理');
  assert.deepEqual(uuycInvocations(ctx), ['assist id --json', 'assist reset-code --json'], 'reset-code 只能执行一次');
  assert.equal(deliveryCalls(ctx).length, 0, '没有拿到验证码不应回传');
});

test('找不到 uuyc-cli 时只记固定事件，不影响心跳', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });

  const { result, output } = runAgent(ctx, [], {
    UUYC_CLI: toPosix(path.join(ctx.dir, 'no-such-uuyc-cli')),
  });

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：客户隔离重置已通过，继续交付'), true, '重置应已先通过');
  assert.equal(output.includes('交付：找不到可用的 uuyc-cli，跳过本次交付'), true, '缺少固定失败事件');
  assert.deepEqual(uuycInvocations(ctx), []);
  assert.equal(deliveryCalls(ctx).length, 0);
  assert.equal(resetCalls(ctx).length, 1, '重置结果应已上报');
  assert.equal(reportCalls(ctx).length, 1, '指标上报应照常发出');
});

test('凭据不出现在 stdout / stderr / 命令行参数里', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });

  const { result, output } = runAgent(ctx, []);
  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '输出');

  const calls = curlCalls(ctx);
  assert.equal(calls.length, 4, '应有心跳、预审、重置上报和凭据回传');
  for (const call of calls) {
    assertNoSecrets(call.args.join('\n'), '命令行参数');
    assertCurlAuth(call, '交付请求');
  }
  assertAuthFilesCleaned(calls, '交付请求');
  assertAuthConfigModes(calls, '交付请求');
  assert.equal(output.includes(TOKEN), false, '输出里出现了设备 token');

  // 凭据必须真的发出去了，只是只走请求体（curl 的 stdin），不落日志、不进参数。
  const sent = deliveryCalls(ctx);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.includes(ASSIST_SECRET), true);
  assert.equal(sent[0].body.includes(CODE_SECRET), true);
  assert.equal(sent[0].args.includes('--data-binary'), true);
  assert.equal(sent[0].args.includes('@-'), true, '回传体应从 stdin 交给 curl');
});

test('设备 token 只经 0600 -K 临时文件交给 curl，不在 argv 中，退出后清理', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true });

  const { result, output } = runAgent(ctx, []);
  assert.equal(result.status, 0, output);
  assert.equal(output.includes(TOKEN), false, '输出里出现了设备 token');

  const reports = reportCalls(ctx);
  assert.equal(reports.length, 1);
  const call = reports[0];
  assertCurlAuth(call, '心跳请求');
  assert.equal(call.args.includes('-K'), true, '认证头应通过 -K 配置文件交给 curl');
  assert.equal(path.basename(call.configPath), 'curl-auth.conf');
  assert.match(path.basename(path.dirname(call.configPath)), /^rent-agent-auth\./);
  // 认证配置在脚本运行时存在过（mock curl 读到了它），脚本退出后文件与私有目录都被清理。
  assert.equal(call.auth, EXPECTED_AUTH);
  assertAuthFilesCleaned([call], '心跳请求');
  assertAuthConfigModes([call], '心跳请求');
  // 请求体（指标）也不再放进 argv，只走 stdin。
  assert.equal(call.args.includes('--data-binary'), true);
  assert.equal(call.args.includes('@-'), true, '心跳请求体应从 stdin 交给 curl');
  const body = JSON.parse(call.body);
  assert.equal(body.deviceId, DEVICE_ID);
  assert.equal(body.agentVersion, '5.6.2');
  assert.deepEqual(Object.keys(body).sort(), ['agentVersion', 'deviceId', 'metrics']);
});

test('心跳响应完整内容不写日志：成功/认证失败/其他失败只记固定事件，失败也清理认证临时文件', { skip: skipNoBash }, (t) => {
  const cases = [
    {
      label: '成功',
      response: { ok: true, echo: RESPONSE_SECRET, risk: { level: 'ok', note: RESPONSE_SECRET } },
      status: 0,
      event: '上报结果：成功',
    },
    {
      label: '认证失败',
      response: { ok: false, error: '设备认证失败', debug: RESPONSE_SECRET },
      status: 2,
      event: '上报结果：设备认证失败',
    },
    {
      label: '其他失败',
      response: { ok: false, error: 'upstream error', debug: RESPONSE_SECRET },
      status: 1,
      event: '上报结果：失败',
    },
  ];

  for (const item of cases) {
    const ctx = createSandbox(t);
    setReport(ctx, item.response);
    const { result, output } = runAgent(ctx, []);

    assert.equal(result.status, item.status, `${item.label}: ${output}`);
    assert.equal(output.includes(item.event), true, `${item.label}: 缺少固定结果事件`);
    assert.equal(output.includes(RESPONSE_SECRET), false, `${item.label}: 完整响应被写进了日志/输出`);
    assert.equal(output.includes('"debug"'), false, `${item.label}: 响应字段被写进了日志/输出`);
    assert.equal(output.includes(TOKEN), false, `${item.label}: 输出里出现了设备 token`);
    assertNoSecrets(output, item.label);

    const calls = curlCalls(ctx);
    assert.equal(calls.length, 1, `${item.label}: 失败/成功都只应发一次心跳`);
    assertCurlAuth(calls[0], item.label);
    assertAuthFilesCleaned(calls, item.label);
    assertAuthConfigModes(calls, item.label);
    assert.deepEqual(deliveryCalls(ctx), [], `${item.label}: 失败不应触发交付`);
    assert.deepEqual(resetCalls(ctx), [], `${item.label}: 失败不应触发重置`);
    assert.deepEqual(uuycInvocations(ctx), [], `${item.label}: 失败不应触碰 UU 凭据`);
  }
});

test('token 含 curl 配置/请求头不安全字符时 fail closed：不发请求、不打印 token', { skip: skipNoBash }, (t) => {
  const badTokens = [
    'TOKEN_SECRET"injected',
    'TOKEN_SECRET\nheader = "X-Injected: 1"',
    'TOKEN_SECRET\\escaped',
    'TOKEN_SECRET with-space',
    'TOKEN_SECRET;command',
  ];
  for (const badToken of badTokens) {
    const ctx = createSandbox(t);
    setReport(ctx, { ok: true });
    const { result, output } = runAgent(ctx, [], { RENT_DEVICE_TOKEN: badToken });
    assert.equal(result.status, 1, `应拒绝不安全 token（${JSON.stringify(badToken)}）：${output}`);
    assert.equal(output.includes('认证配置初始化失败，跳过本次上报'), true, '缺少固定初始化失败事件');
    assert.equal(output.includes('TOKEN_SECRET'), false, '输出里出现了设备 token');
    assert.equal(output.includes('injected'), false, '输出里出现了 token 片段');
    assert.deepEqual(curlCalls(ctx), [], '不安全 token 不应发起任何 curl 请求（含 mock 记录）');
    assert.deepEqual(orderLines(ctx), [], '不安全 token 不应触发重置/交付');
  }
});

test('认证临时目录创建失败时不上报、不打印 token', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true });
  const { result, output } = runAgent(ctx, [], {
    TMPDIR: toPosix(path.join(ctx.dir, 'no-such-tmpdir')),
  });
  assert.equal(result.status, 1, output);
  assert.equal(output.includes('认证配置初始化失败，跳过本次上报'), true);
  assert.equal(output.includes(TOKEN), false, '输出里出现了设备 token');
  assert.deepEqual(curlCalls(ctx), []);
  assert.deepEqual(orderLines(ctx), []);
});

// ---------- 交付前客户隔离重置 ----------
const DELIVERY = { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' };

test('交付前先执行客户隔离重置并上报，通过后才按顺序碰 UU 凭据', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: DELIVERY });
  setResetResult(ctx, { passed: true, items: RESET_ITEMS, reason: RESET_REASON_OK });

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：客户隔离重置已通过，继续交付'), true, '缺少重置通过事件');
  assert.equal(output.includes('交付：客户隔离重置未通过，放弃本次交付'), false);
  assert.equal(output.includes('交付：重置结果上报失败，放弃本次交付'), false);

  // 顺序：心跳 → 重置脚本 → 重置上报 → assist id → reset-code → 凭据回传
  assert.deepEqual(orderLines(ctx), [
    `curl ${BASE}/rent/api/device/report`,
    'reset-script --dry-run --wipe-user-data',
    `curl ${BASE}/rent/api/device/reset-review`,
    'reset-script --apply --wipe-user-data',
    `curl ${BASE}/rent/api/device/reset`,
    'uuyc assist id --json',
    'uuyc assist reset-code --json',
    `curl ${BASE}/rent/api/device/delivery`,
  ]);

  const resets = resetCalls(ctx);
  assert.equal(resets.length, 1, '应只上报一次重置结果');
  assert.deepEqual(JSON.parse(resets[0].body), {
    deviceId: DEVICE_ID,
    deliveryId: DELIVERY.deliveryId,
    passed: true,
    items: RESET_ITEMS,
    reason: RESET_REASON_OK,
    agentVersion: '5.6.2',
    scriptVersion: 'reset-2026-12-24-preserveremote',
  });
  assertCurlAuth(resets[0], '重置上报');
  assert.equal(resets[0].args.includes('--data-binary'), true);
  assert.equal(resets[0].args.includes('@-'), true, '重置上报体应从 stdin 交给 curl');
});

test('重置未通过时仍上报结果，但不碰 UU 凭据、不回传，退出码 0', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: DELIVERY });
  setResetResult(ctx, { passed: false, items: [], reason: '残留校验失败' });

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, '重置失败不应影响心跳退出码');
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：客户隔离重置未通过，放弃本次交付'), true, '缺少固定放弃事件');
  assert.equal(output.includes('交付：客户隔离重置已通过'), false, '不应报告重置通过');
  assert.equal(output.includes('交付：凭据已回传'), false, '不应回传凭据');

  const resets = resetCalls(ctx);
  assert.equal(resets.length, 1, '确认未通过也应上报');
  const body = JSON.parse(resets[0].body);
  assert.equal(body.passed, false);
  assert.equal(body.reason, '残留校验失败');
  assert.deepEqual(body.items, []);
  assert.equal(body.agentVersion, '5.6.2');
  assert.equal(body.scriptVersion, 'reset-2026-12-24-preserveremote');

  assert.deepEqual(uuycInvocations(ctx), [], '重置未通过不应碰 UU 凭据');
  assert.equal(deliveryCalls(ctx).length, 0, '重置未通过不应回传凭据');
  assert.deepEqual(orderLines(ctx), [
    `curl ${BASE}/rent/api/device/report`,
    'reset-script --dry-run --wipe-user-data',
    `curl ${BASE}/rent/api/device/reset-review`,
    'reset-script --apply --wipe-user-data',
    `curl ${BASE}/rent/api/device/reset`,
  ]);
});

for (const scenario of [
  { label: 'curl 失败', response: '__CURL_FAIL__' },
  { label: '服务端返回 ok:false', response: { ok: false, error: 'reject' } },
]) {
  test(`重置结果上报失败（${scenario.label}）时放弃交付，不碰 UU 凭据`, (t) => {
    const ctx = createSandbox(t);
    setReport(ctx, { ok: true, delivery: DELIVERY });
    setResetSequence(ctx, [scenario.response]);

    const { result, output } = runAgent(ctx, []);

    assert.equal(result.status, 0, '上报失败不应影响心跳退出码');
    assertNoSecrets(output, '交付输出');
    assert.equal(output.includes('交付：重置结果上报失败，放弃本次交付'), true, '缺少固定放弃事件');
    assert.equal(output.includes('交付：客户隔离重置已通过'), false, '不应继续交付');
    assert.equal(output.includes('交付：凭据已回传'), false, '不应回传凭据');

    assert.equal(resetCalls(ctx).length, 1, '应尝试上报一次重置结果');
    assert.deepEqual(uuycInvocations(ctx), [], '上报失败不应碰 UU 凭据');
    assert.equal(deliveryCalls(ctx).length, 0, '上报失败不应回传凭据');
  });
}

test('找不到重置脚本时记固定事件、上报合成失败结果并放弃交付', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: DELIVERY });

  const { result, output } = runAgent(ctx, [], {
    RESET_SCRIPT: toPosix(path.join(ctx.dir, 'no-such-reset-macos.sh')),
  });

  assert.equal(result.status, 0, '缺少重置脚本不应影响心跳退出码');
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：找不到客户隔离重置脚本，放弃本次交付'), true, '缺少固定失败事件');
  assert.equal(output.includes('交付：客户隔离重置已通过'), false);
  assert.equal(output.includes('交付：凭据已回传'), false);

  assert.deepEqual(uuycInvocations(ctx), [], '缺少重置脚本不应碰 UU 凭据');
  assert.equal(deliveryCalls(ctx).length, 0, '缺少重置脚本不应回传凭据');
  const resets = resetCalls(ctx);
  assert.equal(resets.length, 1, '应上报合成的失败结果');
  assert.deepEqual(JSON.parse(resets[0].body), {
    deviceId: DEVICE_ID,
    deliveryId: DELIVERY.deliveryId,
    passed: false,
    items: [],
    reason: 'reset script missing',
    agentVersion: '5.6.2',
    scriptVersion: 'reset-2026-12-24-preserveremote',
  });
});

test('脚本保持 bash 3.2 兼容（不含 bash 4+ 专有语法）', { skip: skipNoBash }, () => {
  const source = fs.readFileSync(AGENT, 'utf8');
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

  const syntax = spawnSync(BASH, ['-n', AGENT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('静态检查：设备 token 不经 curl argv、完整响应不进日志、认证临时文件有 trap 清理', () => {
  const source = fs.readFileSync(AGENT, 'utf8');
  // 任何 curl 都不得把 Bearer token 作为 -H 参数；认证头只能出现在 0600 -K 配置文件里。
  assert.equal(source.includes('Authorization: Bearer ${RENT_DEVICE_TOKEN}'), false, '仍有 token 进 curl argv');
  assert.equal(/curl[\s\S]{0,200}-H\s+"Authorization:/i.test(source), false, 'curl -H 里仍有 Authorization');
  assert.equal(/-H\s+"Authorization:/i.test(source), false, '脚本里仍有 Authorization 请求头参数');
  assert.equal(source.includes('Bearer ${RENT_DEVICE_TOKEN}'), false, '仍有 Bearer token 插值');
  const kUses = (source.match(/-K "\$AUTH_CONFIG"/g) || []).length;
  assert.equal(kUses, 8, '8 处认证 curl 调用都应使用 -K "$AUTH_CONFIG"');
  // 心跳响应原文（$resp）不得出现在 log/echo 输出里。
  assert.equal(source.includes('log "上报结果：$resp"'), false, '仍在把完整心跳响应写日志');
  assert.equal(/log[^\n]*\$\{?resp\}?/.test(source), false, '仍有日志引用响应变量');
  assert.equal(/echo[^\n]*\$\{?resp\}?/.test(source), false, '仍有 echo 输出响应变量');
  // 认证配置 0600、私有目录 0700，正常退出/信号通过 trap 清理。
  assert.match(source, /umask 077/);
  assert.match(source, /chmod 700 "\$AUTH_TMP_DIR"/);
  assert.match(source, /chmod 600 "\$AUTH_CONFIG"/);
  assert.match(source, /trap cleanup_auth_tmp EXIT/);
  assert.match(source, /trap 'cleanup_auth_tmp; exit 143' TERM/);
  assert.match(source, /trap 'cleanup_auth_tmp; exit 130' INT/);
  assert.match(source, /mktemp -d "\$\{TMPDIR:-\/tmp\}\/rent-agent-auth\.XXXXXX"/);
});

test('--uu-check：已登录时只打印打码后的协助 ID，不上报、不重置', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const run = runAgent(ctx, ['--uu-check']);
  assert.equal(run.result.status, 0, run.output);
  assert.match(run.output, /OK：UU 已登录/);
  assert.ok(run.output.includes(ASSIST_SECRET.slice(0, 4)), '应显示前 4 位：' + run.output);
  assert.equal(run.output.includes(ASSIST_SECRET), false, '不能打印完整协助 ID');
  // 只读：不发心跳、不跑重置、不刷新验证码
  const calls = fs.existsSync(ctx.files.calls) ? fs.readFileSync(ctx.files.calls, 'utf8') : '';
  assert.equal(calls.includes('/rent/api/device/'), false, '不该发任何设备接口请求');
  const uuycLog = fs.existsSync(ctx.files.uuycLog) ? fs.readFileSync(ctx.files.uuycLog, 'utf8') : '';
  assert.equal(/reset-code/.test(uuycLog), false, '不该刷新验证码');
});

test('--uu-check：没登录（CLI 失败）时明确说没登录，退出非零', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const run = runAgent(ctx, ['--uu-check'], { UUYC_ASSIST_FAIL: '1' });
  assert.notEqual(run.result.status, 0, run.output);
  assert.match(run.output, /UU 未登录或 CLI 调用失败/);
  assert.equal(run.output.includes('OK：UU 已登录'), false);
});

test('--uu-check：找不到 uuyc-cli 时提示路径，不装作已登录', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const run = runAgent(ctx, ['--uu-check'], { UUYC_CLI: toPosix(path.join(ctx.dir, 'no-such-uuyc')) });
  assert.equal(run.result.status, 2, run.output);
  assert.match(run.output, /找不到可执行的 uuyc-cli/);
});
test('交付时默认带 --wipe-user-data（连租客文件一起清）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: "0123456789abcdef", orderId: "fedcba9876543210" } });
  setDeliverySequence(ctx, [{ ok: true, deviceId: DEVICE_ID, deliveryId: "0123456789abcdef", orderId: "fedcba9876543210" }]);
  runAgent(ctx);
  const order = fs.existsSync(ctx.files.order) ? fs.readFileSync(ctx.files.order, 'utf8') : '';
  assert.match(order, /reset-script --apply --wipe-user-data/, '应带上 --wipe-user-data：' + order);
});

test('RESET_WIPE_USER_DATA=0 时只清登录态/会话（不带 --wipe-user-data）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: "0123456789abcdef", orderId: "fedcba9876543210" } });
  setDeliverySequence(ctx, [{ ok: true, deviceId: DEVICE_ID, deliveryId: "0123456789abcdef", orderId: "fedcba9876543210" }]);
  runAgent(ctx, [], { RESET_WIPE_USER_DATA: '0' });
  const order = fs.existsSync(ctx.files.order) ? fs.readFileSync(ctx.files.order, 'utf8') : '';
  assert.doesNotMatch(order, /--wipe-user-data/, '设了 0 就不该带这个参数：' + order);
  assert.match(order, /reset-script --apply/, '但 --apply 仍要有');
});
// ---------- 交付收尾（RESET_HANDOVER，可选） ----------
const HANDOVER_DELIVERY = { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' };

function handoverInvocations(ctx) {
  if (!fs.existsSync(ctx.files.handoverLog)) return [];
  return fs
    .readFileSync(ctx.files.handoverLog, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function prepareSuccessfulDelivery(ctx) {
  setReport(ctx, { ok: true, delivery: HANDOVER_DELIVERY });
  setDeliverySequence(ctx, [{ ok: true, deliveryState: 'done' }]);
}

test('RESET_HANDOVER=1：凭据回传成功后才调用 handover --apply，并把重置结果传过去', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  prepareSuccessfulDelivery(ctx);

  const { result, output } = runAgent(ctx, [], { RESET_HANDOVER: '1' });

  assert.equal(result.status, 0, output);
  assert.equal(output.includes('交付：凭据已回传，后台会发给客户'), true);
  assert.equal(output.includes('交付收尾：已发起重启，本轮代理退出'), true, '缺少收尾重启事件');

  const invocations = handoverInvocations(ctx);
  assert.ok(invocations.some((line) => line.includes('reset-json-ok')), `handover 没拿到合法重置结果：${invocations.join(';')}`);
  const order = orderLines(ctx);
  assert.ok(order.length > 0);
  assert.match(order[order.length - 1], /^handover --apply --reset-json /, '收尾必须是最后一步，且带 --apply');
  // 收尾前必须已经回传凭据
  assert.equal(order.some((line) => line.includes('/rent/api/device/delivery')), true);
});

test('RESET_HANDOVER 默认关闭：不调用 handover（与旧版行为一致）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  prepareSuccessfulDelivery(ctx);

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assert.deepEqual(handoverInvocations(ctx), [], '没开 RESET_HANDOVER 不应执行收尾');
  assert.equal(output.includes('交付收尾：'), false);
  assert.equal(orderLines(ctx).some((line) => line.startsWith('handover ')), false);
});

test('凭据回传全部失败时不调用 handover（避免每次心跳都重启一次）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: HANDOVER_DELIVERY });
  setDeliverySequence(ctx, [{ ok: false }, { ok: false }, { ok: false }]);

  const { result, output } = runAgent(ctx, [], { RESET_HANDOVER: '1' });

  assert.equal(result.status, 0, output);
  assert.equal(output.includes('交付凭据未能上报，请到后台人工处理'), true);
  assert.deepEqual(handoverInvocations(ctx), [], '交付没完成就不该收尾重启');
});

test('RESET_HANDOVER=dry-run：调用 handover 但不带 --apply、不重启', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  prepareSuccessfulDelivery(ctx);

  const { result, output } = runAgent(ctx, [], { RESET_HANDOVER: 'dry-run' });

  assert.equal(result.status, 0, output);
  assert.equal(output.includes('交付收尾：前置检查通过，未发起重启'), true, '缺少 dry-run 收尾事件');
  const invocations = handoverInvocations(ctx);
  const order = orderLines(ctx);
  const handoverLine = order.find((line) => line.startsWith('handover '));
  assert.ok(handoverLine, '应调用 handover');
  assert.equal(handoverLine.includes('--apply'), false, 'dry-run 不应带 --apply');
  assert.equal(invocations.some((line) => line.includes('reset-json-ok')), true);
});

test('RESET_HANDOVER_NO_REBOOT=1 时给 handover 传 --no-reboot', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  prepareSuccessfulDelivery(ctx);

  runAgent(ctx, [], { RESET_HANDOVER: '1', RESET_HANDOVER_NO_REBOOT: '1' });
  const handoverLine = orderLines(ctx).find((line) => line.startsWith('handover '));
  assert.ok(handoverLine, '应调用 handover');
  assert.equal(handoverLine.includes('--no-reboot'), true, '应带上 --no-reboot');
});

// ---------- 换新凭据（到期 / 退租 / 退款后重置 UU 验证码） ----------
const ROTATE = { orderId: '0123456789abcdef', reason: 'expired' };

test('心跳响应带 rotate：调一次 assist reset-code 换新码，再 POST /device/rotate 确认（顺序断言）', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, risk: { level: 'ok' }, rotate: ROTATE });

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '换新凭据输出');
  assert.equal(output.includes('换新凭据：已换新码'), true, '缺少「已换新码」固定事件');
  assert.equal(output.includes('换新凭据：新码已生效并上报'), true, '缺少确认成功事件');

  // 顺序：心跳 → reset-code → 确认 POST
  assert.deepEqual(orderLines(ctx), [
    `curl ${BASE}/rent/api/device/report`,
    'uuyc assist reset-code --json',
    `curl ${BASE}/rent/api/device/rotate`,
  ]);
  assert.deepEqual(uuycInvocations(ctx), ['assist reset-code --json'], '只应执行一次 reset-code');

  const rotates = rotateCalls(ctx);
  assert.equal(rotates.length, 1, '换码成功后应确认一次');
  assert.deepEqual(JSON.parse(rotates[0].body), { deviceId: DEVICE_ID, rotated: true });
  assertCurlAuth(rotates[0], '换码确认');
  assert.equal(rotates[0].args.includes('--data-binary'), true);
  assert.equal(rotates[0].args.includes('@-'), true, '确认体应从 stdin 交给 curl');
  // 新验证码只留在 UU 端，绝不打印
  assert.equal(output.includes(CODE_SECRET), false, '不能打印新验证码');
});

test('心跳响应不带 rotate：不调 reset-code、不 POST rotate', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, risk: { level: 'ok' } });

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '心跳输出');
  assert.deepEqual(uuycInvocations(ctx), [], '没有 rotate 不应调用 uuyc-cli');
  assert.equal(rotateCalls(ctx).length, 0, '没有 rotate 不应 POST /device/rotate');
  assert.deepEqual(orderLines(ctx), [`curl ${BASE}/rent/api/device/report`]);
});

test('reset-code 失败：重试 3 次后上报 rotated:false，下一次心跳仍能正常换码并确认', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, risk: { level: 'ok' }, rotate: ROTATE });
  // 两次心跳共用响应序列：第一次失败上报、第二次成功确认各拿一行
  setRotateSequence(ctx, [{ ok: true }, { ok: true }]);

  // 第一次心跳：reset-code 一直失败
  const first = runAgent(ctx, [], { UUYC_RESET_FAIL: '1' });
  assert.equal(first.result.status, 0, '换码失败不应影响心跳退出码');
  assertNoSecrets(first.output, '换码失败输出');
  assert.equal(first.output.includes('换新凭据：已换新码'), false, '失败时不应报告已换新码');
  assert.equal(first.output.includes('换新凭据：刷新验证码失败，上报失败结果'), true, '缺少固定失败事件');
  // 单轮最多 3 次尝试（首次 + 2 次重试），不无限刷请求
  assert.deepEqual(uuycInvocations(ctx), [
    'assist reset-code --json',
    'assist reset-code --json',
    'assist reset-code --json',
  ]);
  const failed = rotateCalls(ctx);
  assert.equal(failed.length, 1, '失败应上报一次');
  const failedBody = JSON.parse(failed[0].body);
  assert.equal(failedBody.deviceId, DEVICE_ID);
  assert.equal(failedBody.rotated, false);
  assert.equal(typeof failedBody.error, 'string');
  assert.equal(failedBody.error.length > 0, true, '失败要带 error 说明');
  assertCurlAuth(failed[0], '换码失败上报');

  // 第二次心跳：服务端保留了待办（rotate 还在），这次 reset-code 成功 → 确认 rotated:true
  fs.rmSync(ctx.files.uuycLog, { force: true });
  const second = runAgent(ctx, []);
  assert.equal(second.result.status, 0, second.output);
  assertNoSecrets(second.output, '第二次心跳输出');
  assert.equal(second.output.includes('换新凭据：已换新码'), true, '第二次应换码成功');
  assert.deepEqual(uuycInvocations(ctx), ['assist reset-code --json']);
  const rotates = rotateCalls(ctx);
  assert.equal(rotates.length, 2, '第二次心跳应再确认一次');
  assert.deepEqual(JSON.parse(rotates[1].body), { deviceId: DEVICE_ID, rotated: true });
});

test('同一轮心跳同时有 delivery 与 rotate：交付换过新码后直接确认，不再重复 reset-code', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, {
    ok: true,
    delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' },
    rotate: { orderId: 'fedcba9876543210', reason: 'refunded' },
  });
  setDeliverySequence(ctx, [{ ok: true, deliveryState: 'done' }]);

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '交付+换新输出');
  // 交付的 reset-code 已经换过一次新码：不能再调一次把刚回传的新码刷掉
  assert.deepEqual(uuycInvocations(ctx), ['assist id --json', 'assist reset-code --json']);
  const rotates = rotateCalls(ctx);
  assert.equal(rotates.length, 1, '应直接确认旧码已失效');
  assert.deepEqual(JSON.parse(rotates[0].body), { deviceId: DEVICE_ID, rotated: true });
  // 顺序：心跳 → 重置 → assist id → reset-code → 回传凭据 → 确认换新凭据
  assert.deepEqual(orderLines(ctx), [
    `curl ${BASE}/rent/api/device/report`,
    'reset-script --dry-run --wipe-user-data',
    `curl ${BASE}/rent/api/device/reset-review`,
    'reset-script --apply --wipe-user-data',
    `curl ${BASE}/rent/api/device/reset`,
    'uuyc assist id --json',
    'uuyc assist reset-code --json',
    `curl ${BASE}/rent/api/device/delivery`,
    `curl ${BASE}/rent/api/device/rotate`,
  ]);
});

test('换码成功后确认上报失败：只重试 POST、不再刷新验证码，心跳退出码仍是 0', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, rotate: { orderId: '0123456789abcdef', reason: 'finished' } });
  setRotateSequence(ctx, [{ ok: false, error: '临时失败' }, { ok: false, error: '还失败' }, { ok: false, error: '仍失败' }]);

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, '确认失败不应影响心跳退出码');
  assertNoSecrets(output, '换新凭据输出');
  assert.equal(output.includes('换新凭据：已换新码'), true);
  assert.equal(output.includes('换新凭据：新码已生效，但结果上报失败，下次心跳重试'), true, '应说明下次心跳会重试');
  assert.deepEqual(uuycInvocations(ctx), ['assist reset-code --json'], '确认失败不能重新刷新验证码');
  const rotates = rotateCalls(ctx);
  assert.equal(rotates.length, 3, '确认最多尝试 3 次');
  for (const call of rotates) {
    assert.deepEqual(JSON.parse(call.body), { deviceId: DEVICE_ID, rotated: true }, '重试只重复 POST，且都带同一确认体');
  }
});

test('换新凭据时找不到 uuyc-cli：上报 rotated:false，心跳退出码仍是 0', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, rotate: ROTATE });

  const { result, output } = runAgent(ctx, [], {
    UUYC_CLI: toPosix(path.join(ctx.dir, 'no-such-uuyc-cli')),
  });

  assert.equal(result.status, 0, '缺少 uuyc-cli 不应影响心跳退出码');
  assertNoSecrets(output, '换新凭据输出');
  assert.equal(output.includes('换新凭据：已换新码'), false);
  assert.deepEqual(uuycInvocations(ctx), []);
  const rotates = rotateCalls(ctx);
  assert.equal(rotates.length, 1);
  const body = JSON.parse(rotates[0].body);
  assert.equal(body.deviceId, DEVICE_ID);
  assert.equal(body.rotated, false);
  assert.match(body.error, /uuyc-cli/);
});

// ---------- 自有 RustDesk 主路径 ----------
test('自有远控交付：先读取真实ID并在本机设置随机验证码，成功后才回传 Server', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });
  const { result, output } = runAgent(ctx, [], { REMOTE_PROVIDER: 'rustdesk' });
  assert.equal(result.status, 0, output);
  assert.equal(output.includes('交付：凭据已回传，后台会发给客户'), true);
  assert.equal(output.includes('a1b2c3d4e5f6'), false, '新验证码不能写输出/日志');
  assert.deepEqual(uuycInvocations(ctx), [], '自有远控主路径不应调用 UU');
  const log = fs.readFileSync(ctx.files.rustdeskLog, 'utf8');
  assert.match(log, /--get-id/);
  assert.match(log, /--password a1b2c3d4e5f6/);
  assert.equal(fs.readFileSync(ctx.files.rustdeskPasswordLog, 'utf8').trim(), 'a1b2c3d4e5f6');
  const sent = deliveryCalls(ctx);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].body), {
    deviceId: DEVICE_ID,
    deliveryId: '0123456789abcdef',
    provider: 'rustdesk',
    rustdeskId: '123456789',
    rustdeskPassword: 'a1b2c3d4e5f6',
  });
});

test('自有远控交付：RustDesk未确认写入时不回传凭据、不调用UU', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });
  const { result, output } = runAgent(ctx, [], { REMOTE_PROVIDER: 'rustdesk', RUSTDESK_SET_FAIL: '1' });
  assert.equal(result.status, 0, output);
  assert.equal(output.includes('交付：写入 RustDesk 验证码失败，跳过本次交付'), true);
  assert.equal(deliveryCalls(ctx).length, 0);
  assert.deepEqual(uuycInvocations(ctx), []);
});

test('自有远控轮换：到期/退租时改本机RustDesk密码并确认rotated，不泄露新码', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, rotate: { orderId: 'fedcba9876543210', reason: 'expired' } });
  const { result, output } = runAgent(ctx, [], { REMOTE_PROVIDER: 'rustdesk' });
  assert.equal(result.status, 0, output);
  assert.equal(output.includes('a1b2c3d4e5f6'), false);
  const log = fs.readFileSync(ctx.files.rustdeskLog, 'utf8');
  assert.match(log, /--password a1b2c3d4e5f6/);
  assert.deepEqual(uuycInvocations(ctx), []);
  const rotates = rotateCalls(ctx);
  assert.equal(rotates.length, 1);
  assert.deepEqual(JSON.parse(rotates[0].body), { deviceId: DEVICE_ID, provider: 'rustdesk', rotated: true });
});

test('固定 RustDesk 密码交付：回传配置值、不随机改本机密码', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });
  const fixed = 'FixedPass2026';
  const { result, output } = runAgent(ctx, [], { REMOTE_PROVIDER: 'rustdesk', RUSTDESK_STATIC_PASSWORD: fixed });
  assert.equal(result.status, 0, output);
  assert.equal(output.includes(fixed), false, '固定密码不能出现在日志');
  const rustdeskLog = fs.existsSync(ctx.files.rustdeskLog) ? fs.readFileSync(ctx.files.rustdeskLog, 'utf8') : '';
  assert.match(rustdeskLog, /--get-id/);
  assert.equal(rustdeskLog.includes('--password'), false, '固定密码模式不能在交付时重写本机密码');
  assert.equal(fs.existsSync(ctx.files.rustdeskPasswordLog), false, '不能调用只接受随机格式的密码写入');
  const sent = deliveryCalls(ctx);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].body), {
    deviceId: DEVICE_ID, deliveryId: '0123456789abcdef', provider: 'rustdesk',
    rustdeskId: '123456789', rustdeskPassword: fixed,
  });
});

test('固定 RustDesk 密码轮换：确认待办但密码保持不变', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, rotate: { orderId: 'fedcba9876543210', reason: 'expired' } });
  const fixed = 'FixedPass2026';
  const { result, output } = runAgent(ctx, [], { REMOTE_PROVIDER: 'rustdesk', RUSTDESK_STATIC_PASSWORD: fixed });
  assert.equal(result.status, 0, output);
  assert.equal(output.includes(fixed), false);
  const rustdeskLog = fs.existsSync(ctx.files.rustdeskLog) ? fs.readFileSync(ctx.files.rustdeskLog, 'utf8') : '';
  assert.equal(rustdeskLog.includes('--password'), false, '轮换不能覆盖固定永久密码');
  assert.equal(fs.existsSync(ctx.files.rustdeskPasswordLog), false);
  const rotates = rotateCalls(ctx);
  assert.equal(rotates.length, 1);
  assert.deepEqual(JSON.parse(rotates[0].body), { deviceId: DEVICE_ID, provider: 'rustdesk', rotated: true });
});

test('固定 RustDesk 密码格式非法：交付不生成随机密码也不回传', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });
  const { result, output } = runAgent(ctx, [], { REMOTE_PROVIDER: 'rustdesk', RUSTDESK_STATIC_PASSWORD: 'bad-pass' });
  assert.equal(result.status, 0, output);
  assert.equal(deliveryCalls(ctx).length, 0);
  const rustdeskLog = fs.existsSync(ctx.files.rustdeskLog) ? fs.readFileSync(ctx.files.rustdeskLog, 'utf8') : '';
  assert.equal(rustdeskLog.includes('--password'), false);
});

test('固定 RustDesk 密码恢复：忽略管理员临时密码，保持现有永久密码', { skip: skipNoBash }, (t) => {
  const ctx = createSandbox(t);
  const fixed = 'FixedPass2026';
  setReport(ctx, { ok: true, recover: { password: 'RecoverPass2026' } });
  const { result, output } = runAgent(ctx, [], { REMOTE_PROVIDER: 'rustdesk', RUSTDESK_STATIC_PASSWORD: fixed });
  assert.equal(result.status, 0, output);
  assert.equal(output.includes(fixed), false);
  assert.equal(output.includes('RecoverPass2026'), false);
  const rustdeskLog = fs.existsSync(ctx.files.rustdeskLog) ? fs.readFileSync(ctx.files.rustdeskLog, 'utf8') : '';
  assert.equal(rustdeskLog.includes('--password'), false, '固定密码模式下恢复下发不能覆盖永久密码');
});
