const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const agent = path.join(__dirname, 'rent-agent.sh');
const bash = process.env.TEST_BASH || 'bash';

test('heartbeat sends metrics only and dry-run exposes no credentials', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rent-heartbeat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.copyFileSync(agent, path.join(dir, 'rent-agent.sh'));
  function stub(name, body) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  stub('jq', '#!/bin/bash\nnode "$JQ_JS" "$@"\n');
  fs.writeFileSync(path.join(dir, 'jq.cjs'), `const a=process.argv.slice(2), fs=require('fs');
if (a[0]==='-R') { process.stdout.write(fs.readFileSync(0,'utf8').trim().split('\\n').map(JSON.stringify).join('\\n')); }
else if (a[0]==='-s') { const s=fs.readFileSync(0,'utf8').trim(); console.log(JSON.stringify(s ? s.split('\\n').map(JSON.parse) : [])); }
else if (a[0]==='-n') { let o={}; for(let i=1;i<a.length;i++) { if(a[i]==='--arg'||a[i]==='--argjson') { let json=a[i]==='--argjson', k=a[++i], v=a[++i]; o[k]=json?JSON.parse(v):v; } } console.log(JSON.stringify(o)); }
else { console.log(JSON.stringify(JSON.parse(fs.readFileSync(0,'utf8')),null,2)); }
`);
  stub('uuyc-cli', '#!/bin/bash\necho invoked > "$UU_MARKER"\necho UU_CREDENTIAL_SECRET\n');
  stub('curl', '#!/bin/bash\nprintf "%s\\n" "$@" > "$CURL_ARGS"\necho \'{"ok":true}\'\n');
  stub('df', '#!/bin/bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "disk 1000 250 750 25% /"\n');
  fs.writeFileSync(path.join(dir, 'bash-env'), 'df() { echo "Filesystem blocks used"; echo "disk 1000 250"; }\nps() { echo /usr/bin/example; }\ncurl() { printf "%s\\n" "$@" > "$CURL_ARGS"; echo \'{"ok":true}\'; }\n');
  stub('top', '#!/bin/bash\necho "CPU usage: 1% user, 2% sys"\n');
  stub('memory_pressure', '#!/bin/bash\necho "System-wide memory free percentage: 75%"\n');
  stub('netstat', '#!/bin/bash\necho "en0 x x x x x 100 x x 200"\n');
  stub('lsof', '#!/bin/bash\nexit 0\n');
  stub('ps', '#!/bin/bash\necho /usr/bin/example\n');
  const env = {...process.env, MSYS_NO_PATHCONV:'1', BASH_ENV:path.join(dir,'bash-env'), JQ_JS:path.join(dir,'jq.cjs'), PATH: bin + path.delimiter + process.env.PATH,
    RENT_DEVICE_ID:'test-device', RENT_DEVICE_TOKEN:'TOKEN_SECRET', RENT_API_BASE:'https://example.invalid',
    UU_MARKER:path.join(dir,'uu-called'), CURL_ARGS:path.join(dir,'curl-args')};
  function run(args) { const r=spawnSync(bash,[path.join(dir,'rent-agent.sh'),...args],{env,encoding:'utf8'}); assert.equal(r.status,0, r.stderr+'\n'+r.stdout); return r; }
  const dry=run(['--dry-run']);
  assert.doesNotMatch(dry.stdout+dry.stderr,/TOKEN_SECRET|UU_CREDENTIAL_SECRET/);
  assert.deepEqual(Object.keys(JSON.parse(dry.stdout)).sort(), ['deviceId','metrics']);
  assert.equal(fs.existsSync(env.UU_MARKER), false);
  assert.equal(fs.existsSync(env.CURL_ARGS), false);
  const live=run([]);
  assert.doesNotMatch(live.stdout+live.stderr,/TOKEN_SECRET|UU_CREDENTIAL_SECRET/);
  assert.equal(fs.existsSync(env.UU_MARKER), false);
  const args=fs.readFileSync(env.CURL_ARGS,'utf8').split('\n');
  const body=JSON.parse(args[args.indexOf('--data-binary')+1]);
  assert.deepEqual(Object.keys(body).sort(), ['deviceId','metrics']);
  assert.equal(body.deviceId,'test-device');
  assert.deepEqual(Object.keys(body.metrics).sort(), ['connOut','cpu','diskTotal','diskUsed','mailPorts','mem','netRx','netTx','procs'].sort());
  assert.equal(body.metrics.cpu,3);
  assert.ok(args.includes('Authorization: Bearer TOKEN_SECRET'));
});


