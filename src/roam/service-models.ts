// 把一个服务的设置和目录解析成 Roam 要的数据，参数的取值全部交给 pi 扩展也在用的 `resolve.ts`。

import type { JsonValue, Model } from "@earendil-works/pi-roam/v1";
import type { ModelId, ModelInfo } from "@earendil-works/pi-roam/v1/providers";
import { findBuiltinIn, vendorOf } from "../builtin.ts";
import type { Catalog, CatalogModel } from "../catalog.ts";
import { isChatModel, type ResolvedModel, resolveService, supportedLevels, toProviderModel } from "../resolve.ts";
import type { ServiceConfig } from "../service.ts";
import { type CatalogRow, PROVIDER_TYPE } from "./contract.ts";

/** 解析时用到的设置。 */
export type ServiceChoice = { readonly address: string; readonly enabled: readonly string[] };

/** 转成共用逻辑的服务配置。这里没有手动参数和自定义请求头。 */
export function serviceConfig({ address, enabled }: ServiceChoice): ServiceConfig {
	return { name: PROVIDER_TYPE, baseUrl: address, enabled: [...enabled], overrides: {} };
}

/** 交给会话进程的模型定义，比 pi-ai 的 `Model` 多一项 `betas`。 */
export type ServiceModel = Model<string> & {
	/** 要追加的 Anthropic beta。 */
	readonly betas?: readonly string[];
};

/**
 * 按 id 合并重复的模型：保留第一条，缺的字段用后面的补。聚合多个渠道的中转站会把同一个 id 列出多次，
 * 而 Roam 的模型列表要求每个 id 只出现一次。
 */
export function uniqueModels(models: readonly CatalogModel[]): CatalogModel[] {
	const byId = new Map<string, CatalogModel>();
	for (const model of models) byId.set(model.id, { ...model, ...byId.get(model.id) });
	return [...byId.values()];
}

/** 目录里的全部模型，加上已启用但目录里没有的。 */
export function resolveModels(choice: ServiceChoice, catalog: Catalog | undefined): ResolvedModel[] {
	return resolveService(serviceConfig(choice), catalog);
}

/** 出现在模型选择器里的模型：已启用的对话模型。 */
export function offered(models: readonly ResolvedModel[], enabled: readonly string[]): ResolvedModel[] {
	const wanted = new Set(enabled);
	return models.filter((model) => wanted.has(model.id) && isChatModel(model));
}

export function infoOf(model: ResolvedModel): ModelInfo {
	const { input, output, cacheRead, cacheWrite } = model.cost.value;
	return {
		// 服务端目录里的 id，在这里成为模型 id。
		model: model.id as ModelId,
		name: model.name.value,
		reasoning: model.reasoning.value,
		contextWindow: model.contextWindow.value,
		cost: { input, output, cacheRead, cacheWrite },
	};
}

/**
 * Anthropic API 的缓存时长（秒），pi-ai 自带目录里 anthropic 的全部模型都是这两个值。用于自带目录还没有收录的 Claude，
 * 如 Roam 1.10.0 的目录里没有 claude-opus-5-6。
 */
const ANTHROPIC_PROMPT_CACHE = { short: 300, long: 3600 } as const;

/** 走 Anthropic 协议的 Claude。 */
function isNativeClaude(model: ResolvedModel): boolean {
	return model.api.value === "anthropic-messages" && vendorOf(model.id, model.ownedBy) === "anthropic";
}

/**
 * 自带目录没有收录的 Claude 抄不到 `forceAdaptiveThinking`，pi-ai 会改发思考预算，`xhigh` 和 `max` 的预算与 `high` 相同。
 * 有这两档的 Claude 都支持 adaptive thinking，所以据此补上，让 pi-ai 发送 effort。
 * 名字里没有 claude 的不补：中转站的路由组也会标 `owned_by: claude`，背后是什么模型看不出来。
 */
function needsAdaptiveThinking(model: ResolvedModel): boolean {
	if (!isNativeClaude(model) || !model.id.toLowerCase().includes("claude") || findBuiltinIn("anthropic", model.id) !== undefined) return false;
	const levels = supportedLevels(model.reasoning.value, model.thinkingLevelMap.value);
	return levels.includes("xhigh") || levels.includes("max");
}

/** 提示词缓存的时长。Roam 据此显示缓存设置和保温，没有时两者都不起作用。只有走 Anthropic 协议的 Claude 有公开的时长。 */
function promptCacheOf(model: ResolvedModel): Model<string>["promptCache"] {
	if (!isNativeClaude(model)) return undefined;
	return findBuiltinIn("anthropic", model.id)?.promptCache ?? ANTHROPIC_PROMPT_CACHE;
}

/**
 * 模型定义，写成 JSON。`baseUrl` 是服务根地址，会话进程发请求时用密钥附带的地址按协议拼接，
 * 所以更换地址后，旧定义也不会把新密钥发到旧地址。
 */
export function definitionOf(model: ResolvedModel, address: string): JsonValue {
	const provided = toProviderModel(model);
	const compat = needsAdaptiveThinking(model) ? { ...provided.compat, forceAdaptiveThinking: true } : provided.compat;
	const definition: ServiceModel = {
		...({ ...provided, compat } as Omit<Model<string>, "provider" | "baseUrl">),
		provider: PROVIDER_TYPE,
		baseUrl: address,
		promptCache: promptCacheOf(model),
		...(model.betas.length ? { betas: model.betas } : {}),
	};
	// 去掉值为 undefined 的字段，它们不是合法的 JSON。
	return JSON.parse(JSON.stringify(definition)) as JsonValue;
}

export function rowOf(model: ResolvedModel, enabled: ReadonlySet<string>): CatalogRow {
	return {
		model: model.id as ModelId,
		name: model.name.value,
		enabled: enabled.has(model.id),
		hidden: model.hidden,
		missing: model.missing,
		...(isChatModel(model) ? {} : { notChat: model.modelType }),
		api: model.api.value,
		contextWindow: model.contextWindow.value,
		maxTokens: model.maxTokens.value,
		images: model.input.value.includes("image"),
		levels: supportedLevels(model.reasoning.value, model.thinkingLevelMap.value),
		cost: { input: model.cost.value.input, output: model.cost.value.output },
		estimated: model.contextWindow.source === "default" || model.maxTokens.source === "default",
	};
}
