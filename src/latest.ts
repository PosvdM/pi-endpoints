import type { Catalog } from "./catalog.ts";
import { type LatestResult, pickLatest } from "./family.ts";
import { isChatModel, resolveModel } from "./resolve.ts";
import type { ServiceConfig } from "./service.ts";

/**
 * 按目录算出“每系最新”要做的替换，没有变化时返回 undefined。候选是目录里没有隐藏的对话模型，规则见 `pickLatest()`。
 * 不看开关，也不检查目录来源和 models.dev 数据，由调用方负责。
 */
export function latestFor(service: ServiceConfig, catalog: Catalog): LatestResult | undefined {
	const models = catalog.models.map((model) => resolveModel(service, model, catalog));
	const candidates = models.filter((model) => !model.hidden && isChatModel(model)).map((model) => model.id);
	const result = pickLatest(service.enabled, candidates, catalog.models.map((model) => model.id));
	return result.replacements.length ? result : undefined;
}
