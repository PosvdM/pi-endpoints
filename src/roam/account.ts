// 一个服务在服务端的全部状态：设置、目录、密钥和定时刷新。设置页、会话和模型定义都从这里读。
//
// 地址和密钥的编号存在同一条记录里，每次请求一起读出，密钥只会和填写它时的地址配对。更换地址必须同时换密钥。

import {
	arr,
	bool,
	type Context,
	type Ctx,
	EpochMs,
	epochNow,
	epochOf,
	type FacetHost,
	invalid,
	method,
	nul,
	num,
	obj,
	oneOf,
	opt,
	PersonId,
	type PiRoamPrincipal,
	PluginError,
	reportError,
	type Static,
	str,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { ModelCatalog, ModelId, type ModelInfo, ModelsRefreshedAt, RequestAuth } from "@earendil-works/pi-roam/v1/providers";
import { saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import { CheckSchedule, ModelRows, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { type Catalog, fetchCatalog } from "../catalog.ts";
import type { LatestResult } from "../family.ts";
import { latestFor } from "../latest.ts";
import { hasModelsDevData } from "../modelsdev.ts";
import { type ResolvedModel, usesFallback } from "../resolve.ts";
import { CatalogRow, type RefreshProblem, Replacement, ServiceAddress, ServiceId, ServiceKind, ServiceSettings } from "./contract.ts";
import { messages } from "./messages.ts";
import { ModelData } from "./model-data.ts";
import { endpointsPlugin } from "./plugin.ts";
import { refreshProblem } from "./refresh-problem.ts";
import { guardedFetch, isSendable } from "./request-guard.ts";
import { definitionOf, infoOf, offered, resolveModels, rowOf, serviceConfig } from "./service-models.ts";

/** 目录多久自动刷新一次，和 Roam 自带提供商的在线目录相同。 */
export const REFRESH_MS = 4 * 60 * 60 * 1000;
/** 刷新失败后多久再试。 */
export const RETRY_MS = 15 * 60 * 1000;
export const REFRESH_TIMEOUT_MS = 15_000;
/**
 * 自动更换模型前，服务要连续这么久没有请求。Roam 里模型一旦不再提供，正在运行的任务的下一次请求就会被拒绝，
 * 所以不在任务运行时更换。
 */
export const QUIET_MS = 10 * 60 * 1000;
/** 还没有 models.dev 数据时，隔这么久再检查一次能不能更换。 */
const MODELS_DEV_RETRY_MS = 30 * 60 * 1000;

const StoredSettings = obj({
	address: str(),
	/** 密钥在 Secrets 里的编号，空字符串表示没有密钥。 */
	token: str(),
	enabled: arr(str()),
	latestPerFamily: bool(),
	switched: union([nul(), obj({ at: EpochMs, replacements: arr(Replacement) })]),
});
export type StoredSettings = Static<typeof StoredSettings>;

export const SettingsValue = endpointsPlugin.thingValue(ServiceKind, "settings", {
	version: 1,
	schema: StoredSettings,
	empty: { address: "", token: "", enabled: [], latestPerFamily: false, switched: null },
});

/** 字段和 `catalog.ts` 的 `Catalog` 相同，`baseUrl` 必有。 */
const StoredCatalog = obj({
	fetchedAt: num(),
	codex: bool(),
	baseUrl: str(),
	models: arr(
		obj({
			id: str(),
			ownedBy: opt(str()),
			name: opt(str()),
			contextWindow: opt(num()),
			maxTokens: opt(num()),
			input: opt(arr(oneOf("text", "image"))),
			reasoningLevels: opt(arr(str())),
			nativeEndpoints: opt(arr(str())),
			hidden: opt(bool()),
		}),
	),
});

export const CatalogValue = endpointsPlugin.thingValue(ServiceKind, "catalog", {
	version: 1,
	schema: union([nul(), StoredCatalog]),
	empty: null,
});

/** 只给本插件的服务端代码用，不检查调用者，权限由 `ServiceKind` 的 tick 决定。 */
export const ServiceAccount = endpointsPlugin.local("account", {
	version: 1,
	params: { service: ServiceId },
	members: {
		signedIn: bool(),
		models: ModelRows,
		listed: ModelCatalog,
		refreshedAt: ModelsRefreshedAt,
		settings: ServiceSettings,
		catalog: arr(CatalogRow),
		/** 模型定义，没有启用时为 `null`。 */
		definition: method(obj({ model: ModelId }), unknown()),
		authorize: method(obj({}), RequestAuth),
		/** 立即刷新目录，失败时抛出原因。 */
		refresh: method(obj({})),
		/** 保存 `person` 填写的密钥。`address` 不传时换当前地址的密钥，否则同时换成这个地址。 */
		signIn: method(obj({ person: PersonId, attempt: AttemptId, address: opt(ServiceAddress) })),
		setEnabled: method(obj({ model: ModelId, enabled: bool() })),
		setLatestPerFamily: method(obj({ on: bool() })),
		applyLatest: method(obj({})),
	},
});

/** `flow` 交出的凭据。`address` 是填写密钥时绑定的地址，新建服务时没有。 */
export type KeyCredential = { readonly type: "api_key"; readonly key: string; readonly address?: string };

/** 检查凭据里的密钥，返回存进 Secrets 的内容。 */
export function keyToStore(credential: unknown): { readonly key: string } {
	const key = (credential as KeyCredential).key.trim();
	if (key === "") throw refused("keyEmpty");
	if (!isSendable(key)) throw refused("keyInvalid");
	return { key };
}

type Refusal = "noAttempt" | "keyEmpty" | "keyInvalid" | "changedMeanwhile" | "addressInvalid";

export function refused(key: Refusal) {
	return invalid("args", `pi-endpoints: ${key}`, { message: messages.message(key) });
}

const NO_REFRESH: ModelsRefreshedAt = { kind: "never" };
const LISTED: ModelCatalog = { kind: "listed" };

export function serveServiceAccount(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		ServiceAccount,
		({ service }, self) => {
			const stored = SettingsValue.at(self, service);
			const saved = CatalogValue.at(self, service);
			const data = self.get(ModelData, {});
			const secrets = self.get(Secrets, {});
			const problem = self.writable<RefreshProblem | null>(null);

			/** 当前地址的目录。更换地址后，旧地址的目录不再使用。 */
			const catalogOf = (settings: StoredSettings, catalog: Static<typeof StoredCatalog> | null): Catalog | undefined =>
				catalog !== null && catalog.baseUrl === settings.address ? catalog : undefined;
			const currentCatalog = () => catalogOf(stored.value.value, saved.value.value);

			// 几个成员都从同一份解析结果算出，输入不变时只解析一次。
			let last: { readonly from: readonly unknown[]; readonly models: ResolvedModel[] } | undefined;
			const resolved = (settings: StoredSettings, catalog: Static<typeof StoredCatalog> | null, changedAt: number) => {
				const from = [settings, catalog, changedAt];
				if (last === undefined || last.from.some((value, at) => value !== from[at])) {
					last = { from, models: resolveModels(settings, catalogOf(settings, catalog)) };
				}
				return last.models;
			};
			const sources = [stored.value, saved.value, data.changedAt] as const;

			/** 现在可以做的“每系最新”替换。没有 models.dev 数据时分不出哪些模型能对话，先不换。 */
			const planOf = (settings: StoredSettings, catalog: Catalog | undefined): LatestResult | undefined =>
				catalog === undefined || !hasModelsDevData() ? undefined : latestFor(serviceConfig(settings), catalog);

			const schedule = new CheckSchedule();
			let lastRequestAt = Date.now();
			let failedAt = 0;
			/** 地址或密钥变化后立即刷新，不等到期。 */
			let refreshNow = false;
			/** 什么时候处理刷新之后的事：更新 models.dev、更换模型。启动时先做一次。 */
			let followAt = 0;
			// 地址或密钥变化、对象结束时，中止正在进行的刷新。
			let runs = new AbortController();
			let ended = false;

			const refreshDueAt = (): number => {
				if (stored.value.value.token === "") return Number.POSITIVE_INFINITY;
				const catalog = currentCatalog();
				if (refreshNow) return 0;
				const due = catalog === undefined ? 0 : catalog.fetchedAt + REFRESH_MS;
				return failedAt === 0 ? due : Math.max(due, failedAt + RETRY_MS);
			};
			const plan = () => schedule.dueAt(Math.min(refreshDueAt(), followAt));

			const readKey = async (context: Context): Promise<{ address: string; token: string; key: string }> => {
				for (let attempt = 0; ; attempt++) {
					const { address, token } = stored.value.value;
					if (token === "") throw new PluginError(endpointsPlugin.id("needs-key"), "pi-endpoints: no API key", { message: messages.message("needsKey") });
					try {
						const key = await withSecret(secrets, { thing: service, token }, (bytes) => (JSON.parse(new TextDecoder().decode(bytes)) as { key: string }).key, context);
						return { address, token, key };
					} catch (error) {
						// 读的同时换了密钥，旧密钥已经删除：用新的再读一次。
						if (attempt > 0 || stored.value.value.token === token) throw error;
					}
				}
			};

			/** 刷新一次目录。失败时保留上次的目录，记下原因并返回；地址或密钥中途变了时，结果作废。 */
			const refreshOnce = async (context: Ctx<PiRoamPrincipal>): Promise<RefreshProblem | "superseded" | undefined> => {
				const run = runs.signal;
				refreshNow = false;
				const timeout = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
				let key = "";
				let failure: Pick<RefreshProblem, "message" | "details">;
				try {
					const now = await readKey(context);
					key = now.key;
					const stops = [run, timeout, ...(context.abortSignal === undefined ? [] : [context.abortSignal])];
					const catalog = await fetchCatalog(now.address, key, { signal: AbortSignal.any(stops), fetch: guardedFetch(now.address) });
					if (run.aborted) return "superseded";
					try {
						await saved.update(() => ({ ...catalog, baseUrl: now.address }), context);
					} catch (error) {
						reportError("pi-endpoints: a model list was not saved", error, context);
						throw new SaveFailed();
					}
					failedAt = 0;
					followAt = 0;
					problem.set(null);
					return undefined;
				} catch (error) {
					if (run.aborted || context.abortSignal?.aborted === true) return "superseded";
					failure = error instanceof SaveFailed
						? { message: messages.message("refreshInternal"), details: "" }
						: error instanceof PluginError
							? { message: messages.message("needsKey"), details: "" }
							: refreshProblem(error, key, timeout.aborted ? REFRESH_TIMEOUT_MS / 1000 : undefined);
				}
				failedAt = Date.now();
				const shown: RefreshProblem = { ...failure, at: epochNow() };
				problem.set(shown);
				return shown;
			};

			// 手动刷新和定时刷新排队，一次一个。
			let line: Promise<unknown> = Promise.resolve();
			const refresh = (context: Ctx<PiRoamPrincipal>) => {
				const next = line.then(() => refreshOnce(context));
				line = next.catch(() => {});
				return next.finally(plan);
			};

			/** 执行“每系最新”。在事务里按当时的设置重新计算，`force` 为真时不看开关。 */
			const switchModels = async (force: boolean, ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
				await stored.update((current) => {
					if (!force && !current.latestPerFamily) return current;
					const result = planOf(current, catalogOf(current, saved.value.value));
					if (result === undefined) return current;
					return { ...current, enabled: result.enabled, switched: { at: epochNow(), replacements: result.replacements } };
				}, ctx);
			};

			/** 刷新之后：需要时更新 models.dev，服务空闲时更换模型。 */
			const follow = async (ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
				followAt = Number.POSITIVE_INFINITY;
				const settings = stored.value.value;
				if (currentCatalog() === undefined) return;
				if (settings.latestPerFamily || resolved(settings, saved.value.value, data.changedAt.value).some(usesFallback)) await data.update({}, ctx);
				if (!stored.value.value.latestPerFamily) return;
				if (!hasModelsDevData()) {
					followAt = Date.now() + MODELS_DEV_RETRY_MS;
					return;
				}
				if (planOf(stored.value.value, currentCatalog()) === undefined) return;
				const quietAt = lastRequestAt + QUIET_MS;
				if (quietAt > Date.now()) followAt = quietAt;
				else await switchModels(false, ctx);
			};

			self.open(
				async (ctx) => {
					ctx.abortSignal?.addEventListener("abort", () => {
						ended = true;
						runs.abort();
					}, { once: true });
					// 清掉换下来后没能删除的旧密钥。
					const { token } = stored.value.value;
					if (token !== "") await secrets.keepOnly({ thing: service, tokens: [token] }, ctx);
				},
				() => {},
			);
			// 上一次看到的地址和密钥，对象启动时记下。
			let route: string | undefined;
			self.on(stored.value, async ({ value }) => {
				const next = routeOf(value);
				if (route !== undefined && next !== route) {
					refreshNow = true;
					runs.abort();
					runs = new AbortController();
					if (ended) runs.abort();
					failedAt = 0;
					problem.set(null);
				}
				route = next;
				plan();
			});
			self.onLive(async (ctx) => {
				route ??= routeOf(stored.value.value);
				plan();
				await schedule.run(async () => {
					try {
						if (refreshDueAt() <= Date.now()) await refresh(ctx);
						if (followAt <= Date.now()) await follow(ctx);
					} catch (error) {
						if (ctx.abortSignal?.aborted === true) return;
						reportError("pi-endpoints: a scheduled check failed", error, ctx);
						followAt = Date.now() + RETRY_MS;
					}
					plan();
				}, ctx);
			});

			return {
				signedIn: self.derive([stored.value], ([{ token }]) => token !== ""),
				models: modelRows(
					self,
					self.derive(sources, ([settings, catalog, changedAt]): ModelInfo[] => offered(resolved(settings, catalog, changedAt), settings.enabled).map(infoOf)),
				),
				// 从没读到过目录、也没有启用模型时，才算列不出模型；读到过就一直用上次的。
				listed: self.derive([...sources, problem], ([settings, catalog, , failure]): ModelCatalog =>
					failure !== null && settings.enabled.length === 0 && catalogOf(settings, catalog) === undefined
						? { kind: "failed", message: failure.message, details: "" }
						: LISTED,
				),
				// models.dev 变化也会改变模型定义。会话进程看到这个时间变化时会重新读取定义。
				refreshedAt: self.derive(sources, ([settings, catalog, changedAt]): ModelsRefreshedAt => {
					const current = catalogOf(settings, catalog);
					return current === undefined ? NO_REFRESH : { kind: "refreshed", at: epochOf(Math.max(current.fetchedAt, changedAt)) };
				}),
				settings: self.derive([...sources, problem], ([settings, catalog, , failure]): ServiceSettings => ({
					address: settings.address,
					latestPerFamily: settings.latestPerFamily,
					pending: planOf(settings, catalogOf(settings, catalog))?.replacements ?? [],
					switched: settings.switched,
					problem: failure,
				})),
				catalog: self.derive(sources, ([settings, catalog, changedAt]) => {
					const enabled = new Set(settings.enabled);
					return resolved(settings, catalog, changedAt).map((model) => rowOf(model, enabled));
				}),
				definition: async ({ model }) => {
					const settings = stored.value.value;
					const found = offered(resolved(settings, saved.value.value, data.changedAt.value), settings.enabled).find(({ id }) => id === model);
					return found === undefined ? null : definitionOf(found, settings.address);
				},
				authorize: async (_args, ctx) => {
					lastRequestAt = Date.now();
					const { address, key } = await readKey(ctx);
					return { auth: { apiKey: key, baseUrl: address }, source: "API key" };
				},
				refresh: async (_args, ctx) => {
					const outcome = await refresh(ctx);
					if (outcome === "superseded") throw refused("changedMeanwhile");
					if (outcome !== undefined) throw new PluginError(endpointsPlugin.id("refresh-failed"), "pi-endpoints: the model list was not refreshed", { message: outcome.message });
					return null;
				},
				signIn: async ({ person, attempt, address }, ctx) => {
					const before = stored.value.value;
					const target = address ?? before.address;
					const { token } = await saveSignInCredential(
						{ person, attempt, flow: flowOf(ServiceKind), thing: service, binding: "thing" },
						(credential) => {
							// 密钥是为别的地址填写的（填写期间有人换了地址）：不保存。
							if ((credential as KeyCredential).address !== target) throw refused("changedMeanwhile");
							return { value: keyToStore(credential), metadata: null };
						},
						ctx,
					);
					let replaced: string | undefined;
					await stored.update((current) => {
						replaced = undefined;
						if (current.address !== before.address) return current;
						replaced = current.token;
						return { ...current, address: target, token };
					}, ctx);
					const drop = replaced === undefined ? token : replaced;
					// 删除失败时，对象下次启动会清掉它。
					if (drop !== "") await secrets.remove({ thing: service, token: drop }, ctx).catch(() => {});
					if (replaced === undefined) throw refused("changedMeanwhile");
					return null;
				},
				setEnabled: async ({ model, enabled }, ctx) => {
					if (enabled) {
						const settings = stored.value.value;
						const found = resolved(settings, saved.value.value, data.changedAt.value).find(({ id }) => id === model);
						if (found === undefined) throw invalid("args", "pi-endpoints: no such model", { message: messages.message("notListed", model) });
						if (rowOf(found, new Set()).notChat !== undefined) throw invalid("args", "pi-endpoints: not a chat model", { message: messages.message("cannotChat", model) });
					}
					return stored.update((current) => {
						const rest = current.enabled.filter((id) => id !== model);
						return { ...current, enabled: enabled ? [...rest, model] : rest };
					}, ctx);
				},
				setLatestPerFamily: async ({ on }, ctx) => {
					await stored.update((current) => ({ ...current, latestPerFamily: on }), ctx);
					// 用户刚打开开关，不等空闲。还没有 models.dev 数据时，由定时检查下载后再换。
					if (on) {
						await switchModels(false, ctx);
						followAt = 0;
						plan();
					}
					return null;
				},
				applyLatest: async (_args, ctx) => {
					await switchModels(true, ctx);
					return null;
				},
			};
		},
		// 返回值里有密钥，不记录调用内容。
		{ untraced: true },
	);
}

/** 目录写不进 Roam 的存储。 */
class SaveFailed extends Error {}

/** 请求发到哪里、用哪个密钥。变化后，正在进行的刷新作废。 */
function routeOf({ address, token }: StoredSettings): string {
	return `${token} ${address}`;
}
