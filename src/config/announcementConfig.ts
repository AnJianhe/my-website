import type { AnnouncementConfig } from "../types/announcementConfig";

export const announcementConfig: AnnouncementConfig = {
	// 公告标题
	title: "CatHe Pro 7.2 DEV 暂缓发布",

	// 公告内容
	content:
		"Pro 7.1 继续稳定服务；Flash 7.2 发布计划单独评估。审计进行中，完整说明见技术文章。",

	// 是否允许用户关闭公告
	closable: true,

	link: {
		// 启用链接
		enable: true,
		// 链接文本
		text: "阅读技术说明",
		// 链接 URL
		url: "/posts/cathe-pro-7-2-delay-engineering-note/",
		// 内部链接
		external: false,
	},
};
