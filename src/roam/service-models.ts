// 把一个服务的设置和目录解析成 Roam 要的数据，参数的取值全部交给 pi 扩展也在用的 `resolve.ts`。

import type { JsonValue, Model } from "@earendil-works/pi-roam/v1";
import type { ModelId, ModelInfo } from "@earendil-works/pi-roam/v1/providers";
import type { Catalog } from "../catalog.ts";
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
 * 模型定义，写成 JSON。`baseUrl` 是服务根地址，会话进程发请求时用密钥附带的地址按协议拼接，
 * 所以更换地址后，旧定义也不会把新密钥发到旧地址。
 */
export function definitionOf(model: ResolvedModel, address: string): JsonValue {
	const definition: ServiceModel = {
		...(toProviderModel(model) as Omit<Model<string>, "provider" | "baseUrl">),
		provider: PROVIDER_TYPE,
		baseUrl: address,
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
