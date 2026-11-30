import { type CollectionEntry, getCollection } from "astro:content";
import { seriesConfig } from "@/config/seriesConfig";
import { getPostUrlBySlug, url } from "@utils/url-utils";

/** 合集里的一篇文章（按合集中的顺序排好后的一篇） */
export interface SeriesPost {
	/** 文章 id（带 .md 扩展名，和 astro:content 一致） */
	id: string;
	title: string;
	description: string;
	published: Date;
	/** 合集内序号，从 1 开始 */
	order: number;
	url: string;
}

/** 一个合集 */
export interface Series {
	id: string;
	name: string;
	description: string;
	url: string;
	/** 已按合集顺序排好的文章 */
	posts: SeriesPost[];
}

/** 文章页需要的上下文：当前文章在合集中的位置 + 前后篇 */
export interface SeriesContext {
	series: Series;
	/** 当前文章在 posts 数组里的下标，从 0 开始 */
	index: number;
	/** 当前文章的序号，从 1 开始 */
	position: number;
	/** 合集总篇数 */
	total: number;
	prev: SeriesPost | null;
	next: SeriesPost | null;
}

/** 合集落地页地址，如 /series/windows/ */
export function getSeriesUrl(seriesId: string): string {
	return url(`/series/${encodeURIComponent(seriesId)}/`);
}

/** 取合集 id（去掉首尾空白）；空字符串表示这篇不属于任何合集 */
export function getSeriesId(entry: CollectionEntry<"posts">): string {
	return (entry.data.series ?? "").trim();
}

/**
 * 合集内排序：先按 seriesOrder 升序，
 * 没写 seriesOrder 的排在后面并按发布时间升序，最后用 id 兜底保证稳定。
 */
function compareSeriesPosts(
	a: CollectionEntry<"posts">,
	b: CollectionEntry<"posts">,
): number {
	const orderA =
		typeof a.data.seriesOrder === "number"
			? a.data.seriesOrder
			: Number.MAX_SAFE_INTEGER;
	const orderB =
		typeof b.data.seriesOrder === "number"
			? b.data.seriesOrder
			: Number.MAX_SAFE_INTEGER;

	if (orderA !== orderB) return orderA - orderB;

	const dateA = new Date(a.data.published).getTime();
	const dateB = new Date(b.data.published).getTime();
	if (dateA !== dateB) return dateA - dateB;

	return a.id.localeCompare(b.id);
}

/** 取出所有带 series 字段、且对当前环境可见的文章 */
async function getSeriesEntries(): Promise<CollectionEntry<"posts">[]> {
	return await getCollection("posts", ({ data }) => {
		if (!(data.series ?? "").trim()) return false;
		return import.meta.env.PROD ? data.draft !== true : true;
	});
}

function buildSeries(
	id: string,
	entries: CollectionEntry<"posts">[],
): Series {
	const meta = seriesConfig.find((item) => item.id === id);
	const sorted = [...entries].sort(compareSeriesPosts);

	return {
		id,
		name: meta?.name?.trim() || id,
		description: meta?.description?.trim() || "",
		url: getSeriesUrl(id),
		posts: sorted.map((entry, index) => ({
			id: entry.id,
			title: entry.data.title,
			description: entry.data.description ?? "",
			published: entry.data.published,
			order: index + 1,
			url: getPostUrlBySlug(entry.id),
		})),
	};
}

/**
 * 列出站点上所有合集。
 * 顺序：先按 seriesConfig 登记顺序，再把没有登记的 series id 补在后面（按字母序）。
 * 没有文章挂载的登记项不会生成合集页。
 */
export async function getAllSeries(): Promise<Series[]> {
	const entries = await getSeriesEntries();

	const grouped = new Map<string, CollectionEntry<"posts">[]>();
	for (const entry of entries) {
		const id = getSeriesId(entry);
		const list = grouped.get(id);
		if (list) list.push(entry);
		else grouped.set(id, [entry]);
	}

	const registeredIds = seriesConfig
		.map((item) => item.id)
		.filter((id) => grouped.has(id));
	const unregisteredIds = [...grouped.keys()]
		.filter((id) => !seriesConfig.some((item) => item.id === id))
		.sort((a, b) => a.localeCompare(b));

	return [...registeredIds, ...unregisteredIds].map((id) =>
		buildSeries(id, grouped.get(id) ?? []),
	);
}

/** 按 id 取单个合集（不存在时返回 null） */
export async function getSeries(seriesId: string): Promise<Series | null> {
	const id = seriesId.trim();
	if (!id) return null;
	const all = await getAllSeries();
	return all.find((item) => item.id === id) ?? null;
}

/** 文章页用：拿到当前文章所属合集、序号和前后篇 */
export async function getSeriesContext(
	entry: CollectionEntry<"posts">,
): Promise<SeriesContext | null> {
	const seriesId = getSeriesId(entry);
	if (!seriesId) return null;

	const series = await getSeries(seriesId);
	if (!series) return null;

	const index = series.posts.findIndex((post) => post.id === entry.id);
	if (index < 0) return null;

	return {
		series,
		index,
		position: index + 1,
		total: series.posts.length,
		prev: index > 0 ? series.posts[index - 1] : null,
		next: index < series.posts.length - 1 ? series.posts[index + 1] : null,
	};
}
