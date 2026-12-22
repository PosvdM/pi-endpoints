// 解析模型参数要用的两份数据：pi-ai 自带的模型目录和 models.dev。整个服务器共用一份，活到插件卸载。

import { join } from "node:path";
import { type FacetHost, method, num, obj, type PiRoamPrincipal, reportError } from "@earendil-works/pi-roam/v1";
import { BUILT_IN_PROVIDERS } from "@earendil-works/pi-roam/v1/providers";
import { loadProvider, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { type BuiltinCatalog, type BuiltinModel, setBuiltinCatalogSource, usesBuiltinProvider } from "../builtin.ts";
import { readJson, writeJson } from "../json-file.ts";
import { loadModelsDev, setModelsDevStorage, updateModelsDev } from "../modelsdev.ts";
import { endpointsPlugin } from "./plugin.ts";

export const ModelData = endpointsPlugin.local("model-data", {
	version: 1,
	params: {},
	members: {
		/** models.dev 数据最后一次变化的时间，0 表示启动后没有变化。变化后要重新解析模型。 */
		changedAt: num(),
		/** 到期时更新 models.dev。不会失败，间隔和退避由 `updateModelsDev()` 决定。 */
		update: method(obj({})),
	},
});

export function serveModelData(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(ModelData, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const changedAt = self.writable(0);
		self.open(
			async () => {
				// 缓存目录里的文件可以随时重新下载，不进备份。
				const path = join(runtime.value.cacheDir, "pi-endpoints", "modelsdev.json");
				setModelsDevStorage({
					load: () => {
						try {
							return readJson<unknown>(path, undefined);
						} catch {
							return undefined;
						}
					},
					target: () => (file) => writeJson(path, file, { compact: true }),
				});
				loadModelsDev();
				const catalog = await loadBuiltinCatalog();
				setBuiltinCatalogSource(() => catalog);
			},
			() => {},
		);
		return {
			changedAt: self.derive([changedAt], ([at]) => at),
			update: async () => {
				// Roam 用它关闭所有在线目录（如测试），这时也不访问 models.dev。
				if (runtime.value.modelCatalogOrigin === null) return null;
				if (await updateModelsDev()) changedAt.set(Date.now());
				return null;
			},
		};
	});
}

/** 读出 pi-ai 自带目录里查找时用得到的服务商。一个服务商加载失败时跳过它。 */
async function loadBuiltinCatalog(): Promise<BuiltinCatalog> {
	const providers = BUILT_IN_PROVIDERS.map(({ providerType }) => providerType).filter(usesBuiltinProvider);
	const loaded = await Promise.all(
		providers.map(async (id): Promise<[string, BuiltinModel[]]> => {
			try {
				return [id, [...((await loadProvider(id))?.getModels() ?? [])] as BuiltinModel[]];
			} catch (error) {
				reportError(`pi-endpoints: the built-in models of ${id} were not read`, error);
				return [id, []];
			}
		}),
	);
	return new Map(loaded);
}
