const fs = require('fs');
const path = require('path');

const dir = __dirname;
const files = ['01', '02', '03', '04', '05'];
const allStems = new Map();
const report = [];

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (let fi = 0; fi < files.length; fi++) {
  const f = files[fi];
  const srcs = fs.readdirSync(dir).filter(n => n.startsWith('data' + f) && n.endsWith('.txt')).sort();
  let lines = [];
  for (const s of srcs) {
    lines = lines.concat(fs.readFileSync(path.join(dir, s), 'utf8').split(/\r?\n/).filter(x => x.trim().length));
  }
  if (lines.length !== 100) throw new Error(f + ' 行数=' + lines.length);

  // 可选补丁：patchNN.txt 每行 idx||正确项||错1||错2||错3，替换对应行的选项
  const patchFile = path.join(dir, 'patch' + f + '.txt');
  const patches = new Map();
  if (fs.existsSync(patchFile)) {
    for (const pl of fs.readFileSync(patchFile, 'utf8').split(/\r?\n/).filter(x => x.trim())) {
      const parts = pl.split('||').map(s => s.trim());
      const n = parseInt(parts[0], 10);
      if (!(n >= 1 && n <= 100) || parts.length !== 5) throw new Error('补丁格式错误: ' + pl.slice(0, 50));
      patches.set(n, parts.slice(1));
    }
  }

  const entries = lines.map((line, idx) => {
    const p = line.split('||').map(s => s.trim());
    if (p.length !== 7) throw new Error(f + ' 第' + (idx + 1) + '行字段数=' + p.length);
    const [q, c, d1, d2, d3, ex, df] = p;
    if (!q || !c || !d1 || !d2 || !d3 || !ex) throw new Error(f + ' 第' + (idx + 1) + '行有空字段');
    if (!['easy', 'medium', 'hard'].includes(df)) throw new Error(f + ' 第' + (idx + 1) + '行难度=' + df);
    if (patches.has(idx + 1)) {
      const np = patches.get(idx + 1);
      if (np.length !== 4 || np.some(x => !x)) throw new Error('补丁选项不完整: ' + (idx + 1));
      return { q, opts: np, ex, df };
    }
    const opts = [c, d1, d2, d3];
    if (new Set(opts).size !== 4) throw new Error(f + ' 第' + (idx + 1) + '行选项重复');
    return { q, opts, ex, df };
  });

  entries.forEach((e, i) => {
    if (new Set(e.opts).size !== 4) throw new Error(f + ' 第' + (i + 1) + '行补丁后选项重复');
  });

  // 难度统计
  const dc = { easy: 0, medium: 0, hard: 0 };
  entries.forEach(e => dc[e.df]++);
  if (dc.easy !== 40 || dc.medium !== 46 || dc.hard !== 14) {
    throw new Error(f + ' 难度分布错误 ' + JSON.stringify(dc));
  }

  // 去重题干
  entries.forEach(e => {
    const key = e.q.replace(/[\s，。？！、；：“”‘’（）()《》·,.?!:;"'']/g, '');
    if (allStems.has(key)) throw new Error('题干重复: ' + e.q + ' @' + f + ' 与 ' + allStems.get(key));
    allStems.set(key, f);
  });

  // 固定种子打乱，再按 i%4 轮转正确项位置
  const rnd = mulberry32(20261208 + fi);
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [entries[i], entries[j]] = [entries[j], entries[i]];
  }

  const out = entries.map((e, i) => {
    const pos = i % 4;
    const rotated = [];
    for (let k = 0; k < 4; k++) rotated.push(e.opts[(k - pos + 4) % 4]);
    return { q: e.q, options: rotated, answer: pos, explanation: e.ex, difficulty: e.df };
  });

  // 答案分布
  const ac = [0, 0, 0, 0];
  out.forEach(o => ac[o.answer]++);
  if (ac.some(n => n !== 25)) throw new Error(f + ' 答案分布错误 ' + ac);

  // 选项长度体检（只告警）
  let worst = 0, worstQ = '';
  let correctLongest = 0, strictLongest = 0, sumC = 0, sumW = 0, bigDiff = 0;
  const lens = [];
  out.forEach(o => {
    const L = o.options.map(s => s.length);
    const diff = Math.max(...L) - Math.min(...L);
    lens.push(diff);
    if (diff > 2) bigDiff++;
    if (diff > worst) { worst = diff; worstQ = o.q; }
    const c = L[o.answer];
    const others = L.filter((_, i) => i !== o.answer);
    sumC += c; sumW += others.reduce((a, b) => a + b, 0) / 3;
    if (c === Math.max(...L)) correctLongest++;
    if (c > Math.max(...others)) strictLongest++;
  });
  const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
  report.push({ file: f, answers: ac, difficulty: dc, avgLenDiff: avg.toFixed(2), bigDiff, worstDiff: worst, worstQ, strictLongest, correctLongest, avgCorrect: (sumC / 100).toFixed(2), avgWrong: (sumW / 100).toFixed(2) });

  const body = '[\n' + out.map(o => JSON.stringify(o)).join(',\n') + '\n]\n';
  fs.writeFileSync(path.join(dir, f + '.json'), body, 'utf8');
  console.log(f + '.json 写入 ' + out.length + ' 题，答案分布 ' + ac.join('/') + '，难度 ' + JSON.stringify(dc));
}

console.log('总题干数 ' + allStems.size + '，无重复');
console.table(report);
