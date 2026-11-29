---
title: 给学校写一个调课系统：功能消失、主界面打不开的修复记录
published: 2026-11-29
description: Flask + SQLite 的小系统，从 CSRF 类型错到「主界面凭空消失」，哪些查清了，哪些没查清。
image: https://dl.mycathe.com/img/covers/school-timetable-system.webp
tags: [开发记录, Flask, 修复, 项目]
category: 开发记录
draft: false
---

这个系统不大：Flask + SQLite + Jinja2 模板 + 原生 JS，功能是登录、教师提交调课申请、管理员审批，外加一块挂在走廊的大屏幕（`/screen/101`）实时显示当天调课。

小归小，真正麻烦的不是写功能，是**它会在你什么都没改的情况下突然坏掉**。

## 一、两个真查出来的 bug

### CSRF 校验永远不过

代码里这么写的：

```python
if not secrets.compare_digest(token, session['csrf_token']):
    abort(400)
```

看起来没问题。但 `secrets.compare_digest` 要求两边**同类型**：一个 `str`、一个 `bytes`，它直接抛 `TypeError`，而不是返回 `False`。表现就是不管 token 对不对，表单都提交失败。

修法很小：

```python
if not secrets.compare_digest(token.encode('utf-8'), session['csrf_token'].encode('utf-8')):
```

这类 bug 最折磨人的地方在于它不报「你写错了」，它报的是「处理失败，请重试」。

### 账号体系是全局登录

原来的实现里，登录态是全局的——谁登录了，系统就认为当前用户是他。多人同时用的时候会串。

这个改动面比较大：拆出 `backend.py` 单独管认证，把 `current_user` 真正接到 session 上，再按 `role == 'admin'` 判断管理员。

## 二、多语言这件事，需求自己会跑

一开始说「加 20 种语言」，做到一半改成「只要 4 种，中英日韩」，过了一会儿又发回来一版 20 种的列表，里面还带阿拉伯语。

阿拉伯语意味着不只是翻译，而是**整个布局要镜像**（RTL）。这比多翻 16 种语言麻烦得多——按钮位置、箭头方向、进度条，全都要翻。

实现上我没手工写 20 份词条，而是做了个 `i18n.py`，用 `translate.googleapis.com/translate_a/single` 批量生成初稿，再人工校对。这一步省了大量时间，但也埋了个坑：**机翻会把术语翻错**，「调课」被翻成「course transfer」这种。所以最后发布前还是得一条条看。

## 三、「主界面不见了」

这是第二个会话的主题，也是我没彻底解决的那个。

现象：本地起服务后访问 `http://127.0.0.1:5000/`，浏览器直接回「拒绝了我们的连接请求」。也就是说端口根本没在监听，而不是页面 404。

排查做了这些：

1. `git status` / `git log` 看有没有未提交的改动
2. diff 两个提交（`f413132..dc341ef`），确认改动范围
3. 用 `app.test_client()` 在进程内请求 `/`，看应用本身能不能返回登录页
4. 清 `__pycache__`——`Remove-Item` 报占用，改用 `[System.IO.File]::Delete` 才删掉 `app.cpython-311.pyc`
5. 补 `.gitignore`、补一个 `启动调课系统.bat`

**结论：没定论。** 应用本身用 test_client 是能返回页面的，说明代码没死；但真起服务时端口就是不监听。最后的临时办法是直接开前端 `index.html` 先把界面给用户用。

我不打算把这个写成「已修复」。它只是被绕过了。

## 四、发 PR 这一段

改完之后没有直接推 `main`，而是开了个分支 `codex/repair-auth-backend-i18n`，提 PR #1，让 CI 跑一遍再合。

这一步的价值在于：**改动是我一个人写的，但检查不是我一个人做的**。CI 挂了就是挂了，没什么好争。

## 五、这个项目教会我的

1. **「操作失败，请重试」这种提示等于没有提示**。真正的错误要打到日志里，`TypeError` 和「校验不过」是两回事。
2. **需求会变，布局要提前留余地**。20 种语言里夹一个 RTL，这件事如果一开始没想到，后面就是返工。
3. **没查清就写没查清**。绕过和修复是两件事，混着写就是在骗下一个维护的人——可能就是三个月后的我。

---

## 相关链接

- 仓库：[AnJianhe/School-wide-course-adjustment-system](https://github.com/AnJianhe/School-wide-course-adjustment-system)
- 本次修复的 PR：[#1](https://github.com/AnJianhe/School-wide-course-adjustment-system/pull/1)

> 说明：文中隐去了校内路径、内网地址、账号信息与任何真实课表数据；截图不对外放。
