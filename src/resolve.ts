import type { Api, ModelCost, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { splitBetas } from "./betas.ts";
import { type BuiltinModel, findBuiltin, findBuiltinIn, isFreeModel, type Vendor, vendorOf } from "./builtin.ts";
import type { Catalog, CatalogModel } from "./catalog.ts";
import { findModelsDev, type ModelsDevModel } from "./modelsdev.ts";
import { baseUrlFor, DEFAULT_API, type ModelOverride, type ServiceConfig } from "./service.ts";

export { baseUrlFor } from "./service.ts";

/** 每个值来自哪一层：手动设置、服务端目录、pi 自带目录、models.dev，还是默认值。 */
export type Source = "manual" | "server" | "pi" | "modelsdev" | "default";

/** compat 里每个字段的来源。 */
export type CompatSource = "manual" | "pi" | "default";

/** 协议来自哪一步判断。 */
export type ApiSource = "manual" | "native_endpoints" | "owned_by" | "name" | "default";

export interface Sourced<T, S = Source> {
	value: T;
	source: S;
}

export interface ResolvedModel {
	id: string;
	ownedBy?: string;
	/** 服务端标了隐藏、看名字是图片生成模型，或者 models.dev 标的类型不是对话模型。只影响管理页默认显示不显示。 */
	hidden: boolean;
	/** 已启用，但服务端目录里没有这个模型。 */
	missing: boolean;
	name: Sourced<string>;
	api: Sourced<Api, ApiSource>;
	baseUrl: Sourced<string, "manual" | "default">;
	/** 交给 pi 的请求头。Anthropic 协议的模型不含 `anthropic-beta`，它的值在 `betas` 里。 */
	headers?: Record<string, string>;
	/** 追加到 pi 的 beta 列表里的 Anthropic beta，见 `splitBetas()`。 */
	betas: string[];
	contextWindow: Sourced<number>;
	maxTokens: Sourced<number>;
	input: Sourced<("text" | "image")[]>;
	reasoning: Sourced<boolean>;
	thinkingLevelMap: Sourced<ThinkingLevelMap | undefined>;
	compat: Sourced<Record<string, unknown> | undefined>;
	/** 最终 compat 里每个字段的来源。 */
	compatSources: Record<string, CompatSource>;
	cost: Sourced<ModelCost>;
	/** pi 自带目录里按名字匹配上的条目，没有就是 undefined。 */
	builtin?: string;
	/** models.dev 里按名字匹配上的 `<服务商>/<模型 id>`，没有就是 undefined。 */
	modelsDev?: string;
	/** models.dev 标的模型类型，没匹配上时为 undefined，按对话模型处理。 */
	modelType?: string;
}

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

export const PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 管理页可选、手动设置允许的协议。 */
export const SUPPORTED_APIS: Api[] = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"mistral-conversations",
];

const DEFAULTS = { contextWindow: 128000, maxTokens: 16384 };
const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * 服务端列出的档位照原样映射，没列出的设为 null。`off` 只在服务端列出 `none` 或 `off` 时开放，
 * 值沿用服务端的写法；`ultra` 这类 pi 没有的档位丢弃。再按协议去掉 pi 发不出去的档位。
 */
export function levelsToMap(levels: string[], api?: Api): ThinkingLevelMap {
	const offered = new Set(levels.map((level) => level.toLowerCase()));
	const map: ThinkingLevelMap = {};
	for (const level of PI_LEVELS) {
		if (level === "off") map.off = offered.has("none") ? "none" : offered.has("off") ? "off" : null;
		else map[level] = offered.has(level) ? level : null;
	}
	// pi 的 Google 实现只接受 minimal 到 high；Anthropic 实现会把 minimal 原样当作 effort 发出，服务端不认。
	if (api === "google-generative-ai") map.xhigh = map.max = null;
	if (api === "anthropic-messages") map.minimal = null;
	return map;
}

/** 有 off 以外的可选档位才算支持调节思考。 */
function hasThinking(map: ThinkingLevelMap): boolean {
	return supportedLevels(true, map).some((level) => level !== "off");
}

/**
 * 列出 pi 里可调的思考档位，规则和 pi 的 getSupportedThinkingLevels 一致。
 * 不支持思考时 pi 返回 ["off"]，这里返回空数组，方便显示"不支持调节"。
 */
export function supportedLevels(reasoning: boolean, map: ThinkingLevelMap | undefined): string[] {
	if (!reasoning) return [];
	return PI_LEVELS.filter((level) => {
		const mapped = map?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		// 没写 off 时 pi 会提供"关闭思考"，这里照实显示。
		return true;
	});
}

// antigravity 背后既有 Gemini 也有 Claude，看不出协议，交给按名字判断。
const OWNED_BY_API: Record<string, Api> = {
	openai: "openai-responses",
	codex: "openai-responses",
	anthropic: "anthropic-messages",
	claude: "anthropic-messages",
	gemini: "google-generative-ai",
	google: "google-generative-ai",
	xai: "openai-responses",
	grok: "openai-responses",
};

const ENDPOINT_API: Record<string, Api> = {
	"/v1/responses": "openai-responses",
	"/v1/chat/completions": "openai-completions",
	"/v1/messages": "anthropic-messages",
};

export function selectApi(model: CatalogModel, service: ServiceConfig, override?: ModelOverride): Sourced<Api, ApiSource> {
	if (override?.api) return { value: override.api, source: "manual" };
	for (const endpoint of model.nativeEndpoints ?? []) {
		const api = ENDPOINT_API[endpoint.replace(/\/+$/, "")];
		if (api) return { value: api, source: "native_endpoints" };
	}
	const byOwner = model.ownedBy ? OWNED_BY_API[model.ownedBy.toLowerCase()] : undefined;
	if (byOwner) return { value: byOwner, source: "owned_by" };
	const name = model.id.toLowerCase();
	if (name.includes("claude")) return { value: "anthropic-messages", source: "name" };
	if (name.includes("gpt")) return { value: "openai-responses", source: "name" };
	if (name.includes("gemini")) return { value: "google-generative-ai", source: "name" };
	return { value: service.defaultApi ?? DEFAULT_API, source: "default" };
}

/** openai-codex-responses、azure-openai-responses 和 openai-responses 用同一套 compat。 */
function compatFamily(api: Api): Api {
	return api === "openai-codex-responses" || api === "azure-openai-responses" ? "openai-responses" : api;
}

function pick<T>(manual: T | undefined, server: T | undefined, pi: T | undefined, modelsDev: T | undefined, fallback: T): Sourced<T> {
	if (manual !== undefined) return { value: manual, source: "manual" };
	if (server !== undefined) return { value: server, source: "server" };
	if (pi !== undefined) return { value: pi, source: "pi" };
	if (modelsDev !== undefined) return { value: modelsDev, source: "modelsdev" };
	return { value: fallback, source: "default" };
}

/**
 * compat 只从原厂抄。背后是 ChatGPT 订阅的 GPT 改抄 openai-codex 的订阅版条目，
 * 官方 API 的一些能力（如 supportsExplicitPromptCacheMode）订阅版没有。
 */
function compatSource(vendor: Vendor | undefined, model: CatalogModel, catalog: Catalog | undefined): BuiltinModel | undefined {
	if (!vendor) return undefined;
	if (vendor === "openai" && (catalog?.codex || model.ownedBy?.toLowerCase() === "codex")) {
		return findBuiltinIn("openai-codex", model.id);
	}
	return findBuiltinIn(vendor, model.id);
}

/**
 * 手动填写的档位用 pi 的档位名。`off` 写成 `none`，和 OpenAI 关闭思考时的 effort 值一致；
 * 单独一个 `none` 由管理页存成空数组，表示不支持调节思考。
 */
function manualLevels(levels: string[]): string[] {
	return levels.map((level) => (level === "off" ? "none" : level));
}

function resolveThinking(
	override: ModelOverride | undefined,
	model: CatalogModel,
	builtin: BuiltinModel | undefined,
	dev: ModelsDevModel | undefined,
	api: Api,
): { reasoning: Sourced<boolean>; map: Sourced<ThinkingLevelMap | undefined> } {
	if (override?.thinkingLevelMap || override?.thinkingLevels) {
		const map = override.thinkingLevelMap ?? levelsToMap(manualLevels(override.thinkingLevels ?? []), api);
		const reasoning = hasThinking(map);
		return { reasoning: { value: reasoning, source: "manual" }, map: { value: reasoning ? map : undefined, source: "manual" } };
	}
	if (model.reasoningLevels) {
		const map = levelsToMap(model.reasoningLevels, api);
		// 档位列表为空（如 claude-opus-5-5-high）：思考强度已固定在模型名里，不让 pi 发思考参数。
		const usable = hasThinking(map);
		return {
			reasoning: { value: usable, source: "server" },
			map: { value: usable ? map : undefined, source: "server" },
		};
	}
	if (builtin) {
		return {
			reasoning: { value: builtin.reasoning, source: "pi" },
			map: { value: builtin.reasoning ? builtin.thinkingLevelMap : undefined, source: "pi" },
		};
	}
	if (dev?.reasoning !== undefined) {
		// 只列了 supported 时交给 pi 的默认档位。toggle 和 budget 不转换，pi 自己生成目录时也不用它们。
		const map = dev.reasoning && dev.effort ? levelsToMap(dev.effort, api) : undefined;
		const reasoning = dev.reasoning && (!map || hasThinking(map));
		return {
			reasoning: { value: reasoning, source: "modelsdev" },
			map: { value: reasoning ? map : undefined, source: "modelsdev" },
		};
	}
	return { reasoning: { value: false, source: "default" }, map: { value: undefined, source: "default" } };
}

/**
 * 不支持调节思考的模型（如 claude-opus-5-5-high）去掉和思考有关的标志：
 * 带着 forceAdaptiveThinking 或 supportsMidConvoEffort 时，pi 不看 reasoning，照样发思考参数。
 */
const THINKING_COMPAT = ["forceAdaptiveThinking", "supportsMidConvoEffort"];

function copiedCompat(compat: Record<string, unknown>, reasoning: boolean): Record<string, unknown> {
	if (reasoning) return compat;
	return Object.fromEntries(Object.entries(compat).filter(([key]) => !THINKING_COMPAT.includes(key)));
}

/**
 * 依次合并：pi 自带目录抄来的部分；Anthropic 协议默认开启会话亲和；手动 compat 逐字段覆盖，
 * 值为 null 表示删掉这个字段。不修改手动配置和 pi 自带目录里的对象。
 */
function resolveCompat(
	manual: Record<string, unknown> | undefined,
	copied: Record<string, unknown> | undefined,
	api: Api,
): { compat: ResolvedModel["compat"]; sources: Record<string, CompatSource> } {
	const value: Record<string, unknown> = {};
	const sources: Record<string, CompatSource> = {};
	const set = (key: string, item: unknown, source: CompatSource) => {
		value[key] = item;
		sources[key] = source;
	};
	for (const [key, item] of Object.entries(copied ?? {})) set(key, item, "pi");
	if (api === "anthropic-messages") set("sendSessionAffinityHeaders", true, "default");
	for (const [key, item] of Object.entries(manual ?? {})) {
		if (item === null) {
			delete value[key];
			delete sources[key];
		} else if (item !== undefined) {
			set(key, item, "manual");
		}
	}
	const source: CompatSource = manual && Object.keys(manual).length ? "manual" : copied && Object.keys(copied).length ? "pi" : "default";
	return { compat: { value: Object.keys(value).length ? value : undefined, source }, sources };
}

/** models.dev 标为非 chat 的模型（分类、出图、向量等）pi 不能拿来对话，不注册。 */
export function isChatModel(model: ResolvedModel): boolean {
	return model.modelType === undefined || model.modelType === "chat";
}

export function resolveModel(
	service: ServiceConfig,
	model: CatalogModel,
	catalog: Catalog | undefined,
	missing = false,
): ResolvedModel {
	const override = service.overrides[model.id];
	const vendor = vendorOf(model.id, model.ownedBy);
	const builtin = findBuiltin(model.id, vendor);
	const dev = findModelsDev(model.id, vendor);
	const api = selectApi(model, service, override);
	const thinking = resolveThinking(override, model, builtin, dev, api.value);
	// 协议和原厂条目不同时（如手动把 Claude 改成走 openai-completions），抄来的 compat 不适用。
	const compatFrom = compatSource(vendor, model, catalog);
	const copied =
		compatFrom?.compat && compatFamily(compatFrom.api) === compatFamily(api.value)
			? copiedCompat(compatFrom.compat as Record<string, unknown>, thinking.reasoning.value)
			: undefined;
	const { compat, sources: compatSources } = resolveCompat(override?.compat, copied, api.value);
	// 价格一律按官方 API，GPT 也找 openai，不找订阅版。
	const costFrom = vendor ? findBuiltinIn(vendor, model.id) : undefined;
	// 免费模型去掉 -free 才匹配上时，那是收费版的条目，不抄它的价格。
	const costOf = <T>(entry: { id: string; cost?: T } | undefined) =>
		entry && isFreeModel(model.id) && !isFreeModel(entry.id) ? undefined : entry?.cost;
	const contextWindow = pick(override?.contextWindow, model.contextWindow, builtin?.contextWindow, dev?.contextWindow, DEFAULTS.contextWindow);
	const modelType = dev?.type;
	const { headers, betas } = splitBetas({ ...service.headers, ...override?.headers }, api.value, contextWindow.value, vendor === "anthropic");

	return {
		id: model.id,
		ownedBy: model.ownedBy,
		hidden: serverHidden(model) || (modelType !== undefined && modelType !== "chat"),
		missing,
		// 去掉后缀才匹配上时不借用名字，否则 claude-opus-5-5 和 claude-opus-5-5-high 会显示成同一个名字。
		name: pick(
			override?.name,
			model.name,
			builtin && sameModel(builtin.id, model.id) ? builtin.name : undefined,
			dev && sameModel(dev.id, model.id) ? dev.name : undefined,
			model.id,
		),
		api,
		baseUrl: override?.baseUrl
			? { value: override.baseUrl, source: "manual" }
			: { value: baseUrlFor(service.baseUrl, api.value), source: "default" },
		headers: Object.keys(headers).length ? headers : undefined,
		betas,
		contextWindow,
		maxTokens: pick(override?.maxTokens, model.maxTokens, builtin?.maxTokens, dev?.maxTokens, DEFAULTS.maxTokens),
		input: pick(override?.input, model.input, builtin?.input, dev?.input, ["text"]),
		reasoning: thinking.reasoning,
		thinkingLevelMap: thinking.map,
		compat,
		compatSources,
		cost: pick(override?.cost, undefined, costOf(costFrom), costOf(dev), ZERO_COST),
		builtin: builtin ? `${builtin.provider}/${builtin.id}` : undefined,
		modelsDev: dev ? `${dev.provider}/${dev.id}` : undefined,
		modelType,
	};
}

/**
 * 名字里有独立的 image 一词的是图片生成模型，pi 不能拿它对话。CLIProxyAPI 把 gpt-image-* 标成隐藏，
 * 却把 gemini-3.1-flash-image 这类模型标成显示，所以按名字补上。
 */
const IMAGE_MODEL = /(^|[-_/.])image([-_/.]|$)/i;

/** 不依赖 models.dev 就能判断的隐藏：服务端标为隐藏，或者名字里有独立的 image 一词（图片生成模型）。 */
export function serverHidden(model: CatalogModel): boolean {
	return (model.hidden ?? false) || IMAGE_MODEL.test(model.id);
}

function sameModel(builtinId: string, id: string): boolean {
	return builtinId === id || builtinId === id.slice(id.lastIndexOf("/") + 1);
}

/** 列出服务上的全部模型；已启用但目录里没有的也列出来，读过目录时标为 missing。 */
export function resolveService(service: ServiceConfig, catalog: Catalog | undefined): ResolvedModel[] {
	const models = catalog?.models ?? [];
	const known = new Set(models.map((model) => model.id));
	const resolved = models.map((model) => resolveModel(service, model, catalog));
	for (const id of service.enabled) {
		if (!known.has(id)) resolved.push(resolveModel(service, { id }, catalog, catalog !== undefined));
	}
	return resolved;
}

const FALLBACK_SOURCES = new Set<Source>(["modelsdev", "default"]);

/** 上下文、最大输出、输入、思考或价格里有取自 models.dev 或默认值的，需要 models.dev 的数据。 */
export function usesFallback(model: ResolvedModel): boolean {
	return [model.contextWindow, model.maxTokens, model.input, model.reasoning, model.cost].some((value) => FALLBACK_SOURCES.has(value.source));
}

/** 上下文或最大输出没有查到，用的是默认值。管理页标为“缺参数”。 */
export function lacksLimits(model: ResolvedModel): boolean {
	return model.contextWindow.source === "default" || model.maxTokens.source === "default";
}

export function toProviderModel(model: ResolvedModel): ChatModelConfig {
	return {
		id: model.id,
		name: model.name.value,
		api: model.api.value,
		baseUrl: model.baseUrl.value,
		headers: model.headers,
		reasoning: model.reasoning.value,
		thinkingLevelMap: model.thinkingLevelMap.value,
		input: model.input.value,
		cost: model.cost.value,
		contextWindow: model.contextWindow.value,
		maxTokens: model.maxTokens.value,
		compat: model.compat.value as ChatModelConfig["compat"],
	};
}
