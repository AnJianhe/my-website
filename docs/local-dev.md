# 本地开发与回滚

## 本地跑起来（不烧 Cloudflare 额度）

```bash
pnpm dev:worker       # Worker + 静态资源，走本地 KV，监听 0.0.0.0:8787
pnpm dev              # 只起 Astro 开发服务器（改页面热更新快，但接口 404）
```

`dev:worker` 用的是 wrangler 的**本地模式**，数据存在 `.wrangler/state/` 下，和线上 KV 完全隔离，随便造数据不怕污染生产。

手机要访问的话，用同一个局域网内的 IP：`http://<你的内网IP>:8787/rent/`。
Windows 第一次可能会弹防火墙，放行「专用网络」即可。

### 本地造一个测试账号

```bash
node .tmp/make-local-user2.cjs test test12345 admin
```

然后访问 `/rent/admin/`，会跳到登录页，用 `test / test12345` 登录。
本地是 http，带 `Secure` 标记的 cookie 存不进去，但代码里有用 `localStorage` 里的 token 兜底的 Bearer 认证，所以照样能登。

### 本地改完先验证

```bash
pnpm check    # Astro 诊断，0 errors 才算过
pnpm test     # worker 单元测试，54 个
pnpm build    # 生产构建，确认能打包
```

三个都过了再提 PR，能省掉一轮「推上去等 5 分钟才发现挂」。

---

## 一键回滚

线上出问题时：

```powershell
# 回滚到上一个提交
.\scripts\rollback.ps1

# 回滚到指定提交
.\scripts\rollback.ps1 5d75c71

# 只看会发生什么，不动手
.\scripts\rollback.ps1 5d75c71 -DryRun
```

原理：在 master 之上新建一个 commit，**它的 tree 等于目标 commit 的 tree**。
也就是「用一次提交把整个仓库恢复到那个状态」，历史不丢，随时可以再回滚回来。

回滚后 Cloudflare 会自动重新构建，约 4–5 分钟生效。
脚本最后会打印「怎么撤销这次回滚」的命令，记得复制走。

### 什么情况该回滚

| 情况 | 手段 |
|---|---|
| 页面白屏 / 登录不上 / 下单报错 | 立刻回滚 |
| 某个功能不好用但网站还能开 | 先热修，不回滚 |
| 数据被写坏 | 回滚代码没用，要用 `docs/incident-response.md` 里「数据丢失」那套 |

---

## 部署节奏

**别每改一行就推。** 一次 PR 会触发一次完整构建，大约 4–5 分钟。

建议：
- 一个批次 / 一个功能组提一次 PR
- 本地 `pnpm check && pnpm test && pnpm build` 都过再推
- 推送后不用盯着，先干别的，想起来再验证

现在的做法（每次改动都走 PR，提完直接合并，不做 review）适合单人项目，但**合并之后一定要去线上验证一次**，因为构建也是会失败的。
