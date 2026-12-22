// 解析模型参数要用的两份数据：pi-ai 自带的模型目录和 models.dev。整个服务器共用一份，活到插件卸载。

import { join } from "node:path";
import { type FacetHost, method, num, obj, oneOf, type PiRoamPrincipal, reportError, type Static, untilAborted } from "@earendil-works/pi-roam/v1";
import { BUILT_IN_PROVIDERS } from "@earendil-works/pi-roam/v1/providers";
import { loadProvider, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { type BuiltinCatalog, type BuiltinModel, setBuiltinCatalogSource, usesBuiltinProvider } from "../builtin.ts";
import { readJson, writeJson } from "../json-file.ts";
import { hasModelsDevData, loadModelsDev, modelsDevStatus, setModelsDevStorage, updateModelsDev } from "../modelsdev.ts";
import { endpointsPlugin } from "./plugin.ts";

/** models.dev 数据：可以用、还没有、没有并且最近一次下载失败。有旧数据时，更新失败也算可以用。 */
export const ModelsDevState = oneOf("ready", "missing", "failed");
export type ModelsDevState = Static<typeof ModelsDevState>;

const modelsDevState = (): ModelsDevState => (hasModelsDevData() ? "ready" : modelsDevStatus().error === undefined ? "missing" : "failed");

export const ModelData = endpointsPlugin.local("model-data", {
	version: 1,
	params: {},
	members: {
		/** models.dev 数据最后一次变化的时间，0 表示启动后没有变化。变化后要重新解析模型。 */
		changedAt: num(),
		modelsDev: ModelsDevState,
		/**
		 * 到期时更新 models.dev，返回更新后的状态。下载失败不会抛错，间隔和退避由 `updateModelsDev()` 决定。
		 * 最长要等 60 秒，调用方不要让其他工作等它。
		 */
		update: method(obj({}), ModelsDevState),
	},
});

export function serveModelData(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(ModelData, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const changedAt = self.writable(0);
		const modelsDev = self.writable<ModelsDevState>("missing");
		// 停止或重载时中止下载，否则 Roam 要等它结束。重载先停止 `onLive`，再等进行中的调用，最后才中止 `open` 的上下文，
		// 所以跟随 `onLive`。多个服务共用一次下载，不跟随调用方的上下文。
		const stop = new AbortController();
		self.onLive(async (ctx) => {
			try {
				await untilAborted(ctx);
			} finally {
				stop.abort();
			}
		});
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
				modelsDev.set(modelsDevState());
				const catalog = await loadBuiltinCatalog();
				setBuiltinCatalogSource(() => catalog);
			},
			() => {},
		);
		return {
			changedAt: self.derive([changedAt], ([at]) => at),
			modelsDev: self.derive([modelsDev], ([state]) => state),
			update: async () => {
				// Roam 用它关闭所有在线目录（如测试），这时也不访问 models.dev。
				if (runtime.value.modelCatalogOrigin === null) return modelsDevState();
				const changed = await updateModelsDev(stop.signal);
				const state = modelsDevState();
				if (stop.signal.aborted) return state;
				modelsDev.set(state);
				if (changed) changedAt.set(Date.now());
				return state;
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
