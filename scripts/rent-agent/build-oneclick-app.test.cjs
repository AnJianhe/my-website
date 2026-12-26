const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const AGENT_DIR = __dirname;
const BUILD = path.join(AGENT_DIR, 'build-oneclick-app.sh');
const APP_NAME = 'CATHE 一键装机.app';

function resolveBash() {
  const candidates = [process.env.TEST_BASH, 'bash', 'C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe', '/bin/bash'].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'printf ok'], { encoding: 'utf8' });
    if (probe.status === 0 && String(probe.stdout).trim() === 'ok') return candidate;
  }
  return null;
}
const BASH = resolveBash();
const skip = BASH ? false : '本机没有可用的 bash；构建测试在 Linux/CI 或 Git Bash 上跑';

function runBuild(args) {
  return spawnSync(BASH, [BUILD, ...args], { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
}

// 用 Python stdlib 读取 zip；Linux/macOS 通常有 python3，Windows 本机为 python。
function inspectZip(zipPath) {
  const code = [
    'import hashlib,json,sys,zipfile',
    'z=zipfile.ZipFile(sys.argv[1])',
    'wanted={"BUILD-INFO.txt","SHA256SUMS","CATHE 一键装机.app/Contents/Info.plist","CATHE 一键装机.app/Contents/MacOS/cathe-oneclick","CATHE 一键装机.app/Contents/Resources/BUILD-INFO.txt","CATHE 一键装机.app/Contents/Resources/SHA256SUMS","CATHE 一键装机.app/Contents/Resources/VERSION","CATHE 一键装机.app/Contents/Resources/VENDOR-NOTICES.md"}',
    'out=[]',
    'for i in z.infolist():',
    '    d=z.read(i) if not i.is_dir() else b""',
    '    e={"name":i.filename,"dir":i.is_dir(),"size":i.file_size,"mode":(i.external_attr>>16)&0o777,"sha256":hashlib.sha256(d).hexdigest()}',
    '    if i.filename in wanted: e["text"]=d.decode("utf-8","replace")',
    '    out.append(e)',
    'print(json.dumps(out,ensure_ascii=False))',
  ].join('\n');
  let lastErr = '';
  for (const py of ['python3', 'python']) {
    const r = spawnSync(py, ['-X', 'utf8', '-c', code, zipPath], { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
    if (r.status !== 0) { lastErr = `${py}: ${r.error || r.stderr}`; continue; }
    try { return JSON.parse(r.stdout); } catch (e) { lastErr = `${py} JSON: ${e.message}`; }
  }
  throw new Error('无法用 python3/python 读取 zip：' + lastErr);
}

function parseSums(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (m) map.set(m[2], m[1]);
  }
  return map;
}

test('构建：Windows/Linux 结构产物 + 明确 unsigned + 版本/hash/许可元数据', { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cathe-oneclick-build-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outZip = path.join(dir, 'CATHE-OneClick-arm64-0.1.2.zip');
  const r = runBuild(['--output', outZip]);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  assert.equal(fs.existsSync(outZip), true);
  const zipHash = crypto.createHash('sha256').update(fs.readFileSync(outZip)).digest('hex');
  const sumPath = outZip + '.sha256';
  assert.equal(fs.existsSync(sumPath), true);
  assert.equal(fs.readFileSync(sumPath, 'utf8').trim(), `${zipHash}  CATHE-OneClick-arm64-0.1.2.zip`);
  assert.ok(out.includes(zipHash), '构建输出应打印 zip SHA-256');
  assert.ok(out.includes('app version : 0.1.2'));

  const entries = inspectZip(outZip);
  const byName = new Map(entries.map((e) => [e.name, e]));
  const expected = [
    `${APP_NAME}/Contents/Info.plist`,
    `${APP_NAME}/Contents/PkgInfo`,
    `${APP_NAME}/Contents/MacOS/cathe-oneclick`,
    `${APP_NAME}/Contents/Resources/provision-cathe.sh`,
    `${APP_NAME}/Contents/Resources/provision-cathe.command`,
    `${APP_NAME}/Contents/Resources/rent-agent.sh`,
    `${APP_NAME}/Contents/Resources/reset-macos.sh`,
    `${APP_NAME}/Contents/Resources/com.cathe.rentagent.plist`,
    `${APP_NAME}/Contents/Resources/rustdesk-password-helper`,
    `${APP_NAME}/Contents/Resources/jq-macos-arm64`,
    `${APP_NAME}/Contents/Resources/VERSION`,
    `${APP_NAME}/Contents/Resources/BUILD-INFO.txt`,
    `${APP_NAME}/Contents/Resources/SHA256SUMS`,
    `${APP_NAME}/Contents/Resources/VENDOR-NOTICES.md`,
    `${APP_NAME}/Contents/Resources/jq-LICENSE.txt`,
    `${APP_NAME}/Contents/Resources/README.md`,
    'BUILD-INFO.txt',
    'SHA256SUMS',
  ];
  for (const name of expected) assert.ok(byName.has(name), `zip 缺少 ${name}`);

  // 主入口/安装器/helper/jq 必须是可执行（0755）；plist/文档为 0644。
  for (const name of [
    `${APP_NAME}/Contents/MacOS/cathe-oneclick`,
    `${APP_NAME}/Contents/Resources/provision-cathe.sh`,
    `${APP_NAME}/Contents/Resources/provision-cathe.command`,
    `${APP_NAME}/Contents/Resources/rent-agent.sh`,
    `${APP_NAME}/Contents/Resources/reset-macos.sh`,
    `${APP_NAME}/Contents/Resources/rustdesk-password-helper`,
    `${APP_NAME}/Contents/Resources/jq-macos-arm64`,
  ]) assert.equal(byName.get(name).mode, 0o755, name + ' 应可执行');
  assert.equal(byName.get(`${APP_NAME}/Contents/Resources/com.cathe.rentagent.plist`).mode, 0o644);

  const info = byName.get(`${APP_NAME}/Contents/Info.plist`).text;
  assert.match(info, /<key>CFBundleExecutable<\/key>\s*<string>cathe-oneclick<\/string>/);
  assert.match(info, /<key>CFBundleIdentifier<\/key>\s*<string>cn\.mycathe\.cathe-oneclick<\/string>/);
  assert.match(info, /<key>CFBundleDisplayName<\/key>\s*<string>CATHE 一键装机<\/string>/);
  assert.match(info, /<string>0\.1\.2<\/string>/);
  const wrapper = byName.get(`${APP_NAME}/Contents/MacOS/cathe-oneclick`).text;
  assert.match(wrapper, /open -a Terminal/);
  assert.match(wrapper, /exec \/bin\/bash "\$RES\/provision-cathe\.sh"/);
  assert.match(wrapper, /open -a Terminal "\$RES\/provision-cathe\.command"/);

  const res = `${APP_NAME}/Contents/Resources/`;
  assert.equal(byName.get(res + 'rent-agent.sh').sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(AGENT_DIR, 'rent-agent.sh'))).digest('hex'));
  assert.equal(byName.get(res + 'reset-macos.sh').sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(AGENT_DIR, 'reset-macos.sh'))).digest('hex'));
  assert.equal(byName.get(res + 'rustdesk-password-helper').sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(AGENT_DIR, 'vendor/rustdesk-password-helper'))).digest('hex'));
  assert.equal(byName.get(res + 'jq-macos-arm64').sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(AGENT_DIR, 'vendor/jq-macos-arm64'))).digest('hex'));
  assert.match(byName.get(res + 'rent-agent.sh').sha256, /^[0-9a-f]{64}$/);
  assert.equal(byName.get(res + 'VERSION').text.trim(), '0.1.2');

  // 内部哈希清单：逐个核对资源（不包含自身）。
  const innerSums = parseSums(byName.get(res + 'SHA256SUMS').text);
  for (const [rel, hash] of innerSums) {
    const e = byName.get(res + rel);
    assert.ok(e, `Resources/SHA256SUMS 指向不存在的 ${rel}`);
    assert.equal(e.sha256, hash, `Resources/${rel} 哈希不符`);
  }
  assert.ok(innerSums.has('rent-agent.sh') && innerSums.has('rustdesk-password-helper'));
  assert.ok(!innerSums.has('SHA256SUMS'));

  // 外层哈希清单：app 内所有文件 + BUILD-INFO.txt。
  const outerSums = parseSums(byName.get('SHA256SUMS').text);
  for (const [name, hash] of outerSums) {
    const e = byName.get(name);
    assert.ok(e, `SHA256SUMS 指向不存在的 ${name}`);
    assert.equal(e.sha256, hash, `${name} 哈希不符`);
  }
  assert.ok(outerSums.has('BUILD-INFO.txt'));
  assert.ok(outerSums.has(`${APP_NAME}/Contents/Resources/rustdesk-password-helper`));

  const infoText = byName.get('BUILD-INFO.txt').text;
  for (const expect of [
    'version=0.1.2',
    'build=20261226',
    'rent_agent_version=5.6.2',
    'reset_version=reset-2026-12-24-preserveremote',
    'rustdesk_version=1.5.5',
    'helper_sha256=7c1adda01e72b607b36466a8c35efd7d06bdd2d0200fb428fce5b6dc52be4c80',
    'jq_sha256=0bbe619e663e0de2c550be2fe0d240d076799d6f8a652b70fa04aea8a8362e8a',
    'rent_agent_sha256=724172e610a2f96c41bce30816e0f086da39827a8050b148e27a94d7e1b8ff12',
    'reset_sha256=730e8d96ee6698266487e35f9a7b2a720cc2c5f08f115061af58e8cf2a64036e',
  ]) assert.ok(infoText.includes(expect), `BUILD-INFO 缺少 ${expect}`);
  assert.match(infoText, /^source_commit=\S+$/m);

  // 不在公开包里嵌入 RustDesk 源码/应用/DMG；只内嵌自研 helper + 官方 jq，并在许可清单说明。
  for (const e of entries) {
    assert.ok(!/RustDesk\.app|rustdesk-1\.5\.5-aarch64\.dmg|rustdesk-password-helper\.c$/i.test(e.name), `不应内嵌 RustDesk 源码/二进制：${e.name}`);
  }
  const notices = byName.get(res + 'VENDOR-NOTICES.md').text;
  assert.match(notices, /jq-macos-arm64/);
  assert.match(notices, /rustdesk-password-helper/);
  assert.match(notices, /MIT|license|许可/i);

  // 非 macOS 必须明确 unsigned；macOS 允许 ad-hoc 或明确失败为 unsigned；永远不能声称 Developer ID/notarized。
  if (process.platform !== 'darwin') {
    assert.match(infoText, /^signing=unsigned \(built on non-macOS; codesign was NOT run\)$/m);
    assert.ok(out.includes('codesign was NOT run'), '非 macOS 应明确未运行 codesign');
    assert.ok(!/signing=ad-hoc|Developer ID|notarized successfully/i.test(infoText));
  } else {
    assert.match(infoText, /^signing=(ad-hoc \(codesign --sign -; no Developer ID, not notarized\)|unsigned .*)/m);
    assert.ok(!/Developer ID signed|notarized successfully/i.test(infoText));
  }
});

test('构建脚本 --help 不生成产物且说明 unsigned/签名边界', { skip }, (t) => {
  const r = runBuild(['--help']);
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  assert.match(out, /Windows\/Linux/);
  assert.match(out, /unsigned/);
  assert.match(out, /ad-hoc/);
});
