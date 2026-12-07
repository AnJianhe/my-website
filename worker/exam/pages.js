/**
 * 页面渲染：全部服务端拼 HTML，不依赖前端框架。
 */

import { CONTACT_EMAIL, CONTACT_PHONE, EXAM_BASE, EXAM_MINUTES, REQUIRE_INVITE, SHOW_SCORE_TO_CANDIDATE } from "./config.js";

/** 索取邀请码的联系方式（有手机就都显示） */
function contactLine() {
	const items = [];
	if (CONTACT_PHONE) items.push(`电话 <strong>${esc(CONTACT_PHONE)}</strong>`);
	items.push(`邮箱 <strong>${esc(CONTACT_EMAIL)}</strong>`);
	return items.join(" 或 ");
}

function esc(s) {
	return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#39;",
	})[c]);
}

const CSS = `
:root{color-scheme:dark;--bg:#0b1019;--card:#121a26;--line:#1e2a3a;--fg:#e7eef6;--dim:#8ea3b6;--accent:#a8f2d7;--warn:#ffb4a2}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.7 "Microsoft YaHei",system-ui,sans-serif}
a{color:var(--accent)}
.wrap{max-width:820px;margin:0 auto;padding:32px 20px 96px}
.wide{max-width:1080px}
.brand{display:flex;align-items:center;gap:10px;padding:18px 20px;border-bottom:1px solid var(--line);font-weight:700}
.brand .dot{width:10px;height:10px;border-radius:50%;background:var(--accent)}
h1{font-size:clamp(1.6rem,4vw,2.2rem);line-height:1.25;margin:24px 0 10px;letter-spacing:-.02em}
h2{font-size:1.15rem;margin:28px 0 10px}
p.lead{color:var(--dim);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px;margin:16px 0}
label{display:block;font-size:.9rem;color:var(--dim);margin:14px 0 6px;font-weight:600}
input[type=text],input[type=tel],textarea{width:100%;padding:11px 13px;border-radius:10px;border:1px solid #253347;background:#0f1723;color:var(--fg);font:inherit;outline:none}
input:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(168,242,215,.18)}
textarea{min-height:96px;resize:vertical}
button{font:inherit;cursor:pointer;border:none;border-radius:10px;padding:11px 22px;background:var(--accent);color:#0b1019;font-weight:700}
button.ghost{background:transparent;border:1px solid #2a3a4e;color:var(--dim)}
button:disabled{opacity:.55;cursor:default}
.dir-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;margin:14px 0}
.dir{position:relative;border:1px solid var(--line);border-radius:12px;padding:14px 16px;cursor:pointer;background:#0f1723;transition:.15s}
.dir:hover{border-color:#34506b}
.dir input{position:absolute;opacity:0;pointer-events:none}
.dir .name{font-weight:700;margin-bottom:4px}
.dir .desc{font-size:.82rem;color:var(--dim);line-height:1.5}
.dir.checked{border-color:var(--accent);box-shadow:0 0 0 2px rgba(168,242,215,.22);background:#12212b}
.msg{min-height:22px;font-size:.9rem;margin-top:12px}
.msg.err{color:var(--warn)}
.msg.ok{color:var(--accent)}
.bar{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:16px;background:rgba(11,16,25,.92);backdrop-filter:blur(8px);border-bottom:1px solid var(--line);padding:12px 20px;margin:0 -20px 8px}
.timer{font-variant-numeric:tabular-nums;font-weight:700;font-size:1.05rem}
.timer.low{color:var(--warn)}
.q{border-bottom:1px solid var(--line);padding:20px 0}
.q:last-of-type{border-bottom:none}
.q .stem{font-weight:600;margin-bottom:12px;line-height:1.6}
.q .no{color:var(--dim);font-weight:700;margin-right:8px}
.opt{display:flex;gap:10px;align-items:flex-start;padding:9px 12px;border-radius:9px;cursor:pointer;border:1px solid transparent}
.opt:hover{background:#141d29}
.opt input{margin-top:5px;accent-color:#a8f2d7}
.opt.checked{border-color:#2e4a5f;background:#13202b}
.badge{display:inline-block;font-size:11px;padding:1px 8px;border-radius:99px;background:#1c2a38;color:#93a8ba;margin-left:8px;vertical-align:middle}
table{width:100%;border-collapse:collapse;font-size:.88rem}
th,td{padding:9px 10px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
th{color:var(--dim);font-weight:600}
.scroll{overflow-x:auto;border:1px solid var(--line);border-radius:12px}
.muted{color:var(--dim);font-size:.88rem}
`;

function shell({ title, body, wide = false }) {
	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · 工作室考核</title><style>${CSS}</style></head>
<body>
<div class="brand"><span class="dot"></span>猫赫工作室 · 入组考核</div>
<div class="wrap${wide ? " wide" : ""}">${body}</div>
</body></html>`;
}

export function homePage(directions, stats) {
	const list = directions
		.map((d) => {
			const s = stats?.directions?.[d.key];
			const count = s ? s.total : 0;
			return `<div class="dir"><div class="name">${esc(d.name)}</div><div class="desc">${esc(d.desc)}</div>
<div class="muted" style="margin-top:6px;font-size:.78rem">题库 ${count} 题</div></div>`;
		})
		.join("");

	return shell({
		title: "开始",
		body: `
<h1>工作室入组考核</h1>
<p class="lead">填一份基本信息，然后选一个你最有把握的方向，${EXAM_MINUTES} 分钟内完成若干道选择题。最后一题会难一些。</p>
<div class="card">
  <h2 style="margin-top:0">怎么考</h2>
  <ul class="muted" style="margin:0;padding-left:20px;line-height:2">
    <li>先加联系方式要一个<b>邀请码</b>（一人一码，用掉就失效）</li>
    <li>填姓名、联系电话、你是怎么知道这个工作室的，再填邀请码</li>
    <li>然后从下面选一个方向，题目都从这个方向的题库里随机抽</li>
    <li>一共 ${EXAM_MINUTES} 分钟，时间到会自动交卷</li>
    <li>开考后题目就固定了，请一次做完</li>
  </ul>
</div>
<div class="card" style="border-color:#2e4a5f">
  <h2 style="margin-top:0">要先拿邀请码</h2>
  <p class="muted" style="margin:0">一人一码，用掉即失效，防止有人刷题或者恶意提交。想要的先联系 ${contactLine()}，说清你想考哪个方向。</p>
</div>
<h2>可选方向</h2>
<div class="dir-grid">${list}</div>
<div style="margin-top:24px"><a href="${EXAM_BASE}/apply"><button>开始填写信息</button></a></div>
`,
	});
}

export function applyPage(directions, error = "") {
	const cards = directions
		.map(
			(d) => `
<label class="dir" data-key="${esc(d.key)}">
  <input type="radio" name="direction" value="${esc(d.key)}">
  <div class="name">${esc(d.name)}</div>
  <div class="desc">${esc(d.desc)}</div>
</label>`,
		)
		.join("");

	return shell({
		title: "填写信息",
		body: `
<h1>填写信息</h1>
<p class="lead">信息只用于联系你和安排考核，不会公开。</p>
<form id="applyForm" class="card" autocomplete="on">
  <label for="name">姓名</label>
  <input id="name" name="name" type="text" required maxlength="20" placeholder="你的名字">

  <label for="phone">联系电话</label>
  <input id="phone" name="phone" type="tel" required placeholder="手机号或常用电话">

  <label for="source">你是怎么得到这个工作室的</label>
  <textarea id="source" name="source" required maxlength="300" placeholder="比如：朋友推荐 / 看到招人帖 / 老师介绍 / 一直关注这个号"></textarea>

  <label for="invite">邀请码</label>
  <input id="invite" name="invite" type="text" required placeholder="找工作室要，一人一码"
    style="letter-spacing:.08em;text-transform:uppercase">
  <p class="muted" style="margin:6px 0 0">没有邀请码？先联系 ${contactLine()}，说明你想考哪个方向。</p>

  <label>选一个方向</label>
  <div class="dir-grid">${cards}</div>

  <div style="margin-top:20px"><button id="submit" type="submit">进入考核</button></div>
  <p class="msg err" id="msg">${esc(error)}</p>
</form>
<script>
(function(){
  var BASE = ;
  var picked = null;
  document.querySelectorAll('.dir').forEach(function(el){
    el.addEventListener('click', function(){
      document.querySelectorAll('.dir').forEach(function(o){ o.classList.remove('checked'); });
      el.classList.add('checked');
      el.querySelector('input').checked = true;
      picked = el.dataset.key;
    });
  });

  document.getElementById('applyForm').addEventListener('submit', async function(e){
    e.preventDefault();
    var msg = document.getElementById('msg');
    var btn = document.getElementById('submit');
    if (!picked) { msg.textContent = '请先选一个方向'; return; }
    btn.disabled = true;
    msg.textContent = '正在抽题…';
    try {
      var r = await fetch(BASE + '/api/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: document.getElementById('name').value,
          phone: document.getElementById('phone').value,
          source: document.getElementById('source').value,
          direction: picked,
          invite: document.getElementById('invite').value
        })
      });
      var d = await r.json();
      if (d.ok) { location.href = BASE + '/exam?t=' + encodeURIComponent(d.token); }
      else { msg.textContent = d.error || '出错了'; btn.disabled = false; }
    } catch (err) {
      msg.textContent = '网络错误，请重试'; btn.disabled = false;
    }
  });
})();
</script>
`,
	});
}

export function examPage(session, directionName) {
	const questions = session.questions
		.map((q, index) => {
			const opts = q.options
				.map(
					(text, i) => `
      <label class="opt">
        <input type="radio" name="q${index}" value="${i}" data-q="${index}">
        <span>${esc(text)}</span>
      </label>`,
				)
				.join("");
			const hard = q.difficulty === "hard" ? '<span class="badge">压轴</span>' : "";
			return `<div class="q" data-q="${index}">
      <div class="stem"><span class="no">${index + 1}.</span>${esc(q.q)}${hard}</div>
      ${opts}
    </div>`;
		})
		.join("");

	return shell({
		title: "答题",
		body: `
<div class="bar">
  <div class="timer" id="timer">--:--</div>
  <div class="muted">${esc(directionName)} · 共 ${session.questions.length} 题</div>
  <div style="margin-left:auto"><button id="submit">交卷</button></div>
</div>
<div id="errorBox" class="msg err"></div>
<div class="card" style="padding:4px 22px">${questions}</div>
<p class="muted">时间到会自动交卷。交卷后不能修改。</p>
<script>
(function(){
  var BASE = ;
  var token = ${JSON.stringify(session.id)};
  var expiresAt = ${Number(session.expiresAt)};
  var submitted = false;

  document.querySelectorAll('.opt input').forEach(function(input){
    input.addEventListener('change', function(){
      document.querySelectorAll('input[name="' + input.name + '"]').forEach(function(o){
        o.closest('.opt').classList.remove('checked');
      });
      input.closest('.opt').classList.add('checked');
    });
  });

  function tick(){
    var left = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
    var m = String(Math.floor(left / 60)).padStart(2, '0');
    var s = String(left % 60).padStart(2, '0');
    var el = document.getElementById('timer');
    el.textContent = m + ':' + s;
    el.classList.toggle('low', left <= 120);
    if (left <= 0 && !submitted) { submit(true); return; }
    setTimeout(tick, 500);
  }

  async function submit(auto){
    if (submitted) return;
    submitted = true;
    var btn = document.getElementById('submit');
    btn.disabled = true;
    btn.textContent = auto ? '时间到，正在交卷…' : '正在交卷…';

    var answers = [];
    var count = document.querySelectorAll('.q').length;
    for (var i = 0; i < count; i++) {
      var picked = document.querySelector('input[name="q' + i + '"]:checked');
      answers.push(picked ? Number(picked.value) : -1);
    }
    try {
      var r = await fetch(BASE + '/api/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: token, answers: answers, auto: !!auto })
      });
      var d = await r.json();
      if (d.ok) { location.href = BASE + '/done'; }
      else {
        document.getElementById('errorBox').textContent = d.error || '交卷失败';
        submitted = false; btn.disabled = false; btn.textContent = '交卷';
      }
    } catch (e) {
      document.getElementById('errorBox').textContent = '网络错误，请重试';
      submitted = false; btn.disabled = false; btn.textContent = '交卷';
    }
  }

  document.getElementById('submit').addEventListener('click', function(){
    var count = document.querySelectorAll('.q').length;
    var answered = document.querySelectorAll('.opt input:checked').length;
    if (answered < count && !confirm('还有 ' + (count - answered) + ' 题没答，确定交卷？')) return;
    submit(false);
  });

  window.addEventListener('beforeunload', function(e){
    if (!submitted) { e.preventDefault(); e.returnValue = ''; }
  });

  tick();
})();
</script>
`,
	});
}

export function donePage(score, total) {
	const scoreLine = SHOW_SCORE_TO_CANDIDATE
		? `<p class="lead">你的得分：<strong>${score}</strong> / ${total}</p>`
		: `<p class="lead">答卷已提交，结果会由工作室联系你。</p>`;

	return shell({
		title: "已完成",
		body: `
<h1>交卷成功</h1>
${scoreLine}
<div class="card muted">可以关闭这个页面了。我们会尽快看到你的答卷。</div>
`,
	});
}

export function adminPage(subs, count, kind, token) {
	const rows = subs
		.map((s) => {
			const when = new Date(s.createdAt + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
			const mins = Math.max(0, Math.round((s.durationMs || 0) / 60000));
			const pct = s.total ? Math.round((s.score / s.total) * 100) : 0;
			return `<tr>
<td>${esc(when)}</td>
<td>${esc(s.name)}</td>
<td>${esc(s.phone)}</td>
<td>${esc(s.direction)}</td>
<td><a href="${EXAM_BASE}/admin/submission?token=${encodeURIComponent(token)}&id=${encodeURIComponent(s.id)}">${s.score}/${s.total}</a> <span class="muted">(${pct}%)</span></td>
<td>${mins} 分钟</td>
<td style="white-space:normal;min-width:220px">${esc(s.source)}</td>
</tr>`;
		})
		.join("");

	return shell({
		title: "答卷",
		wide: true,
		body: `
<h1>答卷后台</h1>
<p class="lead">共 ${count} 份提交 · 存储：${esc(kind.toUpperCase())}</p>
<div class="scroll">
<table>
<thead><tr><th>时间</th><th>姓名</th><th>电话</th><th>方向</th><th>得分</th><th>用时</th><th>来源</th></tr></thead>
<tbody>${rows || `<tr><td colspan="7" class="muted">还没有人提交</td></tr>`}</tbody>
</table>
</div>
<p class="muted" style="margin-top:16px"><a href="${EXAM_BASE}/admin?token=${encodeURIComponent(token)}&format=json">导出 JSON</a></p>
`,
	});
}

export function submissionPage(sub, questions) {
	const when = new Date((sub.createdAt || 0) + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
	const mins = Math.max(0, Math.round((sub.durationMs || 0) / 60000));
	const pct = sub.total ? Math.round((sub.score / sub.total) * 100) : 0;

	const items = (sub.answers || [])
		.map((a, i) => {
			const q = questions[i];
			if (!q) return `<div class="q"><div class="stem">第 ${i + 1} 题（题库里找不到这道题）</div></div>`;
			const opts = q.options
				.map((text, oi) => {
					const isAnswer = oi === q.answer;
					const isPicked = oi === a.picked;
					const cls = isAnswer ? "opt checked" : isPicked ? "opt" : "opt";
					const mark = isAnswer ? "✔ " : isPicked ? "✘ " : "　";
					const style = isAnswer ? ' style="color:#a8f2d7"' : isPicked ? ' style="color:#ffb4a2"' : "";
					return `<div class="${cls}"><span${style}>${mark}${esc(text)}</span></div>`;
				})
				.join("");
			const verdict = a.ok
				? '<span class="badge" style="color:#a8f2d7">答对</span>'
				: '<span class="badge" style="color:#ffb4a2">答错</span>';
			return `<div class="q">
				<div class="stem"><span class="no">${i + 1}.</span>${esc(q.q)} ${verdict}</div>
				${opts}
				<p class="muted" style="margin:10px 0 0">解析：${esc(q.explanation)}</p>
			</div>`;
		})
		.join("");

	return shell({
		title: "答卷详情",
		body: `
<h1>${esc(sub.name)} 的答卷</h1>
<p class="lead">
  ${esc(sub.direction)} · 得分 <strong>${sub.score}/${sub.total}</strong>（${pct}%）· 用时 ${mins} 分钟 · ${esc(when)}
</p>
<div class="card">
  <div class="muted">电话：${esc(sub.phone)}</div>
  <div class="muted">来源：${esc(sub.source)}</div>
</div>
<div class="card" style="padding:4px 22px">${items}</div>
<p class="muted"><a href="javascript:history.back()">← 返回列表</a></p>
`,
	});
}

export function errorPage(status, message) {
	return shell({ title: String(status), body: `<h1>${status}</h1><p class="lead">${esc(message)}</p>` });
}
