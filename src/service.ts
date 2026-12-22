import type { Api, ModelCost, ThinkingLevelMap } from "@earendil-works/pi-ai";

// 服务配置的类型和纯函数，不读文件，也不依赖 pi，供 pi 扩展和 Roam 插件共用。

/** 单个模型的手动设置。没写的项按服务端目录、pi 自带目录、models.dev、默认值的顺序取。 */
export interface ModelOverride {
	name?: string;
	api?: Api;
	baseUrl?: string;
	headers?: Record<string, string>;
	contextWindow?: number;
	maxTokens?: number;
	input?: ("text" | "image")[];
	/** 支持的 pi 思考档位，如 ["low", "medium", "high"]。空数组表示不支持调节思考强度。 */
	thinkingLevels?: string[];
	thinkingLevelMap?: ThinkingLevelMap;
	/** 逐字段覆盖抄来的 compat，值为 null 表示删掉这个字段。 */
	compat?: Record<string, unknown>;
	cost?: ModelCost;
}

export interface ServiceConfig {
	/** pi 里的服务商名，模型写成 `<name>/<模型 id>`。 */
	name: string;
	displayName?: string;
	/** 服务根地址，不带 `/v1`。 */
	baseUrl: string;
	/** 协议按模型分别判断，同一服务可混用多种协议，无需按协议拆分。仅无法判断时使用此项。 */
	defaultApi?: Api;
	/** 设置了这个环境变量时，优先用它作为密钥。 */
	apiKeyEnv?: string;
	/** 加在这个服务所有请求上的请求头。 */
	headers?: Record<string, string>;
	/** 停用整个服务：不注册到 pi，其余设置保留。 */
	disabled?: boolean;
	/** 每系最新：目录刷新后，已启用模型所在的每个系列只保留最新版。见 `src/family.ts`。 */
	latestPerFamily?: boolean;
	/** 启用的模型 id。 */
	enabled: string[];
	/** 已添加的图像模型 id，由用户手动填写，注册成 pi 的图像模型。没有时不写这个字段。 */
	images?: string[];
	overrides: Record<string, ModelOverride>;
}

export const DEFAULT_API: Api = "openai-completions";

/** 补齐缺省字段。手工编辑的文件可能缺字段或类型不对，这里只保证结构，内容由 Endpoints 校验。 */
export function normalizeService(service: Partial<ServiceConfig>): ServiceConfig {
	return {
		...service,
		name: typeof service.name === "string" ? service.name : "",
		baseUrl: normalizeRoot(service.baseUrl),
		// 启用时不写这个字段，免得改动现有配置。
		disabled: service.disabled === true ? true : undefined,
		latestPerFamily: service.latestPerFamily === true ? true : undefined,
		enabled: Array.isArray(service.enabled) ? service.enabled.filter((id) => typeof id === "string") : [],
		// 按模型 id 取值，id 来自服务端目录，同样不能读到继承的属性。
		overrides: dict(service.overrides && typeof service.overrides === "object" ? service.overrides : {}),
	};
}

/** 去掉末尾的 `/` 和 `/v1`，用户填 `https://x.com/v1` 和 `https://x.com` 效果一样。 */
export function normalizeRoot(url: unknown): string {
	return typeof url === "string" ? url.trim().replace(/\/+$/, "").replace(/\/v1$/, "") : "";
}

/** 按协议拼接请求地址。 */
export function baseUrlFor(root: string, api: Api): string {
	switch (api) {
		case "anthropic-messages":
			return root;
		case "google-generative-ai":
			return `${root}/v1beta`;
		default:
			return `${root}/v1`;
	}
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 按服务名取值的对象一律没有原型：`constructor` 这类合法的服务名在普通对象上会读到继承来的属性。
 * 只复制自有属性；JSON 里的 `__proto__` 键在没有原型的对象上是普通属性。
 */
export function dict<T>(value: Record<string, T>): Record<string, T> {
	const result = Object.create(null) as Record<string, T>;
	if (isRecord(value)) for (const [key, item] of Object.entries(value)) result[key] = item as T;
	return result;
}

/**
 * 检查并规范化用户填写的服务地址，不合规时返回 undefined。结果是不带末尾 `/` 和 `/v1` 的根地址。
 * 不接受用户名、查询参数和片段：拼接请求路径后它们会失效，也可能把凭据带进日志。
 */
export function parseRoot(address: string): string | undefined {
	const root = normalizeRoot(address);
	if (!/^https?:\/\//i.test(root) || !URL.canParse(root)) return undefined;
	const url = new URL(root);
	if (url.username || url.password || root.includes("?") || root.includes("#")) return undefined;
	return normalizeRoot(url.origin + url.pathname);
}
