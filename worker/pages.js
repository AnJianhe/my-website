/**
 * 运行时页面渲染：登录 / 注册 / 发文 / 文章页 / 列表。
 *
 * 这些页面不走 Astro 构建，由 Worker 直接吐 HTML —— 所以新增文章不需要重新构建。
 */

function esc(s) {
	return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#39;",
	})[c]);
}

/** 极简 Markdown：够用即可，先转义再解析，避免 XSS */
export function renderMarkdown(md) {
	const src = String(md || "").replace(/\r\n/g, "\n");

	// 先抽出代码块占位
	const blocks = [];
	let text = src.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
		const i = blocks.push(`<pre><code>${esc(code)}</code></pre>`) - 1;
		return `\u0000BLOCK${i}\u0000`;
	});

	const lines = text.split("\n");
	const out = [];
	let inList = false;
	let inQuote = false;

	const inline = (s) =>
		esc(s)
			.replace(/`([^`]+)`/g, "<code>$1</code>")
			.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
			.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
			.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" rel="noopener">$1</a>');

	const closeList = () => {
		if (inList) {
			out.push("</ul>");
			inList = false;
		}
	};
	const closeQuote = () => {
		if (inQuote) {
			out.push("</blockquote>");
			inQuote = false;
		}
	};

	for (const raw of lines) {
		const line = raw.replace(/\s+$/, "");

		if (/^\u0000BLOCK\d+\u0000$/.test(line.trim())) {
			closeList();
			closeQuote();
			out.push(line.trim());
			continue;
		}
		if (!line.trim()) {
			closeList();
			closeQuote();
			continue;
		}
		const h = line.match(/^(#{1,6})\s+(.*)$/);
		if (h) {
			closeList();
			closeQuote();
			const lv = Math.min(h[1].length + 1, 6);
			out.push(`<h${lv}>${inline(h[2])}</h${lv}>`);
			continue;
		}
		if (/^\s*[-*+]\s+/.test(line)) {
			closeQuote();
			if (!inList) {
				out.push("<ul>");
				inList = true;
			}
			out.push(`<li>${inline(line.replace(/^\s*[-*+]\s+/, ""))}</li>`);
			continue;
		}
		if (/^>\s?/.test(line)) {
			closeList();
			if (!inQuote) {
				out.push("<blockquote>");
				inQuote = true;
			}
			out.push(`<p>${inline(line.replace(/^>\s?/, ""))}</p>`);
			continue;
		}
		closeList();
		closeQuote();
		out.push(`<p>${inline(line)}</p>`);
	}
	closeList();
	closeQuote();

	let html = out.join("\n");
	html = html.replace(/\u0000BLOCK(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
	return html;
}

const CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0b1019;color:#e7eef6;font:16px/1.75 "Microsoft YaHei",system-ui,sans-serif}
a{color:#a8f2d7}
.wrap{max-width:760px;margin:0 auto;padding:32px 20px 80px}
.nav{display:flex;gap:16px;align-items:center;padding:16px 20px;border-bottom:1px solid #1e2a3a;font-size:14px}
.nav a{color:#9fb3c6;text-decoration:none}
.nav a:hover{color:#a8f2d7}
.nav .sp{margin-left:auto}
h1{font-size:30px;line-height:1.3;margin:24px 0 8px}
h2{font-size:22px;margin:32px 0 10px}
h3{font-size:18px;margin:24px 0 8px}
.meta{color:#7f93a6;font-size:13px;margin-bottom:24px}
.card{background:#121a26;border:1px solid #1e2a3a;border-radius:14px;padding:22px;margin:18px 0}
input,textarea,button{font:inherit}
input,textarea{width:100%;padding:10px 12px;border-radius:10px;border:1px solid #253347;background:#0f1723;color:#e7eef6;margin:6px 0 14px}
textarea{min-height:320px;line-height:1.7;font-family:ui-monospace,Consolas,monospace;font-size:14px}
button{padding:10px 18px;border-radius:10px;border:none;background:#a8f2d7;color:#0b1019;font-weight:700;cursor:pointer}
button.ghost{background:transparent;border:1px solid #2a3a4e;color:#9fb3c6}
button:disabled{opacity:.6;cursor:default}
.msg{margin-top:12px;font-size:14px;min-height:20px}
.msg.err{color:#ff9b9b}
.msg.ok{color:#a8f2d7}
ul.post-list{list-style:none;padding:0}
ul.post-list li{padding:14px 0;border-bottom:1px solid #1a2432}
ul.post-list a{text-decoration:none;color:#e7eef6;font-weight:600}
ul.post-list a:hover{color:#a8f2d7}
pre{background:#0f1723;border:1px solid #1e2a3a;border-radius:10px;padding:14px;overflow:auto;font-size:13.5px}
code{background:#18222f;padding:1px 5px;border-radius:4px;font-size:13.5px}
pre code{background:none;padding:0}
blockquote{border-left:3px solid #2a3a4e;margin:16px 0;padding:2px 16px;color:#9fb3c6}
.tag{display:inline-block;font-size:12px;padding:2px 8px;border-radius:99px;background:#1b2836;color:#8ea3b6;margin-right:6px}
table{width:100%;border-collapse:collapse;font-size:14px;margin:14px 0}
th,td{border-bottom:1px solid #1e2a3a;padding:8px;text-align:left}
`;

export function shell({ title, user, body }) {
	const nav = user
		? `<a href="/blog/">博客</a><a href="/p/">文章</a><a href="/write">写文章</a>${user.role === "admin" ? `<a href="/admin">管理</a>` : ""}<span class="sp"></span><span style="color:#7f93a6">${esc(user.name)}</span><button class="ghost" id="logout" style="margin-left:12px">退出</button>`
		: `<a href="/blog/">博客</a><a href="/p/">文章</a><span class="sp"></span><a href="/login">登录</a><a href="/register">用邀请码注册</a>`;

	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · CatHe</title><style>${CSS}</style></head>
<body>
<div class="nav">${nav}</div>
<div class="wrap">${body}</div>
<script>
(function(){
  var b = document.getElementById('logout');
  if (b) b.addEventListener('click', function(){
    var headers = {'content-type':'application/json'};
    try { var token = localStorage.getItem('sid_token'); if (token) headers.authorization = 'Bearer ' + token; localStorage.removeItem('sid_token'); } catch (e) {}
    fetch('/api/auth/logout', { method:'POST', headers:headers })
      .finally(function(){ location.href = '/blog/'; });
  });
})();
</script>
</body></html>`;
}

export function authPage(mode, invite = "") {
	const isReg = mode === "register";
	const body = `
<h1>${isReg ? "用邀请码注册" : "登录"}</h1>
<p class="meta">${isReg ? "注册需要邀请码。没有的话，先去看文章吧。" : "只有注册用户才能发文章。"}</p>
<div class="card">
  <label>用户名</label>
  <input id="name" autocomplete="username" placeholder="2–20 个字符">
  <label>密码</label>
  <input id="password" type="password" autocomplete="${isReg ? "new-password" : "current-password"}" placeholder="${isReg ? "至少 8 位" : ""}">
  ${isReg ? `<label>邀请码</label><input id="invite" value="${esc(invite)}" placeholder="CatHe-XXXXXX">` : ""}
  <button id="go">${isReg ? "注册" : "登录"}</button>
  <div class="msg" id="msg"></div>
</div>
<p class="meta">${isReg ? '<a href="/login">已有账号，去登录</a>' : '<a href="/register">有邀请码，去注册</a>'}</p>
<script>
document.getElementById('go').addEventListener('click', async function(){
  var msg = document.getElementById('msg');
  var btn = this;
  var payload = { name: document.getElementById('name').value, password: document.getElementById('password').value };
  ${isReg ? "payload.invite = document.getElementById('invite').value;" : ""}
  btn.disabled = true; msg.className = 'msg'; msg.textContent = '处理中…';
  try {
    var r = await fetch('${isReg ? "/api/auth/register" : "/api/auth/login"}', {
      method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(payload)
    });
    var d = await r.json();
    if (d.ok) {
      msg.className = 'msg ok'; msg.textContent = '${isReg ? "注册成功，正在跳转…" : "登录成功，正在跳转…"}';
      // 存一份 token：万一浏览器不认 cookie，后面的请求用 Bearer 兜底
      try { if (d.token) localStorage.setItem('sid_token', d.token); } catch (e) {}
      // 优先回到 next 指定的同源路径；租赁管理员直接进租赁后台，不绕博客
      var next = new URLSearchParams(location.search).get('next') || '';
      var sameOrigin = next.charAt(0) === '/' && next.charAt(1) !== '/';
      var target = sameOrigin ? next
        : (d.user && d.user.role === 'rent_admin' ? '/rent/admin/' : '${isReg ? "/login" : "/write"}');
      setTimeout(function(){ location.href = target; }, 700);
    } else {
      msg.className = 'msg err'; msg.textContent = d.error || '失败';
      btn.disabled = false;
    }
  } catch (e) {
    msg.className = 'msg err'; msg.textContent = '网络错误'; btn.disabled = false;
  }
});
</script>`;
	return shell({ title: isReg ? "注册" : "登录", user: null, body });
}

export function writePage(user) {
	const body = `
<h1>写一篇文章</h1>
<p class="meta">存进去立刻生效，不需要重新构建。</p>
<div class="card">
  <label>标题</label>
  <input id="title" placeholder="取个能让人想点的标题">
  <label>正文（支持 Markdown）</label>
  <textarea id="body" placeholder="## 小标题&#10;&#10;正文……"></textarea>
  <button id="pub">发布</button>
  <div class="msg" id="msg"></div>
</div>
<script>
document.getElementById('pub').addEventListener('click', async function(){
  var msg = document.getElementById('msg'), btn = this;
  btn.disabled = true; msg.className='msg'; msg.textContent='发布中…';
  try {
    var r = await fetch('/api/posts', { method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ title: document.getElementById('title').value, body: document.getElementById('body').value })});
    var d = await r.json();
    if (d.ok) { msg.className='msg ok'; msg.textContent='已发布'; location.href = '/p/' + d.slug + '/'; }
    else { msg.className='msg err'; msg.textContent = d.error || '失败'; btn.disabled=false; }
  } catch(e) { msg.className='msg err'; msg.textContent='网络错误'; btn.disabled=false; }
});
</script>`;
	return shell({ title: "写文章", user, body });
}

export function postPage(post, user) {
	const tags = (post.tags || []).map((t) => `<span class="tag">#${esc(t)}</span>`).join("");
	const when = new Date(post.createdAt + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
	const body = `
<h1>${esc(post.title)}</h1>
<div class="meta">${esc(post.author)} · ${when} ${tags}</div>
<article>${renderMarkdown(post.body)}</article>
<p class="meta" style="margin-top:40px"><a href="/p/">← 全部文章</a></p>`;
	return shell({ title: post.title, user, body });
}

export function listPage(posts, user) {
	const items = posts
		.map((p) => {
			const when = new Date(p.createdAt + 8 * 3600 * 1000).toISOString().slice(0, 10);
			return `<li><a href="/p/${esc(p.slug)}/">${esc(p.title)}</a><div class="meta" style="margin:4px 0 0">${esc(p.author)} · ${when}</div></li>`;
		})
		.join("");
	const body = `<h1>文章</h1><p class="meta">${posts.length} 篇</p>${
		posts.length ? `<ul class="post-list">${items}</ul>` : `<p class="meta">还没有人发过文章。</p>`
	}`;
	return shell({ title: "文章", user, body });
}

export function adminPage(users, invites) {
	const userRows = users
		.map(
			(u) =>
				`<tr><td>${esc(u.name)}</td><td>${esc(u.role)}</td><td>${new Date(u.createdAt + 8 * 3600 * 1000).toISOString().slice(0, 10)}</td>
<td><button class="ghost role-btn" data-name="${esc(u.name)}" data-role="${u.role === "admin" ? "user" : "admin"}">${u.role === "admin" ? "降为普通" : "设为管理员"}</button></td></tr>`,
		)
		.join("");
	const used = invites.filter((i) => i.used).length;
	const body = `
<h1>管理</h1>
<p class="meta">已注册 ${users.length} 人 · 邀请码已用 ${used} / ${invites.length}</p>
<div class="card"><h3 style="margin-top:0">用户</h3>
<table><tr><th>用户名</th><th>角色</th><th>注册时间</th><th>操作</th></tr>${userRows}</table>
<div class="msg" id="amsg"></div></div>
<div class="card"><h3 style="margin-top:0">邀请码</h3>
<table><tr><th>#</th><th>角色</th><th>状态</th></tr>
${invites.map((i, n) => `<tr><td>${n + 1}</td><td>${esc(i.role)}</td><td>${i.used ? "已用（" + esc(i.usedBy) + "）" : "未使用"}</td></tr>`).join("")}
</table></div>
<script>
document.querySelectorAll('.role-btn').forEach(function(b){
  b.addEventListener('click', async function(){
    var msg = document.getElementById('amsg');
    b.disabled = true;
    try {
      var r = await fetch('/api/admin/role', { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ name: b.dataset.name, role: b.dataset.role })});
      var d = await r.json();
      if (d.ok) { msg.className='msg ok'; msg.textContent = '已更新 ' + d.user.name + ' → ' + d.user.role; setTimeout(function(){location.reload();}, 600); }
      else { msg.className='msg err'; msg.textContent = d.error || '失败'; b.disabled = false; }
    } catch(e) { msg.className='msg err'; msg.textContent='网络错误'; b.disabled=false; }
  });
});
</script>`;
	return shell({ title: "管理", user: { name: "admin", role: "admin" }, body });
}

export function errorPage(status, message, user) {
	return shell({ title: String(status), user, body: `<h1>${status}</h1><p class="meta">${esc(message)}</p>` });
}
