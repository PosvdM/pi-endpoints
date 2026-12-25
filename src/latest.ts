import type { Catalog } from "./catalog.ts";
import { type LatestResult, mayReplace, pickLatest, type Replacement } from "./family.ts";
import { isChatModel, resolveModel, serverHidden } from "./resolve.ts";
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

/**
 * 拿到 models.dev 后有没有可能算出替换，用来决定要不要下载它。保守判断（`mayReplace()`）：候选只去掉不依赖 models.dev 的
 * 隐藏模型（`serverHidden()`），不用 models.dev 已有的分类，分类变了也能重新下载。
 */
export function mayHaveLatest(service: ServiceConfig, catalog: Catalog): boolean {
	const candidates = catalog.models.filter((model) => !serverHidden(model)).map((model) => model.id);
	return mayReplace(service.enabled, candidates, catalog.models.map((model) => model.id));
}

/**
 * 换上的新版自己没有手动设置时，把旧版的手动设置复制给它，名称除外。直接修改 `service.overrides`，
 * 返回沿用了旧版设置的新版 id。几个旧版换成同一个新版时，用第一个有手动设置的。
 */
export function carryOverrides(service: ServiceConfig, replacements: readonly Replacement[]): string[] {
	const carried: string[] = [];
	for (const { from, to } of replacements) {
		if (!service.overrides[from] || service.overrides[to]) continue;
		const { name: _name, ...override } = structuredClone(service.overrides[from]);
		if (Object.keys(override).length === 0) continue;
		service.overrides[to] = override;
		carried.push(to);
	}
	return carried;
}

/**
 * 模型生效的上下文窗口。`catalogs` 按先后查找，第一个是当前目录，后面的用来找已经从当前目录里消失的旧版。
 * 哪份目录里都没有、pi 自带目录和 models.dev 也查不到时返回 undefined：默认值不代表它原来的窗口。
 */
export function contextWindowOf(service: ServiceConfig, id: string, catalogs: readonly (Catalog | undefined)[]): number | undefined {
	for (const catalog of catalogs) {
		const model = catalog?.models.find((item) => item.id === id);
		if (model) return resolveModel(service, model, catalog).contextWindow.value;
	}
	const { value, source } = resolveModel(service, { id }, undefined).contextWindow;
	return source === "default" ? undefined : value;
}
