const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const AGENT = path.join(__dirname, 'rent-agent.sh');
// 找一个真能跑的 bash：Windows 上 `bash` 往往指向 WSL 存根（没装发行版会直接报错），
// 这时退到 Git Bash；都不可用就整组 skip，而不是假装通过。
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

// 假的凭据：故意做得不像真值，方便断言它们没有出现在任何输出里。
const DEVICE_ID = 'test-device';
const TOKEN = 'TOKEN_SECRET';
const ASSIST_SECRET = 'ASSTID_SECRET_7f3a';
const CODE_SECRET = 'CODE_SECRET_9c1b';

function toPosix(file) {
  return file.replace(/\\/g, '/');
}

function writeExecutable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
}

// 假 jq：只实现脚本实际用到的最小 jq 子集（-n --arg/--argjson、-R、-s、-r ".a.b // empty"、"."），
// 这样测试不需要安装 jq，也不依赖真实系统。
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
  local calls="$MOCK_CALLS" url="" body="" want_body=0 arg count line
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
    if [[ "$arg" == '--data-binary' ]]; then want_body=1; continue; fi
    url="$arg"
  done
  printf 'URL %s\n' "$url" >> "$calls"
  printf 'BODY %s\n' "$body" >> "$calls"
  printf 'END_CALL\n' >> "$calls"
  case "$url" in
    */rent/api/device/report)
      cat "$MOCK_REPORT_FILE"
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
    *)
      printf '{"ok":false,"error":"unexpected url"}'
      ;;
  esac
}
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
    uuycLog: path.join(dir, 'uuyc.log'),
    assist: path.join(dir, 'assist.json'),
    reset: path.join(dir, 'reset.json'),
    jq: path.join(dir, 'jq.cjs'),
    uuyc: path.join(dir, 'uuyc-cli'),
    bashEnv: path.join(dir, 'bash-env.sh'),
  };
  fs.writeFileSync(files.report, '{"ok":true,"risk":{"level":"ok"}}');
  fs.writeFileSync(files.delivery, '{"ok":true,"deliveryState":"done"}\n');
  fs.writeFileSync(files.assist, JSON.stringify({ code: 0, data: { assistId: ASSIST_SECRET } }));
  fs.writeFileSync(files.reset, JSON.stringify({ code: 0, data: { code: CODE_SECRET } }));
  fs.writeFileSync(files.jq, FAKE_JQ);
  fs.writeFileSync(files.bashEnv, FAKE_BASH_ENV);
  writeExecutable(files.uuyc, FAKE_UUYC);

  return { dir, script, files };
}

function baseEnv(ctx, overrides) {
  return {
    ...process.env,
    MSYS_NO_PATHCONV: '1',
    BASH_ENV: toPosix(ctx.files.bashEnv),
    RENT_DEVICE_ID: DEVICE_ID,
    RENT_DEVICE_TOKEN: TOKEN,
    RENT_API_BASE: 'https://example.invalid',
    UUYC_CLI: toPosix(ctx.files.uuyc),
    JQ_JS: toPosix(ctx.files.jq),
    MOCK_REPORT_FILE: toPosix(ctx.files.report),
    MOCK_DELIVERY_FILE: toPosix(ctx.files.delivery),
    MOCK_DELIVERY_COUNT: toPosix(ctx.files.deliveryCount),
    MOCK_CALLS: toPosix(ctx.files.calls),
    UUYC_LOG: toPosix(ctx.files.uuycLog),
    UUYC_ASSIST_FILE: toPosix(ctx.files.assist),
    UUYC_RESET_FILE: toPosix(ctx.files.reset),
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
      current = { args: [], url: '', body: '' };
      section = 'args';
      continue;
    }
    if (!current) continue;
    if (line === 'END_ARGS') {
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

function assertNoSecrets(value, label) {
  assert.equal(value.includes(ASSIST_SECRET), false, `${label} 里出现了协助 ID`);
  assert.equal(value.includes(CODE_SECRET), false, `${label} 里出现了验证码`);
}

test('dry-run 只打印指标：不发请求、不读 UU 凭据、不输出 token', (t) => {
  const ctx = createSandbox(t);
  const { result, output } = runAgent(ctx, ['--dry-run']);

  assert.equal(result.status, 0, output);
  assert.equal(output.includes(TOKEN), false, '输出里出现了设备 token');
  assertNoSecrets(output, 'dry-run 输出');
  assert.deepEqual(Object.keys(JSON.parse(result.stdout)).sort(), ['agentVersion', 'deviceId', 'metrics']);

  assert.deepEqual(uuycInvocations(ctx), [], 'dry-run 不应调用 uuyc-cli');
  assert.deepEqual(curlCalls(ctx), [], 'dry-run 不应发请求');
});

test('心跳没有 delivery 时只上报指标，不调用 uuyc-cli', (t) => {
  const ctx = createSandbox(t);
  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assert.equal(output.includes(TOKEN), false, '输出里出现了设备 token');
  assertNoSecrets(output, '心跳输出');

  assert.deepEqual(uuycInvocations(ctx), [], '没有 delivery 不应调用 uuyc-cli');
  const reports = reportCalls(ctx);
  assert.equal(reports.length, 1, '应只发一次心跳');
  assert.equal(deliveryCalls(ctx).length, 0, '没有 delivery 不应回传凭据');

  const body = JSON.parse(reports[0].body);
  assert.deepEqual(Object.keys(body).sort(), ['agentVersion', 'deviceId', 'metrics']);
	assert.equal(body.agentVersion, '2');
  assert.equal(body.deviceId, DEVICE_ID);
  assert.deepEqual(
    Object.keys(body.metrics).sort(),
    ['connOut', 'cpu', 'diskTotal', 'diskUsed', 'mailPorts', 'mem', 'netRx', 'netTx', 'procs'].sort(),
  );
  assert.equal(body.metrics.cpu, 3);
  assert.equal(reports[0].args.includes(`Authorization: Bearer ${TOKEN}`), true, '请求头缺少设备 token');
});

test('有 delivery 时按顺序刷新一次验证码并回传凭据', (t) => {
  const ctx = createSandbox(t);
  const delivery = { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' };
  setReport(ctx, { ok: true, risk: { level: 'ok' }, delivery });

  const { result, output } = runAgent(ctx, []);

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：凭据已回传，后台会发给客户'), true, '缺少交付成功事件');

  // 顺序：assist id → reset-code，且各一次
  assert.deepEqual(uuycInvocations(ctx), ['assist id --json', 'assist reset-code --json']);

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
  assert.equal(sent[0].args.includes(`Authorization: Bearer ${TOKEN}`), true, '回传请求缺少设备 token');
});

test('回传失败重试用同一份凭据，不重复执行 reset-code', (t) => {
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

test('回传 3 次都失败时输出固定人工提示，且不打印验证码', (t) => {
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

test('reset-code 失败时不重试、不回传凭据，也不影响心跳', (t) => {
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

test('找不到 uuyc-cli 时只记固定事件，不影响心跳', (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });

  const { result, output } = runAgent(ctx, [], {
    UUYC_CLI: toPosix(path.join(ctx.dir, 'no-such-uuyc-cli')),
  });

  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '交付输出');
  assert.equal(output.includes('交付：找不到可用的 uuyc-cli，跳过本次交付'), true, '缺少固定失败事件');
  assert.deepEqual(uuycInvocations(ctx), []);
  assert.equal(deliveryCalls(ctx).length, 0);
  assert.equal(reportCalls(ctx).length, 1, '指标上报应照常发出');
});

test('凭据不出现在 stdout / stderr / 命令行参数里', (t) => {
  const ctx = createSandbox(t);
  setReport(ctx, { ok: true, delivery: { deliveryId: '0123456789abcdef', orderId: 'fedcba9876543210' } });

  const { result, output } = runAgent(ctx, []);
  assert.equal(result.status, 0, output);
  assertNoSecrets(output, '输出');

  const calls = curlCalls(ctx);
  assert.equal(calls.length, 2, '应有心跳 + 回传两次请求');
  for (const call of calls) {
    assertNoSecrets(call.args.join('\n'), '命令行参数');
  }

  // 凭据必须真的发出去了，只是只走请求体（curl 的 stdin），不落日志、不进参数。
  const sent = deliveryCalls(ctx);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.includes(ASSIST_SECRET), true);
  assert.equal(sent[0].body.includes(CODE_SECRET), true);
  assert.equal(sent[0].args.includes('--data-binary'), true);
  assert.equal(sent[0].args.includes('@-'), true, '回传体应从 stdin 交给 curl');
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
