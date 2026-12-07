/**
 * 工作室考核 · 配置
 *
 * 改考试题量 / 时长 / 科目，只需要动这里。
 */

/** 联系方式：考生先找你要邀请码 */
export const CONTACT_EMAIL = "2789791910@qq.com";
export const CONTACT_PHONE = ""; // 填了就显示，留空只显示邮箱

/** 是否必须持有邀请码才能开考 */
export const REQUIRE_INVITE = true;

/** 挂在主站 Worker 上的路径前缀 */
export const EXAM_BASE = "/exam";

/** 科目表。key 必须和 data/<key>/ 目录名、题库里的 direction 一致。 */
export const DIRECTIONS = [
	{ key: "editing", name: "剪辑", desc: "剪辑点、节奏、软件操作与工程处理" },
	{ key: "python", name: "Python", desc: "语法、语言特性、标准库与并发" },
	{ key: "cpp", name: "C++", desc: "指针内存、面向对象、STL 与现代特性" },
	{ key: "java", name: "Java", desc: "语法、集合、JVM 与并发" },
	{ key: "directing", name: "编导创意", desc: "叙事结构、人物剧本、视听语言与策划" },
	{ key: "filming", name: "影视拍摄", desc: "曝光参数、镜头构图、灯光录音与器材" },
	{ key: "audio", name: "声音与配乐", desc: "录音、混音、响度规范与配乐版权" },
	{ key: "cover", name: "封面设计", desc: "平台尺寸、构图文字、色彩与点击率" },
	{ key: "growth", name: "流量运营", desc: "平台机制、数据指标、投放与转化" },
];

export const DIRECTION_BY_KEY = new Map(DIRECTIONS.map((d) => [d.key, d]));

/** 「全才」专用 key：题目从所有方向混合抽取 */
export const ALL_DIRECTION = "all";

/** 全才可选时长（分钟），题量由时长换算 */
export const TIME_OPTIONS = [15, 30, 45, 60];

/** 每分钟出几道题 */
export const QUESTIONS_PER_MINUTE = 1;

/** 全才模式题量上下限 */
export const MIN_QUESTIONS = 10;
export const MAX_QUESTIONS = 60;

/** 根据时长算题量 */
export function questionsForMinutes(minutes) {
	const n = Math.round(Number(minutes) * QUESTIONS_PER_MINUTE);
	return Math.max(MIN_QUESTIONS, Math.min(MAX_QUESTIONS, n));
}

/** 一次考核出多少题（含最后一道难题） */
export const QUESTIONS_PER_EXAM = 15;

/** 答题时长（分钟） */
export const EXAM_MINUTES = 15;

/** 最后一道难题从 hard 池里抽 */
export const HARD_LAST = true;

/** 提交后允许的宽限（秒），网络慢不至于被判超时 */
export const GRACE_SECONDS = 60;

/** 管理员后台 URL 里要带的 token，来自 Secret ADMIN_TOKEN */
export const ADMIN_TOKEN_ENV = "ADMIN_TOKEN";

/** 是否在提交后直接告诉考生得分（默认不告诉，只提示已提交） */
export const SHOW_SCORE_TO_CANDIDATE = false;
