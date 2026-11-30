// 合集 / 连载的配置类型定义

export interface SeriesItem {
	/** 合集 id，写进文章 frontmatter 的 `series` 字段（英文 / 拼音，不要空格） */
	id: string;
	/** 合集显示名，显示在合集页标题和文章页的合集条上 */
	name: string;
	/** 合集简介，显示在合集页顶部 */
	description?: string;
}

export type SeriesConfig = SeriesItem[];
