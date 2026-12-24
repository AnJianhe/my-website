const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RESET = path.join(__dirname, 'reset-macos.sh');

// 找到一个真正能跑 bash 解释器的路径：Windows 上 `bash` 往往指向 WSL 存根（没装发行版会直接报错），
// 这时退到 Git Bash；两者都不可用时整组用例 skip，而不是假装通过。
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

// Git Bash 里 HOME 要用 /c/... 这种绝对路径；脚本会拒绝非绝对路径。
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

// 每个用例一份独立的临时 HOME；绝不使用真实用户主目录。
function createHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rent-reset-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  writeFile(path.join(home, '.ssh', 'sentinel'), 'ssh sentinel\n');
  writeFile(path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'x'), 'chrome profile\n');
  writeFile(path.join(home, 'Library', 'Keychains', 'login.keychain-db'), 'keychain entry\n');
  writeFile(path.join(home, '.rent-agent', 'rent-agent.env'), 'RENT_DEVICE_TOKEN=SHOULD_STAY\n');
  writeFile(path.join(home, '.zsh_history'), 'history\n');

  return { root, home, envHome: toMsysAbsolute(home) };
}

// 哨兵：任何模式下都不能被删掉（真实数据保护的核心断言）。
const SENTINELS = [
  '.ssh/sentinel',
  'Library/Application Support/Google/Chrome/x',
  'Library/Keychains/login.keychain-db',
  '.zsh_history',
  '.rent-agent/rent-agent.env',
];

function assertSentinelsExist(ctx) {
  for (const rel of SENTINELS) {
    assert.equal(fs.existsSync(path.join(ctx.home, rel)), true, `哨兵被删了：${rel}`);
  }
}

function resetEnv(ctx, overrides) {
  return {
    ...process.env,
    MSYS_NO_PATHCONV: '1',
    HOME: ctx.envHome,
    RESET_TARGET_USER: 'rent',
    ...overrides,
  };
}

function runReset(ctx, args, envOverrides) {
  const result = spawnSync(BASH, [toPosix(RESET), ...(args || [])], {
    env: resetEnv(ctx, envOverrides),
    encoding: 'utf8',
    timeout: 60000,
  });
  const stdout = result.stdout || '';
  const lines = stdout.split('\n');
  // 去掉末尾换行产生的空串，最后一行必须就是结果 JSON。
  const trimmed = lines.filter((line, index) => !(index === lines.length - 1 && line === ''));
  const lastLine = trimmed.length > 0 ? trimmed[trimmed.length - 1] : '';
  return { result, stdout, trimmed, lastLine, output: `${stdout}${result.stderr || ''}` };
}

function parseResult(run) {
  assert.ok(run.lastLine.trim() !== '', `stdout 最后一行不是 JSON：\n${run.output}`);
  return JSON.parse(run.lastLine);
}

function currentOsName() {
  const run = spawnSync(BASH, ['-c', 'uname -s'], { encoding: 'utf8' });
  return (run.stdout || '').trim();
}

test('reset-macos.sh 通过 bash -n 语法检查', { skip: skipNoBash }, () => {
  const syntax = spawnSync(BASH, ['-n', RESET], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('dry-run：只打印计划，最后一行 JSON 合法，passed:false，哨兵文件全部保留', { skip: skipNoBash }, (t) => {
  const ctx = createHome(t);
  const run = runReset(ctx, []);

  assert.equal(run.result.status, 0, run.output);

  const parsed = parseResult(run);
  assert.deepEqual(Object.keys(parsed).sort(), ['blocked', 'items', 'passed', 'reason', 'recreated', 'scriptVersion', 'sharedSkipped'], 'JSON 字段必须恰好是 passed/items/blocked/sharedSkipped/recreated/scriptVersion/reason');
  assert.equal(parsed.passed, false);
  assert.equal(typeof parsed.reason, 'string');
  assert.match(parsed.reason, /dry-run/, 'dry-run 的 reason 应说明未执行');
  assert.ok(Array.isArray(parsed.items), 'items 必须是数组');
  assert.ok(parsed.items.length > 0, '应列出计划清理的路径');
  assert.equal(parsed.items.some((item) => item.includes('Google')), false, '浏览器登录态保留');
  assert.equal(parsed.items.some((item) => item.includes('Keychains')), false, '必须保留整个 keychain');
  assert.ok(
    parsed.items.some((item) => item.endsWith('.ssh')),
    '应列出 ~/.ssh',
  );
  assert.equal(
    parsed.items.some((item) => item.includes('.rent-agent')),
    false,
    '受保护的 ~/.rent-agent 不应出现在清理项里',
  );
  for (const item of parsed.items) {
    assert.equal(typeof item, 'string', 'items 必须是纯文本');
    assert.ok(item.length <= 160, `单项超过 160 字符：${item}`);
  }

  // 人类可读计划必须在 JSON 之前，JSON 必须是最后一行。
  assert.ok(run.trimmed.length > 1, 'dry-run 应先打印计划再输出 JSON');
  assertSentinelsExist(ctx);
});

test('--apply 在非 macOS 上 fail closed：非零退出、passed:false、不删除任何东西', { skip: skipNoBash }, (t) => {
  const ctx = createHome(t);
  const run = runReset(ctx, ['--apply']);

  assert.notEqual(run.result.status, 0, '非 macOS 必须非零退出');

  const parsed = parseResult(run);
  assert.equal(parsed.passed, false);
  assert.deepEqual(parsed.items, [], '拒绝执行时 items 应为空');
  assert.equal(typeof parsed.reason, 'string');

  if (currentOsName() === 'Darwin') {
    // 本机测试机不会是 Darwin；万一在 macOS 上跑，账户/主目录校验也必须拦住。
    assert.match(parsed.reason, /租客账户不匹配|主目录无效/);
  } else {
    assert.match(parsed.reason, /macOS|Darwin|不支持/, '非 macOS 的 reason 应说明只支持 macOS');
  }

  assertSentinelsExist(ctx);
});

test('未知参数 fail closed：非零退出、JSON 合法、不删除任何东西', { skip: skipNoBash }, (t) => {
  const ctx = createHome(t);
  const run = runReset(ctx, ['--force-delete-everything']);

  assert.notEqual(run.result.status, 0, '未知参数必须非零退出');
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false);
  assert.match(parsed.reason, /未知参数/);
  assertSentinelsExist(ctx);
});

test('脚本保持 bash 3.2 兼容（不含 bash 4+ 专有语法）', { skip: skipNoBash }, () => {
  const source = fs.readFileSync(RESET, 'utf8');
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

  const syntax = spawnSync(BASH, ['-n', RESET], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});
test('--allow-blocked 被接受，不当成未知参数（非 macOS 上仍 fail closed）', (t) => {
  const ctx = createHome(t);
  const run = runReset(ctx, ['--apply', '--allow-blocked']);
  assert.notEqual(run.result.status, 0);
  const parsed = parseResult(run);
  assert.equal(parsed.passed, false);
  assert.doesNotMatch(String(parsed.reason), /未知参数/);
});

test('未知参数仍然被拒', (t) => {
  const ctx = createHome(t);
  const run = runReset(ctx, ['--nope']);
  assert.notEqual(run.result.status, 0);
  assert.match(String(parseResult(run).reason), /未知参数/);
});

test('Safari 容器自动重建不算残留，keychain 不列入清理', () => {
  const text = fs.readFileSync(RESET, 'utf8');
  // 真机发现：删掉 login.keychain-db 后 securityd 会立刻重建一个空壳，
  // containermanagerd 也会重建 Safari 容器；旧数据已清除，不该永久挡住交付。
  assert.ok(text.includes('is_self_healing_path'));
  assert.ok(text.includes('Library/Keychains" |'));
  assert.ok(text.includes('Library/Containers/com.apple.Safari'));
  assert.ok(text.includes('RECREATED+=("$p")'));
  assert.ok(text.includes('"recreated":%s'));
});

test('AI 工具只清登录态与会话，不删整个目录', () => {
  const text = fs.readFileSync(RESET, 'utf8');
  assert.ok(text.includes('.codex/auth.json'));
  assert.ok(text.includes('.codex/sessions'));
  assert.ok(text.includes('.claude/.credentials.json'));
  assert.ok(text.includes('.dsh/.credentials.yaml'));
  assert.ok(text.includes('.dsh/sessions'));
  // 整目录删除会把配置/技能一起删掉，必须确认没有这三行
  assert.ok(!/add_candidate "\$home\/\.codex"$/m.test(text));
  assert.ok(!/add_candidate "\$home\/\.claude"$/m.test(text));
  assert.ok(!/add_candidate "\$home\/\.dsh"$/m.test(text));
});
test('默认不清租客的文稿/下载/桌面（老板自己用机器时不能被误删）', { skip: skipNoBash }, (t) => {
  const ctx = createHome(t);
  for (const dir of ['Documents', 'Downloads', 'Desktop', 'Movies', 'Music', 'Pictures']) {
    writeFile(path.join(ctx.home, dir, 'tenant-note.txt'), 'tenant data\n');
  }
  const run = runReset(ctx, []);
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  for (const dir of ['Documents', 'Downloads', 'Desktop', 'Movies', 'Music', 'Pictures']) {
    assert.equal(
      parsed.items.some((item) => item.endsWith('/' + dir) || item.includes('/' + dir + '/')),
      false,
      `默认不该把 ${dir} 列为清理项：\n${parsed.items.join('\n')}`,
    );
    assert.equal(fs.existsSync(path.join(ctx.home, dir, 'tenant-note.txt')), true, `${dir} 下的文件被删了`);
  }
  assertSentinelsExist(ctx);
});

test('--wipe-user-data 只清空标准家目录内容，不删除目录本身，且仍然保留代理配置', { skip: skipNoBash }, (t) => {
  const ctx = createHome(t);
  for (const dir of ['Documents', 'Downloads', 'Desktop', 'Movies', 'Music', 'Pictures']) {
    writeFile(path.join(ctx.home, dir, 'tenant-note.txt'), 'tenant data\n');
  }
  const run = runReset(ctx, ['--wipe-user-data']);
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  for (const dir of ['Documents', 'Downloads', 'Desktop', 'Movies', 'Music', 'Pictures']) {
    assert.ok(
      parsed.items.some((item) => item.endsWith('/' + dir + '/tenant-note.txt')),
      `${dir} 下的内容应该在清理计划里，目录本身不能作为删除项：\n${parsed.items.join('\n')}`,
    );
  }
  assert.equal(parsed.items.some((item) => item.includes('.rent-agent')), false, '代理配置仍受保护');
  // dry-run 不删除任何东西
  assert.equal(fs.existsSync(path.join(ctx.home, 'Documents', 'tenant-note.txt')), true);
  assertSentinelsExist(ctx);
});

test('RESET_WIPE_USER_DATA=1 等价于 --wipe-user-data（LaunchAgent 传不了参数时）', { skip: skipNoBash }, (t) => {
  const ctx = createHome(t);
  writeFile(path.join(ctx.home, 'Documents', 'tenant-note.txt'), 'tenant data\n');
  const run = runReset(ctx, [], { RESET_WIPE_USER_DATA: '1' });
  assert.equal(run.result.status, 0, run.output);
  const parsed = parseResult(run);
  assert.ok(parsed.items.some((item) => item.endsWith('/Documents/tenant-note.txt')));
});

test('远控文件及包含远控文件的祖先不进入删除计划', { skip: skipNoBash }, (t) => {
  const ctx = createHome(t);
  for (const rel of ['.config/RustDesk/RustDesk.toml', '.config/normal/rustdesk/nested', 'Documents/nested/UURemote/login', 'Downloads/RustDesk.app/Contents/file', 'Documents/normal.txt']) writeFile(path.join(ctx.home, rel), 'fixture');
  const run = runReset(ctx, ['--wipe-user-data']);
  assert.equal(run.result.status, 0, run.output);
  const items = parseResult(run).items;
  for (const fragment of ['.config/RustDesk', '.config/normal', '/Documents/nested', '/Downloads/RustDesk', 'Keychains']) assert.equal(items.some((x) => x.includes(fragment)), false, fragment);
  const blocked = parseResult(run).sharedSkipped;
  assert.ok(blocked.some((x) => x.includes('/Documents/nested')), '保留含远控的混合数据必须报告为待人工处理');
  assert.ok(items.some((x) => x.endsWith('/Documents/normal.txt')));
});
