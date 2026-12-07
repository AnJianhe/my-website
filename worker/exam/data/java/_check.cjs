const fs = require('fs');
const files = ['01.json','02.json','03.json','04.json','05.json'];
const all = [];
const norm = s => s.replace(/[\s`"'“”‘’（）()、，。；：:,.!?！？\-_/\\]/g, '').toLowerCase();

for (const f of files) {
  const buf = fs.readFileSync(f);
  const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const a = JSON.parse(buf.toString('utf8'));
  const d = {easy:0, medium:0, hard:0};
  const ans = [0,0,0,0];
  const fields = new Set();
  const qset = new Set();
  let bad = [];
  for (const q of a) {
    fields.add(Object.keys(q).sort().join(','));
    if (q.options.length !== 4 || new Set(q.options).size !== 4) bad.push('opts ' + q.q);
    if (q.options.some(o => /以上(都|全)/.test(o))) bad.push('allabove ' + q.q);
    if (!q.q.trim() || !q.explanation.trim()) bad.push('empty ' + q.q);
    if (qset.has(norm(q.q))) bad.push('dup-in-file ' + q.q);
    qset.add(norm(q.q));
    d[q.difficulty]++; ans[q.answer]++;
    all.push({file:f, q});
  }
  console.log(f, 'bom=' + bom, 'len=' + a.length, JSON.stringify(d), JSON.stringify(ans), 'fields=' + [...fields].join('|'), 'bad=' + bad.length);
  if (bad.length) console.log(bad.slice(0,5));
}
console.log('total', all.length);

// exact normalized duplicate stems across files
const seen = new Map();
for (const x of all) {
  const k = norm(x.q.q);
  if (seen.has(k)) console.log('EXACT DUP', seen.get(k), x.file, x.q.q);
  else seen.set(k, x.file);
}

// near duplicates via char bigram Jaccard
const grams = s => {
  const t = norm(s);
  const m = new Map();
  for (let i=0;i<t.length-1;i++) { const g=t.slice(i,i+2); m.set(g,(m.get(g)||0)+1); }
  return m;
};
const items = all.map(x => ({...x, g:grams(x.q.q)}));
function sim(a,b){
  let inter=0, union=0;
  for (const [k,v] of a) { union+=v; if(b.has(k)) inter+=Math.min(v,b.get(k)); }
  for (const [k,v] of b) if(!a.has(k)) union+=v;
  return union? inter/union : 0;
}
const pairs = [];
for (let i=0;i<items.length;i++) for (let j=i+1;j<items.length;j++) {
  const s = sim(items[i].g, items[j].g);
  if (s >= 0.72) pairs.push([s, items[i].file, items[j].file, items[i].q.q, items[j].q.q]);
}
pairs.sort((a,b)=>b[0]-a[0]);
console.log('near-dup pairs >=0.72:', pairs.length);
for (const p of pairs.slice(0,40)) console.log(p[0].toFixed(2), p[1], '|', p[2], '\n  ', p[3], '\n  ', p[4]);
