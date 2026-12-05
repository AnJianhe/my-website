---
title: 为什么背景图只在页面下半部分出现
published: 2026-12-05
description: 一个 CSS 层叠问题，我先后怀疑了 JS、定位和 z-index，最后发现是别人的 body 样式跑进了我的文章页。
tags: [开发记录, CSS, Astro, 排查]
category: 开发记录
draft: false
---

现象很好笑：打开任何一篇文章，上半部分是纯黑的，往下滚一屏，背景图才出现。

不是「图没加载」，也不是「加载慢」——它一直在那儿，只是被挡着。

## 先说结论

```css
body { background: #191919 }
```

某一段样式把 `body` 刷成了不透明的深灰，而背景图是 `position: fixed; z-index: -1`。

**负 z-index 的元素画在 body 背景之下**，所以一整块被盖死了。

那为什么滚下去又能看见？因为那段样式还给 `body` 钉了 `height: 100dvh`——**body 的背景盒只有一屏高**。滚过第一屏，body 背景到头了，底下的壁纸就露出来了。

两个症状、一个原因。

## 我猜错的三个方向

**① 图没加载 / JS 淡入失败**

背景图的标签长这样：

```html
<img src="..." class="... opacity-0 transition-opacity" loading="eager">
```

初始 `opacity-0`，靠一段脚本淡入。第一反应就是「脚本没跑」。

查了一下：`opacity` 是 `1`，`naturalWidth` 有值，`complete: true`。图和动画都正常。**排除了。**

**② 定位跑偏了**

怀疑那个容器没吃到 `position: fixed`，跑到文档流末尾去了——那样确实会「只在页面底部出现」。

查 computed style：`position: fixed`、`height` 等于视口高、`inset: 0`。**也对。排除了。**

**③ z-index 不够**

`z-index: -1` 是不是被别的层盖住了？可页面上没有比它更底的东西。**又猜错。**

## 决定性的一步

三个方向都排除了，我换了个问法：**不看那张图，看它被什么盖着。**

在 DevTools 里选中 `body`，看它的 computed `background-color`：

```
rgb(25, 25, 25)
```

但站点配置里 `body` 不该有背景色。

把这一条临时改成 `transparent`——**背景图立刻出现在顶部**。

一改就好的东西，就是根因。

## 那行样式是谁写进去的

查 `document.styleSheets`，发现页面 `<head>` 里多了 8 个 CSS，其中一个叫 `_scene_.css`。

那是我自己另一个页面（`src/pages/app/[scene].astro`）的样式，里面写着：

```css
body {
	background: #191919;
	height: 100dvh;
	display: grid;
	...
}
```

问题出在两处：

1. **Astro 不会给 `body` 这种选择器加 scope**。写在组件里的 `body {...}` 就是全局的。
2. 那个页面用 `import.meta.glob("../../**", { import: "default" })` 把 `src/` 下所有模块都拉了进来——**于是它的样式被一起打包进了文章页的 head**。

也就是说：我不是被浏览器坑了，是被自己三个月前写的一行 `body` 选择器坑了。

## 修法

一行，加个条件：

```css
html[data-wallpaper-mode="overlay"] body,
body.wallpaper-transparent {
	background: transparent !important;
}
```

只在「壁纸叠加模式」下把 body 变透明，其他页面照旧。

不动 z-index、不动卡片透明度、不加 JS。

## 三条教训

**① 组件里永远别写 `body` / `html` 选择器。** Astro 的 scope 只作用于 class，标签选择器会漏到全站。真要写，加一个自己的类名。

**② `import.meta.glob` 是个很宽的网。** 想拿图片，就限定后缀；写成 `"../../**"` 会把不相干的组件和样式一起拖进来。

**③ 排除法要落到「谁盖着它」，而不是「它为什么不显示」。**

我前三个猜想都是在问「这张图怎么了」，全都错了。换成「它上面压着什么」，第四步就找到了。
