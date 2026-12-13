import type { SeriesConfig } from "../types/seriesConfig";

/**
 * 合集 / 连载登记表
 *
 * 新增一个合集只需要三步：
 * 1. 在这里登记 `{ id, name, description }`；
 * 2. 给这个合集下的每篇文章 frontmatter 加两行：
 *        series: <上面的 id>
 *        seriesOrder: 1
 * 3. 提交。`/series/<id>/` 会自动生成，文章页也会自动出现合集条和上一篇/下一篇。
 *
 * 排序规则：先按 `seriesOrder` 升序；没写 `seriesOrder` 的排在后面，按发布时间升序。
 * 没有在这里登记的 series id 也会自动生成合集页，合集名回退成 id 本身。
 */
export const seriesConfig: SeriesConfig = [
	{
		id: "windows",
		name: "Windows 抢救记",
		description: "开机卡两分钟那次排查，和修完之后还动过的手术。",
	},
	{
		id: "roughcut",
		name: "视频粗剪",
		description: "一个把六小时素材压成二十分钟的工具，以及它带来的问题。",
	},
	{
		id: "n1",
		name: "N1 服务器",
		description:
			"一台六十块钱的电视盒子，从刷机到寄到韩国常驻，两篇：一篇散文，一篇日志。",
	},
];
